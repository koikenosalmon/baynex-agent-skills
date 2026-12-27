#!/usr/bin/env node
// Refuses a change that would leave a hole in the feature map: a test, screen or UI file that belongs to no feature, a feature
// with nothing behind it, or a button that asks the owner to fill the hole. The owner must never be the one who finds it.
//
// Deterministic: reads the repository only (no network, no AI). The whole map is checked every time. With `--base`, a hole the
// base already has is reported but does not stop a change that did not make it: two changes that were fine alone can leave one
// together, and it must not stop everyone else. The release pull request compares with the released branch, so no hole gets
// past it. What only production knows (videos, synchronized rows) is watched by the
// independent auditor of Baynex (`feature_map`).
//
//   feature-map-gate.mjs [check] [--base <sha>] [--manifest <path>] [--json] [--summary <file>]

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSpecIndex, isSpecSourceFile, parseSpecAnnotations } from './extract-spec-rules.mjs';
import { TEST_FILE_RE, UI_STATE_KINDS, normalizeStateKind, storyStateKind, validateFeatureManifest } from './feature-manifest.mjs';
import { DEFAULT_MANIFEST_PATH, isCliEntrypoint, matchAnyGlob, matchGlob } from './feature-sync-client.mjs';
import { readRepository } from './storybook-gate.mjs';

