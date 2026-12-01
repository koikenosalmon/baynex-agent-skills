import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  formatStepSummary,
  isFullFallbackPath,
  isNodeTestFile,
  parseGitDiffNameStatusZ,
  planAffectedCi,
  stripJsComments,
} from './affected-tests.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SELECTOR_CLI = fileURLToPath(new URL('./affected-tests.mjs', import.meta.url));

function initGitRepo(dir, branch = 'main') {
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=CI Tester', '-c', 'user.email=tester@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  git('init', '-b', branch);
  return git;
}

test('stripJsComments removes line and block comments while keeping URL strings and regex literals intact', () => {
  const input = [
    '// import "./commented-out.mjs";',
    'const url = "https://example.com/a//b";',
    'const re = /[^`\'"\\n]+/g;',
    '// join(REPO_ROOT, "fake-dir")',
    '/* block comment with import "./ignored.mjs" */',
    "import { ok } from './real.mjs';",
  ].join('\n');
  const cleaned = stripJsComments(input);
  assert.doesNotMatch(cleaned, /commented-out/);
  assert.doesNotMatch(cleaned, /REPO_ROOT/);
  assert.doesNotMatch(cleaned, /ignored\.mjs/);
  assert.match(cleaned, /https:\/\/example\.com\/a\/\/b/);
  assert.match(cleaned, /\.\/real\.mjs/);
});

test('parseGitDiffNameStatusZ parses NUL-delimited statuses including deletes and renames', () => {
  const raw = 'M\0scripts/a.mjs\0D\0scripts/removed.mjs\0R100\0old/file.mjs\0new/file.mjs\0';
  const parsed = parseGitDiffNameStatusZ(raw);
  assert.deepEqual(
    parsed.map(({ status, path }) => ({ status, path })),
    [
      { status: 'M', path: 'scripts/a.mjs' },
      { status: 'D', path: 'scripts/removed.mjs' },
      { status: 'D', path: 'old/file.mjs' },
      { status: 'A', path: 'new/file.mjs' },
    ],
  );
});

test('isNodeTestFile and isFullFallbackPath classify files accurately', () => {
  assert.equal(isNodeTestFile('scripts/ci/affected-tests.test.mjs'), true);
  assert.equal(isNodeTestFile('test/baynex-mcp-stdio.test.mjs'), true);
  assert.equal(isNodeTestFile('app-distribution/scripts/baynex-test-helpers.mjs'), false);
  assert.equal(isNodeTestFile('scripts/ci/affected-tests.mjs'), false);

  assert.equal(isFullFallbackPath('package.json'), true);
  assert.equal(isFullFallbackPath('package-lock.json'), true);
  assert.equal(isFullFallbackPath('.github/workflows/ci.yml'), true);
  assert.equal(isFullFallbackPath('.github/actionlint.yaml'), true);
  assert.equal(isFullFallbackPath('.github/workflows/other-ci.yml'), true);
  assert.equal(isFullFallbackPath('scripts/ci/affected-tests.mjs'), true);

  assert.equal(isFullFallbackPath('scripts/ci/affected-tests.test.mjs'), false);
  assert.equal(isFullFallbackPath('.github/workflows/app-distribution.yml'), false);
  assert.equal(isFullFallbackPath('.github/workflows/decisions-pr-review.yml'), false);
  assert.equal(isFullFallbackPath('scripts/baynex-mcp-stdio.mjs'), false);
});

