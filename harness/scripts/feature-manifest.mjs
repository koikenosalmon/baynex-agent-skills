#!/usr/bin/env node
// Component 1: Feature Manifest v2 Validator, Scaffolder & Sync CLI
// Supports `.baynex/spec-manifest.json` Schema v2 validation, deterministic
// featureKey resolution (90% directory globs + 10% inline tags), and sync via
// GitHub Actions OIDC (`POST /api/ci/v1/feature-manifest`) or Work-Exec MCP.

import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  callWorkExecMcp,
  extractInlineFeatureTags,
  getGitHeadSha,
  isCliEntrypoint,
  matchAnyGlob,
  normalizePosixPath,
  postCiJson,
  resolveAuthContext,
  sha256Hex,
} from './feature-sync-client.mjs';

export const FEATURE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const USE_CASE_CODE_PREFIX_RE = /^(?:[A-Za-z]{0,4}\d{1,3}[A-Za-z]?)\s*[｜|:：\-_]/u;
const USE_CASE_PAREN_SUFFIX_RE = /\s*[（(][^）)]*[）)]\s*$/u;
const USER_STORY_PARTICLE_RE = /(?:は|が|を|から|へ|に|で|と)/u;
const USER_STORY_ACTION_RE = /(?:できる|見られる|戻れる|比べられる|入れられる|見つけられる|保存できる|送れる|受け取|選べる|作れる|開ける|試せる|始められる|続けられる|確認|比較|振り返|依頼|相談|管理|設定|保存|完了|防ぐ|守る|残す|保つ|把握|判断|片付け|決める|始める|終える|進む|確かめる|伝える|見つける|止める|入れる|出す|出せる|見せる|使う|切替|切り替|拡大|登録|更新|削除|解約|払う|支払|申し込|申請|承認|差し戻|返信|検索|絞り込|並べる|見る|開く|閉じる|撮る|読む|書く|学ぶ|直す|変える|選ぶ|作る|送る|届く|受ける|渡す|得る|知る|動く|走る|戻す|進める|合わせる|つながる|つなげる|反映する|照合する|検知する|見返す)/u;
const COARSE_NOUN_SUFFIX_RE = /(?:画面|一覧|カタログ|ワークスペース|ダッシュボード|ホーム|管理|設定画面|メニュー|機能|タブ|詳細|結果|ページ|基盤|運用|監視|制御)$/u;

function normalizeUseCaseComparison(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .replace(USE_CASE_CODE_PREFIX_RE, '')
    .replace(USE_CASE_PAREN_SUFFIX_RE, '')
    .replace(/[\s・／/&＆:：()[\]_-]+/gu, '')
    .toLowerCase();
}

/** True when a use-case title reads as a concrete user action rather than a bare feature name. */
export function isUserStoryTitle(title) {
  const clean = String(title || '').trim();
  if (clean.length < 5) return false;
  if (USE_CASE_CODE_PREFIX_RE.test(clean)) return false;
  if (COARSE_NOUN_SUFFIX_RE.test(clean)) return false;
  return USER_STORY_PARTICLE_RE.test(clean) && USER_STORY_ACTION_RE.test(clean);
}

/** Returns a short failure reason code when a use-case title is a coarse feature name, or null if valid. */
export function useCaseTitleIssue(title, { featureTitles = [], majorTitles = [] } = {}) {
  const clean = String(title || '').trim();
  if (!clean) return 'empty';
  if (clean.length < 5) return 'too_short';
  if (USE_CASE_CODE_PREFIX_RE.test(clean)) return 'feature_code_prefix';
  const norm = normalizeUseCaseComparison(clean);
  if (!norm) return 'empty';
  for (const label of [...featureTitles, ...majorTitles]) {
    const labelNorm = normalizeUseCaseComparison(label);
    if (labelNorm && norm === labelNorm) return 'matches_feature_title';
  }
  if (!isUserStoryTitle(clean)) return 'missing_user_action';
  return null;
}

