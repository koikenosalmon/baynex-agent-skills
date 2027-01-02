#!/usr/bin/env node
// Storybook gate: a new or changed screen is not done until a touchable Storybook screen exists for it.
//
//   storybook-gate.mjs check  [--base <ref>] [--head <ref>]   registry + diff check, no build needed
//   storybook-gate.mjs verify --dir <flutter build/web>       opens every registered screen in the production sandbox
//
// check, always:    every registered screen has a title, an existing source and a declared story; every active
//                   interactive_ui feature of .baynex/spec-manifest.json has a story for each expectedUiStates entry.
// check, with diff: a changed screen file is a `sources` entry of a registered screen; other changed UI code is reachable
//                   from one; and the story shows the change, either because the Storybook app imports the changed file
//                   or because the story was edited too. Only that last rule accepts a declaration in the PR body:
//                     Storybook-No-Visual-Change: <reason, 10+ characters>
//                   A changed page that only opens on top of another screen must also be built by a story: `sources` of the
//                   screen below would show it to nobody.
// Exit 0 passed, 1 violation, 2 usage or environment error. Anything undecidable is a failure.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { loadScreensConfig } from './baynex-storybook-sync.mjs';
import { unseenPages } from './dart-source.mjs';
import { statesAdded, undrawnStates, unshownTexts } from './dart-states.mjs';
import { loadAndValidateManifest, resolveFeatureKeys, storyStateKind } from './feature-manifest.mjs';
import { DEFAULT_MANIFEST_PATH, isCliEntrypoint, matchAnyGlob } from './feature-sync-client.mjs';

export const DEFAULT_SCREENS_FILE = '.baynex/storybook-screens.json';
export const NO_VISUAL_CHANGE_PREFIX = 'Storybook-No-Visual-Change:';
const REASON_MIN_LENGTH = 10;

