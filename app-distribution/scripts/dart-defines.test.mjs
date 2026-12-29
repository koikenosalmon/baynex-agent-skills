import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDartDefines, secretForms } from './dart-defines.mjs';
import { runCli } from './scrub-log.mjs';

const script = fileURLToPath(new URL('./dart-defines.mjs', import.meta.url));
const workflow = readFileSync(new URL('../../.github/workflows/app-distribution.yml', import.meta.url), 'utf8');
const token = 'synthetic-value-0123456789';
const encoded = Buffer.from(`SOME_TOKEN=${token}`).toString('base64');
const config = { apps: [{ id: 'one', dartDefines: { APP_ENV: 'dev', FLAG: true } }, { id: 'two' }] };

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dart defines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'apps.json'), JSON.stringify(config));
  return dir;
}

test('build facts, apps.json and the secret are merged for the selected app only', () => {
  const env = { APP_ID: 'one', GITHUB_SHA: 'abc1234', BUILD_NUMBER: '7', BUILD_NAME: '', DART_DEFINES_JSON: JSON.stringify({ SOME_TOKEN: token, APP_ENV: 'qa' }) };
  assert.deepEqual(resolveDartDefines(config, env), { RELEASE_SHA: 'abc1234', APP_BUILD_NUMBER: '7', APP_ENV: 'qa', FLAG: 'true', SOME_TOKEN: token });
  assert.deepEqual(resolveDartDefines(config, { APP_ID: 'two', BUILD_NAME: '1.0.0' }), { APP_VERSION: '1.0.0' });
  assert.throws(() => resolveDartDefines(config, { APP_ID: 'three' }), /APP_ID/);
});

test('the CLI masks every logged form, writes a private file and prints key names only', (t) => {
  const dir = temporary(t);
  const file = join(dir, 'defines.json');
  writeFileSync(file, 'left over', { mode: 0o644 });
  const output = execFileSync('node', [script, 'write', file, '--config', join(dir, 'apps.json')], {
    env: { ...process.env, APP_ID: 'one', GITHUB_SHA: 'abc1234', BUILD_NUMBER: '7', DART_DEFINES_JSON: JSON.stringify({ SOME_TOKEN: token }) }, encoding: 'utf8',
  });
  const lines = output.trim().split('\n');
  assert.deepEqual(lines, [`::add-mask::${token}`, ...new Set([encoded, encoded.replace(/=+$/, '')].map((form) => `::add-mask::${form}`)), 'dart-define: APP_BUILD_NUMBER, APP_ENV, FLAG, RELEASE_SHA, SOME_TOKEN']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).SOME_TOKEN, token);
});

test('a malformed secret stops the build without showing its content', (t) => {
  const dir = temporary(t);
  for (const secret of [token, `{"SOME_TOKEN": ${token}}`, JSON.stringify([token]), JSON.stringify({ [token]: 'x' }), JSON.stringify({ SOME_TOKEN: { nested: token } }), JSON.stringify({ SOME_TOKEN: `${token}\nx` })]) {
    const result = spawnSync('node', [script, 'write', join(dir, 'out.json'), '--config', join(dir, 'apps.json')], { env: { ...process.env, APP_ID: 'one', DART_DEFINES_JSON: secret }, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.ok(!`${result.stdout}${result.stderr}`.includes(token));
  }
});

test('short values are masked only in their encoded form', () => {
  assert.deepEqual(secretForms(JSON.stringify({ MODE: 'on' })), ['TU9ERT1vbg==', 'TU9ERT1vbg']);
  assert.deepEqual(secretForms(''), []);
});

test('shell-escaped Xcode build settings lose the encoded secret for every padding length', () => {
  for (const value of ['fake-token-1', 'fake-token-12', 'fake-token-123', '>>>>>>>>>>>>']) {
    const encoded = Buffer.from(`SOME_TOKEN=${value}`).toString('base64');
    for (const shown of [encoded, encoded.replace(/[+=]/g, '\\$&')]) {
      const forms = secretForms(JSON.stringify({ SOME_TOKEN: value }));
      const masked = forms.reduce((line, form) => line.split(form).join('***'), `export DART_DEFINES\\=QUJD,${shown},REVG`);
      assert.match(masked, /^export DART_DEFINES\\=QUJD,\*\*\*[\\=]*,REVG$/);
    }
  }
});

test('saved build logs lose the raw and encoded secret', (t) => {
  const dir = temporary(t);
  const log = join(dir, 'build.log');
  writeFileSync(log, `-Pdart-defines=${encoded},QUJD\n-DSOME_TOKEN=${token}\n`);
  runCli(['--dart-defines-env', 'DART_DEFINES_JSON', log], { DART_DEFINES_JSON: JSON.stringify({ SOME_TOKEN: token }) });
  assert.equal(readFileSync(log, 'utf8'), '-Pdart-defines=***,QUJD\n-DSOME_TOKEN=***\n');
});

test('the workflow changes nothing unless the caller opts in', () => {
  assert.match(workflow, /dart-defines:\n\s+type: boolean\n\s+default: false/);
  const uses = workflow.split('\n').filter((line) => line.includes('secrets.DART_DEFINES_JSON'));
  assert.equal(uses.length, 3);
  for (const line of uses) assert.match(line, /inputs\.dart-defines && secrets\.DART_DEFINES_JSON \|\| ''/);
  assert.equal((workflow.match(/if \[\[ "\$PASS_DART_DEFINES" == true \]\]; then\n.*dart-defines\.mjs" write "\$defines_file".*\n\s+args\+=\(--dart-define-from-file="\$defines_file"\)\n\s+fi/g) || []).length, 2);
  assert.ok(!/--dart-define=/.test(workflow));
  assert.equal((workflow.match(/if: always\(\) && inputs\.dart-defines/g) || []).length, 2);
});