test('selective mode narrows checks and tests via static import and reference reverse lookup', async () => {
  // 1. Isolated MCP adapter change -> only baynex-mcp-stdio test, no validate-distribution.
  const mcpPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'scripts/baynex-mcp-stdio.mjs' }],
  });
  assert.equal(mcpPlan.mode, 'selective');
  assert.equal(mcpPlan.runValidateDistribution, false);
  assert.deepEqual(mcpPlan.checkFiles, ['scripts/baynex-mcp-stdio.mjs']);
  assert.deepEqual(mcpPlan.testFiles, ['test/baynex-mcp-stdio.test.mjs']);

  // 2. Isolated app-distribution script -> its test + validate-distribution test & check.
  const platformsPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'app-distribution/scripts/platforms.mjs' }],
  });
  assert.equal(platformsPlan.mode, 'selective');
  assert.equal(platformsPlan.runValidateDistribution, true);
  assert.deepEqual(platformsPlan.testFiles, [
    'app-distribution/scripts/platforms.test.mjs',
    'scripts/validate-distribution.test.mjs',
  ]);

  // 3. Shared app-distribution module -> transitive reverse lookup includes cli-stdout and bootstrap tests.
  const oidcPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'app-distribution/scripts/baynex-oidc.mjs' }],
  });
  assert.equal(oidcPlan.mode, 'selective');
  assert.equal(oidcPlan.runValidateDistribution, true);
  assert.ok(oidcPlan.testFiles.includes('app-distribution/scripts/baynex-oidc.test.mjs'));
  assert.ok(oidcPlan.testFiles.includes('app-distribution/scripts/apple-credentials.test.mjs'));
  assert.ok(oidcPlan.testFiles.includes('app-distribution/scripts/resolve-config.test.mjs'));
  assert.ok(oidcPlan.testFiles.includes('app-distribution/scripts/cli-stdout.test.mjs'));
  assert.ok(oidcPlan.testFiles.includes('app-distribution/bootstrap.test.mjs'));
  assert.equal(oidcPlan.testFiles.includes('test/baynex-mcp-stdio.test.mjs'), false);
  assert.equal(oidcPlan.testFiles.includes('test/common-harness.test.mjs'), false);

  // 4. Non-JS scripts referenced by tests via path/URL strings.
  const rubyPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'app-distribution/scripts/ios-project-signing.rb' }],
  });
  assert.equal(rubyPlan.mode, 'selective');
  assert.ok(rubyPlan.testFiles.includes('app-distribution/scripts/ios-project-signing.test.mjs'));

  const shellPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'app-distribution/scripts/capped-log.sh' }],
  });
  assert.equal(shellPlan.mode, 'selective');
  assert.ok(shellPlan.testFiles.includes('app-distribution/scripts/build-hang-guards.test.mjs'));

  // 5. Harness script -> harness + ops + distribution tests only.
  const opsPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'harness/scripts/ops-check.mjs' }],
  });
  assert.equal(opsPlan.mode, 'selective');
  assert.equal(opsPlan.runValidateDistribution, true);
  assert.deepEqual(opsPlan.testFiles, [
    'scripts/validate-distribution.test.mjs',
    'test/common-harness.test.mjs',
    'test/ops-automation-pack.test.mjs',
  ]);

  // 6. Reusable workflow -> workflow guard tests + distribution validator.
  const wfPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: '.github/workflows/app-distribution.yml' }],
  });
  assert.equal(wfPlan.mode, 'selective');
  assert.equal(wfPlan.runValidateDistribution, true);
  assert.ok(wfPlan.testFiles.includes('app-distribution/scripts/build-hang-guards.test.mjs'));
  assert.ok(wfPlan.testFiles.includes('app-distribution/scripts/signing-placement.test.mjs'));
  assert.ok(wfPlan.testFiles.includes('app-distribution/scripts/ios-signing.test.mjs'));
  assert.ok(wfPlan.testFiles.includes('scripts/validate-distribution.test.mjs'));

  // 7. Selector's own unit test -> runs only itself.
  const selfTestPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'scripts/ci/affected-tests.test.mjs' }],
  });
  assert.equal(selfTestPlan.mode, 'selective');
  assert.equal(selfTestPlan.runValidateDistribution, false);
  assert.deepEqual(selfTestPlan.testFiles, ['scripts/ci/affected-tests.test.mjs']);
});