const WIDGET = /\bextends\s+(?:\w*Widget|\w*State\s*<|CustomPainter)|\bWidget\s+\w+\s*\(/;
const SCREEN_CLASS = /\bclass\s+[A-Z]\w*(?:Screen|Page)\b[^{;]*\bextends\s+\w*Widget\b/;
const DIRECTIVE = /^\s*(?:import|export|part)\s+(?!of\b)([^;]+);/gm;

/** Dart code without comments and layout, so a formatting-only edit is not a change. */
export function dartCode(text) {
  return String(text ?? '')
    .replace(/('''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, literal) => literal ?? ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Ids of the screen stories a Storybook file names: those of a registered screen, and `<screen>--<variant>/<state>` of any.
 * Only registered stories are photographed and reviewed, so one left out ships unseen. A value under a quoted key
 * (`'storyId': '…'`) is sample data, not a story.
 */
export function storiesOfScreens(text, screenNames) {
  const found = [];
  for (const [, key, , id] of dartCode(text).matchAll(/(['"]\w+['"]\s*:\s*)?(['"])([\w-]+\/[\w-]+)\2/g)) {
    if (!key && (SCREEN_VARIANT.test(id) || screenNames.has(baseScreenName(id)))) found.push(id);
  }
  return found;
}

const SCREEN_VARIANT = /^\w[\w-]*?--\w[\w-]*\//;
const baseScreenName = id => id.split('/')[0].split('--')[0];

/** Files one Dart library pulls in, including parts and both sides of a conditional import. */
export function dartDependencies(path, text, { packageName, packageRoot }) {
  const found = [];
  for (const [, body] of text.matchAll(DIRECTIVE)) {
    for (const [, uri] of body.matchAll(/['"]([^'"]+\.dart)['"]/g)) {
      if (uri.startsWith(`package:${packageName}/`)) found.push(posix.join(packageRoot, 'lib', uri.slice(`package:${packageName}/`.length)));
      else if (!uri.includes(':')) found.push(posix.normalize(posix.join(posix.dirname(path), uri)));
    }
  }
  return found;
}

export function dependencyClosure(roots, read, options) {
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    const text = read(path);
    if (text === null) continue;
    seen.add(path);
    queue.push(...dartDependencies(path, text, options));
  }
  return seen;
}

/** The declaration must start a line outside fenced code and HTML comments, so a template example never counts. */
export function parseNoVisualChange(body) {
  let fenced = false;
  for (const line of String(body ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, '').split(/\r\n|\r|\n/)) {
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) fenced = !fenced;
    else if (!fenced && line.startsWith(NO_VISUAL_CHANGE_PREFIX)) {
      const reason = line.slice(NO_VISUAL_CHANGE_PREFIX.length).replace(/\p{Cc}/gu, ' ').trim();
      if ([...reason].length >= REASON_MIN_LENGTH) return reason.slice(0, 300);
    }
  }
  return null;
}

function normalizeGate(gate) {
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return null;
  const strings = value => Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item);
  const packageRoot = posix.normalize(String(gate.packageRoot ?? '')).replace(/\/$/, '');
  if (!gate.packageRoot || packageRoot.startsWith('..') || posix.isAbsolute(packageRoot)) return null;
  if (!strings(gate.uiGlobs) || !strings(gate.storyGlobs) || typeof gate.storyEntry !== 'string' || !gate.storyEntry) return null;
  return {
    packageRoot,
    uiGlobs: gate.uiGlobs,
    storyGlobs: gate.storyGlobs,
    storyEntry: gate.storyEntry,
    verifyGlobs: Array.isArray(gate.verifyGlobs) ? gate.verifyGlobs : [],
    pendingFeatures: Array.isArray(gate.pendingFeatures) ? gate.pendingFeatures : [],
    pendingBundledScreens: Array.isArray(gate.pendingBundledScreens) ? gate.pendingBundledScreens : [],
  };
}

/** Splits screen-defining files in `sources` into weakly connected import components. */
export function findBundledScreenComponents(sources, read, options) {
  const screenFiles = [...new Set(sources)].filter(path => {
    const text = read(path);
    return text !== null && SCREEN_CLASS.test(dartCode(text));
  });
  if (screenFiles.length < 2) return [];
  const screenSet = new Set(screenFiles);
  const adj = new Map(screenFiles.map(path => [path, new Set()]));
  const closures = new Map(screenFiles.map(path => [path, dependencyClosure([path], read, options)]));
  for (const a of screenFiles) {
    for (const b of screenFiles) {
      if (a === b) continue;
      if (closures.get(a).has(b) && screenSet.has(b)) {
        adj.get(a).add(b);
        adj.get(b).add(a);
      }
    }
  }
  const visited = new Set();
  const components = [];
  for (const start of screenFiles) {
    if (visited.has(start)) continue;
    const comp = [];
    const stack = [start];
    visited.add(start);
    while (stack.length) {
      const cur = stack.pop();
      comp.push(cur);
      for (const next of adj.get(cur)) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
    components.push(comp.sort());
  }
  return components.length > 1 ? components : [];
}

/**
 * Pure decision. read(path) returns head text or null; readBase(path) the same for the base commit.
 * changes: [{ path, status }] or null when there is no diff to judge; files: every tracked path.
 */
export function checkStorybook({ config, baseConfig = null, manifest, files, read, readBase = () => null, changes = null, body = '' }) {
  const findings = [];
  const fail = (code, path, message) => findings.push({ code, path, message });
  const gate = normalizeGate(config.gate);
  if (!gate) {
    fail('gate_config_missing', DEFAULT_SCREENS_FILE, '`gate` に packageRoot・uiGlobs・storyGlobs・storyEntry が必要です');
    return { ok: false, findings, verify: true, screens: 0, pending: [], declared: null };
  }
  const packageName = /^name:\s*['"]?([\w]+)/m.exec(read(posix.join(gate.packageRoot, 'pubspec.yaml')) ?? '')?.[1];
  if (!packageName) fail('pubspec_unreadable', posix.join(gate.packageRoot, 'pubspec.yaml'), 'パッケージ名を読めません');
  const graph = { packageName, packageRoot: gate.packageRoot };
  const storyFiles = files.filter(path => path.endsWith('.dart') && matchAnyGlob(gate.storyGlobs, path));
  const storyText = new Map(storyFiles.map(path => [path, read(path) ?? '']));
  const storyClosure = dependencyClosure([gate.storyEntry], read, graph);
  if (!storyClosure.size) fail('story_entry_missing', gate.storyEntry, 'Storybook の起動ファイルがありません');

  // Registry: independent of the diff, so an old gap cannot hide behind a small change.
  const screens = config.screens;
  if (!screens.length) fail('no_screens', DEFAULT_SCREENS_FILE, '画面が1件も登録されていません');
  const owners = [];
  const seen = new Set();
  for (const screen of screens) {
    const label = `${screen.screenId}/${screen.stateId}`;
    for (const key of [`screen:${label}`, `story:${screen.storyId}`]) {
      if (seen.has(key)) fail('duplicate_entry', DEFAULT_SCREENS_FILE, `${label} の登録が重複しています（${key}）`);
      seen.add(key);
    }
    if (!String(screen.title ?? '').trim()) fail('title_missing', DEFAULT_SCREENS_FILE, `${label} に title がありません`);
    const definitions = [...storyText].filter(([path, text]) => storyClosure.has(path)
      && (text.includes(`'${screen.storyId}'`) || text.includes(`"${screen.storyId}"`))).map(([path]) => path);
    if (!definitions.length) fail('story_missing', DEFAULT_SCREENS_FILE, `${label} の storyId「${screen.storyId}」が Storybook にありません`);
    const sources = Array.isArray(screen.sources) ? screen.sources : [];
    if (!sources.length) fail('source_missing', DEFAULT_SCREENS_FILE, `${label} に対応する画面ファイル（sources）がありません`);
    for (const source of sources) if (read(source) === null) fail('source_missing', source, `${label} の画面ファイルが存在しません`);
    owners.push({ sources, definitions, closure: dependencyClosure(sources, read, graph) });
  }

  // The other direction: a story nobody registered is a state no capture, review or gallery will ever show.
  const registeredStories = new Set(screens.map(screen => screen.storyId));
  const screenNames = new Set(screens.map(screen => baseScreenName(String(screen.storyId ?? ''))));
  const unregisteredStories = new Map();
  for (const [path, text] of storyText) {
    if (!storyClosure.has(path)) continue;
    for (const id of storiesOfScreens(text, screenNames)) if (!registeredStories.has(id) && !unregisteredStories.has(id)) unregisteredStories.set(id, path);
  }
  for (const [id, path] of unregisteredStories) {
    fail('story_unregistered', path, `ストーリー「${id}」が ${DEFAULT_SCREENS_FILE} に未登録です。未登録の状態は撮影も審査もされずに届くので、screens に追加するか、不要なら消してください`);
  }

  // Prevent stuffing multiple independent screens into a single Storybook registry slot.
  const pendingBundled = gate.pendingBundledScreens.map(entry => String(entry?.screenId ?? ''));
  for (const entry of gate.pendingBundledScreens) {
    if ([...String(entry?.reason ?? '').trim()].length < REASON_MIN_LENGTH) {
      fail('pending_reason_missing', DEFAULT_SCREENS_FILE, `pendingBundledScreens の ${entry?.screenId} に理由がありません`);
    }
  }
  // The allowlist of pre-existing bundled slots may only shrink once introduced.
  const basePendingBundled = Array.isArray(baseConfig?.gate?.pendingBundledScreens)
    ? baseConfig.gate.pendingBundledScreens.map(entry => String(entry?.screenId ?? ''))
    : null;
  if (basePendingBundled) {
    for (const id of pendingBundled) {
      if (!basePendingBundled.includes(id)) fail('pending_bundled_added', DEFAULT_SCREENS_FILE, `pendingBundledScreens に ${id} を追加できません。1画面1登録に分けてください`);
    }
  }
  for (const screen of screens) {
    if (pendingBundled.includes(screen.screenId)) continue;
    const sources = Array.isArray(screen.sources) ? screen.sources : [];
    const components = findBundledScreenComponents(sources, read, graph);
    if (components.length > 1) {
      const summary = components.map(comp => comp[0]).join(', ');
      fail('screen_sources_bundled', DEFAULT_SCREENS_FILE, `${screen.screenId}/${screen.stateId} の1枠に独立した画面ファイルが${components.length}件まとめられています（${summary}）。1画面1登録へ分けてください`);
    }
  }

  // Features: every screen the product declares must be touchable.
  const pending = gate.pendingFeatures.map(entry => String(entry?.featureKey ?? ''));
  const statesByFeature = new Map();
  for (const screen of screens) {
    const keys = resolveFeatureKeys(manifest, { screenKey: screen.screenId });
    if (!keys.length) fail('screen_without_feature', DEFAULT_SCREENS_FILE, `${screen.screenId} が機能マップ（match.screenKeys）のどの機能にも属していません`);
    for (const key of keys) statesByFeature.set(key, (statesByFeature.get(key) ?? new Set()).add(storyStateKind(screen.stateId)));
  }
  for (const feature of manifest.features ?? []) {
    if (feature.archetype !== 'interactive_ui' || (feature.lifecycle ?? 'active') !== 'active' || pending.includes(feature.featureKey)) continue;
    const states = statesByFeature.get(feature.featureKey) ?? new Set();
    for (const state of feature.expectedUiStates?.length ? feature.expectedUiStates : ['normal']) {
      if (!states.has(storyStateKind(state))) fail('feature_story_missing', DEFAULT_MANIFEST_PATH, `機能「${feature.title ?? feature.featureKey}」の状態 ${state} に触れる画面がありません`);
    }
  }
  for (const entry of gate.pendingFeatures) {
    if ([...String(entry?.reason ?? '').trim()].length < REASON_MIN_LENGTH) fail('pending_reason_missing', DEFAULT_SCREENS_FILE, `pendingFeatures の ${entry?.featureKey} に理由がありません`);
  }
  // The list of not-yet-covered features may only shrink. It can be written once, when the gate is introduced.
  const basePending = normalizeGate(baseConfig?.gate)?.pendingFeatures.map(entry => entry?.featureKey);
  if (basePending) for (const key of pending) if (!basePending.includes(key)) fail('pending_added', DEFAULT_SCREENS_FILE, `pendingFeatures に ${key} を追加できません。触れる画面を作ってください`);

  // Diff: what this change touches.
  const declared = parseNoVisualChange(body);
  const changed = new Set((changes ?? []).map(change => change.path));
  let uiChanged = false;
  for (const { path, status } of changes ?? []) {
    if (status === 'D' || !path.endsWith('.dart') || !matchAnyGlob(gate.uiGlobs, path) || matchAnyGlob(gate.storyGlobs, path)) continue;
    const text = read(path);
    if (text === null) { fail('changed_file_unreadable', path, '変更後のファイルを読めません'); continue; }
    const code = dartCode(text);
    if (!WIDGET.test(code) || code === dartCode(readBase(path))) continue;
    uiChanged = true;
    const direct = owners.filter(owner => owner.sources.includes(path));
    const related = direct.length ? direct : owners.filter(owner => owner.closure.has(path));
    if (SCREEN_CLASS.test(code) && !direct.length) {
      fail('screen_unregistered', path, 'この画面の触れる画面（Storybook）が登録されていません。ストーリーを作り、storybook-screens.json の sources に追加してください');
      continue;
    }
    if (!related.length) {
      fail('ui_unregistered', path, '登録済みのどの画面からも使われていないUIです。使う画面のストーリーを作り、sources に登録してください');
      continue;
    }
    const storyEdited = related.some(owner => owner.definitions.some(definition => changed.has(definition)
      || dartDependencies(definition, storyText.get(definition), graph).some(dependency => storyText.has(dependency) && changed.has(dependency))));
    if (!storyClosure.has(path) && !storyEdited && !declared) {
      fail('story_stale', path, `画面だけが変わり、触れる画面が古いままです。ストーリーも更新してください（見た目が変わらない変更なら PR 本文に「${NO_VISUAL_CHANGE_PREFIX} 理由」）`);
    }
  }

  // A new state reaches a screen without the screen's file changing, so every edited source counts here.
  const isApp = path => path.startsWith(`${gate.packageRoot}/lib/`) && path.endsWith('.dart') && !path.endsWith('.g.dart') && !storyText.has(path) && path !== gate.storyEntry;
  const edited = (changes ?? []).map(change => change.path).filter(isApp);
  const states = statesAdded(edited.map(path => read(path) ?? ''), edited.map(path => readBase(path) ?? ''));
  const app = new Map(edited.length ? files.filter(isApp).map(path => [path, read(path) ?? '']) : []);
  const stories = new Map([gate.storyEntry, ...storyFiles].filter(path => storyClosure.has(path)).map(path => [path, read(path) ?? '']));
  const undrawn = states.length ? undrawnStates(states, { app, stories: new Map([...stories].map(([path, text]) => [path, dartCode(text)])), isScreen: path => matchAnyGlob(gate.uiGlobs, path) }) : [];
  for (const { path, state } of undrawn) {
    fail('state_never_drawn', path, `この変更で増えた状態 ${state} で表示が変わるのに、その状態を描くストーリーがありません。見本にない状態は撮影も審査もされず、最初に見るのが利用者になります。${state} を渡すストーリーを作り、${DEFAULT_SCREENS_FILE} に登録してください`);
  }
  const sourcesOf = load => new Map(edited.map(path => [path, load(path) ?? '']));
  for (const { path, text } of edited.length ? unshownTexts(sourcesOf(read), sourcesOf(readBase), app) : []) {
    fail('text_never_shown', path, `この変更は ${text} に利用者向けの文を入れますが、その文を表示する画面がありません。動きだけが先に届き、利用者は理由の分からない画面を見ることになります。同じ変更で画面に表示し、その状態のストーリーを ${DEFAULT_SCREENS_FILE} に登録してください。表示を次の変更へ回すなら、説明が要る動きも一緒に回してください`);
  }

  // Whole app, because a page may be drawn in place somewhere else. Judged for the pages this change draws or newly opens.
  if (uiChanged) {
    const redrawn = path => changed.has(path) && dartCode(app.get(path)) !== dartCode(readBase(path));
    for (const page of unseenPages(app, stories)) {
      const newlyOpened = page.openedFrom.some(path => redrawn(path) && !new RegExp(`\\b${page.name}\\b`).test(dartCode(readBase(path))));
      if (!redrawn(page.path) && !newlyOpened) continue;
      fail('page_never_shown', page.path, `${page.name} を表示するストーリーがありません。別の画面の sources に載せても、撮影されるのはその画面だけで、${page.name} は「変化なし」のまま審査されずに届きます。${page.name} を組み立てるストーリーを作り、${DEFAULT_SCREENS_FILE} に登録してください`);
    }
  }

  const buildInputs = [`${gate.packageRoot}/pubspec.*`, `${gate.packageRoot}/web/**`, `${gate.packageRoot}/assets/**`, DEFAULT_SCREENS_FILE, ...gate.verifyGlobs];
  const verify = changes === null || uiChanged || findings.length > 0
    || [...changed].some(path => storyClosure.has(path) || matchAnyGlob(gate.storyGlobs, path) || matchAnyGlob(buildInputs, path));
  return { ok: findings.length === 0, findings, verify, screens: screens.length, pending, declared };
}

const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const nulList = output => output.split('\0').filter(Boolean);

/** Reads one side of the comparison. Without --head the working tree is judged, including untracked files. */
export function readRepository(root, { base = null, head = null } = {}) {
  const at = ref => {
    const cache = new Map();
    return path => {
      if (!cache.has(path)) {
        let text = null;
        try { text = git(root, ['show', `${ref}:${path}`]); } catch { /* Absent on this side. */ }
        cache.set(path, text);
      }
      return cache.get(path);
    };
  };
  const diskCache = new Map();
  const disk = path => {
    if (!diskCache.has(path)) {
      const absolute = join(root, path);
      diskCache.set(path, existsSync(absolute) ? readFileSync(absolute, 'utf8') : null);
    }
    return diskCache.get(path);
  };
  const files = head ? nulList(git(root, ['ls-tree', '-r', '-z', '--name-only', head]))
    : nulList(git(root, ['ls-files', '-z', '-co', '--exclude-standard']));
  if (!base) return { files, read: head ? at(head) : disk, readBase: () => null, changes: null };
  const mergeBase = git(root, ['merge-base', base, head ?? 'HEAD']).trim();
  const raw = nulList(git(root, ['diff', '--no-renames', '--name-status', '-z', mergeBase, ...(head ? [head] : [])]));
  const changes = [];
  for (let index = 0; index < raw.length; index += 2) changes.push({ status: raw[index][0], path: raw[index + 1] });
  if (!head) for (const path of nulList(git(root, ['ls-files', '-z', '-o', '--exclude-standard']))) changes.push({ status: 'A', path });
  return { files, read: head ? at(head) : disk, readBase: at(mergeBase), changes };
}

export function parseGateArgs(argv, names) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index].replace(/^--/, '');
    if (!argv[index].startsWith('--') || !names.includes(name) || argv[index + 1] === undefined) throw new Error(`不明な引数: ${argv[index]}`);
    options[name] = argv[index += 1];
  }
  return options;
}

function report(title, lines, { summary, json }, data) {
  console.log([title, ...lines].join('\n'));
  if (summary) appendFileSync(summary, `### ${title}\n\n${lines.map(line => `- ${line}`).join('\n')}\n`);
  if (json) writeFileSync(json, `${JSON.stringify(data, null, 2)}\n`);
}

async function runCheck(argv) {
  const options = parseGateArgs(argv, ['base', 'head', 'screens-file', 'manifest', 'body-file', 'github-output', 'summary', 'json', 'root']);
  const root = resolve(options.root ?? process.cwd());
  const screensFile = options['screens-file'] ?? DEFAULT_SCREENS_FILE;
  const repository = readRepository(root, options);
  const config = await loadScreensConfig(join(root, screensFile));
  const loaded = await loadAndValidateManifest(options.manifest ?? DEFAULT_MANIFEST_PATH, root);
  if (!loaded.validation.ok) throw new Error(`機能マップが不正です: ${loaded.validation.errors.slice(0, 3).join(', ')}`);
  const baseText = repository.readBase(screensFile);
  const body = options['body-file'] ? readFileSync(options['body-file'], 'utf8') : process.env.PR_BODY ?? '';
  const result = checkStorybook({ ...repository, config, baseConfig: baseText ? JSON.parse(baseText) : null, manifest: loaded.manifest, body });
  if (options['github-output']) {
    const gate = normalizeGate(config.gate);
    appendFileSync(options['github-output'], `verify=${result.verify}\n${gate
      ? `package-root=${gate.packageRoot}\nstory-target=${posix.relative(gate.packageRoot, gate.storyEntry)}\n` : ''}`);
  }
  report(`Storybook 登録チェック: ${result.ok ? '合格' : `不合格 ${result.findings.length}件`}（登録 ${result.screens}画面）`, [
    ...result.findings.map(item => `[${item.code}] ${item.path}: ${item.message}`),
    ...(result.pending.length ? [`触れる画面が未整備の機能: ${result.pending.join(', ')}`] : []),
    ...(result.declared ? [`見た目の変更なしの申告: ${result.declared}`] : []),
    `画面の動作確認: ${result.verify ? '必要' : '対象の変更なし'}`,
  ], options, result);
  return result.ok ? 0 : 1;
}

async function runVerify(argv) {
  const options = parseGateArgs(argv, ['dir', 'screens-file', 'capture-dir', 'playwright-dir', 'concurrency', 'timeout-ms', 'summary', 'json', 'only']);
  if (!options.dir) throw new Error('--dir が必要です');
  if (!existsSync(options.dir) || !readdirSync(options.dir).length) throw new Error(`ビルド結果がありません: ${options.dir}`);
  const { verifyStorybook } = await import('./storybook-verify.mjs');
  const result = await verifyStorybook({
    dir: options.dir,
    config: await loadScreensConfig(options['screens-file'] ?? DEFAULT_SCREENS_FILE),
    captureDir: options['capture-dir'],
    playwrightDir: options['playwright-dir'],
    concurrency: Number(options.concurrency) || undefined,
    timeoutMs: Number(options['timeout-ms']) || undefined,
    only: options.only,
  });
  report(`Storybook 動作確認: ${result.ok ? '合格' : '不合格'}（${result.screens.filter(screen => screen.ok).length}/${result.screens.length}画面）`, [
    ...result.findings.map(item => `[${item.code}] ${item.message}`),
    ...result.screens.map(screen => `${screen.ok ? '合格' : '不合格'} ${screen.storyId}（${screen.ms}ms）${screen.findings.map(item => ` [${item.code}] ${item.message}`).join('')}`),
  ], options, result);
  return result.ok ? 0 : 1;
}

if (isCliEntrypoint(import.meta.url)) {
  const [command, ...argv] = process.argv.slice(2);
  try {
    if (command === 'check') process.exitCode = await runCheck(argv);
    else if (command === 'verify') process.exitCode = await runVerify(argv);
    else throw new Error('使い方: storybook-gate.mjs <check|verify> [options]');
  } catch (error) {
    console.error(`storybook-gate: ${error.message}`);
    process.exitCode = 2;
  }
}