export const ARCHETYPES = Object.freeze(['interactive_ui', 'static_ui', 'backend_api', 'platform_infra']);
export const LIFECYCLES = Object.freeze(['active', 'gated', 'planned', 'deprecated']);
export const UI_STATE_KINDS = Object.freeze(['normal', 'empty', 'error', 'loading', 'permission', 'offline', 'edge_case']);
export const SURFACE_KINDS = Object.freeze(['mobile', 'web', 'desktop', 'api', 'worker', 'cli', 'pipeline', 'other']);

export function normalizeStateKind(raw) {
  const val = String(raw || 'normal').trim().toLowerCase().replaceAll('-', '_');
  if (val === 'permission_denied') return 'permission';
  return UI_STATE_KINDS.includes(val) ? val : 'normal';
}

/** `card_error`, `loading-skeleton`, `edge-case`, and `default` style state ids mapped to the manifest's state kinds. */
export function storyStateKind(stateId) {
  const id = String(stateId || '').toLowerCase();
  const normalized = id.replaceAll('-', '_');
  if (UI_STATE_KINDS.includes(normalized)) return normalized;
  if (normalized === 'permission_denied' || normalized.split(/[_.:]/).includes('permission') && normalized.split(/[_.:]/).includes('denied')) return 'permission';
  if (normalized.includes('edge_case')) return 'edge_case';
  return UI_STATE_KINDS.find(kind => kind !== 'normal' && normalized.split(/[_.:]/).includes(kind)) ?? 'normal';
}

