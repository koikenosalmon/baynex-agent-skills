import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadScreensConfig } from '../harness/scripts/baynex-storybook-sync.mjs';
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

const PLAYER = 'app/lib/features/home/player_page.dart';
const HOME = 'app/lib/features/home/home_screen.dart';
const HOME_STORY = 'app/lib/storybook/home_story.dart';
const openingHome = push => widget('HomeScreen', "import 'home_card.dart';\nimport 'player_page.dart';").replace('\n}\n', `\n  void open(BuildContext context) => ${push};\n}\n`);
const PUSH = 'Navigator.of(context).push<void>(MaterialPageRoute<void>(fullscreenDialog: true, builder: (_) => const PlayerPage()))';
const withPlayer = () => {
  const config = baseConfig();
  config.screens[0].sources.push(PLAYER);
  return config;
};

test('NEGATIVE: a page opened on top of a registered screen is rejected until a story builds it', () => {
  const edits = { [PLAYER]: widget('PlayerPage'), [HOME]: openingHome(PUSH) };
  const unseen = judge({ edits, config: withPlayer() });
  assert.deepEqual(codes(unseen), ['page_never_shown']);
  assert.equal(unseen.findings[0].path, PLAYER);
  assert.match(unseen.findings[0].message, /PlayerPage/);
  // Re-exporting, mentioning or declaring "no visual change" shows it to nobody either.
  const story = baseFiles()[HOME_STORY];
  const mention = `export 'package:demo_app/features/home/player_page.dart' show PlayerPage;\n${story}// PlayerPage()\nconst note = 'PlayerPage()';\n`;
  assert.deepEqual(codes(judge({ edits: { ...edits, [HOME_STORY]: mention }, config: withPlayer(), body: REASON })), ['page_never_shown']);
  // A story outside the Storybook app is not shown.
  assert.deepEqual(codes(judge({ edits: { ...edits, 'app/lib/storybook/orphan.dart': 'final page = PlayerPage();\n' }, config: withPlayer() })), ['page_never_shown']);
  assert.deepEqual(codes(judge({ edits: { ...edits, [HOME_STORY]: `${story}final page = const PlayerPage();\n` }, config: withPlayer() })), []);
  // The body without the route around it is the same picture.
  const split = `${widget('PlayerPage')}class PlayerView extends StatelessWidget {}\n`;
  assert.deepEqual(codes(judge({ edits: { ...edits, [PLAYER]: split, [HOME_STORY]: `${story}final page = PlayerView();\n` }, config: withPlayer() })), []);
});

test('every way of opening a page on top counts, and a page also drawn in place does not', () => {
  for (const push of [
    'showDialog<void>(context: context, builder: (_) => const PlayerPage())',
    'showModalBottomSheet<Map<String, int>>(context: context, builder: (_) => ProviderScope(child: PlayerPage()))',
    'Navigator.push(context, PageRouteBuilder(pageBuilder: (_, _, _) => PlayerPage.preview()))',
  ]) assert.deepEqual(codes(judge({ edits: { [PLAYER]: widget('PlayerPage'), [HOME]: openingHome(push) }, config: withPlayer() })), ['page_never_shown'], push);
  const inPlace = openingHome(PUSH).replace("const Text('HomeScreen')", 'const PlayerPage()');
  assert.deepEqual(codes(judge({ edits: { [PLAYER]: widget('PlayerPage'), [HOME]: inPlace }, config: withPlayer() })), []);
});

const ROUTES = 'app/lib/routes/router.dart';
const routesOf = entries => `import 'package:go_router/go_router.dart';\nimport '../features/home/player_page.dart';\nGoRouter createRouter({String initialLocation = '/home'}) {\n  final router = GoRouter(initialLocation: initialLocation, routes: ${entries});\n  return router;\n}\n`;
const DETAIL = "[GoRoute(path: '/swings', builder: (_, _) => const SizedBox(), routes: [GoRoute(path: ':id', builder: (_, state) => PlayerPage(id: state.pathParameters['id']))])]";
const withPlayerScreen = () => {
  const config = baseConfig();
  config.screens.push(entry('demo-home--player', 'normal', 'demo-home--player/normal', PLAYER));
  return config;
};
const PLAYER_STORY = `${baseFiles()[HOME_STORY]}const playerId = 'demo-home--player/normal';\n`;
const routed = (story, entries = DETAIL) => judge({
  edits: { [PLAYER]: widget('PlayerPage'), [ROUTES]: routesOf(entries), [HOME_STORY]: `${PLAYER_STORY}${story}` }, config: withPlayerScreen(), body: REASON,
});

