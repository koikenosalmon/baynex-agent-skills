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

test('non-Baynex virtual repo UI/UX self-review kit: init -> sync -> check -> search.py -> reject --design-system -> quality-gate', async (t) => {
  const rulesSrc = await readFile(join(REPO_ROOT, 'review-lint/lib/rules.mjs'), 'utf8');
  assert.match(rulesSrc, /export const RUBRIC_VERSION = '2\.3\.0';/);
  const layersSrc = await readFile(join(REPO_ROOT, 'review-lint/lib/review-layers.mjs'), 'utf8');
  assert.match(layersSrc, /\['presentation',\s*\[[^\]]*'pages'[^\]]*\]/);
  assert.match(layersSrc, /loading, empty and recoverable error states/);
  assert.match(layersSrc, /touch target/);
  assert.match(layersSrc, /non-blocking/);

  const base = await mkdtemp(join(tmpdir(), 'baynex-ui-review-e2e-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'non-baynex-app');
  await mkdir(join(target, 'lib/screens'), { recursive: true });
  await mkdir(join(target, 'src/pages'), { recursive: true });
  await writeFile(join(target, 'lib/screens/home_screen.dart'), 'class HomeScreen {}\n');
  await writeFile(join(target, 'src/pages/index.tsx'), 'export default function Page() { return null; }\n');

  const git = initGitRepo(target);
  git('add', '.');
  git('commit', '-qm', 'initial');

  const initOut = execFileSync(
    process.execPath,
    [
      HARNESS_CLI,
      'init',
      '--target',
      target,
      '--project-name',
      'Non-Baynex Consumer',
      '--project-id',
      'proj_consumer_1',
      '--document-id',
      'doc_consumer_1',
      '--repository-id',
      'non-baynex-app',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(initOut).ok, true);

  const syncOut = execFileSync(process.execPath, [HARNESS_CLI, 'sync', '--target', target], { encoding: 'utf8' });
  assert.equal(JSON.parse(syncOut).ok, true);

  const checkOut = execFileSync(process.execPath, [HARNESS_CLI, 'check', '--target', target], { encoding: 'utf8' });
  const checkRes = JSON.parse(checkOut);
  assert.equal(checkRes.ok, true, JSON.stringify(checkRes.errors));

  const syncedSearchPy = join(target, '.baynex/harness/skills/baynex-dev/ui-review/scripts/search.py');
  const searchInfo = await stat(syncedSearchPy);
  assert.ok(searchInfo.isFile(), 'synced search.py missing');
  assert.notEqual(searchInfo.mode & 0o111, 0, 'synced search.py must preserve executable bit');

  for (const forbidden of [
    '.baynex/harness/skills/baynex-dev/ui-review/scripts/design_system.py',
    '.baynex/harness/skills/baynex-dev/ui-review/scripts/preview.py',
    '.baynex/harness/skills/baynex-dev/ui-review/data/styles.csv',
    '.baynex/harness/skills/baynex-dev/ui-review/data/google-fonts.csv',
  ]) {
    assert.equal(await stat(join(target, forbidden)).catch(() => null), null, `forbidden asset synced: ${forbidden}`);
  }

  const runSearch = (args) =>
    spawnSync('python3', [syncedSearchPy, ...args], {
      cwd: target,
      encoding: 'utf8',
    });

  const uxRes = runSearch(['loading error touch target', '--domain', 'ux', '--json']);
  assert.equal(uxRes.status, 0, uxRes.stderr);
  const uxJson = JSON.parse(uxRes.stdout);
  assert.equal(uxJson.domain, 'ux');
  assert.ok(uxJson.count > 0, 'expected ux domain search results');

  const flutterRes = runSearch(['navigation state accessibility', '--stack', 'flutter', '--json']);
  assert.equal(flutterRes.status, 0, flutterRes.stderr);
  const flutterJson = JSON.parse(flutterRes.stdout);
  assert.equal(flutterJson.stack, 'flutter');
  assert.ok(flutterJson.count > 0, 'expected flutter stack search results');

  const nextjsRes = runSearch(['loading error form', '--stack', 'nextjs', '--json']);
  assert.equal(nextjsRes.status, 0, nextjsRes.stderr);
  const nextjsJson = JSON.parse(nextjsRes.stdout);
  assert.equal(nextjsJson.stack, 'nextjs');
  assert.ok(nextjsJson.count > 0, 'expected nextjs stack search results');

  const rejectedDs = runSearch(['dashboard', '--design-system']);
  assert.notEqual(rejectedDs.status, 0, '--design-system must be rejected');
  assert.match(rejectedDs.stderr, /unrecognized arguments: --design-system/);

  const gateOut = execFileSync(
    process.execPath,
    [join(target, '.baynex/harness/scripts/quality-gate.mjs'), '--target', target, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(gateOut).ok, true);

  // Verify synced MCP judgment-AI design review CLI, template, and R-COP-09 / R-LAY-14 guides.
  const syncedDesignCli = join(target, '.baynex/harness/scripts/design-review.mjs');
  const designCliInfo = await stat(syncedDesignCli);
  assert.ok(designCliInfo.isFile(), 'synced design-review.mjs missing');
  assert.notEqual(designCliInfo.mode & 0o111, 0, 'synced design-review.mjs must preserve executable bit');

  const designHelpOut = execFileSync(process.execPath, [syncedDesignCli, '--help'], {
    cwd: target,
    encoding: 'utf8',
  });
  assert.match(designHelpOut, /Usage: design-review\.mjs/);
  assert.match(designHelpOut, /--image <path>/);
  assert.match(designHelpOut, /--stage <stage>/);
  assert.match(designHelpOut, /--serve-mcp/);

  const syncedDesignMcp = join(target, '.baynex/harness/scripts/design-review-mcp.mjs');
  const designMcpInfo = await stat(syncedDesignMcp);
  assert.ok(designMcpInfo.isFile(), 'synced design-review-mcp.mjs missing');
  assert.notEqual(designMcpInfo.mode & 0o111, 0, 'synced design-review-mcp.mjs must preserve executable bit');

  const designMcpHelpOut = execFileSync(process.execPath, [syncedDesignMcp, '--help'], {
    cwd: target,
    encoding: 'utf8',
  });
  assert.match(designMcpHelpOut, /Usage: design-review-mcp\.mjs/);
  assert.match(designMcpHelpOut, /review_design/);
  assert.match(designMcpHelpOut, /list_design_reviews/);

  const mcpProbe = spawnSync(
    process.execPath,
    [syncedDesignMcp],
    {
      cwd: target,
      input: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        '',
      ].join('\n'),
      encoding: 'utf8',
    },
  );
  assert.equal(mcpProbe.status, 0, mcpProbe.stderr);
  const mcpResponses = mcpProbe.stdout.trim().split('\n').map((line) => JSON.parse(line));
  const toolsList = mcpResponses.find((r) => r.id === 2)?.result?.tools || [];
  const reviewTool = toolsList.find((tool) => tool.name === 'review_design');
  assert.ok(reviewTool, 'design-review-mcp.mjs must expose review_design');
  assert.ok(toolsList.some((tool) => tool.name === 'list_design_reviews'), 'design-review-mcp.mjs must expose list_design_reviews');
  assert.ok(reviewTool.inputSchema?.properties?.imagePaths, 'review_design schema must expose imagePaths');
  assert.ok(reviewTool.inputSchema?.properties?.imageFiles, 'review_design schema must expose imageFiles');

  const syncedMcpTpl = JSON.parse(
    await readFile(join(target, '.baynex/harness/templates/mcp-design-review.json'), 'utf8'),
  );
  assert.equal(
    syncedMcpTpl.mcpServers['baynex-design-review']?.args?.[0],
    '.baynex/harness/scripts/design-review-mcp.mjs',
    'synced mcp-design-review.json must invoke standalone design-review-mcp.mjs',
  );

  for (const guideRel of [
    '.baynex/harness/DESIGN_REVIEW_MCP.md',
    '.baynex/harness/skills/baynex-dev/playbooks/ui-self-review.md',
  ]) {
    const text = await readFile(join(target, guideRel), 'utf8');
    assert.ok(text.includes('R-COP-09'), `${guideRel}: missing R-COP-09`);
    assert.ok(text.includes('R-LAY-14'), `${guideRel}: missing R-LAY-14`);
  }
});
