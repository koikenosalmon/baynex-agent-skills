import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const path = (url) => fileURLToPath(new URL(url, import.meta.url));
const extractSpecRules = path('../harness/scripts/extract-spec-rules.mjs');
const featureManifest = path('../harness/scripts/feature-manifest.mjs');
const reportTestResults = path('../harness/scripts/report-test-results.mjs');

test('the distributed scripts extract classified rules and link tagged tests to them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'feature-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = {
    '.baynex/spec-manifest.json': JSON.stringify({
      schemaVersion: 2,
      projectId: 'proj-demo',
      surfaces: [{ id: 'api', label: 'API', kind: 'backend' }],
      majorFeatures: [{ majorKey: 'auth', title: 'Auth' }],
      features: [{ featureKey: 'auth.login', majorKey: 'auth', title: 'Login', archetype: 'backend_api', surfaces: ['api'], match: { testGlobs: ['test/**'] } }],
    }),
    'src/login.js': '// @baynex-spec auth.login functional login.email: Members can sign in with an email address\n',
    'test/login.test.mjs': "// @baynex-rule:login.email\ntest('signs in', () => {});\ntest('other', () => {});\n",
    'report.ndjson': ['signs in', 'other'].map((name) => JSON.stringify({ file: 'test/login.test.mjs', name, status: 'passed' })).join('\n'),
  };
  for (const [file, text] of Object.entries(files)) {
    await mkdir(join(dir, file, '..'), { recursive: true });
    await writeFile(join(dir, file), text);
  }
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: dir, encoding: 'utf8' });
  run('git', 'init', '-q');
  run('git', 'add', '-A');

  run(process.execPath, extractSpecRules, '--out', 'spec-index.json');
  const index = JSON.parse(await readFile(join(dir, 'spec-index.json'), 'utf8'));
  assert.deepEqual(index.specIndexItems[0].ruleItems.map((r) => [r.ruleId, r.requirementCategory]), [['login.email', 'functional']]);
  const sync = JSON.parse(run(process.execPath, featureManifest, 'sync', '--spec-index', 'spec-index.json', '--dry-run'));
  assert.equal(sync.payloadSummary.specRulesCount, 1);

  const report = JSON.parse(run(process.execPath, reportTestResults, '--input', 'report.ndjson', '--format', 'node', '--dry-run'));
  assert.deepEqual(report.shards[0].suites[0].cases.map((c) => c.ruleIds || []), [['login.email'], []]);
});

test('the reusable workflow does not hide a failing test command or a missing report', async () => {
  const workflow = await readFile(new URL('../.github/workflows/feature-5pillars-sync.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /\|\|\s*true\b/);
  assert.match(workflow, /fetch-depth: \$\{\{ inputs\.fetch-depth \}\}/);
  assert.match(workflow, /bash -eo pipefail -c "\$BAYNEX_SETUP_COMMAND"/);
  assert.match(workflow, /title=test_report_missing/);
});

test('the reusable sync keeps its 25 minute limit unless the caller asks for another one', async () => {
  const workflow = await readFile(new URL('../.github/workflows/feature-5pillars-sync.yml', import.meta.url), 'utf8');
  assert.match(workflow, /\n      timeout-minutes:\n(?: {8}.*\n)*? {8}type: number\n {8}default: 25\n/);
  assert.match(workflow, /\n    timeout-minutes: \$\{\{ inputs\.timeout-minutes \}\}\n/);
});