test('NEGATIVE: a page only the router opens is rejected until a story shows it', () => {
  assert.deepEqual(codes(routed('')), ['page_never_shown']);
  assert.equal(routed('').findings[0].path, PLAYER);
  assert.deepEqual(codes(routed('final page = PlayerPage();\n')), []);
  // A path in sample data opens nothing while the stories do not run the app's router.
  assert.deepEqual(codes(routed("const link = '/swings/s-1';\n")), ['page_never_shown']);
  assert.deepEqual(codes(routed("final router = GoRouter(initialLocation: '/swings/s-1', routes: []);\n")), ['page_never_shown']);
});

test('a story that runs the app router shows the pages at the locations it names, and no others', () => {
  const run = location => `final app = App(router: createRouter(initialLocation: '${location}'));\n`;
  for (const location of ['/swings/s-1', '/swings/s-1?tab=video', '/swings/$id', '/swings/${swing.id}']) assert.deepEqual(codes(routed(run(location))), [], location);
  for (const location of ['/swings', '/swings/s-1/edit', '/home']) assert.deepEqual(codes(routed(run(location))), ['page_never_shown'], location);
  // Routes kept in a list of their own may be mounted under any path; a path held in a constant cannot be compared.
  const nested = "[GoRoute(path: 'swing/:id', pageBuilder: (_, _) => MaterialPage<void>(child: PlayerPage()))]";
  assert.deepEqual(codes(routed(run('/records/swing/s-1'), nested)), []);
  assert.deepEqual(codes(routed(run('/records'), nested)), ['page_never_shown']);
  assert.deepEqual(codes(routed(run('/home'), '[GoRoute(path: playerPath, builder: (_, _) => const PlayerPage())]')), []);
});

test('a story that opens the app widget runs its router too', () => {
  const edits = {
    [PLAYER]: widget('PlayerPage'), [ROUTES]: routesOf("[GoRoute(path: '/home', builder: (_, _) => const PlayerPage())]"),
    'app/lib/app.dart': "class DemoApp extends StatelessWidget { Widget build(BuildContext context) => MaterialApp.router(routerConfig: createRouter()); }\n",
  };
  const verdict = story => codes(judge({ edits: { ...edits, [HOME_STORY]: `${PLAYER_STORY}${story}` }, config: withPlayerScreen(), body: REASON }));
  assert.deepEqual(verdict("final app = DemoApp();\nconst start = '/home';\n"), []);
  assert.deepEqual(verdict("const start = '/home';\n"), ['page_never_shown']);
});

