import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findGithubHostedRunner, validateCommonHarnessLayout, validateKitLayout } from './validate-distribution.mjs';

test('kit validator rejects a missing caller workflow template', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-layout-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../app-distribution/', import.meta.url), join(directory, 'kit'), { recursive: true });
  await cp(new URL('../.github/workflows/', import.meta.url), join(directory, 'workflows'), { recursive: true });
  await rm(join(directory, 'kit/templates/caller-app-distribution-check.yml'));
  await assert.rejects(() => validateKitLayout(pathToFileURL(`${directory}/kit/`), pathToFileURL(`${directory}/workflows/`)), { code: 'ENOENT' });
});

test('kit validator rejects a workflow that puts app config into the matrix or detect outputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-matrix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await cp(new URL('../app-distribution/', import.meta.url), join(directory, 'kit'), { recursive: true });
  await cp(new URL('../.github/workflows/', import.meta.url), join(directory, 'workflows'), { recursive: true });
  const kit = pathToFileURL(`${directory}/kit/`), workflows = pathToFileURL(`${directory}/workflows/`);
  await validateKitLayout(kit, workflows);
  const file = join(directory, 'workflows/app-distribution.yml');
  const original = await readFile(file, 'utf8');
  const broken = {
    'a matrix.app reference': original.replace('name: Android / app ${{ matrix.index }}', 'name: Android / ${{ matrix.app.displayName }}'),
    'a config value in detect outputs': original.replace('      app_present:', '      app_dir: ${{ steps.config.outputs.app_dir }}\n      app_present:'),
    'a config value read from outputs': original.replace('working-directory: ${{ env.APP_DIR }}', 'working-directory: ${{ needs.detect.outputs.app_dir }}'),
    'the run number as build number': original.replace('--build-number="$build_number"', '--build-number="$RUN_NUMBER"'),
  };
  for (const [label, content] of Object.entries(broken)) {
    assert.notEqual(content, original, label);
    await writeFile(file, content);
    await assert.rejects(() => validateKitLayout(kit, workflows), /app-distribution\.yml/, label);
  }
});

async function copyHarnessFixture(baseDir) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  await mkdir(join(baseDir, 'skills'), { recursive: true });
  await cp(join(repoRoot, 'harness'), join(baseDir, 'harness'), { recursive: true });
  await cp(join(repoRoot, 'skills/baynex-dev'), join(baseDir, 'skills/baynex-dev'), { recursive: true });
  await cp(join(repoRoot, 'review-lint'), join(baseDir, 'review-lint'), { recursive: true });
  await cp(join(repoRoot, '.github/workflows'), join(baseDir, '.github/workflows'), { recursive: true });
  await cp(join(repoRoot, 'app-distribution/templates'), join(baseDir, 'app-distribution/templates'), { recursive: true });
  await cp(join(repoRoot, 'harness-export-manifest.json'), join(baseDir, 'harness-export-manifest.json'));
  return pathToFileURL(`${baseDir}/`);
}

