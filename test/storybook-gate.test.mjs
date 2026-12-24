import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkStorybook, parseNoVisualChange, readRepository } from '../harness/scripts/storybook-gate.mjs';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const gateScript = join(repositoryRoot, 'harness/scripts/storybook-gate.mjs');
const REASON = 'Storybook-No-Visual-Change: 変数名を直しただけで表示は同じです';

const widget = (name, extra = '') => `import 'package:flutter/material.dart';\n${extra}\nclass ${name} extends StatelessWidget {\n  Widget build(BuildContext context) => const Text('${name}');\n}\n`;

// home is drawn by its production widget; settings has a hand-written story that cannot follow the screen by itself.
const baseFiles = () => ({
  'app/pubspec.yaml': 'name: demo_app\n',
  'app/lib/storybook_main.dart': "import 'storybook/catalog.dart';\nvoid main() {}\n",
  'app/lib/storybook/catalog.dart': "import 'home_story.dart';\nimport 'settings_story.dart';\n",
  'app/lib/storybook/home_story.dart': "import 'package:demo_app/features/home/home_screen.dart';\nconst id = 'demo-home/normal';\n",
  'app/lib/storybook/settings_story.dart': "const ids = ['demo-settings/normal', 'demo-settings/card_error'];\n",
  'app/lib/features/home/home_screen.dart': widget('HomeScreen', "import 'home_card.dart';"),
  'app/lib/features/home/home_card.dart': widget('HomeCard'),
  'app/lib/features/settings/settings_screen.dart': widget('SettingsScreen', "import 'settings_tile.dart';"),
  'app/lib/features/settings/settings_tile.dart': widget('SettingsTile'),
  'app/lib/features/settings/settings_controller.dart': 'class SettingsController {}\n',
});
const entry = (screenId, stateId, storyId, source) => ({ screenId, title: screenId, stateId, storyId, viewport: 'mobile', sources: [source] });
const baseConfig = () => ({
  gate: { packageRoot: 'app', uiGlobs: ['app/lib/features/**'], storyEntry: 'app/lib/storybook_main.dart', storyGlobs: ['app/lib/storybook/**'] },
  screens: [
    entry('demo-home', 'normal', 'demo-home/normal', 'app/lib/features/home/home_screen.dart'),
    entry('demo-settings', 'normal', 'demo-settings/normal', 'app/lib/features/settings/settings_screen.dart'),
    entry('demo-settings--error', 'card_error', 'demo-settings/card_error', 'app/lib/features/settings/settings_screen.dart'),
  ],
});
const feature = (featureKey, states, screenKeys) => ({ featureKey, title: featureKey, archetype: 'interactive_ui', lifecycle: 'active', expectedUiStates: states, match: { screenKeys } });
const baseManifest = () => ({ features: [feature('home', ['normal'], ['demo-home*']), feature('settings', ['normal', 'error'], ['demo-settings*']),
  { featureKey: 'api', archetype: 'backend_api', lifecycle: 'active', match: {} }] });

/** edits: path -> new text (null deletes). Returns the verdict for that change. */
function judge({ edits = {}, config = baseConfig(), manifest = baseManifest(), body = '', previousConfig = null, hasDiff = true } = {}) {
  const before = baseFiles();
  const after = { ...before, ...edits };
  const changes = Object.entries(edits).map(([path, text]) => ({ path, status: text === null ? 'D' : path in before ? 'M' : 'A' }));
  return checkStorybook({
    config, baseConfig: previousConfig, manifest, body,
    files: Object.keys(after).filter(path => after[path] !== null),
    read: path => after[path] ?? null,
    readBase: path => before[path] ?? null,
    changes: hasDiff ? changes : null,
  });
}
const codes = result => result.findings.map(item => item.code);

test('a complete registry passes and unrelated changes skip the browser run', () => {
  assert.deepEqual(judge(), { ok: true, findings: [], verify: false, screens: 3, pending: [], declared: null });
  assert.equal(judge({ edits: { 'server/index.js': 'x' } }).verify, false);
  // Without a diff nothing can be ruled out, so everything is opened.
  assert.equal(judge({ hasDiff: false }).verify, true);
});