test('safe fallbacks trigger full execution for shared configs, deletions, unmapped files, push, and dispatch full', async () => {
  for (const file of [
    'package.json',
    'package-lock.json',
    '.github/workflows/ci.yml',
    '.github/actionlint.yaml',
    'scripts/ci/affected-tests.mjs',
  ]) {
    const plan = await planAffectedCi({
      repoRoot: REPO_ROOT,
      event: 'pull_request',
      changedEntries: [{ status: 'M', path: file }],
    });
    assert.equal(plan.mode, 'full', `${file} must trigger full`);
    assert.equal(plan.reason, 'shared_config_or_ci_change', file);
    assert.deepEqual(plan.fallbackTriggerFiles, [file]);
  }

  const deletedPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'D', path: 'scripts/baynex-mcp-stdio.mjs' }],
  });
  assert.equal(deletedPlan.mode, 'full');
  assert.equal(deletedPlan.reason, 'deleted_files');
  assert.deepEqual(deletedPlan.deletedFiles, ['scripts/baynex-mcp-stdio.mjs']);

  const unmappedPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [{ status: 'M', path: 'README.md' }],
  });
  assert.equal(unmappedPlan.mode, 'full');
  assert.equal(unmappedPlan.reason, 'unmapped_changed_files');
  assert.deepEqual(unmappedPlan.unmappedFiles, ['README.md']);

  const mixedWithUnmapped = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [
      { status: 'M', path: 'scripts/baynex-mcp-stdio.mjs' },
      { status: 'A', path: 'docs/untracked-guide.md' },
    ],
  });
  assert.equal(mixedWithUnmapped.mode, 'full');
  assert.equal(mixedWithUnmapped.reason, 'unmapped_changed_files');
  assert.deepEqual(mixedWithUnmapped.unmappedFiles, ['docs/untracked-guide.md']);

  const pushPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'push',
    changedEntries: [{ status: 'M', path: 'scripts/baynex-mcp-stdio.mjs' }],
  });
  assert.equal(pushPlan.mode, 'full');
  assert.equal(pushPlan.reason, 'push_event');

  const dispatchFull = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'workflow_dispatch',
    full: true,
    changedEntries: [{ status: 'M', path: 'scripts/baynex-mcp-stdio.mjs' }],
  });
  assert.equal(dispatchFull.mode, 'full');
  assert.equal(dispatchFull.reason, 'workflow_dispatch_full');

  const dispatchSelective = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'workflow_dispatch',
    full: false,
    changedEntries: [{ status: 'M', path: 'scripts/baynex-mcp-stdio.mjs' }],
  });
  assert.equal(dispatchSelective.mode, 'selective');
  assert.deepEqual(dispatchSelective.testFiles, ['test/baynex-mcp-stdio.test.mjs']);

  const emptyPlan = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    changedEntries: [],
  });
  assert.equal(emptyPlan.mode, 'full');
  assert.equal(emptyPlan.reason, 'empty_diff');

  const missingBase = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    base: '',
    baseRef: '',
  });
  assert.equal(missingBase.mode, 'full');
  assert.equal(missingBase.reason, 'missing_base_ref');

  const badBase = await planAffectedCi({
    repoRoot: REPO_ROOT,
    event: 'pull_request',
    base: '0000000000000000000000000000000000000000',
    baseRef: 'does-not-exist-branch',
  });
  assert.equal(badBase.mode, 'full');
  assert.equal(badBase.reason, 'unresolvable_base_ref');
});