test('an old unseen page does not block a change that leaves it alone', () => {
  const edits = { [PLAYER]: widget('PlayerPage'), [HOME]: openingHome(PUSH) };
  const before = { ...baseFiles(), ...edits };
  const change = path => checkStorybook({
    config: withPlayer(), manifest: baseManifest(), files: Object.keys(before), changes: [{ path, status: 'M' }],
    read: file => (file === path ? `${before[file]}const added = Text('新しい表示');\n` : before[file] ?? null), readBase: file => before[file] ?? null,
  });
  assert.deepEqual(codes(change('app/lib/features/home/home_card.dart')), []);
  assert.deepEqual(codes(change(HOME)), []);
  assert.deepEqual(codes(change(PLAYER)), ['page_never_shown']);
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
  assert.deepEqual(withScreens(config => { config.screens[0].storyId = 'demo-home/typo'; }), ['story_missing', 'story_unregistered']);
  assert.deepEqual(withScreens(config => { config.screens[0].sources = []; }), ['source_missing']);
  assert.deepEqual(withScreens(config => { config.screens[0].title = ' '; }), ['title_missing']);
  assert.deepEqual(withScreens(config => { config.screens.push({ ...config.screens[0] }); }), ['duplicate_entry', 'duplicate_entry']);
  assert.deepEqual(withScreens(config => { config.screens.pop(); }), ['story_unregistered', 'feature_story_missing']);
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

test('NEGATIVE: bundling multiple independent screen files into one entry is rejected and allowlist can only shrink', () => {
  const edits = {
    'app/lib/features/profile/profile_screen.dart': widget('ProfileScreen'),
  };
  const bundled = baseConfig();
  bundled.screens[0].sources = [
    'app/lib/features/home/home_screen.dart',
    'app/lib/features/profile/profile_screen.dart',
  ];
  assert.deepEqual(codes(judge({ edits, config: bundled, hasDiff: false })), ['screen_sources_bundled']);

  const allowed = structuredClone(bundled);
  allowed.gate.pendingBundledScreens = [{ screenId: 'demo-home', reason: '導入時点の統合枠、別作業で分割予定' }];
  assert.equal(judge({ edits, config: allowed, hasDiff: false }).ok, true);
  // First introduction (base lacks pendingBundledScreens) is allowed once.
  assert.equal(judge({ edits, config: allowed, previousConfig: baseConfig(), hasDiff: false }).ok, true);
  // Once introduced, adding another entry is rejected.
  const previousWithAllowlist = baseConfig();
  previousWithAllowlist.gate.pendingBundledScreens = [];
  assert.deepEqual(codes(judge({ edits, config: allowed, previousConfig: previousWithAllowlist, hasDiff: false })), ['pending_bundled_added']);

  const vague = structuredClone(allowed);
  vague.gate.pendingBundledScreens[0].reason = '後で';
  assert.deepEqual(codes(judge({ edits, config: vague, hasDiff: false })), ['pending_reason_missing']);

  // Importing a sub-screen within the same entry is still one connected component.
  const connected = baseConfig();
  connected.screens[0].sources = [
    'app/lib/features/home/home_screen.dart',
    'app/lib/features/profile/profile_screen.dart',
  ];
  assert.equal(judge({
    edits: {
      ...edits,
      'app/lib/features/home/home_screen.dart': widget('HomeScreen', "import 'home_card.dart';\nimport '../profile/profile_screen.dart';"),
    },
    config: connected,
    hasDiff: false,
  }).ok, true);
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

test('NEGATIVE: a story of a registered screen that is not registered itself is rejected', () => {
  const catalog = 'app/lib/storybook/catalog.dart';
  const withStory = line => judge({ edits: { [catalog]: `${baseFiles()[catalog]}${line}\n` } });
  for (const line of ["final app = switch (id) { 'demo-home--dev-mode/normal' => 1, _ => 0 };", 'final story = Story(id: "demo-home/dev-mode");',
    "const stories = {'demo-settings--slow/slow': 1};",
    // A whole family nobody registered: the screen name itself is unknown to the registry.
    "const ids = {'demo-detail--loading/loading'};"]) {
    const { ok, findings } = withStory(line);
    assert.equal(ok, false, line);
    assert.deepEqual(findings.map(({ code, path }) => ({ code, path })), [{ code: 'story_unregistered', path: catalog }], line);
  }
  // Found without a diff as well, so an old gap cannot stay hidden.
  const files = { ...baseFiles(), [catalog]: `${baseFiles()[catalog]}const id = 'demo-home--dev-mode/normal';\n` };
  assert.deepEqual(codes(checkStorybook({ config: baseConfig(), manifest: baseManifest(), files: Object.keys(files), read: path => files[path] ?? null })), ['story_unregistered']);
  // Registering it is the fix.
  const config = baseConfig();
  config.screens.push(entry('demo-home--dev-mode', 'normal', 'demo-home--dev-mode/normal', 'app/lib/features/home/home_screen.dart'));
  assert.deepEqual(codes(judge({ config, edits: { [catalog]: `${baseFiles()[catalog]}const id = 'demo-home--dev-mode/normal';\n` } })), []);
});

test('sample data, comments, other paths and files outside the Storybook are not taken for stories', () => {
  const catalog = 'app/lib/storybook/catalog.dart';
  for (const line of ["const sample = {'storyId': 'demo-home/empty'};", "// 'demo-home/old'", "const type = 'image/png';", "import 'demo-home/normal.dart';"]) {
    assert.deepEqual(codes(judge({ edits: { [catalog]: `${baseFiles()[catalog]}${line}\n` } })), [], line);
  }
  assert.deepEqual(codes(judge({ edits: { 'app/lib/storybook/unused.dart': "const id = 'demo-home/draft';\n" } })), []);
});

const PLAN = 'app/lib/features/plan/domain/plan.dart';
const PANEL = 'app/lib/features/plan/plan_panel.dart';
const PLAN_STORY = `${baseFiles()[HOME_STORY]}final plan = Plan(provider: Provider.stripe);\n`;
const planOf = (values, flag = '') => `enum Provider {\n  ${values.join(',\n  ')};\n\n  String get displayName => switch (this) { _ => '' };\n}\nclass Plan {\n  const Plan({required this.provider${flag && `, this.${flag} = false`}});\n  final Provider provider;\n${flag && `  final bool ${flag};\n`}}\n`;
const panelOf = child => widget('PlanPanel', "import 'domain/plan.dart';").replace("const Text('PlanPanel')", child).replace('{\n', '{\n  final Plan plan;\n');
const WITH_LABEL = panelOf("Text('現在 ${plan.provider.displayName} で契約中です')");
/** The product already has the plan panel and a story of it. `edits` is what the pull request changes. */
const judgePlan = (edits, { screen = WITH_LABEL, story = PLAN_STORY, model = planOf(['none', 'stripe']) } = {}) => {
  const before = { ...baseFiles(), [PLAN]: model, [PANEL]: screen, [HOME_STORY]: story };
  const after = { ...before, ...edits };
  const config = baseConfig();
  config.screens[0].sources.push(PANEL);
  return checkStorybook({
    config, manifest: baseManifest(), body: REASON, files: Object.keys(after), read: path => after[path] ?? null, readBase: path => before[path] ?? null,
    changes: Object.keys(edits).map(path => ({ path, status: path in before ? 'M' : 'A' })),
  });
};

test('NEGATIVE: a new kind of state that a screen draws is rejected until a story has it, though no screen file changed', () => {
  const promo = { [PLAN]: planOf(['none', 'stripe', 'promo']) };
  const undrawn = judgePlan(promo);
  assert.deepEqual(codes(undrawn), ['state_never_drawn']);
  assert.equal(undrawn.findings[0].path, PANEL);
  assert.match(undrawn.findings[0].message, /Provider\.promo/);
  // A comment in a story draws nothing.
  assert.deepEqual(codes(judgePlan({ ...promo, [HOME_STORY]: `${PLAN_STORY}// Provider.promo\n` })), ['state_never_drawn']);
  assert.deepEqual(codes(judgePlan({ ...promo, [HOME_STORY]: `${PLAN_STORY}final promo = Plan(provider: Provider.promo);\n` })), []);
  // A story may hold the value as the server sends it.
  const wire = { [PLAN]: planOf(['none', 'stripe', 'appStore']) };
  assert.deepEqual(codes(judgePlan({ ...wire, [HOME_STORY]: `${PLAN_STORY}const response = {'provider': 'app_store'};\n` })), []);
  // By name or by `switch`, it is drawn all the same.
  for (const child of ['plan.provider == Provider.promo ? const Text(\'適用中\') : const SizedBox()', 'switch (plan.provider) { Provider.stripe => const Text(\'契約中\'), _ => const SizedBox() }']) {
    assert.deepEqual(codes(judgePlan(promo, { screen: panelOf(child) })), ['state_never_drawn'], child);
  }
});

test('a new kind that changes no screen, an old gap and a value written into the screen are not rejected', () => {
  const promo = { [PLAN]: planOf(['none', 'stripe', 'promo']) };
  assert.deepEqual(codes(judgePlan(promo, { screen: panelOf("const Text('プラン')") })), []);
  assert.deepEqual(codes(judgePlan(promo, { screen: panelOf('Badge(kind: Provider.promo)') })), []);
  assert.deepEqual(codes(judgePlan({ [PLAN]: `${planOf(['none', 'stripe', 'promo'])}class Other {}\n` }, { model: planOf(['none', 'stripe', 'promo']) })), []);
});

const NOTICE = 'app/lib/features/plan/domain/plan_view.dart';
const NOTICE_LOGIC = 'app/lib/features/plan/plan_controller.dart';
const noticeView = (extra = '') => `class PlanView {
  const PlanView({this.notice = ''});
  final String notice;
  PlanView copyWith({String? notice}) => PlanView(notice: notice ?? this.notice);
  @override
  bool operator ==(Object other) => other is PlanView && notice == other.notice;
  @override
  int get hashCode => Object.hash(PlanView, notice);
${extra}}
`;
const noticeLogic = (body = '') => `import 'domain/plan_view.dart';
class PlanController {
  PlanView view = const PlanView();
  void change(String club, bool own) {
    ${body}
  }
  void clear() {
    if (view.notice.isEmpty) return;
    view = view.copyWith(notice: '');
  }
}
`;
const EXPLAINED = "final text = switch (own) { false => '$club用の課題が未登録です。今の課題で続けます', _ => '' };\n    view = view.copyWith(notice: text);";
/** The view already has an empty place for a notice. `edits` is what the pull request changes. */
const judgeNotice = (edits, { screen = widget('PlanPanel'), model = noticeView() } = {}) => {
  const before = { ...baseFiles(), [NOTICE]: model, [NOTICE_LOGIC]: noticeLogic(), [PANEL]: screen };
  const after = { ...before, ...edits };
  const config = baseConfig();
  config.screens[0].sources.push(PANEL);
  return checkStorybook({
    config, manifest: baseManifest(), body: REASON, files: Object.keys(after), read: path => after[path] ?? null, readBase: path => before[path] ?? null,
    changes: Object.keys(edits).map(path => ({ path, status: path in before ? 'M' : 'A' })),
  });
};

test('NEGATIVE: words that explain a new behaviour are rejected while no screen shows them, though no screen file changed', () => {
  const behaviour = { [NOTICE_LOGIC]: noticeLogic(EXPLAINED) };
  const silent = judgeNotice(behaviour);
  assert.deepEqual(codes(silent), ['text_never_shown']);
  assert.equal(silent.findings[0].path, NOTICE_LOGIC);
  assert.match(silent.findings[0].message, /PlanView\.notice/);
  // Written in place, and with the field added by the same change.
  assert.deepEqual(codes(judgeNotice({ [NOTICE]: noticeView(), [NOTICE_LOGIC]: noticeLogic("view = view.copyWith(notice: own ? '' : '課題が未登録です');") }, { model: 'class PlanView {}\n' })), ['text_never_shown']);
  // A comment in a screen shows nothing.
  assert.deepEqual(codes(judgeNotice(behaviour, { screen: `${widget('PlanPanel')}// view.notice\n` })), ['text_never_shown']);
});

test('words that reach a screen, or go somewhere else, are not rejected', () => {
  const behaviour = { [NOTICE_LOGIC]: noticeLogic(EXPLAINED) };
  const shows = child => widget('PlanPanel').replace("const Text('PlanPanel')", child);
  for (const child of ['Text(view.notice)', "Text('案内 ${view.notice}')", 'if (view.notice.isNotEmpty) Banner(view)']) {
    assert.deepEqual(codes(judgeNotice(behaviour, { screen: shows(child) })), [], child);
  }
  // Through a getter of the view, or sent to the server.
  assert.deepEqual(codes(judgeNotice(behaviour, { model: noticeView('  String get message => notice.trim();\n') })), []);
  assert.deepEqual(codes(judgeNotice(behaviour, { model: noticeView("  Map<String, Object> toJson() => {'notice': notice};\n") })), []);
  // Nothing to read: a code, an empty text, a comment.
  for (const body of ["view = view.copyWith(notice: 'club_missing');", "view = view.copyWith(notice: ''); // 案内を消す"]) {
    assert.deepEqual(codes(judgeNotice({ [NOTICE_LOGIC]: noticeLogic(body) })), [], body);
  }
  // A gap from before this change stops nobody else.
  const old = { ...baseFiles(), [NOTICE]: noticeView(), [NOTICE_LOGIC]: noticeLogic(EXPLAINED) };
  const later = { ...old, [NOTICE_LOGIC]: `${old[NOTICE_LOGIC]}class Other {}\n` };
  assert.deepEqual(codes(checkStorybook({
    config: baseConfig(), manifest: baseManifest(), body: REASON, files: Object.keys(later), read: path => later[path] ?? null, readBase: path => old[path] ?? null,
    changes: [{ path: NOTICE_LOGIC, status: 'M' }],
  })), []);
});

test('NEGATIVE: a new yes/no field that splits a screen is rejected while the stories give one side only', () => {
  const screen = panelOf("plan.canceled ? const Text('解約予約中') : const Text('利用中')");
  const added = { [PLAN]: planOf(['none', 'stripe'], 'canceled') };
  const undrawn = judgePlan(added, { screen });
  assert.deepEqual(codes(undrawn), ['state_never_drawn']);
  assert.match(undrawn.findings[0].message, /Plan\(canceled: true\)/);
  const withStory = text => codes(judgePlan({ ...added, [HOME_STORY]: `${PLAN_STORY}${text}\n` }, { screen }));
  assert.deepEqual(withStory('final off = Plan(provider: Provider.stripe, canceled: false);'), ['state_never_drawn']);
  assert.deepEqual(withStory('final on = Plan(provider: Provider.stripe, canceled: true);'), []);
  assert.deepEqual(withStory('Plan of(bool canceled) => Plan(provider: Provider.stripe, canceled: canceled);'), []);
  // Another class with a field of the same name says nothing about this one.
  assert.deepEqual(withStory('final other = Booking(canceled: true);'), ['state_never_drawn']);
  // Handing the field on is not a choice between two pictures.
  assert.deepEqual(codes(judgePlan(added, { screen: panelOf('Child(canceled: plan.canceled)') })), []);
});