export function validateFeatureManifest(manifest) {
  const errors = [];
  const warnings = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, schemaVersion: null, errors: ['manifest_must_be_object'], warnings };
  }

  const schemaVersion = Number(manifest.schemaVersion ?? 1);
  if (![1, 2].includes(schemaVersion)) {
    errors.push(`unsupported_schema_version:${manifest.schemaVersion}`);
  }

  if (manifest.projectId && !FEATURE_KEY_RE.test(String(manifest.projectId))) {
    errors.push(`invalid_project_id:${manifest.projectId}`);
  }

  // Validate surfaces
  const surfaceIds = new Set();
  if (manifest.surfaces !== undefined) {
    if (!Array.isArray(manifest.surfaces)) {
      errors.push('surfaces_must_be_array');
    } else {
      for (let i = 0; i < manifest.surfaces.length; i += 1) {
        const s = manifest.surfaces[i];
        const sid = typeof s === 'string' ? s : s?.id;
        if (!sid || !FEATURE_KEY_RE.test(String(sid))) {
          errors.push(`surfaces[${i}].id_invalid`);
          continue;
        }
        if (surfaceIds.has(sid)) {
          errors.push(`surfaces[${i}].duplicate_id:${sid}`);
        }
        surfaceIds.add(sid);
        if (typeof s === 'object' && s.kind && !SURFACE_KINDS.includes(String(s.kind))) {
          warnings.push(`surfaces[${i}].unknown_kind:${s.kind}`);
        }
        if (typeof s === 'object' && s.retired !== undefined && !(s.retired?.testKind && s.retired?.reason && /^\d{4}-\d{2}-\d{2}$/.test(s.retired?.since || ''))) {
          errors.push(`surfaces[${i}].retired_needs_since_reason_testKind`);
        }
      }
    }
  }

  // Validate majorFeatures
  const majorKeys = new Set();
  const majors = Array.isArray(manifest.majorFeatures) ? manifest.majorFeatures : [];
  if (schemaVersion === 2 && !Array.isArray(manifest.majorFeatures)) {
    errors.push('majorFeatures_required_in_v2');
  }
  for (let i = 0; i < majors.length; i += 1) {
    const m = majors[i];
    if (!m || typeof m !== 'object') {
      errors.push(`majorFeatures[${i}].must_be_object`);
      continue;
    }
    const mk = m.majorKey || m.key;
    if (!mk || !FEATURE_KEY_RE.test(String(mk))) {
      errors.push(`majorFeatures[${i}].majorKey_invalid`);
      continue;
    }
    if (majorKeys.has(mk)) {
      errors.push(`majorFeatures[${i}].duplicate_majorKey:${mk}`);
    }
    majorKeys.add(mk);
    if (!m.title || typeof m.title !== 'string' || !m.title.trim()) {
      errors.push(`majorFeatures[${i}].title_required`);
    }
  }

  // Validate features
  const featureKeys = new Set();
  const features = Array.isArray(manifest.features) ? manifest.features : [];
  if (features.length === 0) {
    errors.push('features_must_be_non_empty_array');
  }
  for (let i = 0; i < features.length; i += 1) {
    const f = features[i];
    if (!f || typeof f !== 'object') {
      errors.push(`features[${i}].must_be_object`);
      continue;
    }
    const fk = f.featureKey || f.key;
    if (!fk || !FEATURE_KEY_RE.test(String(fk))) {
      errors.push(`features[${i}].featureKey_invalid`);
      continue;
    }
    if (featureKeys.has(fk)) {
      errors.push(`features[${i}].duplicate_featureKey:${fk}`);
    }
    featureKeys.add(fk);
    if (!f.title || typeof f.title !== 'string' || !f.title.trim()) {
      errors.push(`features[${i}].title_required`);
    }
    if (schemaVersion === 2) {
      if (!f.majorKey || !majorKeys.has(f.majorKey)) {
        errors.push(`features[${i}].unknown_majorKey:${f.majorKey || 'missing'}`);
      }
    }
    if (f.archetype && !ARCHETYPES.includes(String(f.archetype))) {
      errors.push(`features[${i}].invalid_archetype:${f.archetype}`);
    }
    if (f.lifecycle && !LIFECYCLES.includes(String(f.lifecycle))) {
      errors.push(`features[${i}].invalid_lifecycle:${f.lifecycle}`);
    }
    if (Array.isArray(f.surfaces) && surfaceIds.size > 0) {
      for (const s of f.surfaces) {
        if (!surfaceIds.has(s)) {
          warnings.push(`features[${i}].undeclared_surface:${s}`);
        }
      }
    }
    if (Array.isArray(f.expectedUiStates)) {
      for (const st of f.expectedUiStates) {
        const normalized = normalizeStateKind(st);
        if (!UI_STATE_KINDS.includes(normalized)) {
          errors.push(`features[${i}].invalid_ui_state:${st}`);
        }
      }
    }
    const match = f.match && typeof f.match === 'object' ? f.match : null;
    if (schemaVersion === 2 && !match) {
      warnings.push(`features[${i}].missing_match_rules:${fk}`);
    }
  }

  return {
    ok: errors.length === 0,
    schemaVersion,
    surfaceCount: surfaceIds.size,
    majorCount: majorKeys.size,
    featureCount: featureKeys.size,
    manifestDigest: sha256Hex(JSON.stringify(manifest)),
    errors,
    warnings,
  };
}

/**
 * Deterministically resolves one or more canonical `featureKey`s for a file, screen, or test.
 * Priority:
 *  1. Explicit inline tags (`@baynex-feature:<key>`) or passed tags
 *  2. Exact `legacyAliases.screenKeys` / `legacyAliases.testIds` / `legacyAliases.specIds`
 *  3. `match.screenKeys` / `match.testGlobs` / `match.tests` / `match.sourceGlobs`
 */