test('CLI end-to-end on real git repo: selective execution skips unrelated test, deletion falls back to full', async (t) => {
  const baseDir = await mkdtemp(join(tmpdir(), 'ci-diff-e2e-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const repo = join(baseDir, 'repo');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, 'test'), { recursive: true });

  await writeFile(
    join(repo, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      type: 'module',
      scripts: {
        check: 'node --check src/alpha.mjs && node --check src/beta.mjs',
        test: 'node --test',
      },
    }),
  );
  await writeFile(join(repo, 'src/shared.mjs'), 'export const value = 1;\n');
  await writeFile(join(repo, 'src/alpha.mjs'), "import { value } from './shared.mjs';\nexport const alpha = () => value + 1;\n");
  await writeFile(join(repo, 'src/beta.mjs'), 'export const beta = () => 99;\n');
  await writeFile(
    join(repo, 'test/alpha.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { alpha } from '../src/alpha.mjs';\ntest('alpha', () => assert.equal(alpha(), 2));\n",
  );
  await writeFile(
    join(repo, 'test/beta.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { beta } from '../src/beta.mjs';\ntest('beta fails if executed', () => assert.equal(beta(), -1));\n",
  );

  const git = initGitRepo(repo, 'main');
  git('add', '.');
  git('commit', '-qm', 'initial commit');
  const baseSha = git('rev-parse', 'HEAD');

  // Create PR branch modifying src/shared.mjs (affects alpha only, NOT beta).
  git('checkout', '-b', 'feat/update-shared');
  await writeFile(join(repo, 'src/shared.mjs'), 'export const value = 1; // touched\n');
  git('add', 'src/shared.mjs');
  git('commit', '-qm', 'touch shared');

  const planFile = join(baseDir, 'plan.json');
  const ghOutput = join(baseDir, 'gh-output.txt');
  const summaryFile = join(baseDir, 'summary.md');

  execFileSync(
    process.execPath,
    [
      SELECTOR_CLI,
      'plan',
      '--repo-root',
      repo,
      '--event',
      'pull_request',
      '--base',
      baseSha,
      '--head',
      'HEAD',
      '--plan-file',
      planFile,
      '--github-output',
      ghOutput,
      '--summary-file',
      summaryFile,
    ],
    { encoding: 'utf8' },
  );

  const plan = JSON.parse(await readFile(planFile, 'utf8'));
  assert.equal(plan.mode, 'selective');
  assert.deepEqual(plan.changedFiles, ['src/shared.mjs']);
  assert.deepEqual(plan.checkFiles, ['src/alpha.mjs', 'src/shared.mjs']);
  assert.deepEqual(plan.testFiles, ['test/alpha.test.mjs']);
  assert.equal(plan.totalTestCount, 2);

  const outputs = await readFile(ghOutput, 'utf8');
  assert.match(outputs, /^mode=selective$/m);
  assert.match(outputs, /^run_full=false$/m);
  assert.match(outputs, /^selected_test_count=1$/m);
  assert.match(outputs, /^total_test_count=2$/m);

  const summary = await readFile(summaryFile, 'utf8');
  assert.match(summary, /## CI Diff Selection Plan/);
  assert.match(summary, /\| Mode \| `selective` \|/);
  assert.match(summary, /`test\/alpha\.test\.mjs`/);

  // Execute selective checks & tests via CLI: must PASS because failing beta.test.mjs is skipped!
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  execFileSync(process.execPath, [SELECTOR_CLI, 'run-checks', '--repo-root', repo, '--plan-file', planFile], {
    encoding: 'utf8',
    env: childEnv,
  });
  const testOut = execFileSync(
    process.execPath,
    [SELECTOR_CLI, 'run-tests', '--repo-root', repo, '--plan-file', planFile],
    {
      encoding: 'utf8',
      env: childEnv,
    },
  );
  assert.match(testOut, /alpha/);
  assert.doesNotMatch(testOut, /beta fails if executed/);

  // Now delete src/beta.mjs on a commit -> must fall back to full mode!
  git('rm', '-q', 'src/beta.mjs');
  git('commit', '-qm', 'delete beta');

  const deletedPlan = await planAffectedCi({
    repoRoot: repo,
    event: 'pull_request',
    base: baseSha,
    head: 'HEAD',
  });
  assert.equal(deletedPlan.mode, 'full');
  assert.equal(deletedPlan.reason, 'deleted_files');
  assert.deepEqual(deletedPlan.deletedFiles, ['src/beta.mjs']);
  const fullSummary = formatStepSummary(deletedPlan);
  assert.match(fullSummary, /Fallback Trigger Files/);
  assert.match(fullSummary, /`src\/beta\.mjs`/);
});
