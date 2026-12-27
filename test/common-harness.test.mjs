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
import {
  isEligibleNormalPr,
  planPortablePrDecisionDispatches,
} from '../harness/scripts/dispatch-pr-decision-reviews.mjs';
import {
  CODE_DIFF_COMMENT_MARKER,
  formatCodeDiffReviewComment,
} from '../harness/scripts/format-pr-review-comment.mjs';
import { loadObservabilityGuard, scanObservability } from '../harness/scripts/observability-gate.mjs';
import {
  createBaynexErrorMonitor,
  createNodeErrorMonitorMiddleware,
  withBaynexErrorMonitor,
} from '../harness/templates/error-monitor/server/baynex-error-monitor.mjs';
import { createBaynexLogger } from '../harness/templates/error-monitor/server/telemetry/logger.mjs';
import { sanitizeFields, sanitizeRoute, sanitizeText } from '../harness/templates/error-monitor/server/telemetry/privacy.mjs';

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
  assert.match(rulesSrc, /export const RUBRIC_VERSION = '2\.8\.0';/);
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

  // Verify synced error-monitoring guide, SDK templates, and Mac resource guard CLI.
  for (const rel of [
    '.baynex/harness/ERROR_MONITORING_GUIDE.md',
    '.baynex/harness/templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md',
    '.baynex/harness/templates/error-monitor/flutter/baynex_error_monitor.dart',
    '.baynex/harness/templates/error-monitor/server/baynex-error-monitor.mjs',
    '.baynex/harness/templates/ops/github-actions-flutter-android-offload.yml',
  ]) {
    assert.ok((await stat(join(target, rel))).isFile(), `missing synced error-monitor/ops asset: ${rel}`);
  }
  const syncedMacGuard = join(target, '.baynex/harness/scripts/mac-resource-guard.mjs');
  const macGuardInfo = await stat(syncedMacGuard);
  assert.ok(macGuardInfo.isFile(), 'synced mac-resource-guard.mjs missing');
  assert.notEqual(macGuardInfo.mode & 0o111, 0, 'synced mac-resource-guard.mjs must preserve executable bit');
});

