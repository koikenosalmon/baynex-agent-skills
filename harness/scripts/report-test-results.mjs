#!/usr/bin/env node
// Component 2: Differential Test Assurance Reporter & Ingest CLI
// Parses Flutter (--machine NDJSON), Vitest/Jest JSON, JUnit XML, and Node test
// outputs, attributes suites to canonical featureKeys via `.baynex/spec-manifest.json`
// globs + `@baynex-feature:<key>` 1-line inline tags, and ingests compact shards to
// `POST /api/ci/v1/test-assurance/ingest` (or Work-Exec MCP `ingest_test_assurance`).

import { appendFile, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  callWorkExecMcp,
  extractInlineFeatureTags,
  extractInlineRuleTags,
  getGitHeadSha,
  isCliEntrypoint,
  normalizePosixPath,
  postCiJson,
  resolveAuthContext,
} from './feature-sync-client.mjs';
import { loadAndValidateManifest, resolveFeatureKeys } from './feature-manifest.mjs';

const VALID_LAYERS = new Set(['unit', 'widget', 'integration', 'api', 'e2e']);
const VALID_RUNNERS = new Set(['flutter', 'vitest', 'node_test', 'playwright', 'junit', 'other']);

function toRelPath(rawPath, repoRoot) {
  if (!rawPath) return '';
  const cleaned = String(rawPath).replace(/^file:\/\//, '');
  if (repoRoot && (cleaned.startsWith('/') || /^[A-Za-z]:\\/.test(cleaned))) {
    const rel = relative(resolve(repoRoot), cleaned);
    if (rel && !rel.startsWith('..')) return normalizePosixPath(rel);
  }
  return normalizePosixPath(cleaned);
}

function normalizeStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (['pass', 'passed', 'success', 'ok'].includes(s)) return 'passed';
  if (['fail', 'failed', 'error', 'failure'].includes(s)) return 'failed';
  if (['skip', 'skipped', 'pending', 'todo', 'disabled'].includes(s)) return 'skipped';
  return 'passed';
}

function inferTestLayer(suiteFile, runnerKind, fallbackLayer = 'unit') {
  const lower = String(suiteFile || '').toLowerCase();
  if (/e2e|integration_test|playwright|journey/.test(lower)) return 'e2e';
  if (/[-_/.]api(?:[-_./]|$)|endpoint|route[-_.]/.test(lower)) return 'api';
  if (/integration|contract/.test(lower)) return 'integration';
  if (runnerKind === 'flutter' && /widget|screen|ui_test|page_test|sheet_test|dialog_test|panel_test|accordion_test|card_test|flows_test|inbox_.*_test/.test(lower)) {
    return 'widget';
  }
  return VALID_LAYERS.has(fallbackLayer) ? fallbackLayer : 'unit';
}

function unbundleFlutterCase(suiteFile, rawCaseName) {
  const cleanSuite = normalizePosixPath(suiteFile);
  if (!/(?:^|\/)\.bundle\/bundle_\d+_test\.dart$|_bundle_\d+_test\.dart$/i.test(cleanSuite)) {
    return { suiteFile: cleanSuite, caseName: rawCaseName };
  }
  const m = /^((?:(?:apps|packages)\/[^/\s]+\/)?test\/\S+_test\.dart)\s+([\s\S]+)$/.exec(String(rawCaseName || ''));
  if (!m) return { suiteFile: cleanSuite, caseName: rawCaseName };
  const appPrefixMatch = /^((?:apps|packages)\/[^/]+\/)/.exec(cleanSuite);
  const prefix = appPrefixMatch && !m[1].startsWith(appPrefixMatch[1]) ? appPrefixMatch[1] : '';
  return {
    suiteFile: normalizePosixPath(`${prefix}${m[1]}`),
    caseName: m[2].trim(),
  };
}

/**
 * Parses `flutter test --machine` NDJSON output into normalized suite objects.
 */
