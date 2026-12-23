import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeReleaseVersion, resolveReleaseVersion } from './release-version.mjs';

const scriptPath = fileURLToPath(new URL('./release-version.mjs', import.meta.url));
const repoRoot = join(dirname(scriptPath), '..', '..');

test('normalizeReleaseVersion accepts strict versions and strips a single leading v', () => {
  const cases = [
    ['1.4.0', '1.4.0'],
    ['v1.4.0', '1.4.0'],
    ['1.2', '1.2'],
    ['v1.2', '1.2'],
    ['1.2.3.4', '1.2.3.4'],
    ['v1.2.3.4', '1.2.3.4'],
    ['1.2.3+4', '1.2.3+4'],
    ['v1.2.3+build.4', '1.2.3+build.4'],
    ['1.2.3-beta.1', '1.2.3-beta.1'],
    ['v1.2.3-rc.1', '1.2.3-rc.1'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeReleaseVersion(input), expected, input);
  }
});

test('normalizeReleaseVersion rejects non-version branch names and malformed values', () => {
  const invalid = [
    undefined,
    null,
    123,
    '',
    '7',
    'v7',
    'main-up-to-pr534',
    'anything-goes',
    'release/1.4.0',
    '1.2.3.4.5',
    '1.2.',
    '.1.2',
    'V1.4.0',
    'vv1.4.0',
    '1.2.3/extra',
    ' 1.4.0',
    '1.4.0 ',
    '1.4.0\n',
    '1.2.3-beta 1',
    '1.2.3-alpha+build',
  ];
  for (const input of invalid) {
    assert.equal(normalizeReleaseVersion(input), '', String(input));
  }
});

test('resolveReleaseVersion trusts baynex.branch when present', () => {
  assert.equal(resolveReleaseVersion({ baynex: { branch: { kind: 'release', version: '1.4.0' } } }, 'release/main-up-to-pr534'), '1.4.0');
  assert.equal(resolveReleaseVersion({ baynex: { branch: { kind: 'release', version: 'v1.4.0' } } }, 'qa'), '1.4.0');
  assert.equal(resolveReleaseVersion({ baynex: { branch: { kind: 'release', version: 'main-up-to-pr534' } } }, 'release/1.4.0'), '');
  assert.equal(resolveReleaseVersion({ baynex: { branch: { kind: 'release', version: null } } }, 'release/1.4.0'), '');
  assert.equal(resolveReleaseVersion({ baynex: { branch: { kind: 'qa', version: '1.4.0' } } }, 'release/1.4.0'), '');
  assert.equal(resolveReleaseVersion({ baynex: { branch: { kind: 'feature', version: null } } }, 'release/1.4.0'), '');
});

test('resolveReleaseVersion falls back to BRANCH release/* when baynex.branch is absent', () => {
  assert.equal(resolveReleaseVersion({}, 'release/1.4.0'), '1.4.0');
  assert.equal(resolveReleaseVersion({}, 'release/v1.4.0'), '1.4.0');
  assert.equal(resolveReleaseVersion({}, 'release/1.2.3+4'), '1.2.3+4');
  assert.equal(resolveReleaseVersion({}, 'release/1.2.3-beta.1'), '1.2.3-beta.1');
  assert.equal(resolveReleaseVersion({}, 'release/1.2'), '1.2');
  assert.equal(resolveReleaseVersion({ baynex: { mode: 'baynex' } }, 'release/1.4.0'), '1.4.0');
  assert.equal(resolveReleaseVersion(undefined, 'release/main-up-to-pr534'), '');
  assert.equal(resolveReleaseVersion(undefined, 'release/anything-goes'), '');
  assert.equal(resolveReleaseVersion(undefined, 'release/7'), '');
  assert.equal(resolveReleaseVersion(undefined, 'qa'), '');
  assert.equal(resolveReleaseVersion(undefined, 'main'), '');
});

test('CLI prints validated version or empty output for --config and fallback cases', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'release-version-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const releaseConfig = join(dir, 'release.json');
  await writeFile(releaseConfig, JSON.stringify({ baynex: { branch: { kind: 'release', version: 'v2.3.1' } } }));
  assert.equal(
    execFileSync('node', [scriptPath, '--config', releaseConfig], {
      env: { ...process.env, BRANCH: 'release/main-up-to-pr534' },
      encoding: 'utf8',
    }),
    '2.3.1\n',
  );

  const nonReleaseConfig = join(dir, 'qa.json');
  await writeFile(nonReleaseConfig, JSON.stringify({ baynex: { branch: { kind: 'qa', version: '2.3.1' } } }));
  assert.equal(
    execFileSync('node', [scriptPath, '--config', nonReleaseConfig], {
      env: { ...process.env, BRANCH: 'release/2.3.1' },
      encoding: 'utf8',
    }),
    '',
  );

  const plainConfig = join(dir, 'apps.json');
  await writeFile(plainConfig, JSON.stringify({ apps: [] }));
  assert.equal(
    execFileSync('node', [scriptPath, '--config', plainConfig], {
      env: { ...process.env, BRANCH: 'release/1.5.0-rc.2' },
      encoding: 'utf8',
    }),
    '1.5.0-rc.2\n',
  );
  assert.equal(
    execFileSync('node', [scriptPath, '--config', plainConfig], {
      env: { ...process.env, BRANCH: 'release/main-up-to-pr534' },
      encoding: 'utf8',
    }),
    '',
  );

  const missingConfig = join(dir, 'missing.json');
  assert.equal(
    execFileSync('node', [scriptPath, '--config', missingConfig], {
      env: { ...process.env, BRANCH: 'release/v1.2' },
      encoding: 'utf8',
    }),
    '1.2\n',
  );
});

test('app-distribution.yml uses release-version.mjs instead of raw BRANCH#release/', async () => {
  const workflow = await readFile(join(repoRoot, '.github/workflows/app-distribution.yml'), 'utf8');
  assert.ok(!workflow.includes('${BRANCH#release/}'), 'must not pass raw BRANCH#release/ as --build-name');
  assert.equal((workflow.match(/scripts\/release-version\.mjs/g) || []).length, 2, 'both Android and iOS jobs must call release-version.mjs');
  assert.equal((workflow.match(/if \[\[ -n "\$build_name" \]\]; then args\+=\(--build-name="\$build_name"\); fi/g) || []).length, 2, 'both jobs must add --build-name only when non-empty');
});