export function resolveFeatureKeys(manifest, {
  filePath = '',
  screenKey = '',
  testId = '',
  specId = '',
  inlineFeatureKeys = [],
  sourceText = '',
} = {}) {
  const features = Array.isArray(manifest?.features) ? manifest.features : [];
  const validKeys = new Set(features.map((f) => f.featureKey || f.key).filter(Boolean));

  const explicit = [
    ...(Array.isArray(inlineFeatureKeys) ? inlineFeatureKeys : []),
    ...extractInlineFeatureTags(sourceText),
  ].filter((k) => validKeys.has(k));
  if (explicit.length > 0) {
    return [...new Set(explicit)];
  }

  const normFile = normalizePosixPath(filePath);
  const normScreen = String(screenKey || '').trim();
  const normTestId = String(testId || '').trim();
  const normSpecId = String(specId || '').trim();
  const matched = [];

  for (const f of features) {
    const fk = f.featureKey || f.key;
    if (!fk) continue;
    const aliases = f.legacyAliases && typeof f.legacyAliases === 'object' ? f.legacyAliases : {};
    const m = f.match && typeof f.match === 'object' ? f.match : {};

    if (normScreen) {
      if (Array.isArray(aliases.screenKeys) && aliases.screenKeys.includes(normScreen)) {
        matched.push(fk);
        continue;
      }
      if (matchAnyGlob(m.screenKeys || [], normScreen)) {
        matched.push(fk);
        continue;
      }
    }
    if (normTestId && Array.isArray(aliases.testIds) && aliases.testIds.includes(normTestId)) {
      matched.push(fk);
      continue;
    }
    if (normSpecId && Array.isArray(aliases.specIds) && aliases.specIds.includes(normSpecId)) {
      matched.push(fk);
      continue;
    }
    if (normFile) {
      const testGlobs = [
        ...(Array.isArray(m.testGlobs) ? m.testGlobs : []),
        ...(Array.isArray(m.tests) ? m.tests : []),
      ];
      const sourceGlobs = [
        ...(Array.isArray(m.sourceGlobs) ? m.sourceGlobs : []),
        ...(Array.isArray(m.sources) ? m.sources : []),
      ];
      if (matchAnyGlob(testGlobs, normFile) || matchAnyGlob(sourceGlobs, normFile)) {
        matched.push(fk);
        continue;
      }
    }
  }

  return [...new Set(matched)];
}

export function scaffoldFeatureManifest({
  projectId = 'project-id',
  repositoryId = '',
  surfaces = ['app', 'api'],
} = {}) {
  const surfaceObjs = surfaces.map((s) => {
    const id = String(s).trim();
    const kind = id.includes('api') || id.includes('server') ? 'api'
      : id.includes('web') ? 'web'
        : id.includes('worker') ? 'worker'
          : 'mobile';
    return { id, label: id, kind };
  });
  return {
    schemaVersion: 2,
    projectId,
    ...(repositoryId ? { repositoryId } : {}),
    surfaces: surfaceObjs,
    majorFeatures: [
      {
        majorKey: 'core',
        title: 'コア機能',
        sortOrder: 100,
        explainer: { mode: 'auto_major', targetDurationSec: 150 },
      },
      {
        majorKey: 'platform-security',
        title: 'プラットフォーム・監視・セキュリティ',
        sortOrder: 900,
        explainer: { mode: 'auto_major', targetDurationSec: 120 },
      },
    ],
    features: [
      {
        featureKey: 'core.main-flow',
        majorKey: 'core',
        title: 'メイン画面・主要ワークフロー',
        archetype: 'interactive_ui',
        lifecycle: 'active',
        surfaces: [surfaceObjs[0]?.id || 'app'],
        expectedUiStates: ['normal', 'loading', 'empty', 'error'],
        match: {
          screenKeys: ['home-*', 'main-*'],
          sourceGlobs: ['src/features/**', 'lib/features/**'],
          testGlobs: ['test/features/**', 'tests/**'],
        },
      },
      {
        featureKey: 'platform-security.error-monitoring',
        majorKey: 'platform-security',
        title: 'エラー監視・認可境界',
        archetype: 'platform_infra',
        lifecycle: 'active',
        surfaces: surfaceObjs.map((s) => s.id),
        match: {
          sourceGlobs: ['src/monitoring/**', 'lib/core/monitoring/**'],
          testGlobs: ['test/*monitoring*', 'test/*auth*'],
        },
      },
    ],
  };
}