export function parseFlutterMachineJson(text, { repoRoot = process.cwd() } = {}) {
  const suitesById = new Map();
  const testsById = new Map();
  const errorsByTestId = new Map();
  const casesBySuite = new Map();

  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (ev.type === 'suite' && ev.suite?.id !== undefined) {
      const suiteFile = toRelPath(ev.suite.path || `suite-${ev.suite.id}`, repoRoot);
      suitesById.set(ev.suite.id, suiteFile);
      if (!casesBySuite.has(suiteFile)) casesBySuite.set(suiteFile, []);
    } else if (ev.type === 'testStart' && ev.test?.id !== undefined) {
      testsById.set(ev.test.id, {
        id: ev.test.id,
        suiteID: ev.test.suiteID,
        name: String(ev.test.name || `test-${ev.test.id}`),
        startTime: Number(ev.time || 0),
        skipped: Boolean(ev.test.metadata?.skip),
        hidden: String(ev.test.name || '').startsWith('loading '),
      });
    } else if (ev.type === 'error' && ev.testID !== undefined) {
      if (!errorsByTestId.has(ev.testID)) {
        errorsByTestId.set(ev.testID, String(ev.error || '').slice(0, 400));
      }
    } else if (ev.type === 'testDone' && ev.testID !== undefined) {
      const info = testsById.get(ev.testID);
      if (!info || info.hidden || ev.hidden) continue;
      const rawSuiteFile = suitesById.get(info.suiteID) || `flutter-suite-${info.suiteID ?? 0}`;
      const unbundled = unbundleFlutterCase(rawSuiteFile, info.name);
      const suiteFile = unbundled.suiteFile;
      const durationMs = Math.max(0, Math.round(Number(ev.time || 0) - info.startTime));
      const status = ev.skipped || info.skipped
        ? 'skipped'
        : (ev.result === 'success' ? 'passed' : 'failed');
      const error = status === 'failed' ? (errorsByTestId.get(ev.testID) || 'test_failed') : undefined;
      if (!casesBySuite.has(suiteFile)) casesBySuite.set(suiteFile, []);
      casesBySuite.get(suiteFile).push({
        name: unbundled.caseName,
        status,
        durationMs,
        ...(error ? { error } : {}),
      });
    }
  }

  return [...casesBySuite.entries()]
    .filter(([, cases]) => cases.length > 0)
    .map(([suiteFile, cases]) => ({
      suiteKey: suiteFile,
      suiteFile,
      runnerKind: 'flutter',
      cases,
    }));
}

/**
 * Parses `vitest run --reporter=json` or Jest `--json` output.
 */
export function parseVitestJson(text, { repoRoot = process.cwd() } = {}) {
  const parsed = typeof text === 'string' ? JSON.parse(text) : text;
  const results = Array.isArray(parsed?.testResults) ? parsed.testResults : [];
  const suites = [];

  for (const item of results) {
    const suiteFile = toRelPath(item?.name || item?.file || 'vitest-suite', repoRoot);
    const assertions = Array.isArray(item?.assertionResults) ? item.assertionResults : [];
    const cases = assertions.map((a) => {
      const status = normalizeStatus(a?.status);
      const failureMsg = Array.isArray(a?.failureMessages) && a.failureMessages.length > 0
        ? String(a.failureMessages[0]).slice(0, 400)
        : undefined;
      return {
        name: String(a?.fullName || a?.title || 'unnamed'),
        status,
        durationMs: Math.max(0, Math.round(Number(a?.duration || 0))),
        ...(status === 'failed' && failureMsg ? { error: failureMsg } : {}),
      };
    });
    if (cases.length > 0) {
      suites.push({
        suiteKey: suiteFile,
        suiteFile,
        runnerKind: 'vitest',
        cases,
      });
    }
  }
  return suites;
}

