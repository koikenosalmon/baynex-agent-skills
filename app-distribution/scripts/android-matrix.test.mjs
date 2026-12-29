import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/app-distribution.yml', import.meta.url), 'utf8');
const job = (name, next) => workflow.slice(workflow.indexOf(`\n  ${name}:\n`), next ? workflow.indexOf(`\n  ${next}:\n`) : undefined);
const filterFor = output => workflow.split('\n').find(line => line.includes(`s/^/${output}=/`)).match(/jq -c '([^']+)'/)[1];
const indices = (output, apps) => JSON.parse(execFileSync('jq', ['-c', filterFor(output)], { input: JSON.stringify({ apps }), encoding: 'utf8' }));

test('Android builds only the apps that have a package, by their position in apps.json', () => {
  const app = androidPackage => ({ id: 'x', androidPackage });
  const cases = [
    [[app('a.one'), app('a.two'), { id: 'ios-only' }], [0, 1]],
    [[{ id: 'ios-only' }, app(null), app('a.two'), app(''), app(' '), app('a.one')], [2, 5]],
    [[{ id: 'ios-only' }], []],
    [[], []],
  ];
  for (const [apps, expected] of cases) {
    assert.deepEqual(indices('android_matrix', apps), expected);
    assert.deepEqual(indices('matrix', apps), apps.map((_, index) => index), 'iOS still builds every app');
  }
});

test('the paid Android job starts for at least one app and runs at most two copies at a time', () => {
  const android = job('android', 'ios'), ios = job('ios');
  assert.match(android, /\n    if: [^\n]*needs\.detect\.outputs\.android_matrix != '\[\]'[^\n]*\n    runs-on: ubicloud-standard-2\n/);
  assert.match(android, /\n      max-parallel: 2\n      matrix:\n        index: \$\{\{ fromJSON\(needs\.detect\.outputs\.android_matrix\) \}\}\n/);
  assert.match(ios, /index: \$\{\{ fromJSON\(needs\.detect\.outputs\.matrix\) \}\}/);
  assert.match(workflow, /\n      android_matrix: \$\{\{ steps\.config\.outputs\.android_matrix \}\}\n/);
});