export async function initFeatureManifest({
  target = process.cwd(),
  manifestPath = DEFAULT_MANIFEST_PATH,
  projectId = 'project-id',
  repositoryId = '',
  surfaces = ['app', 'api'],
  force = false,
} = {}) {
  const absPath = resolve(target, manifestPath);
  const existing = await stat(absPath).catch(() => null);
  if (existing && !force) {
    return { ok: true, status: 'preserved_existing', path: absPath };
  }
  const manifest = scaffoldFeatureManifest({ projectId, repositoryId, surfaces });
  await mkdir(dirname(absPath), { recursive: true });
  await writeFile(absPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { ok: true, status: existing ? 'replaced' : 'created', path: absPath, manifest };
}

export async function loadAndValidateManifest(manifestPath, cwd = process.cwd()) {
  const absPath = resolve(cwd, manifestPath);
  const raw = await readFile(absPath, 'utf8');
  const manifest = JSON.parse(raw);
  const validation = validateFeatureManifest(manifest);
  return { absPath, manifest, validation };
}

/** Loads the output of extract-spec-rules (or a repository's own generator) and refuses unclassified rules. */
export async function loadSpecIndexItems(absPath, manifest) {
  const text = await readFile(absPath, 'utf8');
  const parsed = JSON.parse(text);
  const items = Array.isArray(parsed) ? parsed : parsed?.specIndexItems;
  if (!Array.isArray(items) || items.length === 0) throw new Error('spec_index_empty');
  const known = new Set((manifest.features || []).map((f) => f.featureKey));
  let rulesCount = 0;
  for (const item of items) {
    if (!known.has(item?.featureKey)) throw new Error(`spec_index_unknown_feature:${item?.featureKey}`);
    const ruleItems = Array.isArray(item.ruleItems) ? item.ruleItems : [];
    if (ruleItems.length === 0) throw new Error(`spec_index_rules_empty:${item.featureKey}`);
    for (const rule of ruleItems) {
      if (!['functional', 'non_functional'].includes(rule?.requirementCategory)) {
        throw new Error(`spec_index_unclassified_rule:${item.featureKey}:${rule?.ruleId || ''}`);
      }
    }
    rulesCount += ruleItems.length;
  }
  return { items, rulesCount, digest: sha256Hex(text) };
}

/** A file that holds tests, in any language the harness reads. */
export const TEST_FILE_RE = /(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?)|_test\.(?:dart|py|go)|(?:^|\/)test_[^/]*\.py)$/;

/** Every tracked test file, or an empty list when this is not a Git checkout. */
export function listTestFiles(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter((file) => TEST_FILE_RE.test(file));
  } catch {
    return [];
  }
}

export async function syncFeatureManifestToBaynex({
  manifestPath = DEFAULT_MANIFEST_PATH,
  cwd = process.cwd(),
  projectId = null,
  commitSha = null,
  specIndexPath = '',
  mode = 'auto',
  apiOrigin = DEFAULT_API_ORIGIN,
  mcpUrl = '',
  envFile = '',
  dryRun = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  const { absPath, manifest, validation } = await loadAndValidateManifest(manifestPath, cwd);
  if (!validation.ok) {
    throw new Error(`invalid_feature_manifest:${validation.errors.join(',')}`);
  }
  const resolvedProjectId = projectId || manifest.projectId || env.BAYNEX_PROJECT_ID || '';
  if (!resolvedProjectId) {
    throw new Error('project_id_required: pass --project-id or set manifest.projectId');
  }
  const resolvedSha = commitSha || env.GITHUB_SHA || getGitHeadSha(cwd) || '0'.repeat(40);
  const payload = {
    projectId: resolvedProjectId,
    commitSha: resolvedSha,
    manifest: { ...manifest, projectId: resolvedProjectId },
  };
  const testFiles = listTestFiles(cwd);
  // Without the list the server keeps the results of deleted test files, so an unreadable repository sends nothing.
  if (testFiles.length > 0) payload.testFiles = testFiles;
  let specIndex = null;
  if (specIndexPath) {
    specIndex = await loadSpecIndexItems(resolve(cwd, specIndexPath), manifest);
    payload.specIndexItems = specIndex.items;
  }
  try {
    const { extractProjectScreenTransitions } = await import('./screen-transitions.mjs');
    const tr = await extractProjectScreenTransitions({ cwd, manifestPath });
    if (tr?.ok && !tr.skipped && Array.isArray(tr.transitions)) {
      payload.screenTransitions = tr.transitions;
    }
  } catch {
    // Repositories without Dart/storybook-screens skip screen transition sync cleanly.
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      manifestPath: absPath,
      validation,
      payloadSummary: {
        projectId: resolvedProjectId,
        commitSha: resolvedSha,
        majorCount: validation.majorCount,
        featureCount: validation.featureCount,
        surfaceCount: validation.surfaceCount,
        ...(specIndex ? { specIndexCount: specIndex.items.length, specRulesCount: specIndex.rulesCount } : {}),
      },
    };
  }

  const auth = await resolveAuthContext({ mode, apiOrigin, mcpUrl, envFile, env, fetchImpl });
  if (auth.mode === 'oidc') {
    const response = await postCiJson('/api/ci/v1/feature-manifest', payload, auth, {
      idempotencyKey: `manifest-${resolvedProjectId}-${resolvedSha.slice(0, 12)}-${validation.manifestDigest.slice(0, 12)}${specIndex ? `-${specIndex.digest.slice(0, 12)}` : ''}`,
      fetchImpl,
    });
    return { ok: true, transport: 'oidc', validation, response };
  }
  const response = await callWorkExecMcp('manage_feature_explainers', {
    action: 'sync_feature_manifest',
    ...payload,
  }, auth, { fetchImpl });
  return { ok: true, transport: 'mcp', validation, response };
}