function decodeXmlEntities(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlAttrs(attrString) {
  const attrs = {};
  for (const m of String(attrString || '').matchAll(/([A-Za-z0-9_:-]+)="([^"]*)"/g)) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }
  return attrs;
}

/**
 * Dependency-free JUnit XML parser (Playwright, pytest, Go, Node --test-reporter=junit).
 */
export function parseJunitXml(xmlText, { repoRoot = process.cwd() } = {}) {
  const suitesByKey = new Map();
  const text = String(xmlText || '');

  const pushCase = (suiteName, testCase) => {
    const suiteFile = toRelPath(suiteName || 'junit-suite', repoRoot);
    if (!suitesByKey.has(suiteFile)) {
      suitesByKey.set(suiteFile, {
        suiteKey: suiteFile,
        suiteFile,
        runnerKind: /playwright|\.spec\./i.test(suiteFile) ? 'playwright' : 'junit',
        cases: [],
      });
    }
    suitesByKey.get(suiteFile).cases.push(testCase);
  };

  const suiteBlockRe = /<testsuite\b([^>]*)>([\s\S]*?)<\/testsuite>/gi;
  let matchedSuite = false;
  for (const sm of text.matchAll(suiteBlockRe)) {
    matchedSuite = true;
    const sAttrs = parseXmlAttrs(sm[1]);
    const defaultSuite = sAttrs.file || sAttrs.filepath || sAttrs.name || 'junit-suite';
    const body = sm[2];
    const tcRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
    for (const tm of body.matchAll(tcRe)) {
      const tAttrs = parseXmlAttrs(tm[1]);
      const inner = tm[2] || '';
      const hasFailure = /<(?:failure|error)\b/i.test(inner);
      const hasSkipped = /<skipped\b/i.test(inner);
      const status = hasFailure ? 'failed' : (hasSkipped ? 'skipped' : 'passed');
      const errMatch = inner.match(/<(?:failure|error)\b[^>]*?(?:message="([^"]*)")?[^>]*>([\s\S]*?)<\/(?:failure|error)>/i);
      const error = hasFailure
        ? decodeXmlEntities((errMatch?.[1] || errMatch?.[2] || 'assertion_failed').trim()).slice(0, 400)
        : undefined;
      const suiteName = tAttrs.file || sAttrs.file || tAttrs.classname || defaultSuite;
      const timeSec = Number.parseFloat(tAttrs.time || '0');
      pushCase(suiteName, {
        name: tAttrs.name || 'unnamed',
        status,
        durationMs: Number.isFinite(timeSec) ? Math.max(0, Math.round(timeSec * 1000)) : 0,
        ...(error ? { error } : {}),
      });
    }
  }

  if (!matchedSuite) {
    const tcRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gi;
    for (const tm of text.matchAll(tcRe)) {
      const tAttrs = parseXmlAttrs(tm[1]);
      const inner = tm[2] || '';
      const hasFailure = /<(?:failure|error)\b/i.test(inner);
      const hasSkipped = /<skipped\b/i.test(inner);
      const status = hasFailure ? 'failed' : (hasSkipped ? 'skipped' : 'passed');
      const suiteName = tAttrs.file || tAttrs.classname || 'junit-suite';
      pushCase(suiteName, {
        name: tAttrs.name || 'unnamed',
        status,
        durationMs: Math.max(0, Math.round((Number.parseFloat(tAttrs.time || '0') || 0) * 1000)),
      });
    }
  }

  return [...suitesByKey.values()].filter((s) => s.cases.length > 0);
}

/**
 * Parses `node --test` TAP output or custom NDJSON `{ file, name, status, durationMs }` lines.
 */
export function parseNodeTestOutput(text, { repoRoot = process.cwd() } = {}) {
  const suitesByKey = new Map();
  const push = (suiteFile, item) => {
    const rel = toRelPath(suiteFile || 'node-test-suite', repoRoot);
    if (!suitesByKey.has(rel)) {
      suitesByKey.set(rel, { suiteKey: rel, suiteFile: rel, runnerKind: 'node_test', cases: [] });
    }
    suitesByKey.get(rel).cases.push(item);
  };

  let currentFile = 'node-test-suite';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line);
        if (obj.name && (obj.status || obj.type === 'test:pass' || obj.type === 'test:fail')) {
          const status = obj.type === 'test:fail'
            ? 'failed'
            : (obj.type === 'test:pass' ? 'passed' : normalizeStatus(obj.status));
          push(obj.file || obj.suiteFile || currentFile, {
            name: String(obj.name),
            status,
            durationMs: Math.max(0, Math.round(Number(obj.durationMs ?? obj.details?.duration_ms ?? 0))),
            ...(status === 'failed' && obj.error ? { error: String(obj.error).slice(0, 400) } : {}),
          });
          continue;
        }
      } catch {
        // fall through to TAP parsing
      }
    }
    const subtestFile = line.match(/^# Subtest:\s*(.+\.(?:mjs|cjs|js|ts))$/i);
    if (subtestFile) {
      currentFile = subtestFile[1].trim();
      continue;
    }
    const tap = line.match(/^(ok|not ok)\s+\d+\s+-\s+(.+?)(?:\s+#\s+(SKIP|TODO).*)?$/i);
    if (tap) {
      const status = tap[3] ? 'skipped' : (tap[1].toLowerCase() === 'ok' ? 'passed' : 'failed');
      push(currentFile, {
        name: tap[2].trim(),
        status,
        durationMs: 0,
      });
    }
  }
  return [...suitesByKey.values()].filter((s) => s.cases.length > 0);
}

export function autoDetectAndParse(text, { format = 'auto', repoRoot = process.cwd() } = {}) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return [];
  if (format === 'flutter') return parseFlutterMachineJson(trimmed, { repoRoot });
  if (format === 'vitest') return parseVitestJson(trimmed, { repoRoot });
  if (format === 'junit') return parseJunitXml(trimmed, { repoRoot });
  if (format === 'node') return parseNodeTestOutput(trimmed, { repoRoot });

  if (trimmed.startsWith('<')) return parseJunitXml(trimmed, { repoRoot });
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      if (Array.isArray(obj.testResults)) return parseVitestJson(obj, { repoRoot });
    } catch {
      // NDJSON with multiple lines starting with { and ending with }
    }
  }
  if (/"type"\s*:\s*"(?:suite|testStart|testDone)"/.test(trimmed)) {
    return parseFlutterMachineJson(trimmed, { repoRoot });
  }
  return parseNodeTestOutput(trimmed, { repoRoot });
}