test('NEGATIVE: a new screen without a story is rejected, even when a registered screen already imports it', () => {
  const path = 'app/lib/features/profile/profile_screen.dart';
  assert.deepEqual(codes(judge({ edits: { [path]: widget('ProfileScreen') } })), ['screen_unregistered']);
  assert.deepEqual(codes(judge({ edits: {
    [path]: widget('ProfileScreen'),
    'app/lib/features/home/home_screen.dart': widget('HomeScreen', "import 'home_card.dart';\nimport '../profile/profile_screen.dart';"),
  } })), ['screen_unregistered']);
  // The declaration for invisible changes never excuses a missing screen.
  assert.deepEqual(codes(judge({ edits: { [path]: widget('ProfileScreen') }, body: REASON })), ['screen_unregistered']);
  // A screen under another name still fails, because no registered screen draws it.
  assert.deepEqual(codes(judge({ edits: { 'app/lib/features/profile/profile_body.dart': widget('ProfileBody') } })), ['ui_unregistered']);
});

test('NEGATIVE: a changed screen whose story stays old is rejected until the story follows', () => {
  const screen = 'app/lib/features/settings/settings_screen.dart';
  const tile = 'app/lib/features/settings/settings_tile.dart';
  const story = 'app/lib/storybook/settings_story.dart';
  for (const path of [screen, tile]) {
    const edits = { [path]: `${baseFiles()[path]}// note\nconst added = Text('新しい表示');\n` };
    const stale = judge({ edits });
    assert.deepEqual(codes(stale), ['story_stale']);
    assert.equal(stale.verify, true);
    assert.equal(judge({ edits: { ...edits, [story]: `${baseFiles()[story]}const added = 1;\n` } }).ok, true);
    assert.equal(judge({ edits, body: `## 変更\n${REASON}\n` }).ok, true);
    // Editing the story of a different screen does not help.
    assert.deepEqual(codes(judge({ edits: { ...edits, 'app/lib/storybook/home_story.dart': `${baseFiles()['app/lib/storybook/home_story.dart']}// x\n` } })), ['story_stale']);
  }
});

test('a story built from the production widget follows the screen, and invisible edits are not screen changes', () => {
  const followed = judge({ edits: { 'app/lib/features/home/home_card.dart': widget('HomeCard', '// v2\nconst v = 2;') } });
  assert.equal(followed.ok, true);
  assert.equal(followed.verify, true);
  const path = 'app/lib/features/settings/settings_screen.dart';
  const commentOnly = judge({ edits: { [path]: baseFiles()[path].replace('\nclass', '\n/// Settings.\n/* note */\nclass') } });
  assert.equal(commentOnly.ok, true);
  assert.equal(commentOnly.verify, false);
  assert.equal(judge({ edits: { 'app/lib/features/settings/settings_controller.dart': 'class SettingsController { int x = 1; }\n' } }).ok, true);
});

test('NEGATIVE: broken links between registry, story, screen and feature are rejected without any diff', () => {
  const withScreens = change => { const config = baseConfig(); change(config); return codes(judge({ config })); };
  assert.deepEqual(withScreens(config => { config.screens[0].storyId = 'demo-home/typo'; }), ['story_missing']);
  assert.deepEqual(withScreens(config => { config.screens[0].sources = []; }), ['source_missing']);
  assert.deepEqual(withScreens(config => { config.screens[0].title = ' '; }), ['title_missing']);
  assert.deepEqual(withScreens(config => { config.screens.push({ ...config.screens[0] }); }), ['duplicate_entry', 'duplicate_entry']);
  assert.deepEqual(withScreens(config => { config.screens.pop(); }), ['feature_story_missing']);
  assert.deepEqual(withScreens(config => { config.screens[0].screenId = 'unknown'; }), ['screen_without_feature', 'feature_story_missing']);
  assert.deepEqual(withScreens(config => { delete config.gate; }), ['gate_config_missing']);
  assert.deepEqual(withScreens(config => { config.gate.packageRoot = '../elsewhere'; }), ['gate_config_missing']);
  assert.ok(withScreens(config => { config.screens = []; }).includes('no_screens'));
  // The screen file was deleted or the story file is no longer part of the Storybook app.
  assert.ok(codes(judge({ edits: { 'app/lib/features/home/home_screen.dart': null } })).includes('source_missing'));
  assert.deepEqual(codes(judge({ edits: { 'app/lib/storybook/catalog.dart': "import 'home_story.dart';\n" } })), ['story_missing', 'story_missing']);
  assert.ok(codes(judge({ edits: { 'app/lib/storybook_main.dart': null } })).includes('story_entry_missing'));
  assert.ok(codes(judge({ edits: { 'app/pubspec.yaml': 'version: 1\n' } })).includes('pubspec_unreadable'));
});