function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const flags = new Set(['force', 'dry-run', 'json']);
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (!tok.startsWith('--')) throw new Error(`unexpected_arg:${tok}`);
    const eq = tok.indexOf('=');
    if (eq !== -1) {
      opts[tok.slice(2, eq)] = tok.slice(eq + 1);
    } else {
      const k = tok.slice(2);
      if (flags.has(k)) opts[k] = true;
      else if (rest[i + 1] !== undefined) opts[k] = rest[++i];
      else throw new Error(`missing_value:--${k}`);
    }
  }
  return { command, opts };
}

async function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log([
      'Usage:',
      '  feature-manifest validate [--manifest .baynex/spec-manifest.json] [--json]',
      '  feature-manifest init [--target .] [--project-id <id>] [--repository-id <id>] [--surfaces app,api] [--force]',
      '  feature-manifest sync [--manifest .baynex/spec-manifest.json] [--project-id <id>] [--commit-sha <sha>] [--spec-index .harness-stash/spec-index.json] [--mode auto|oidc|mcp] [--api-origin <url>] [--mcp-url <url>] [--dry-run] [--json]',
    ].join('\n'));
    return;
  }
  const { command, opts } = parseCli(argv);
  const cwd = opts.target || process.cwd();
  const manifestPath = opts.manifest || DEFAULT_MANIFEST_PATH;

  if (command === 'validate') {
    const { absPath, validation } = await loadAndValidateManifest(manifestPath, cwd);
    console.log(JSON.stringify({ ...validation, path: absPath }, null, 2));
    if (!validation.ok) process.exitCode = 1;
    return;
  }
  if (command === 'init') {
    const surfaces = opts.surfaces ? String(opts.surfaces).split(',').map((s) => s.trim()).filter(Boolean) : ['app', 'api'];
    const result = await initFeatureManifest({
      target: cwd,
      manifestPath,
      projectId: opts['project-id'] || 'project-id',
      repositoryId: opts['repository-id'] || '',
      surfaces,
      force: Boolean(opts.force),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'sync') {
    const result = await syncFeatureManifestToBaynex({
      manifestPath,
      cwd,
      projectId: opts['project-id'] || null,
      commitSha: opts['commit-sha'] || null,
      specIndexPath: opts['spec-index'] || '',
      mode: opts.mode || 'auto',
      apiOrigin: opts['api-origin'] || DEFAULT_API_ORIGIN,
      mcpUrl: opts['mcp-url'] || '',
      envFile: opts['env-file'] || '',
      dryRun: Boolean(opts['dry-run']),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error(`unknown_command:${command}`);
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 2;
  });
}
