import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  MARKER_BEGIN,
  MARKER_END,
  checkHarness,
  installHooks,
  syncHarness,
} from '../harness/scripts/baynex-harness.mjs';
import { runQualityGate } from '../harness/scripts/quality-gate.mjs';
import { selectPrForReview } from '../harness/scripts/select-pr-review.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const HARNESS_CLI = join(REPO_ROOT, 'harness/scripts/baynex-harness.mjs');

function initGitRepo(dir, branch = 'main') {
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=External Tester', '-c', 'user.email=tester@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  git('init', '-b', branch);
  return git;
}

test('external repo lifecycle: init -> project edits -> sync (non-destructive) -> check -> quality-gate', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'baynex-harness-lifecycle-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'external-app');
  const kitCopy = join(base, 'harness-source');
  await mkdir(join(target, 'lib'), { recursive: true });
  await mkdir(join(target, 'src'), { recursive: true });
  await writeFile(join(target, 'lib/main.dart'), 'void main() { print("hello"); }\n');
  await writeFile(join(target, 'src/index.mjs'), 'export const greet = (name) => `hi ${name}`;\n');
  await cp(join(REPO_ROOT, 'harness'), kitCopy, { recursive: true });

  const git = initGitRepo(target);
  git('add', '.');
  git('commit', '-qm', 'initial');

  // 1. init with default kit repository (koikenosalmon/baynex-agent-skills@main)
  const initOut = execFileSync(
    process.execPath,
    [
      HARNESS_CLI,
      'init',
      '--target',
      target,
      '--project-name',
      'External App',
      '--project-id',
      'proj_ext_1',
      '--document-id',
      'doc_spec_1',
      '--repository-id',
      'external-app',
    ],
    { encoding: 'utf8' },
  );
  const initResult = JSON.parse(initOut);
  assert.equal(initResult.ok, true);
  assert.equal(initResult.mode, 'init');
  assert.equal(initResult.workflowStatus, 'created');

  const initialAgents = await readFile(join(target, 'AGENTS.md'), 'utf8');
  assert.match(initialAgents, /proj_ext_1/);
  assert.match(initialAgents, /koikenosalmon\/baynex-agent-skills@main/);
  assert.ok(initialAgents.includes(MARKER_BEGIN));
  assert.ok(initialAgents.includes(MARKER_END));

  const initialWorkflow = await readFile(join(target, '.github/workflows/decisions-pr-review.yml'), 'utf8');
  assert.match(
    initialWorkflow,
    /uses:\s*koikenosalmon\/baynex-agent-skills\/\.github\/workflows\/decisions-pr-review\.yml@main/,
  );
  assert.match(initialWorkflow, /kit-repository:\s*koikenosalmon\/baynex-agent-skills/);
  assert.match(initialWorkflow, /kit-ref:\s*main/);
  assert.match(initialWorkflow, /secrets:\s*inherit/);

  for (const rel of [
    '.baynex/harness/COMMON_HARNESS.md',
    '.baynex/harness/CODE_STANDARDS_COMMON.md',
    '.baynex/harness/scripts/quality-gate.mjs',
    '.baynex/harness/skills/baynex-dev/SKILL.md',
    '.baynex/harness/skills/baynex-dev/LICENSE-pstack.txt',
    '.agents/skills/baynex-dev/SKILL.md',
    '.claude/skills/baynex-dev/SKILL.md',
    '.review-lint.json',
  ]) {
    assert.ok((await stat(join(target, rel))).isFile(), `missing synced file: ${rel}`);
  }

  // 2. Append project-specific prose outside managed block, customize .review-lint.json and workflow
  const customHeader = '<!-- project-custom-header -->\n';
  const customFooter = '\n## Project Specific Rules\n\n- Keep deployment script untouched.\n';
  await writeFile(join(target, 'AGENTS.md'), `${customHeader}${initialAgents}${customFooter}`, 'utf8');
  const initialClaude = await readFile(join(target, 'CLAUDE.md'), 'utf8');
  await writeFile(join(target, 'CLAUDE.md'), `${initialClaude}\n## Local Claude Notes\n- Keep me.\n`, 'utf8');
  await writeFile(join(target, '.review-lint.json'), JSON.stringify({ version: 1, prContextPaths: ['docs/custom/'] }, null, 2));
  await writeFile(join(target, '.github/workflows/decisions-pr-review.yml'), `${initialWorkflow}\n# project-custom-comment\n`, 'utf8');

  // 3. Upstream harness updates and re-sync must preserve all project-specific edits
  const upstreamCommon = await readFile(join(kitCopy, 'COMMON_HARNESS.md'), 'utf8');
  await writeFile(join(kitCopy, 'COMMON_HARNESS.md'), `${upstreamCommon}\n<!-- upstream-sync-marker -->\n`, 'utf8');

  const syncRes = await syncHarness({ mode: 'sync', target, sourceRoot: kitCopy, kitRef: 'v1' });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.workflowStatus, 'preserved_custom_workflow');

  const syncedAgents = await readFile(join(target, 'AGENTS.md'), 'utf8');
  assert.match(syncedAgents, /project-custom-header/);
  assert.match(syncedAgents, /Keep deployment script untouched/);
  assert.match(syncedAgents, /koikenosalmon\/baynex-agent-skills@v1/);

  const syncedClaude = await readFile(join(target, 'CLAUDE.md'), 'utf8');
  assert.match(syncedClaude, /Keep me\./);

  const syncedCommon = await readFile(join(target, '.baynex/harness/COMMON_HARNESS.md'), 'utf8');
  assert.match(syncedCommon, /upstream-sync-marker/);

  const syncedConfig = JSON.parse(await readFile(join(target, '.review-lint.json'), 'utf8'));
  assert.deepEqual(syncedConfig.prContextPaths, ['docs/custom/']);

  const syncedWorkflow = await readFile(join(target, '.github/workflows/decisions-pr-review.yml'), 'utf8');
  assert.match(syncedWorkflow, /# project-custom-comment/);

  // 4. check and quality-gate both pass
  const checked = await checkHarness({ target, sourceRoot: kitCopy });
  assert.equal(checked.ok, true, JSON.stringify(checked.errors));
  assert.equal(checked.qualityGate.ok, true);

  const gate = await runQualityGate({ target });
  assert.equal(gate.ok, true, JSON.stringify(gate.failures));
});