test('NEGATIVE: the list of features without a story can only shrink', () => {
  const manifest = baseManifest();
  manifest.features.push(feature('billing', ['normal'], ['demo-billing*']));
  assert.deepEqual(codes(judge({ manifest })), ['feature_story_missing']);
  const pending = baseConfig();
  pending.gate.pendingFeatures = [{ featureKey: 'billing', reason: '導入時点で未作成、別作業で対応' }];
  const adopted = judge({ manifest, config: pending });
  assert.equal(adopted.ok, true);
  assert.deepEqual(adopted.pending, ['billing']);
  assert.equal(judge({ manifest, config: pending, previousConfig: pending }).ok, true);
  assert.deepEqual(codes(judge({ manifest, config: pending, previousConfig: baseConfig() })), ['pending_added']);
  const vague = structuredClone(pending);
  vague.gate.pendingFeatures[0].reason = '後で';
  assert.deepEqual(codes(judge({ manifest, config: vague })), ['pending_reason_missing']);
});

test('the no-visual-change declaration needs a real reason on its own line', () => {
  assert.match(parseNoVisualChange(`概要\r\n${REASON}`), /^変数名/);
  for (const body of ['', undefined, 'Storybook-No-Visual-Change: 短い', `  ${REASON}`, `<!-- \n${REASON}\n-->`, `\`\`\`\n${REASON}\n\`\`\``]) {
    assert.equal(parseNoVisualChange(body), null, String(body));
  }
});

test('the command reads the merge commit of a pull request and exits 1 with the reason', async t => {
  const root = await mkdtemp(join(tmpdir(), 'storybook-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  for (const [path, text] of Object.entries(baseFiles())) await write(path, text);
  await write('.baynex/storybook-screens.json', JSON.stringify(baseConfig()));
  await write('.baynex/spec-manifest.json', JSON.stringify({ schemaVersion: 2, projectId: 'demo', surfaces: [{ id: 'app', label: 'アプリ', kind: 'mobile' }],
    majorFeatures: [{ majorKey: 'm', title: '主要機能', sortOrder: 1 }],
    features: baseManifest().features.map(item => ({ ...item, title: `機能 ${item.featureKey}`, majorKey: 'm', surfaces: ['app'] })) }));
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const run = (...args) => spawnSync(process.execPath, [gateScript, 'check', '--root', root, ...args], { encoding: 'utf8', env: { ...process.env, PR_BODY: '' } });

  const clean = run('--base', 'HEAD', '--github-output', join(root, '../', `${root.split('/').pop()}.out`));
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  const outputs = await readFile(join(root, '../', `${root.split('/').pop()}.out`), 'utf8');
  t.after(() => rm(join(root, '../', `${root.split('/').pop()}.out`), { force: true }));
  assert.equal(outputs, 'verify=false\npackage-root=app\nstory-target=lib/storybook_main.dart\n');

  // Uncommitted new screens count locally, before any CI run.
  await write('app/lib/features/profile/profile_screen.dart', widget('ProfileScreen'));
  assert.equal(run('--base', 'HEAD').status, 1);
  git('add', '-A');
  git('commit', '-qm', 'screen without story');
  const rejected = run('--base', 'HEAD^1', '--head', 'HEAD');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout, /\[screen_unregistered\] app\/lib\/features\/profile\/profile_screen\.dart/);
  assert.equal(run('--base', 'no-such-ref').status, 2);
  assert.equal(run('--unknown', 'x').status, 2);
});