export const SCREENS_PATH = '.baynex/storybook-screens.json';
/** The server refuses longer lists, and used to cut them off without a word. */
export const MAX_MATCH_RULES = 200;
/** What a feature is for, in words. The purpose review of Baynex (`src/shared/feature-purpose-review.js`) uses the same limits. */
export const PURPOSE_LENGTH = Object.freeze({ min: 20, max: 240 });
const RESERVED_KEYS = new Set(['_unmapped', 'unmapped', 'unmapped-legacy-tests', 'feat-1li31oa']);
const E2E_FILE = /(?:^|\/)(?:e2e|integration_test|playwright)(?:\/|[-_.])|[-_.](?:e2e|playwright)[-_.]/i;
const CODE_FILE = /\.(?:[cm]?[jt]sx?|dart|html|vue|svelte|kt|swift)$/;
const GENERATED_FILE = /\.(?:g|gen|freezed)\.[a-z]+$/;
const INTERACTIVE = new Set(['interactive_ui', 'static_ui']);
/** A case that runs. `test.skip`, `test.todo` and an empty file are not. */
const TEST_CASE = /(?<![.\w])(?:test|it|testWidgets|testGoldens|func Test\w*|def test_\w*|\w+(?:Scenario|Flow|Test|Case)s?)(?:\.(?:each|only|concurrent|serial))?\s*(?:<[^>\n]*>)?\s*[(`]/;
/** A suite that loads its cases from other test files. */
const TEST_IMPORT = /import\s*\(?\s*['"`][^'"`]*test[^'"`]*['"`]|await import\(new URL\(/;
/** A Python check that runs as a script. */
const PYTHON_CHECK = /^\s*assert\s/m;
/** Buttons and texts that made the owner ask for missing content. The harness fills it, so none of them may come back. */
export const RETIRED_UI = Object.freeze([
  /モック(?:アップ)?の?(?:作成|登録|追加)を?(?:依頼|お願い)/,
  /(?:画面|ストーリー|Storybook)の?(?:作成|登録|追加)を?(?:依頼|お願い)/i,
  /(?:E2E|操作|テスト)?\s*動画の?(?:撮影|録画|作成|登録|追加)を?(?:依頼|お願い)/i,
  /解説動画を生成(?:を)?依頼/,
  /仕様の?(?:登録|追加)を?(?:依頼|お願い)/,
]);

const list = (names, shown = 8) => `${names.slice(0, shown).join('、')}${names.length > shown ? ` ほか${names.length - shown}件` : ''}`;
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const keyOf = (feature) => feature.featureKey || feature.key || '';

/** Drops comments, so a note about a removed button is not mistaken for the button. A glob such as 'src/**' opens no comment. */
const withoutComments = (text) => text.replace(/(^|[\s{(,;])\/\*[\s\S]*?\*\//g, '$1').replace(/^\s*(?:\/\/|\*).*$/gm, '');

export function checkFeatureMap({ manifest, baseManifest = null, screens = null, files, read, annotated = files }) {
  const findings = [];
  const fail = (code, message, items = []) => findings.push({ code, message, items });
  const validation = validateFeatureManifest(manifest);
  if (!validation.ok) {
    fail('manifest_invalid', `機能マップの定義が正しくありません: ${list(validation.errors)}`, validation.errors);
    return { ok: false, findings, counts: null };
  }
  const features = manifest.features.filter((feature) => (feature.lifecycle || 'active') === 'active');
  const rules = (feature, name) => feature.match?.[name] || [];
  const perFeature = (code, message, test) => {
    const hit = features.filter(test);
    if (hit.length) fail(code, `${message}: ${list(hit.map((feature) => feature.title))}`, hit.map(keyOf));
  };

  const unclear = features.filter(({ purpose }) => { const length = String(purpose ?? '').trim().length; return length < PURPOSE_LENGTH.min || length > PURPOSE_LENGTH.max; });
  if (unclear.length) fail('purpose_missing', `目的が書かれていない機能です。purpose に、だれが何をでき、何を防ぐかを${PURPOSE_LENGTH.min}〜${PURPOSE_LENGTH.max}字で書いてください: ${list(unclear.map((feature) => feature.title))}`, unclear.map(keyOf));
  perFeature('feature_key_reserved', '未分類の受け皿は機能として登録できません', (feature) => RESERVED_KEYS.has(keyOf(feature)));
  const tooLong = features.flatMap((feature) => Object.entries(feature.match || {})
    .filter(([, value]) => Array.isArray(value) && value.length > MAX_MATCH_RULES).map(([name, value]) => `${keyOf(feature)}.${name}（${value.length}）`));
  if (tooLong.length) fail('match_rules_too_many', `1項目に登録できる規則は${MAX_MATCH_RULES}件までです: ${list(tooLong)}`, tooLong);

  // What the check looks at. Taking a path out of it would pass every rule below, so a removal is refused.
  const sourceGlobs = manifest.coverage?.sourceGlobs || [];
  const uiGlobs = [...new Set([...(manifest.coverage?.uiGlobs || []), ...sourceGlobs])];
  if (!sourceGlobs.length) fail('coverage_missing', '`coverage.sourceGlobs` に、機能へ分類する画面コードの場所を登録してください');
  const reduced = ['sourceGlobs', 'uiGlobs'].flatMap((name) => (baseManifest?.coverage?.[name] || [])
    .filter((glob) => !(manifest.coverage?.[name] || []).includes(glob) && files.some((file) => matchGlob(glob, file))));
  if (reduced.length) fail('coverage_reduced', `機能マップの点検対象は減らせません: ${list(reduced)}`, reduced);

  // Tests: each one belongs to a feature and has a case that runs.
  const testFiles = files.filter((file) => TEST_FILE_RE.test(file) && !/(?:^|\/)(?:node_modules|fixtures)\//.test(file));
  const testsOf = new Map(features.map((feature) => [keyOf(feature), testFiles.filter((file) => matchAnyGlob(rules(feature, 'testGlobs'), file))]));
  const mappedTests = new Set([...testsOf.values()].flat());
  const unmappedTests = testFiles.filter((file) => !mappedTests.has(file));
  if (unmappedTests.length) {
    fail('test_unmapped', `どの機能にも属さないテストが${unmappedTests.length}ファイルあります。正しい機能の match.testGlobs へ登録してください: ${list(unmappedTests)}`, unmappedTests);
  }
  const hollow = testFiles.filter((file) => { const text = withoutComments(read(file) ?? ''); return !TEST_CASE.test(text) && !TEST_IMPORT.test(text) && !(file.endsWith('.py') && PYTHON_CHECK.test(text)); });
  if (hollow.length) fail('test_file_empty', `動くテストが1件もないテストファイルです: ${list(hollow)}`, hollow);
  const hollowSet = new Set(hollow);
  perFeature('tests_empty', 'テストが0件の機能です', (feature) => !testsOf.get(keyOf(feature)).some((file) => !hollowSet.has(file)));
  perFeature('e2e_empty', '画面の操作を確かめる E2E テストが0件の機能です', (feature) => INTERACTIVE.has(feature.archetype || 'interactive_ui')
    && !testsOf.get(keyOf(feature)).some((file) => E2E_FILE.test(file) && !hollowSet.has(file)));

  // Source files of the UI, and rules that match nothing (usually a renamed folder whose new home is now unmapped).
  const unmappedSource = files.filter((file) => CODE_FILE.test(file) && !TEST_FILE_RE.test(file) && !GENERATED_FILE.test(file) && matchAnyGlob(sourceGlobs, file)
    && !features.some((feature) => matchAnyGlob(rules(feature, 'sourceGlobs'), file)));
  if (unmappedSource.length) {
    fail('source_unmapped', `どの機能にも属さない画面のコードが${unmappedSource.length}ファイルあります。match.sourceGlobs へ登録してください: ${list(unmappedSource)}`, unmappedSource);
  }
  const dead = features.flatMap((feature) => ['testGlobs', 'sourceGlobs'].flatMap((name) => rules(feature, name)
    .filter((glob) => !files.some((file) => matchGlob(glob, file))).map((glob) => `${keyOf(feature)}: ${glob}`)));
  if (dead.length) fail('match_rule_dead', `該当するファイルがない登録です。移動先へ直してください: ${list(dead)}`, dead);

  // Screens: each belongs to a feature, and each interactive feature has one for every state it promises.
  const claims = (feature, screen) => screen.featureKey === keyOf(feature)
    || [...rules(feature, 'screenKeys'), ...(feature.legacyAliases?.screenKeys || [])].some((rule) => matchGlob(rule, screen.screenId));
  const registered = screens?.screens || [];
  const screensOf = new Map(features.map((feature) => [keyOf(feature), registered.filter((screen) => claims(feature, screen))]));
  const strays = registered.filter((screen) => ![...screensOf.values()].some((owned) => owned.includes(screen))).map((screen) => screen.screenId);
  if (strays.length) fail('screen_unmapped', `どの機能にも属さない画面です。match.screenKeys へ登録してください: ${list(strays)}`, strays);
  perFeature('ui_empty', `触れる画面が0件の機能です。本物の画面部品で Storybook を作り ${SCREENS_PATH} に登録してください`,
    (feature) => INTERACTIVE.has(feature.archetype || 'interactive_ui') && !screensOf.get(keyOf(feature)).length);
  const missingStates = features.filter((feature) => screensOf.get(keyOf(feature)).length).flatMap((feature) => {
    const present = new Set(screensOf.get(keyOf(feature)).map((screen) => storyStateKind(screen.stateId)));
    return (feature.expectedUiStates || []).map(normalizeStateKind).filter((state) => UI_STATE_KINDS.includes(state) && !present.has(state)).map((state) => `${feature.title}（${state}）`);
  });
  if (missingStates.length) fail('ui_state_missing', `約束した状態の画面がありません: ${list(missingStates)}`, missingStates);

  // Specification: rules are written next to the implementation (`@baynex-spec`).
  const annotations = annotated.filter(isSpecSourceFile).map((file) => parseSpecAnnotations(read(file) ?? '', file));
  const spec = buildSpecIndex({ manifest, rules: annotations.flatMap((item) => item.rules) });
  const specErrors = [...annotations.flatMap((item) => item.errors), ...(spec.errors || [])];
  if (specErrors.length) fail('spec_invalid', `仕様の注釈を読めません: ${list(specErrors)}`, specErrors);
  const specified = new Set(annotations.flatMap((item) => item.rules).map((rule) => rule.featureKey));
  perFeature('spec_empty', '仕様が0件の機能です。実装の隣に @baynex-spec を書いてください', (feature) => !specified.has(keyOf(feature)));

  const retired = files.filter((file) => CODE_FILE.test(file) && !TEST_FILE_RE.test(file) && matchAnyGlob(uiGlobs, file)).flatMap((file) => {
    const text = withoutComments(read(file) ?? '');
    return RETIRED_UI.flatMap((pattern) => pattern.exec(text)?.[0] ?? []).map((found) => `${file}「${found}」`);
  });
  if (retired.length) fail('retired_ui', `廃止した「足りないものを人に依頼する」表示が残っています: ${list(retired)}`, retired);

  return { ok: findings.length === 0, findings,
    counts: { features: features.length, tests: testFiles.length, unmappedTests: unmappedTests.length, screens: registered.length, uiFiles: files.filter((file) => matchAnyGlob(uiGlobs, file)).length } };
}

/** Splits the findings into those the change made and those its base already had, item by item. */
export function withoutInherited(result, before) {
  if (!before?.counts) return { ...result, inherited: [] };
  const had = (finding) => before.findings.find((earlier) => earlier.code === finding.code);
  const parts = result.findings.map((finding) => {
    const earlier = had(finding);
    if (!earlier || !finding.items.length) return { made: earlier?.message === finding.message ? null : finding, inherited: earlier?.message === finding.message ? finding : null };
    const [old, made] = [true, false].map((known) => finding.items.filter((item) => earlier.items.includes(item) === known));
    return { made: made.length ? { ...finding, items: made, message: old.length ? `${finding.message}（この変更で増えたのは: ${list(made)}）` : finding.message } : null,
      inherited: old.length ? { ...finding, items: old, message: list(old) } : null };
  });
  const findings = parts.flatMap(({ made }) => made ?? []);
  return { ...result, ok: findings.length === 0, findings, inherited: parts.flatMap(({ inherited }) => inherited ?? []) };
}

/** The map as it was where the change began. Read only when something is wrong, so a clean change costs nothing more. */
function mapAtBase(root, base, manifestPath) {
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const start = git('merge-base', base, 'HEAD').stdout.trim();
  if (!start) return null;
  const { files, read } = readRepository(root, { head: start });
  const manifest = parse(read(manifestPath));
  const search = git('grep', '-lz', '-F', '@baynex-spec', start);
  const annotated = search.status === 0 ? search.stdout.split('\0').filter(Boolean).map((name) => name.slice(start.length + 1)) : search.status === 1 ? [] : files;
  return manifest && checkFeatureMap({ manifest, files, annotated, read, screens: parse(read(SCREENS_PATH)) });
}

export function runFeatureMapGate({ root = process.cwd(), base = null, manifestPath = DEFAULT_MANIFEST_PATH } = {}) {
  const repo = readRepository(root, { base });
  // `git ls-files` still lists a file that was deleted but not committed.
  const files = repo.files.filter((file) => !repo.changes?.some((change) => change.status === 'D' && change.path === file));
  const manifest = parse(repo.read(manifestPath));
  if (!manifest) return { ok: false, counts: null, findings: [{ code: 'manifest_unreadable', message: `${manifestPath} を読めません`, items: [] }] };
  // One search instead of opening every source file; exit code 1 means no match.
  const search = spawnSync('git', ['grep', '-lz', '--untracked', '-F', '@baynex-spec'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const annotated = search.status === 0 || search.status === 1 ? search.stdout.split('\0').filter(Boolean) : files;
  const result = checkFeatureMap({ manifest, files, annotated, read: repo.read, screens: parse(repo.read(SCREENS_PATH)), baseManifest: base ? parse(repo.readBase(manifestPath)) : null });
  return result.ok || !base ? result : withoutInherited(result, mapAtBase(root, base, manifestPath));
}

function main(argv) {
  const value = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : null; };
  const result = runFeatureMapGate({ root: resolve(value('--root') || '.'), base: value('--base') || null, manifestPath: value('--manifest') || undefined });
  const lines = result.ok ? [`機能マップの点検: 合格（${result.counts.features}機能・テスト${result.counts.tests}ファイル・画面${result.counts.screens}件・未分類0件）`]
    : ['機能マップの点検: 不合格', ...result.findings.map((finding) => `- ${finding.code}: ${finding.message}`)];
  for (const finding of result.inherited ?? []) lines.push(`::warning title=以前からある機能マップの穴::${finding.code}: ${finding.message}（このPRが原因ではないため止めません）`);
  console.log(argv.includes('--json') ? JSON.stringify(result) : lines.join('\n'));
  if (value('--summary')) appendFileSync(value('--summary'), `### ${lines.join('\n')}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (isCliEntrypoint(import.meta.url)) main(process.argv.slice(2));