test('common harness validator passes on valid layout and rejects drift, workflow issues, and public leaks', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'harness-layout-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fixtureUrl = await copyHarnessFixture(base);
  await validateCommonHarnessLayout(fixtureUrl);

  // 1. Reject content drift between skills/baynex-dev and harness/skills/baynex-dev.
  const skillPath = join(base, 'skills/baynex-dev/SKILL.md');
  const origSkill = await readFile(skillPath, 'utf8');
  await writeFile(skillPath, `${origSkill}\n# drift\n`);
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /content drift/);
  await writeFile(skillPath, origSkill);

  // 2. Reject undeclared secret in decisions-pr-review.yml.
  const wfPath = join(base, '.github/workflows/decisions-pr-review.yml');
  const origWf = await readFile(wfPath, 'utf8');
  await writeFile(wfPath, origWf.replace('BAYNEX_OPENAI_API_KEY:\n        required: false\n', ''));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /declared secrets/);
  await writeFile(wfPath, origWf);

  // 3. Reject invalid ops-automation template manifest or missing operations review layer.
  const opsTplPath = join(base, 'harness/templates/ops/ops-automation.cloudflare-d1.json');
  const origOpsTpl = await readFile(opsTplPath, 'utf8');
  await writeFile(opsTplPath, JSON.stringify({ schemaVersion: 2, stack: 'unknown' }));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /invalid ops manifest template/);
  await writeFile(opsTplPath, origOpsTpl);

  const layersPath = join(base, 'review-lint/lib/review-layers.mjs');
  const origLayers = await readFile(layersPath, 'utf8');
  await writeFile(layersPath, origLayers.replace("'operations'", "'other'"));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /missing operations review layer/);
  await writeFile(layersPath, origLayers);

  const opsHealthPath = join(base, 'harness/templates/ops/ops-health-check.yml');
  const origOpsHealth = await readFile(opsHealthPath, 'utf8');
  await writeFile(opsHealthPath, origOpsHealth.replace('if: failure()', "if: failure() && secrets.OPS_ALERT_SLACK_WEBHOOK != ''"));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /secrets context in step if/);
  await writeFile(opsHealthPath, origOpsHealth.replace('quality-gate.mjs --base "origin/${{ github.base_ref }}"', 'quality-gate.mjs'));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /quality-gate\.mjs --base/);
  await writeFile(opsHealthPath, origOpsHealth);

  // 4. Reject UI review regressions: forbidden design-system assets, non-executable search.py, and outdated RUBRIC_VERSION.
  const forbiddenDsSkill = join(base, 'skills/baynex-dev/ui-review/scripts/design_system.py');
  const forbiddenDsHarness = join(base, 'harness/skills/baynex-dev/ui-review/scripts/design_system.py');
  await writeFile(forbiddenDsSkill, '# forbidden\n');
  await writeFile(forbiddenDsHarness, '# forbidden\n');
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /forbidden design-system generator asset/);
  await rm(forbiddenDsSkill);
  await rm(forbiddenDsHarness);

  const searchPyPath = join(base, 'skills/baynex-dev/ui-review/scripts/search.py');
  await chmod(searchPyPath, 0o644);
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /search\.py must be executable/);
  await chmod(searchPyPath, 0o755);

  const rulesPath = join(base, 'review-lint/lib/rules.mjs');
  const origRules = await readFile(rulesPath, 'utf8');
  await writeFile(rulesPath, origRules.replace("RUBRIC_VERSION = '2.8.0'", "RUBRIC_VERSION = '2.3.0'"));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /RUBRIC_VERSION 2\.8\.0/);
  await writeFile(rulesPath, origRules);

  // 4b. Reject MCP design review regressions (non-executable CLI/MCP server or missing R-COP-09 / R-LAY-14 guidance).
  const designReviewCli = join(base, 'harness/scripts/design-review.mjs');
  await chmod(designReviewCli, 0o644);
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /design-review\.mjs: must be executable/);
  await chmod(designReviewCli, 0o755);

  const designReviewMcp = join(base, 'harness/scripts/design-review-mcp.mjs');
  await chmod(designReviewMcp, 0o644);
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /design-review-mcp\.mjs: must be executable/);
  await chmod(designReviewMcp, 0o755);

  const designGuidePath = join(base, 'harness/DESIGN_REVIEW_MCP.md');
  const origDesignGuide = await readFile(designGuidePath, 'utf8');
  await writeFile(designGuidePath, origDesignGuide.replace('R-LAY-14', 'R-REMOVED'));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /R-COP-09 and R-LAY-14/);
  await writeFile(designGuidePath, origDesignGuide);

  // 4c. Reject error-monitoring guide/SDK regressions and non-executable mac-resource-guard.mjs.
  const macGuardPath = join(base, 'harness/scripts/mac-resource-guard.mjs');
  await chmod(macGuardPath, 0o644);
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /mac-resource-guard\.mjs: must be executable/);
  await chmod(macGuardPath, 0o755);

  const errorGuidePath = join(base, 'harness/ERROR_MONITORING_GUIDE.md');
  const origErrorGuide = await readFile(errorGuidePath, 'utf8');
  await writeFile(errorGuidePath, origErrorGuide.replaceAll('reportAnomaly', 'removedFn'));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /runtime-errors endpoint and reportAnomaly/);
  await writeFile(errorGuidePath, origErrorGuide);

  const serverSdkPath = join(base, 'harness/templates/error-monitor/server/baynex-error-monitor.mjs');
  const origServerSdk = await readFile(serverSdkPath, 'utf8');
  await writeFile(serverSdkPath, origServerSdk.replace('export function withBaynexErrorMonitor', 'function hiddenWrapper'));
  await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), /missing expected SDK exports/);
  await writeFile(serverSdkPath, origServerSdk);

  // 5. Reject synthetic public leaks (Slack channel ID, local path, non-example email).
  const leakPath = join(base, 'harness/leak-test.md');
  for (const [label, text, pattern] of [
    ['slack channel id', 'Channel: C0TESTCHAN12\n', /slack_channel_id/],
    ['local path', 'Path: /Users/exampleuser/work\n', /local_machine_path/],
    ['non-example email', 'Contact: person@internal-corp.test\n', /non_example_email/],
  ]) {
    await writeFile(leakPath, text);
    await assert.rejects(() => validateCommonHarnessLayout(fixtureUrl), pattern, label);
    await rm(leakPath);
  }
});

test('GitHub-hosted runner labels are found in any workflow position, and self-hosted labels pass', () => {
  for (const text of ['runs-on: ubuntu-latest', "default: '[\"ubuntu-24.04\"]'", 'runner: [macos-15-xlarge]', 'os: windows-2025', 'runs-on: ubuntu-slim']) {
    assert.equal(findGithubHostedRunner(`jobs:\n  ${text}\n`)?.line, 2, text);
  }
  for (const text of ['runs-on: ubicloud-standard-2', 'runs-on: ubicloud-standard-2-ubuntu-2204', 'runs-on: [self-hosted, macOS, ARM64, mac-mini-ios]', '# formerly ubuntu-latest']) {
    assert.equal(findGithubHostedRunner(text), null, text);
  }
});
