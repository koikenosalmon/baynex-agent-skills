#!/usr/bin/env node
// Extracts human-readable spec rules from annotations written next to the implementation and
// emits the `specIndexItems` payload that `feature-manifest sync --spec-index` sends to Baynex.
//
// Annotation (one line, any comment style; the category is mandatory):
//   @baynex-spec <featureKey> <functional|non_functional> <ruleId>: <rule text>
// A test proves the rule with `@baynex-rule:<ruleId>` directly above the test case.
//
// Deterministic: no network, no LLM. Any malformed annotation fails the run, so a rule can never
// be dropped silently or stored as unclassified.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DEFAULT_MANIFEST_PATH, isCliEntrypoint } from './feature-sync-client.mjs';
import { loadAndValidateManifest } from './feature-manifest.mjs';

export const DEFAULT_SPEC_INDEX_PATH = '.harness-stash/spec-index.json';
export const MAX_RULES_PER_FEATURE = 40;
export const MAX_RULE_TEXT = 240;

const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|dart|go|py|rb|kt|swift|java|rs|sql|ya?ml|jsonc|toml|sh|html|css)$/;
const NON_SOURCE_RE = /(?:^|\/)(?:tests?|__tests__|integration_test|e2e|node_modules|dist|build|\.harness-stash)\/|[._]test\.[a-z]+$|\.(?:spec|g|gen)\.[a-z]+$|^\.baynex\/harness\/|(?:^|\/)extract-spec-rules\.mjs$/;
// Only a comment that starts with the marker is an annotation; prose may mention it freely.
const MARKER_RE = /^\s*(?:\/\/+|\/?\*+|#+|--|<!--)\s*@baynex-spec\b/;
const ANNOTATION_RE = /@baynex-spec\s+([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\s+(functional|non_functional)\s+([A-Za-z0-9][A-Za-z0-9._-]{0,127})\s*[:：]\s*(.+?)\s*(?:\*\/|-->)?\s*$/;

export function isSpecSourceFile(path) {
  return SOURCE_EXT_RE.test(path) && !NON_SOURCE_RE.test(path);
}

export function parseSpecAnnotations(text, filePath) {
  const rules = [];
  const errors = [];
  if (!String(text).includes('@baynex-spec')) return { rules, errors };
  String(text).split(/\r?\n/).forEach((line, index) => {
    if (!MARKER_RE.test(line)) return;
    const at = `${filePath}:${index + 1}`;
    const match = ANNOTATION_RE.exec(line);
    if (!match) {
      errors.push(`malformed_annotation:${at}`);
      return;
    }
    const [, featureKey, requirementCategory, ruleId, ruleText] = match;
    if (ruleText.length > MAX_RULE_TEXT) {
      errors.push(`rule_text_too_long:${at}`);
      return;
    }
    rules.push({ featureKey, requirementCategory, ruleId, text: ruleText, file: filePath, at });
  });
  return { rules, errors };
}

export function buildSpecIndex({ manifest, rules }) {
  const errors = [];
  const features = new Map((manifest?.features || []).map((f) => [f.featureKey, f]));
  const seen = new Map();
  const byFeature = new Map();
  for (const rule of rules) {
    if (!features.has(rule.featureKey)) {
      errors.push(`unknown_feature:${rule.featureKey}:${rule.at}`);
      continue;
    }
    if (seen.has(rule.ruleId)) {
      errors.push(`duplicate_rule_id:${rule.ruleId}:${seen.get(rule.ruleId)}:${rule.at}`);
      continue;
    }
    seen.set(rule.ruleId, rule.at);
    if (!byFeature.has(rule.featureKey)) byFeature.set(rule.featureKey, []);
    byFeature.get(rule.featureKey).push(rule);
  }

  const items = [];
  for (const [featureKey, feature] of features) {
    const list = byFeature.get(featureKey);
    if (!list) continue;
    if (list.length > MAX_RULES_PER_FEATURE) errors.push(`too_many_rules:${featureKey}:${list.length}`);
    // Functional first, then by ID: file moves and line shifts must not reorder or change the payload.
    list.sort((a, b) => a.requirementCategory.localeCompare(b.requirementCategory) || a.ruleId.localeCompare(b.ruleId));
    const ruleItems = list.map((r, i) => ({
      ruleId: r.ruleId,
      kind: 'rule',
      requirementCategory: r.requirementCategory,
      text: r.text,
      irRef: `code:${r.file}#${r.ruleId}`,
      sortOrder: 100 + i * 10,
    }));
    items.push({
      featureKey,
      docId: `code-spec-${featureKey}`,
      generationStatus: 'ir_only',
      oneLiner: feature.summary || feature.description || feature.title || '',
      irFingerprint: createHash('sha256').update(JSON.stringify(ruleItems)).digest('hex'),
      rules: ruleItems.map((r) => r.text),
      boundaries: [],
      ruleItems,
    });
  }
  const all = items.flatMap((i) => i.ruleItems);
  return {
    errors,
    items,
    stats: {
      features: features.size,
      featuresWithRules: items.length,
      featuresWithoutRules: [...features.keys()].filter((k) => !byFeature.has(k)),
      rules: all.length,
      functional: all.filter((r) => r.requirementCategory === 'functional').length,
      nonFunctional: all.filter((r) => r.requirementCategory === 'non_functional').length,
    },
  };
}

export function listTrackedFiles(repoRoot) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
}

export async function extractSpecIndex({
  repoRoot = process.cwd(),
  manifestPath = DEFAULT_MANIFEST_PATH,
  files = null,
} = {}) {
  const { manifest, validation } = await loadAndValidateManifest(manifestPath, repoRoot);
  if (!validation.ok) throw new Error(`invalid_feature_manifest:${validation.errors.join(',')}`);
  const rules = [];
  const errors = [];
  for (const file of (files || listTrackedFiles(repoRoot)).filter(isSpecSourceFile).sort()) {
    const text = await readFile(resolve(repoRoot, file), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return ''; // Deleted in the working tree but still tracked.
      throw error;
    });
    const parsed = parseSpecAnnotations(text, file);
    rules.push(...parsed.rules);
    errors.push(...parsed.errors);
  }
  const built = buildSpecIndex({ manifest, rules });
  errors.push(...built.errors);
  if (errors.length > 0) throw new Error(`invalid_spec_annotations:${errors.join(',')}`);
  return { schemaVersion: 1, projectId: manifest.projectId || '', stats: built.stats, specIndexItems: built.items };
}

async function main(argv) {
  const opts = { manifest: DEFAULT_MANIFEST_PATH, out: DEFAULT_SPEC_INDEX_PATH, target: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    if (key === 'help') {
      console.log('Usage: extract-spec-rules [--manifest .baynex/spec-manifest.json] [--out .harness-stash/spec-index.json] [--target .]');
      return;
    }
    if (!(key in opts) || argv[i + 1] === undefined) throw new Error(`invalid_arg:${argv[i]}`);
    opts[key] = argv[++i];
  }
  const index = await extractSpecIndex({ repoRoot: opts.target, manifestPath: opts.manifest });
  const outPath = resolve(opts.target, opts.out);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(index, null, 2)}\n`);
  console.log(JSON.stringify({ ok: true, out: opts.out, ...index.stats }));
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 1;
  });
}