test('server error-monitor SDK template redacts PII/secrets, enforces cooldown & upstream thresholds, and wraps Workers/Node safely', async () => {
  const sent = [];
  const fakeFetch = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 202 };
  };

  const fakeToken = `bxem_${'A1b2C3d4E5f6G7h8'}`;
  const fakeBearer = `Bearer ${'z'.repeat(24)}`;
  const monitor = createBaynexErrorMonitor({
    projectId: 'proj_demo',
    token: fakeToken,
    endpointBase: 'https://api.baynex.jp/',
    cooldownMs: 60_000,
    upstreamFailureThreshold: 2,
    fetch: fakeFetch,
  });

  // 1. Report anomaly with sensitive fields -> redacted before send
  const first = await monitor.reportAnomaly({
    errorCode: 'AUDIO_INPUT_STALL',
    title: 'Mic stall',
    message: `Failed for alice@example.com with ${fakeBearer} and ${fakeToken}`,
    location: 'worker:audio',
    context: {
      route: 'speaker',
      authorization: fakeBearer,
      email: 'alice@example.com',
      pcm: 'raw-audio-bytes',
      nested: { secretKey: 'should-redact', safeMetric: 5000 },
    },
  });
  assert.equal(first.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://api.baynex.jp/api/v2/projects/proj_demo/runtime-errors');
  assert.equal(sent[0].headers.authorization, `Bearer ${fakeToken}`);
  const bodyJson = JSON.stringify(sent[0].body);
  assert.doesNotMatch(bodyJson, /alice@example\.com/);
  assert.doesNotMatch(bodyJson, /zzzzzzzz/);
  assert.doesNotMatch(bodyJson, new RegExp(fakeToken));
  // Privacy policy v2: only allowlisted keys with code-like values leave the app; everything else is dropped.
  assert.doesNotMatch(bodyJson, /raw-audio-bytes|should-redact/);
  assert.deepEqual(sent[0].body.context, { route: 'speaker' });

  // 2. Cooldown deduplicates identical anomaly within window
  const deduped = await monitor.reportAnomaly({
    errorCode: 'AUDIO_INPUT_STALL',
    title: 'Mic stall',
    message: 'Repeated stall',
    location: 'worker:audio',
  });
  assert.equal(deduped.skipped, true);
  assert.equal(deduped.reason, 'cooldown');
  assert.equal(sent.length, 1);

  // 3. Consecutive upstream failures trigger only at threshold and reset on success
  const u1 = await monitor.recordUpstreamFailure('gemini', new Error('503'));
  assert.equal(u1.skipped, true);
  assert.equal(u1.reason, 'below_consecutive_threshold');
  monitor.recordUpstreamSuccess('gemini');
  const u2 = await monitor.recordUpstreamFailure('gemini', new Error('503'));
  assert.equal(u2.skipped, true);
  const u3 = await monitor.recordUpstreamFailure('gemini', new Error('503'));
  assert.equal(u3.ok, true);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].body.errorCode, 'UPSTREAM_CONSECUTIVE_FAILURE');

  // 4. Network errors are swallowed without throwing
  const offlineMonitor = createBaynexErrorMonitor({
    projectId: 'proj_demo',
    token: fakeToken,
    fetch: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  const swallowed = await offlineMonitor.reportError(new Error('boom'), { errorCode: 'OFFLINE_TEST' });
  assert.equal(swallowed.ok, false);
  assert.equal(swallowed.swallowed, true);

  // 5. withBaynexErrorMonitor captures 5xx, unhandled fetch exceptions, and scheduled failures via waitUntil
  const waitUntilTasks = [];
  const ctx = { waitUntil: (promise) => waitUntilTasks.push(promise) };
  const wrapped = withBaynexErrorMonitor(
    {
      async fetch(request) {
        if (request.url.includes('/boom')) throw new Error('unhandled_boom');
        return new Response('err', { status: 502 });
      },
      async scheduled() {
        throw new Error('cron_boom');
      },
    },
    (env) => ({ projectId: env.PROJECT_ID, token: env.TOKEN, cooldownMs: 0, fetch: fakeFetch }),
  );
  const env = { PROJECT_ID: 'proj_demo', TOKEN: fakeToken };

  const res502 = await wrapped.fetch(new Request('https://service.example/items/12345'), env, ctx);
  assert.equal(res502.status, 502);
  await assert.rejects(() => wrapped.fetch(new Request('https://service.example/boom'), env, ctx), /unhandled_boom/);
  await assert.rejects(() => wrapped.scheduled({ cron: '*/5 * * * *' }, env, ctx), /cron_boom/);
  await Promise.all(waitUntilTasks);
  assert.equal(sent.length, 5);
  assert.equal(sent[2].body.errorCode, 'HTTP_502');
  assert.equal(sent[2].body.location, 'GET /items/:id');
  assert.equal(sent[3].body.category, 'crash');
  assert.equal(sent[3].body.severity, 'critical');
  assert.equal(sent[4].body.errorCode, 'CRON_JOB_FAILED');

  // 6. Node middleware forwards err to next(err) and reports 5xx asynchronously
  let forwarded = null;
  const mw = createNodeErrorMonitorMiddleware({
    projectId: 'proj_demo',
    token: fakeToken,
    cooldownMs: 0,
    fetch: fakeFetch,
  });
  const nodeErr = Object.assign(new Error('db down'), { status: 503, code: 'DB_DOWN' });
  mw(nodeErr, { method: 'POST', path: '/api/orders' }, {}, (e) => {
    forwarded = e;
  });
  assert.equal(forwarded, nodeErr);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 6);
  assert.equal(sent[5].body.errorCode, 'DB_DOWN');
  assert.equal(sent[5].body.source, 'server_api');
});

test('error monitoring v2 masks free text, allowlists fields, and carries one trace through logs and reports', async () => {
  const text = sanitizeText('alice@example.com 090-1234-5678 4111 1111 1111 1111 氏名: 山田花子 password=hunter2 https://x.example/a?key=abc');
  assert.doesNotMatch(text, /alice|1234-5678|4111|山田花子|hunter2|key=abc/);
  assert.deepEqual(sanitizeFields({ status: 503, studentName: '山田花子', email: 'alice@example.com' }), { fields: { status: 503 }, dropped: 2 });
  assert.equal(sanitizeRoute('GET /students/12345?name=hanako'), 'GET /students/:id');

  const traceId = 'cd'.repeat(16);
  const lines = [];
  const logger = createBaynexLogger({ service: 'demo', appEnv: 'production', sink: (level, line) => lines.push({ level, line }) });
  const error = Object.assign(new Error('no lesson for alice@example.com'), { code: 'LESSON_MISSING' });
  logger.forCorrelation({ traceId }, { route: 'GET /students/12345' }).error('lesson.load_failed', { error, status: 500, email: 'alice@example.com' });
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0].line, /alice|12345|no lesson/);
  const record = JSON.parse(lines[0].line);
  assert.equal(record.traceId, traceId);
  assert.equal(record.error.errorCode, 'LESSON_MISSING');
  assert.equal(record.droppedFields, 1);

  const sent = [];
  const waits = [];
  const boom = () => { throw new Error('no lesson for alice@example.com'); };
  const worker = withBaynexErrorMonitor({ fetch: boom, queue: boom }, {
    projectId: 'proj_demo',
    token: `bxem_${'synthetic'}`,
    fetch: async (_url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 202 }; },
  });
  const ctx = { waitUntil: (promise) => waits.push(promise) };
  const request = new Request('https://service.example/students/12345?name=hanako', { headers: { traceparent: `00-${traceId}-${'1'.repeat(16)}-01` } });
  await assert.rejects(() => worker.fetch(request, {}, ctx));
  await assert.rejects(() => worker.queue({ queue: 'mail', messages: [] }, {}, ctx));
  await Promise.all(waits);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].traceId, traceId);
  assert.equal(sent[1].errorCode, 'QUEUE_CONSUMER_FAILED');
  assert.doesNotMatch(JSON.stringify(sent), /alice|hanako|12345/);
});