const CASE_CALL_RE = /^(?:await\s+)?(?:\w+\.)?(test|it|testWidgets|group|describe)(?:\.\w+)*\(\s*(?:r?(['"`])((?:\\.|(?!\2).)*)\2)?/;

/**
 * Splits `@baynex-rule:` tags by scope. A tag in the comment directly above a test case or group
 * proves the rule with that case only; every other tag applies to the whole file. Tags above a
 * case whose name is not a plain string literal are returned as `unresolved` instead of being
 * widened to the whole file, which would claim evidence that does not exist.
 */
export function extractScopedRuleTags(sourceText) {
  const lines = String(sourceText || '').split(/\r?\n/);
  const fileLines = [];
  const scoped = [];
  const unresolved = new Set();
  let pending = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (/^(?:\/\/|\/\*|\*|#)/.test(line)) {
      pending.push(line);
      continue;
    }
    const ruleIds = pending.length > 0 ? extractInlineRuleTags(pending.join('\n')) : [];
    // Formatters move a long case name to the line after `test(`.
    const call = CASE_CALL_RE.exec(/\($/.test(line) ? `${line}${(lines[i + 1] || '').trim()}` : line);
    if (ruleIds.length > 0 && call) {
      if (call[3] && !(call[2] === '`' && call[3].includes('${'))) {
        scoped.push({ name: call[3].replace(/\\(.)/g, '$1'), group: /^(?:group|describe)$/.test(call[1]), ruleIds });
      } else {
        ruleIds.forEach((id) => unresolved.add(id));
      }
    } else {
      fileLines.push(...pending);
    }
    pending = [];
    fileLines.push(line);
  }
  fileLines.push(...pending);
  return { fileRuleIds: extractInlineRuleTags(fileLines.join('\n')), scoped, unresolved: [...unresolved] };
}

function scopedTagMatches(tag, caseName) {
  // Flutter and Vitest report `<group> <case>`; Node reports the bare case name.
  if (tag.group) return caseName.startsWith(`${tag.name} `) || caseName.includes(` ${tag.name} `);
  return caseName === tag.name || caseName.endsWith(` ${tag.name}`);
}

export async function attributeSuites({
  suites,
  manifest = null,
  repoRoot = process.cwd(),
  appSurface = 'default',
  testLayer = null,
  readSourceFile = true,
} = {}) {
  const enriched = [];
  for (const s of suites) {
    let sourceText = '';
    if (readSourceFile && s.suiteFile) {
      sourceText = await readFile(resolve(repoRoot, s.suiteFile), 'utf8').catch(() => '');
    }
    const caseInlineTags = [];
    const { fileRuleIds, scoped, unresolved } = extractScopedRuleTags(sourceText);
    const matchedTags = new Set();
    const enrichedCases = [];
    for (const c of s.cases || []) {
      for (const tag of extractInlineFeatureTags(c.name || '')) caseInlineTags.push(tag);
      const caseRuleIds = extractInlineRuleTags(c.name || '');
      for (const tag of scoped) {
        if (!scopedTagMatches(tag, String(c.name || ''))) continue;
        matchedTags.add(tag);
        caseRuleIds.push(...tag.ruleIds);
      }
      if (caseRuleIds.length > 0) {
        enrichedCases.push({
          ...c,
          ruleIds: [...new Set([...(Array.isArray(c.ruleIds) ? c.ruleIds : []), ...caseRuleIds])],
          evidenceRef: c.evidenceRef || `@baynex-rule:${caseRuleIds[0]}`,
        });
      } else {
        enrichedCases.push(c);
      }
    }
    const resolvedKeys = manifest
      ? resolveFeatureKeys(manifest, {
        filePath: s.suiteFile,
        sourceText,
        inlineFeatureKeys: caseInlineTags,
      })
      : [...new Set([...extractInlineFeatureTags(sourceText), ...caseInlineTags])];

    const cases = enrichedCases;
    const passedCount = cases.filter((c) => c.status === 'passed').length;
    const failedCount = cases.filter((c) => c.status === 'failed').length;
    const skippedCount = cases.filter((c) => c.status === 'skipped').length;
    const durationMs = cases.reduce((acc, c) => acc + Math.max(0, Number(c.durationMs || 0)), 0);
    const runnerKind = VALID_RUNNERS.has(s.runnerKind) ? s.runnerKind : 'other';
    const layer = testLayer && VALID_LAYERS.has(testLayer)
      ? testLayer
      : inferTestLayer(s.suiteFile, runnerKind);

    const unresolvedRuleTags = [...new Set([
      ...unresolved,
      ...scoped.filter((tag) => !matchedTags.has(tag)).flatMap((tag) => tag.ruleIds),
    ])];

    enriched.push({
      suiteKey: s.suiteKey || s.suiteFile,
      suiteFile: s.suiteFile,
      runnerKind,
      testLayer: layer,
      appSurface: appSurface || 'default',
      featureKeys: resolvedKeys,
      ...(fileRuleIds.length > 0 ? { ruleIds: fileRuleIds } : {}),
      ...(unresolvedRuleTags.length > 0 ? { unresolvedRuleTags } : {}),
      totalCount: cases.length,
      passedCount,
      failedCount,
      skippedCount,
      durationMs,
      cases,
    });
  }
  return enriched;
}

export function buildIngestShards({
  suites,
  projectId,
  commitSha,
  mode = 'delta',
  executedAt = new Date().toISOString(),
  maxShardBytes = 400_000,
  maxSuitesPerShard = 25,
} = {}) {
  const allSuiteKeys = suites.map((s) => s.suiteKey);
  const shards = [];
  let batch = [];
  let batchBytes = 0;

  const flush = (isLast) => {
    if (batch.length === 0) return;
    shards.push({
      projectId,
      commitSha,
      mode: mode === 'full_sync' && isLast ? 'full_sync' : 'delta',
      executedAt,
      suites: batch,
      ...(mode === 'full_sync' && isLast ? { allSuiteKeys } : {}),
    });
    batch = [];
    batchBytes = 0;
  };

  for (const s of suites) {
    const approxBytes = Buffer.byteLength(JSON.stringify(s), 'utf8');
    if (batch.length > 0 && (batch.length >= maxSuitesPerShard || batchBytes + approxBytes > maxShardBytes)) {
      flush(false);
    }
    batch.push(s);
    batchBytes += approxBytes;
  }
  flush(true);

  if (shards.length === 0 && mode === 'full_sync') {
    shards.push({ projectId, commitSha, mode: 'full_sync', executedAt, suites: [], allSuiteKeys: [] });
  }
  return shards;
}

export async function reportTestResults({
  inputPath,
  rawInput = null,
  format = 'auto',
  manifestPath = DEFAULT_MANIFEST_PATH,
  repoRoot = process.cwd(),
  projectId = null,
  commitSha = null,
  appSurface = 'default',
  testLayer = null,
  syncMode = 'delta',
  authMode = 'auto',
  apiOrigin = DEFAULT_API_ORIGIN,
  mcpUrl = '',
  envFile = '',
  dryRun = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  const inputText = rawInput !== null ? rawInput : await readFile(resolve(repoRoot, inputPath), 'utf8');
  let manifest = null;
  try {
    const loaded = await loadAndValidateManifest(manifestPath, repoRoot);
    if (loaded.validation.ok) manifest = loaded.manifest;
  } catch {
    manifest = null;
  }

  const parsedSuites = autoDetectAndParse(inputText, { format, repoRoot });
  const suites = await attributeSuites({
    suites: parsedSuites,
    manifest,
    repoRoot,
    appSurface,
    testLayer,
  });

  const resolvedProjectId = projectId || manifest?.projectId || env.BAYNEX_PROJECT_ID || '';
  if (!resolvedProjectId && !dryRun) {
    throw new Error('project_id_required: pass --project-id or set manifest.projectId');
  }
  const resolvedSha = commitSha || env.GITHUB_SHA || getGitHeadSha(repoRoot) || '0'.repeat(40);
  const shards = buildIngestShards({
    suites,
    projectId: resolvedProjectId || 'dry-run-project',
    commitSha: resolvedSha,
    mode: syncMode,
  });

  const summary = {
    suitesCount: suites.length,
    totalCases: suites.reduce((acc, s) => acc + s.totalCount, 0),
    passedCases: suites.reduce((acc, s) => acc + s.passedCount, 0),
    failedCases: suites.reduce((acc, s) => acc + s.failedCount, 0),
    skippedCases: suites.reduce((acc, s) => acc + s.skippedCount, 0),
    mappedSuites: suites.filter((s) => s.featureKeys.length > 0).length,
    unmappedSuites: suites.filter((s) => s.featureKeys.length === 0).length,
    shardCount: shards.length,
    unmappedFiles: suites.filter((s) => s.featureKeys.length === 0).map((s) => s.suiteFile),
    unresolvedRuleTags: suites.flatMap((s) => (s.unresolvedRuleTags || []).map((id) => `${s.suiteFile}:${id}`)),
  };

  if (dryRun) {
    return { ok: true, dryRun: true, summary, shards };
  }

  const auth = await resolveAuthContext({ mode: authMode, apiOrigin, mcpUrl, envFile, env, fetchImpl });
  const responses = [];
  for (let i = 0; i < shards.length; i += 1) {
    const shard = shards[i];
    if (auth.mode === 'oidc') {
      const resp = await postCiJson('/api/ci/v1/test-assurance/ingest', shard, auth, {
        idempotencyKey: `test-ingest-${resolvedProjectId}-${resolvedSha.slice(0, 12)}-${i}`,
        fetchImpl,
      });
      responses.push(resp);
    } else {
      const resp = await callWorkExecMcp('manage_feature_explainers', {
        action: 'ingest_test_assurance',
        ...shard,
      }, auth, { fetchImpl });
      responses.push(resp);
    }
  }
  const last = responses.at(-1) || {};
  Object.assign(summary, {
    ruleLinksWritten: responses.reduce((acc, r) => acc + Number(r?.ruleLinksWritten || 0), 0),
    // null when the server predates these fields: unknown must not look like zero.
    ruleLinksTotal: Number.isInteger(last.ruleLinksTotal) ? last.ruleLinksTotal : null,
    specRulesCount: Number.isInteger(last.specRulesCount) ? last.specRulesCount : null,
  });
  return { ok: true, transport: auth.mode, summary, responses };
}

/** Findings that must stay visible even though ingesting the results succeeded. */
export function assessTestSync(summary) {
  const findings = [];
  if (summary.totalCases === 0) {
    findings.push({ code: 'no_test_cases', message: 'テスト結果が0件です。テストが実行されていない可能性があります。' });
  }
  if (summary.failedCases > 0) {
    findings.push({ code: 'test_failures', message: `失敗したテストが${summary.failedCases}件あります。` });
  }
  if (summary.unmappedFiles?.length > 0) {
    findings.push({
      code: 'unmapped_suites',
      message: `どの機能にも属さないテストが${summary.unmappedFiles.length}ファイルあります。.baynex/spec-manifest.json の testGlobs へ登録してください: ${summary.unmappedFiles.slice(0, 10).join(', ')}`,
    });
  }
  if (summary.specRulesCount > 0 && (summary.ruleLinksTotal ?? summary.ruleLinksWritten) === 0) {
    findings.push({
      code: 'rule_links_missing',
      message: `仕様ルールが${summary.specRulesCount}件ありますが、テストとの紐付けが0件です。テストに @baynex-rule: を付けてください。`,
    });
  }
  if (summary.unresolvedRuleTags?.length > 0) {
    findings.push({
      code: 'rule_tags_unresolved',
      message: `実行結果のテスト名と一致しない @baynex-rule: があります: ${summary.unresolvedRuleTags.slice(0, 10).join(', ')}`,
    });
  }
  return findings;
}

export async function writeGithubReport(summary, { env = process.env, log = console.log } = {}) {
  const findings = assessTestSync(summary);
  for (const f of findings) log(`::warning title=${f.code}::${f.message}`);
  const shown = (value) => (value === null || value === undefined ? '不明' : value);
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, [
      `total=${summary.totalCases}`,
      `passed=${summary.passedCases}`,
      `failed=${summary.failedCases}`,
      `skipped=${summary.skippedCases}`,
      `rule-links-written=${summary.ruleLinksWritten ?? 0}`,
      `rule-links-total=${summary.ruleLinksTotal ?? ''}`,
      `spec-rules-count=${summary.specRulesCount ?? ''}`,
      `findings=${findings.map((f) => f.code).join(',')}`,
      '',
    ].join('\n'));
  }
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, [
      '### テスト結果の同期',
      '',
      '| 合格 | 失敗 | スキップ | 仕様ルール | 今回の紐付け | 紐付けの合計 |',
      '| ---: | ---: | ---: | ---: | ---: | ---: |',
      `| ${summary.passedCases} | ${summary.failedCases} | ${summary.skippedCases} | ${shown(summary.specRulesCount)} | ${summary.ruleLinksWritten ?? 0} | ${shown(summary.ruleLinksTotal)} |`,
      '',
      ...findings.map((f) => `- ${f.message}`),
      '',
    ].join('\n'));
  }
  return findings;
}

function parseCli(argv) {
  const opts = {};
  const flags = new Set(['dry-run', 'json', 'github-report']);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) throw new Error(`unexpected_arg:${tok}`);
    const eq = tok.indexOf('=');
    if (eq !== -1) opts[tok.slice(2, eq)] = tok.slice(eq + 1);
    else {
      const k = tok.slice(2);
      if (flags.has(k)) opts[k] = true;
      else if (argv[i + 1] !== undefined) opts[k] = argv[++i];
      else throw new Error(`missing_value:--${k}`);
    }
  }
  return opts;
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) {
    console.log([
      'Usage:',
      '  report-test-results --input <report-file> [--format auto|flutter|vitest|junit|node] [--manifest .baynex/spec-manifest.json] [--project-id <id>] [--commit-sha <sha>] [--surface <surface>] [--layer unit|widget|integration|api|e2e] [--sync-mode delta|full_sync] [--mode auto|oidc|mcp] [--api-origin <url>] [--mcp-url <url>] [--github-report] [--dry-run] [--json]',
    ].join('\n'));
    return;
  }
  const opts = parseCli(argv);
  if (!opts.input) throw new Error('missing_required:--input');
  const result = await reportTestResults({
    inputPath: opts.input,
    format: opts.format || 'auto',
    manifestPath: opts.manifest || DEFAULT_MANIFEST_PATH,
    repoRoot: opts.target || process.cwd(),
    projectId: opts['project-id'] || null,
    commitSha: opts['commit-sha'] || null,
    appSurface: opts.surface || 'default',
    testLayer: opts.layer || null,
    syncMode: opts['sync-mode'] || 'delta',
    authMode: opts.mode || 'auto',
    apiOrigin: opts['api-origin'] || DEFAULT_API_ORIGIN,
    mcpUrl: opts['mcp-url'] || '',
    envFile: opts['env-file'] || '',
    dryRun: Boolean(opts['dry-run']),
  });
  console.log(JSON.stringify(result, null, 2));
  if (opts['github-report']) await writeGithubReport(result.summary);
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 2;
  });
}