test('cross-owner workflow rendering, custom kit-repo override, and pre-commit hook enforcement', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'baynex-harness-hook-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'cross-owner-app');
  await mkdir(join(target, 'src'), { recursive: true });
  await writeFile(join(target, 'src/ok.mjs'), 'export const answer = 42;\n');
  const git = initGitRepo(target);
  git('add', '.');
  git('commit', '-qm', 'base');

  const initRes = await syncHarness({
    mode: 'init',
    target,
    kitRepo: 'example-org/baynex-agent-skills',
    kitRef: 'abcdef1234567890',
    baseBranch: 'develop',
    crossOwner: true,
  });
  assert.equal(initRes.ok, true);
  const wf = await readFile(join(target, '.github/workflows/decisions-pr-review.yml'), 'utf8');
  assert.match(wf, /uses:\s*example-org\/baynex-agent-skills\/\.github\/workflows\/decisions-pr-review\.yml@abcdef1234567890/);
  assert.match(wf, /kit-repository:\s*example-org\/baynex-agent-skills/);
  assert.match(wf, /kit-ref:\s*abcdef1234567890/);
  assert.match(wf, /base-branch:\s*develop/);
  assert.doesNotMatch(wf, /secrets:\s*inherit/);
  assert.match(wf, /BAYNEX_GEMINI_API_KEY:\s*\$\{\{\s*secrets\.BAYNEX_GEMINI_API_KEY\s*\}\}/);

  // Install pre-commit hook and verify syntax error is blocked while valid commit succeeds
  const hookRes = await installHooks({ target });
  assert.equal(hookRes.status, 'installed');
  assert.equal(hookRes.hooksPathConfigured, true);

  await writeFile(join(target, 'src/broken.mjs'), 'export const bad = (\n');
  git('add', 'src/broken.mjs');
  const blocked = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'broken'], {
    cwd: target,
    encoding: 'utf8',
  });
  assert.notEqual(blocked.status, 0);

  await writeFile(join(target, 'src/broken.mjs'), 'export const good = 1;\n');
  git('add', 'src/broken.mjs');
  const allowed = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'fixed'], {
    cwd: target,
    encoding: 'utf8',
  });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test('select-pr-review resolves portable review-lint parser inside baynex-agent-skills layout', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'baynex-harness-select-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const extRepo = join(base, 'consumer');
  await mkdir(join(extRepo, 'src'), { recursive: true });
  await writeFile(join(extRepo, 'src/app.ts'), 'export const v = 1;\n');
  const git = initGitRepo(extRepo, 'main');
  git('add', '.');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  await writeFile(join(extRepo, 'src/app.ts'), 'export const v = 2;\n');
  git('add', 'src/app.ts');
  git('commit', '-qm', 'update');
  const headSha = git('rev-parse', 'HEAD');

  const binDir = join(base, 'fake-bin');
  await mkdir(binDir, { recursive: true });
  const fakeGh = join(binDir, 'gh');
  const prPayload = {
    number: 7,
    updated_at: new Date().toISOString(),
    state: 'open',
    draft: false,
    body: '## Decisions review context\n- `docs/review-context/guide.md`\n',
    base: { ref: 'main', sha: baseSha },
    head: { sha: headSha, repo: { full_name: 'example-org/consumer' } },
  };
  await writeFile(
    fakeGh,
    `#!/bin/sh
case "$2" in
  */status*) printf '{"statuses":[]}' ;;
  *"pulls?"*) printf '[%s]' "$FAKE_PR_JSON" ;;
  *) printf '%s' "$FAKE_PR_JSON" ;;
esac
`,
  );
  await chmod(fakeGh, 0o755);

  const ghOutput = join(base, 'gh-output');
  const contextFile = join(base, 'pr-context.json');
  await writeFile(ghOutput, '');

  const selected = await selectPrForReview(
    {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GITHUB_REPOSITORY: 'example-org/consumer',
      GITHUB_REF: 'refs/heads/main',
      REVIEW_BASE_BRANCH: 'main',
      PR_CONTEXT_FILE: contextFile,
      GITHUB_OUTPUT: ghOutput,
      FAKE_PR_JSON: JSON.stringify(prPayload),
    },
    { cwd: extRepo },
  );
  assert.equal(selected.number, 7);
  assert.equal(selected.base, baseSha);
  assert.equal(selected.head, headSha);
  assert.deepEqual(JSON.parse(await readFile(contextFile, 'utf8')), ['docs/review-context/guide.md']);
});