test('observability gate names personal data in logs, unmasked sends and empty catches, and passes structured logs', () => {
  const kinds = (file, source) => scanObservability(file, source).map((row) => row.kind);
  assert.deepEqual(kinds('src/a.js', "console.log('user', user.email);"), ['OBS-PII-LOG']);
  assert.deepEqual(kinds('lib/a.dart', "debugPrint('failed: $e');"), ['OBS-RAW-ERROR-LOG']);
  assert.deepEqual(kinds('src/a.js', 'Sentry.captureException(error);'), ['OBS-UNMASKED-SEND']);
  assert.deepEqual(kinds('src/a.js', 'try { save(); } catch {}'), ['OBS-EMPTY-CATCH']);
  assert.deepEqual(kinds('src/a.js', "logger.error('lesson.load_failed', { error, count: 3, traceId });"), []);
  assert.deepEqual(loadObservabilityGuard({}), { guard: null, errors: [] });
});

test('v1.8.0 BX-182 auto-dispatch (main/dev), PR comment formatter, and E2E security review-lint modules work cleanly', async (t) => {
  const headSha = 'c'.repeat(40);
  const devPr = {
    number: 101,
    state: 'open',
    draft: false,
    base: { ref: 'dev' },
    head: { ref: 'ai/fix', sha: headSha, repo: { full_name: 'example-org/app' } },
    labels: [],
  };
  assert.deepEqual(
    isEligibleNormalPr(devPr, { repo: 'example-org/app', baseBranch: 'dev', expectedHeadSha: headSha }),
    { eligible: true, reason: 'ok' },
  );
  const plan = planPortablePrDecisionDispatches({
    prNumber: 101,
    changedFiles: ['server/src/auth.ts'],
    enableE2eSecurity: false,
  });
  assert.deepEqual(plan.dispatches.map((d) => d.workflowFile), ['decisions-pr-review.yml']);

  const comment = formatCodeDiffReviewComment(
    {
      provider: 'gemini-decisions',
      status: 'findings',
      files: 1,
      requests: 1,
      checked: [{ file: 'server/src/auth.ts', rule: 'security', reference: 'server/src/auth.ts:10', status: 'violation' }],
      results: [{ file: 'server/src/auth.ts', rule: 'security', reference: 'server/src/auth.ts:10', status: 'violation' }],
      uncertainty: [],
    },
    { state: 'failure', description: 'Gemini Decisions review: violations [security]' },
  );
  assert.ok(comment.includes(CODE_DIFF_COMMENT_MARKER));
  assert.match(comment, /Decisions code diff review \(FAIL\)/);
  assert.match(comment, /`security`/);

  const base = await mkdtemp(join(tmpdir(), 'baynex-harness-v180-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'dev-app');
  await mkdir(target, { recursive: true });
  const initOut = execFileSync(
    process.execPath,
    [HARNESS_CLI, 'init', '--target', target, '--project-name', 'Dev App', '--base-branch', 'dev', '--with-auto-dispatch'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(initOut).autoDispatchStatus, 'created');
  const sig = await readFile(join(target, '.github/workflows/decisions-pr-signal.yml'), 'utf8');
  const disp = await readFile(join(target, '.github/workflows/decisions-pr-dispatch.yml'), 'utf8');
  const rev = await readFile(join(target, '.github/workflows/decisions-pr-review.yml'), 'utf8');
  assert.match(sig, /branches:\s*\[dev\]/);
  assert.match(disp, /repository:\s*koikenosalmon\/baynex-agent-skills/);
  assert.match(disp, /REVIEW_BASE_BRANCH:\s*\$\{\{\s*github\.event\.repository\.default_branch\s*\}\}/);
  assert.match(rev, /pull-requests:\s*write/);
  assert.match(rev, /post-pr-comment:\s*true/);
});
