#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOpsManifest } from '../harness/scripts/ops-check.mjs';
import { runQualityGate } from '../harness/scripts/quality-gate.mjs';

const root = new URL('../', import.meta.url);
const skillsRoot = new URL('../skills/', import.meta.url);
const expectedSkills = new Set([
  'baynex-read-specifications',
  'baynex-update-specifications',
  'baynex-manage-ui-definitions',
  'baynex-app-distribution-setup',
  'baynex-dev',
]);

const FORBIDDEN_PUBLIC_LEAK_PATTERNS = [
  { rule: 'slack_channel_id', regex: /\b[CG]0[0-9A-Z]{8,10}\b/ },
  { rule: 'non_example_email', regex: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net|invalid)\b|users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { rule: 'local_machine_path', regex: /(?:^|[\s"'`(])(?:\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|\/Volumes\/[^/\s"'`]+|[A-Za-z]:\\Users\\)/ },
  { rule: 'private_repo_or_env', regex: /\bpreview\.baynex\.jp\b|\bapps\/baynex_(?:mobile|app)\b|\bwrangler\.jsonc\b|\bkoikenosalmon\/baynex(?![-_])/i },
];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function listFilesRecursive(dir, prefix = '') {
  const current = prefix ? join(dir, prefix) : dir;
  const entries = await readdir(current, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    assert(!entry.isSymbolicLink(), `symlink not allowed: ${prefix ? `${prefix}/${entry.name}` : entry.name}`);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(dir, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

function extractLocalMarkdownLinks(text) {
  const links = [];
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^(https?:|mailto:|baynex:)/i.test(target)) continue;
    links.push(target);
  }
  return links;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseFrontmatter(contents, path) {
  const match = contents.match(/^---\n([\s\S]*?)\n---\n/);
  assert(match, `${path}: missing YAML frontmatter`);
  const fields = Object.fromEntries(match[1].split('\n').map((line) => {
    const separator = line.indexOf(':');
    assert(separator > 0, `${path}: malformed frontmatter`);
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()];
  }));
  return fields;
}

const entries = (await readdir(skillsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
assert(entries.length === expectedSkills.size, 'unexpected number of skill directories');
for (const entry of entries) {
  const name = basename(entry.name);
  assert(expectedSkills.has(name), `unexpected skill: ${name}`);
  const skillUrl = new URL(`${name}/SKILL.md`, skillsRoot);
  const contents = await readFile(skillUrl, 'utf8');
  const fields = parseFrontmatter(contents, skillUrl.pathname);
  assert(Object.keys(fields).sort().join(',') === 'description,name', `${name}: frontmatter must contain only name and description`);
  assert(fields.name === name, `${name}: frontmatter name mismatch`);
  assert(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64, `${name}: invalid skill name`);
  assert(fields.description.length > 0 && fields.description.length <= 1024, `${name}: invalid description length`);
  assert(!contents.includes('TODO'), `${name}: unresolved TODO`);
  const openai = await readFile(new URL(`${name}/agents/openai.yaml`, skillsRoot), 'utf8');
  assert(openai.includes(`$${name}`), `${name}: default prompt must mention the skill`);
}

const plugin = JSON.parse(await readFile(new URL('.codex-plugin/plugin.json', root), 'utf8'));
assert(plugin.name === 'baynex-agent-skills' && plugin.version === '0.1.0', 'invalid plugin identity');
assert(plugin.skills === './skills/' && plugin.mcpServers === './.mcp.json', 'plugin paths are not portable');
const mcp = JSON.parse(await readFile(new URL('.mcp.json', root), 'utf8'));
const server = mcp.mcpServers?.['baynex-specifications'];
assert(server?.command === 'node' && server.args?.[0] === './scripts/baynex-mcp-stdio.mjs', 'invalid MCP adapter config');
assert(server.env_vars?.length === 3, 'MCP config must declare only canonical credential names');

export async function validateKitLayout(kitRoot = new URL('../app-distribution/', import.meta.url), workflowRoot = new URL('../.github/workflows/', import.meta.url)) {
  const scripts = ['config.mjs', 'app-store-connect.mjs', 'secret-manager.mjs', 'firebase-activate.mjs', 'firebase-udids.mjs', 'distribution-check.mjs', 'git-dependencies.mjs', 'baynex-release-notes.sh', 'build-number.mjs', 'load-app.mjs', 'baynex-oidc.mjs', 'apple-credentials.mjs', 'resolve-config.mjs', 'development-certificates.mjs', 'platforms.mjs'];
  for (const file of scripts) {
    const source = await readFile(new URL(`scripts/${file}`, kitRoot), 'utf8');
    assert(source.length > 0, `${file}: empty kit script`);
    if (file !== 'config.mjs') {
      const test = await readFile(new URL(`scripts/${file.replace(/\.(mjs|sh)$/, '.test.mjs')}`, kitRoot), 'utf8');
      assert(test.includes("node:test"), `${file}: missing node:test suite`);
    }
  }
  const build = await readFile(new URL('app-distribution.yml', workflowRoot), 'utf8');
  assert((build.match(/git-dependencies\.mjs setup/g) || []).length === 2 && (build.match(/git-dependencies\.mjs cleanup/g) || []).length === 2, 'app-distribution.yml: Android and iOS jobs must set up and clean up private Git dependencies');
  assert((build.match(/scripts\/load-app\.mjs/g) || []).length === 2, 'app-distribution.yml: Android and iOS jobs must re-read their app from apps.json by matrix index');
  assert((build.match(/scripts\/build-number\.mjs/g) || []).length === 2 && !/--build-number="\$RUN_NUMBER"/.test(build), 'app-distribution.yml: both jobs must take the build number from build-number.mjs');
  assert((build.match(/scripts\/resolve-config\.mjs/g) || []).length === 3 && /scripts\/apple-credentials\.mjs load /.test(build), 'app-distribution.yml: detect and both jobs must resolve the config through Baynex, and the iOS job must load keys through apple-credentials.mjs');
  assert(!/GITHUB_WORKSPACE\/\$DISTRIBUTION_CONFIG/.test(build), 'app-distribution.yml: DISTRIBUTION_CONFIG points at the resolved effective config and must not be prefixed with the workspace');
  assert(!/matrix\.app\b/.test(build) && /index: \$\{\{ fromJSON\(needs\.detect\.outputs\.matrix\) \}\}/.test(build) && /max-parallel: 2\n      matrix:\n        index: \$\{\{ fromJSON\(needs\.detect\.outputs\.android_matrix\) \}\}/.test(build), 'app-distribution.yml: the matrix must carry only app indices, and the paid Android job at most two at a time');
  const detectOutputs = build.match(/^  detect:[\s\S]*?\n    outputs:\n([\s\S]*?)\n    steps:/m)?.[1] || '';
  assert([...detectOutputs.matchAll(/^ {6}([a-z_]+):/gm)].map((m) => m[1]).sort().join() === 'android_matrix,android_signing,app_present,build_android,build_ios,matrix,wif_ready', 'app-distribution.yml: detect outputs must be flags and indices only, never config values');
  assert(!/needs\.detect\.outputs\.(?:app_dir|product_id|wif_provider|wif_service_account|flutter_version)/.test(build), 'app-distribution.yml: config values must not be read from job outputs');
  assert(build.includes("group: app-distribution-${{ github.ref }}-${{ github.event_name == 'workflow_dispatch' && format('manual-{0}', inputs.platform || 'both') || 'auto' }}") && /cancel-in-progress: false/.test(build), 'app-distribution.yml: manual runs need their own concurrency group so a later push cannot replace a pending manual Android run');
  assert(/scripts\/platforms\.mjs/.test(build) && /^  android:\n    needs: detect\n    if: .*needs\.detect\.outputs\.build_android == 'true'$/m.test(build) && /^  ios:\n    needs: detect\n    if: .*needs\.detect\.outputs\.build_ios == 'true'$/m.test(build), 'app-distribution.yml: each platform job must be gated by platforms.mjs (automatic runs: iOS only; Android only on a manual dispatch)');
  assert(!/git config --global|persist-credentials: true/.test(build), 'app-distribution.yml: credentials must not be persisted in global git config');
  const check = await readFile(new URL('app-distribution-check.yml', workflowRoot), 'utf8');
  assert(/scripts\/resolve-config\.mjs/.test(check), 'app-distribution-check.yml: must resolve the config through Baynex before reading it');
  for (const file of ['app-distribution.yml', 'app-distribution-check.yml']) {
    const workflow = file === 'app-distribution.yml' ? build : check;
    assert(/^permissions:\n {2}contents: read\n {2}id-token: write$/m.test(workflow), `${file}: id-token: write is required for Baynex OIDC`);
  }
  for (const file of ['bootstrap.mjs', 'add-apple-account.mjs', 'grant-apple-account.mjs', 'README.md']) assert((await readFile(new URL(file, kitRoot), 'utf8')).length > 0, `missing ${file}`);
  for (const file of ['app-distribution.yml', 'app-distribution-check.yml']) {
    const workflow = await readFile(new URL(file, workflowRoot), 'utf8');
    assert(workflow.includes('workflow_call:'), `${file}: reusable workflow missing`);
    assert(workflow.includes('kit-ref:'), `${file}: kit-ref input missing`);
    assert(workflow.includes('DISTRIBUTION_CONFIG:'), `${file}: caller config input missing`);
    assert(!/--testers\b|--groups\b/.test(workflow), `${file}: uploads must leave tester groups to Baynex`);
    const caller = await readFile(new URL(`templates/caller-${file}`, kitRoot), 'utf8');
    assert(caller.includes('id-token: write') && caller.includes(`workflows/${file}@v1`), `${file}: caller template invalid`);
    if (file === 'app-distribution.yml') for (const template of [caller, await readFile(new URL('templates/caller-app-distribution-cross-owner.yml', kitRoot), 'utf8')]) assert(template.includes('platform: ${{ inputs.platform }}') && /options: \[android, ios, both\]/.test(template), `${file}: caller templates must offer the manual platform choice`);
    const referenced = [...new Set([...workflow.matchAll(/\bsecrets\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))].sort();
    const declared = [...workflow.matchAll(/^ {6}([A-Z][A-Z0-9_]*):\n {8}required: false$/gm)].map((m) => m[1]).sort();
    assert(referenced.length > 0 && referenced.join() === declared.join(), `${file}: declared workflow_call secrets must equal referenced secrets`);
    const crossOwner = await readFile(new URL(`templates/caller-${file.replace(/\.yml$/, '')}-cross-owner.yml`, kitRoot), 'utf8');
    assert(!crossOwner.includes('secrets: inherit') && crossOwner.includes(`workflows/${file}@v1`), `${file}: cross-owner template invalid`);
    for (const name of declared) assert(crossOwner.includes(`${name}: \${{ secrets.${name} }}`), `${file}: cross-owner template must pass ${name}`);
  }
}

export function findGithubHostedRunner(text) {
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const label = line.replace(/(?:^|\s)#.*$/, '').match(/(?<![\w-])(?:ubuntu|macos|windows)-(?:latest|slim|\d+)[\w.-]*/i)?.[0];
    if (label) return { line: index + 1, label };
  }
  return null;
}

export async function validateCommonHarnessLayout(repoRoot = root) {
  const baseDir = fileURLToPath(repoRoot);
  const requiredHarnessFiles = [
    'harness/COMMON_HARNESS.md',
    'harness/CODE_STANDARDS_COMMON.md',
    'harness/OPS_AUTOMATION_BLUEPRINT.md',
    'harness/OPERATIONS_STANDARD.md',
    'harness/CLOUD_COST_STANDARD.md',
    'harness/DESIGN_REVIEW_MCP.md',
    'harness/DECISIONS_PR_REVIEW_GUIDE.md',
    'harness/ERROR_MONITORING_GUIDE.md',
    'harness/README.md',
    'harness/hooks/pre-commit',
    'harness/scripts/baynex-harness.mjs',
    'harness/scripts/cf-issue-triage.mjs',
    'harness/scripts/design-review.mjs',
    'harness/scripts/design-review-mcp.mjs',
    'harness/scripts/dispatch-pr-decision-reviews.mjs',
    'harness/scripts/format-pr-review-comment.mjs',
    'harness/scripts/mac-resource-guard.mjs',
    'harness/scripts/observability-gate.mjs',
    'harness/scripts/ops-check.mjs',
    'harness/scripts/pr-e2e-security-review.mjs',
    'harness/scripts/quality-gate.mjs',
    'harness/scripts/safe-outputs-validator.mjs',
    'harness/scripts/select-pr-review.mjs',
    'harness/scripts/stash-run.mjs',
    'harness/templates/caller-decisions-pr-review.yml',
    'harness/templates/caller-decisions-pr-review-cross-owner.yml',
    'harness/templates/caller-decisions-pr-signal.yml',
    'harness/templates/caller-decisions-pr-dispatch.yml',
    'harness/templates/caller-decisions-e2e-security-review.yml',
    'harness/templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md',
    'harness/templates/error-monitor/flutter/baynex_error_monitor.dart',
    'harness/templates/error-monitor/flutter/baynex_telemetry.dart',
    'harness/templates/error-monitor/flutter/baynex_telemetry_privacy.dart',
    'harness/templates/error-monitor/server/baynex-error-monitor.mjs',
    'harness/templates/error-monitor/server/telemetry/correlation.mjs',
    'harness/templates/error-monitor/server/telemetry/logger.mjs',
    'harness/templates/error-monitor/server/telemetry/privacy.mjs',
    'harness/templates/error-monitor/server/telemetry/taxonomy.mjs',
    'harness/templates/mcp-design-review.json',
    'harness/templates/review-lint.minimal.json',
    'harness/templates/ops/gitignore.harness-stash',
    'harness/templates/ops/github-actions-flutter-android-offload.yml',
    'harness/templates/ops/ops-automation.cloudflare-d1.json',
    'harness/templates/ops/ops-automation.firebase-firestore.json',
    'harness/templates/ops/ops-automation.sql-backend.json',
    'harness/templates/ops/ops-health-check.yml',
    'harness/templates/ops/runbook-incident.md',
    'harness/templates/ops/safe-outputs-workflow.yml',
    'harness/templates/ops/structured-logger.mjs',
    'review-lint/package.json',
    'review-lint/npm-shrinkwrap.json',
    'review-lint/README.md',
    'review-lint/bin/pr-review.mjs',
    'review-lint/bin/review-lint.mjs',
    'review-lint/lib/e2e-ast-extractor.mjs',
    'review-lint/lib/e2e-security-review.mjs',
    'review-lint/lib/e2e-security-rules.mjs',
    'review-lint/lib/e2e-v8-coverage.mjs',
    'review-lint/lib/pr-context-request.mjs',
    'review-lint/lib/gemini-pr-live.mjs',
    'review-lint/lib/review-layers.mjs',
    'review-lint/schemas/decisions-request.schema.json',
    'review-lint/schemas/decisions-response.schema.json',
    '.github/workflows/storybook-gate.yml',
    'harness/STORYBOOK_GATE_GUIDE.md',
    'harness/scripts/storybook-gate.mjs',
    'harness/scripts/storybook-verify.mjs',
    'harness/templates/caller-storybook-gate.yml',
    'harness/templates/storybook/flutter/baynex_story_contract.dart',
    '.github/workflows/decisions-pr-review.yml',
    '.github/workflows/feature-5pillars-sync.yml',
    '.github/workflows/release-promotion.yml',
    'harness/CI_COST_GUARD_GUIDE.md',
    'harness/RELEASE_BRANCH_FLOW_GUIDE.md',
    'harness/scripts/ci-runner-router.mjs',
    'harness/scripts/promote-release.mjs',
    'harness/scripts/release-branches.mjs',
    'harness/templates/caller-release-promotion.yml',
    'review-lint/bin/ci-cost-guard.mjs',
    'harness-export-manifest.json',
  ];
  for (const rel of requiredHarnessFiles) {
    const content = await readFile(join(baseDir, rel));
    assert(content.byteLength > 0, `${rel}: empty or missing common harness file`);
  }

  // Validate Ops Automation Pack v1 templates and operations review layer.
  for (const stack of ['cloudflare-d1', 'firebase-firestore', 'sql-backend']) {
    const templateRel = `harness/templates/ops/ops-automation.${stack}.json`;
    const parsed = JSON.parse(await readFile(join(baseDir, templateRel), 'utf8'));
    const checked = validateOpsManifest(parsed);
    assert(checked.ok && parsed.stack === stack, `${templateRel}: invalid ops manifest template: ${JSON.stringify(checked.errors)}`);
  }
  const reviewLayersText = await readFile(join(baseDir, 'review-lint/lib/review-layers.mjs'), 'utf8');
  assert(reviewLayersText.includes("'operations'"), 'review-lint/lib/review-layers.mjs: missing operations review layer');
  assert(
    reviewLayersText.includes("'presentation'") && reviewLayersText.includes('touch target') && reviewLayersText.includes('accessible names'),
    'review-lint/lib/review-layers.mjs: missing presentation UX review guidance',
  );
  const reviewRulesText = await readFile(join(baseDir, 'review-lint/lib/rules.mjs'), 'utf8');
  assert(
    /export const RUBRIC_VERSION = '2\.8\.0';/.test(reviewRulesText),
    'review-lint/lib/rules.mjs: expected RUBRIC_VERSION 2.8.0',
  );

  const opsHealthWf = await readFile(join(baseDir, 'harness/templates/ops/ops-health-check.yml'), 'utf8');
  assert(
    !/^\s*if:.*\bsecrets\./m.test(opsHealthWf),
    'harness/templates/ops/ops-health-check.yml: must not reference secrets context in step if expression',
  );
  assert(
    opsHealthWf.includes('quality-gate.mjs --base "origin/${{ github.base_ref }}"'),
    'harness/templates/ops/ops-health-check.yml: must run quality-gate.mjs --base on pull_request',
  );

  // Top-level skills/baynex-dev/ and harness/skills/baynex-dev/ must remain identical.
  const topSkillFiles = await listFilesRecursive(join(baseDir, 'skills/baynex-dev'));
  const harnessSkillFiles = await listFilesRecursive(join(baseDir, 'harness/skills/baynex-dev'));
  assert(
    topSkillFiles.join('\n') === harnessSkillFiles.join('\n'),
    'baynex-dev: skills/baynex-dev and harness/skills/baynex-dev file lists diverged',
  );
  for (const rel of topSkillFiles) {
    const a = await readFile(join(baseDir, 'skills/baynex-dev', rel));
    const b = await readFile(join(baseDir, 'harness/skills/baynex-dev', rel));
    assert(a.equals(b), `baynex-dev: content drift between skills/baynex-dev/${rel} and harness/skills/baynex-dev/${rel}`);
  }

  // Validate UI/UX self-review subset assets, search.py executable bit, and absence of design-system generators.
  const requiredUiReviewAssets = [
    'LICENSE-ui-ux-pro-max.txt',
    'playbooks/ui-self-review.md',
    'ui-review/scripts/core.py',
    'ui-review/scripts/search.py',
    'ui-review/data/ux-guidelines.csv',
  ];
  const forbiddenDesignSystemAssets = [
    'ui-review/scripts/design_system.py',
    'ui-review/scripts/preview.py',
    'ui-review/data/styles.csv',
    'ui-review/data/google-fonts.csv',
  ];
  for (const skillBase of ['skills/baynex-dev', 'harness/skills/baynex-dev']) {
    for (const rel of requiredUiReviewAssets) {
      const abs = join(baseDir, skillBase, rel);
      const info = await stat(abs).catch(() => null);
      assert(info?.isFile(), `${skillBase}/${rel}: missing required UI review asset`);
      if (rel === 'ui-review/scripts/search.py') {
        assert((info.mode & 0o111) !== 0, `${skillBase}/${rel}: search.py must be executable (0755)`);
      }
    }
    for (const rel of forbiddenDesignSystemAssets) {
      const info = await stat(join(baseDir, skillBase, rel)).catch(() => null);
      assert(!info, `${skillBase}/${rel}: forbidden design-system generator asset must not be distributed`);
    }
  }

  // Validate MCP judgment-AI design review assets and canonical owner criteria (R-COP-09 / R-LAY-14).
  const designReviewCliInfo = await stat(join(baseDir, 'harness/scripts/design-review.mjs')).catch(() => null);
  assert(designReviewCliInfo?.isFile() && (designReviewCliInfo.mode & 0o111) !== 0, 'harness/scripts/design-review.mjs: must be executable (0755)');
  const designReviewMcpInfo = await stat(join(baseDir, 'harness/scripts/design-review-mcp.mjs')).catch(() => null);
  assert(designReviewMcpInfo?.isFile() && (designReviewMcpInfo.mode & 0o111) !== 0, 'harness/scripts/design-review-mcp.mjs: must be executable (0755)');
  const mcpDesignTpl = JSON.parse(await readFile(join(baseDir, 'harness/templates/mcp-design-review.json'), 'utf8'));
  const mcpDesignServer = mcpDesignTpl?.mcpServers?.['baynex-design-review'];
  assert(
    Boolean(mcpDesignServer) && mcpDesignServer.args?.[0] === '.baynex/harness/scripts/design-review-mcp.mjs',
    'harness/templates/mcp-design-review.json: missing standalone design-review-mcp.mjs server entry',
  );
  for (const guideRel of [
    'harness/DESIGN_REVIEW_MCP.md',
    'harness/skills/baynex-dev/playbooks/ui-self-review.md',
    'skills/baynex-dev/playbooks/ui-self-review.md',
  ]) {
    const guideText = await readFile(join(baseDir, guideRel), 'utf8');
    assert(guideText.includes('R-COP-09') && guideText.includes('R-LAY-14'), `${guideRel}: must document canonical owner criteria R-COP-09 and R-LAY-14`);
  }

  // Validate unified error & silent anomaly monitoring guide/SDK templates and Mac resource guard CLI.
  const macGuardInfo = await stat(join(baseDir, 'harness/scripts/mac-resource-guard.mjs')).catch(() => null);
  assert(macGuardInfo?.isFile() && (macGuardInfo.mode & 0o111) !== 0, 'harness/scripts/mac-resource-guard.mjs: must be executable (0755)');
  const errorGuideText = await readFile(join(baseDir, 'harness/ERROR_MONITORING_GUIDE.md'), 'utf8');
  assert(
    errorGuideText.includes('/api/v2/projects/<projectId>/runtime-errors') && errorGuideText.includes('reportAnomaly'),
    'harness/ERROR_MONITORING_GUIDE.md: must document runtime-errors endpoint and reportAnomaly',
  );
  const nativeBridgeText = await readFile(join(baseDir, 'harness/templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md'), 'utf8');
  assert(
    nativeBridgeText.includes('jp.baynex.error_monitor/native') && nativeBridgeText.includes('reportNativeAnomaly'),
    'harness/templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md: must document native MethodChannel contract',
  );
  const flutterSdkText = await readFile(join(baseDir, 'harness/templates/error-monitor/flutter/baynex_error_monitor.dart'), 'utf8');
  assert(
    flutterSdkText.includes('class BaynexErrorMonitor') && flutterSdkText.includes('reportAnomaly'),
    'harness/templates/error-monitor/flutter/baynex_error_monitor.dart: must define BaynexErrorMonitor and reportAnomaly',
  );
  const serverSdkText = await readFile(join(baseDir, 'harness/templates/error-monitor/server/baynex-error-monitor.mjs'), 'utf8');
  assert(
    serverSdkText.includes('export function createBaynexErrorMonitor')
      && serverSdkText.includes('export function withBaynexErrorMonitor')
      && serverSdkText.includes('export function createNodeErrorMonitorMiddleware'),
    'harness/templates/error-monitor/server/baynex-error-monitor.mjs: missing expected SDK exports',
  );
  const privacyText = await readFile(join(baseDir, 'harness/templates/error-monitor/server/telemetry/privacy.mjs'), 'utf8');
  assert(
    privacyText.includes("PRIVACY_POLICY_VERSION = '2.0.0'") && privacyText.includes('ALLOWED_FIELD_KEYS'),
    'harness/templates/error-monitor/server/telemetry/privacy.mjs: must provide privacy policy v2 with an allowlist',
  );

  // GitHub-hosted runners are not allowed in any distributed workflow or caller template.
  const workflowFiles = [];
  for (const dir of ['.github/workflows', 'harness/templates', 'app-distribution/templates']) {
    workflowFiles.push(...(await listFilesRecursive(join(baseDir, dir))).filter((rel) => /\.ya?ml$/.test(rel)).map((rel) => `${dir}/${rel}`));
  }
  for (const rel of workflowFiles) {
    const hosted = findGithubHostedRunner(await readFile(join(baseDir, rel), 'utf8'));
    assert(!hosted, `${rel}:${hosted?.line}: GitHub-hosted runner is not allowed (${hosted?.label})`);
  }

  // Validate reusable Decisions PR review workflow and caller templates.
  const workflow = await readFile(join(baseDir, '.github/workflows/decisions-pr-review.yml'), 'utf8');
  assert(workflow.includes('workflow_call:'), 'decisions-pr-review.yml: workflow_call trigger missing');
  assert(workflow.includes('kit-repository:'), 'decisions-pr-review.yml: kit-repository input missing');
  assert(
    workflow.includes('default: koikenosalmon/baynex-agent-skills'),
    'decisions-pr-review.yml: kit-repository must default to koikenosalmon/baynex-agent-skills',
  );
  assert(workflow.includes('kit-ref:'), 'decisions-pr-review.yml: kit-ref input missing');
  assert(
    workflow.includes('review-kit/harness/scripts/select-pr-review.mjs')
      && workflow.includes('review-kit/review-lint')
      && workflow.includes('review-kit/review-lint/bin/pr-review.mjs'),
    'decisions-pr-review.yml: expected review-kit paths missing',
  );
  for (const refPath of ['harness/scripts/select-pr-review.mjs', 'review-lint/package.json', 'review-lint/bin/pr-review.mjs']) {
    const info = await stat(join(baseDir, refPath)).catch(() => null);
    assert(info?.isFile(), `decisions-pr-review.yml: referenced file missing: ${refPath}`);
  }
  const referencedSecrets = [...new Set([...workflow.matchAll(/\bsecrets\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))].sort();
  const declaredSecrets = [...workflow.matchAll(/^ {6}([A-Z][A-Z0-9_]*):\n {8}required: false$/gm)].map((m) => m[1]).sort();
  assert(
    referencedSecrets.length > 0 && referencedSecrets.join(',') === declaredSecrets.join(','),
    `decisions-pr-review.yml: declared secrets [${declaredSecrets.join(',')}] must equal referenced secrets [${referencedSecrets.join(',')}]`,
  );

  const callerSame = await readFile(join(baseDir, 'harness/templates/caller-decisions-pr-review.yml'), 'utf8');
  const callerCross = await readFile(join(baseDir, 'harness/templates/caller-decisions-pr-review-cross-owner.yml'), 'utf8');
  for (const [label, tpl] of [['caller-decisions-pr-review.yml', callerSame], ['caller-decisions-pr-review-cross-owner.yml', callerCross]]) {
    assert(
      tpl.includes('uses: koikenosalmon/baynex-agent-skills/.github/workflows/decisions-pr-review.yml@'),
      `${label}: must reference koikenosalmon/baynex-agent-skills/.github/workflows/decisions-pr-review.yml`,
    );
    assert(
      tpl.includes('kit-repository: koikenosalmon/baynex-agent-skills'),
      `${label}: must pass kit-repository: koikenosalmon/baynex-agent-skills`,
    );
    assert(!tpl.includes('<kit-owner>'), `${label}: unresolved <kit-owner> placeholder`);
  }
  assert(callerSame.includes('secrets: inherit'), 'caller-decisions-pr-review.yml: must use secrets: inherit');
  assert(!callerCross.includes('secrets: inherit'), 'caller-decisions-pr-review-cross-owner.yml: must not use secrets: inherit');
  for (const secretName of declaredSecrets) {
    assert(
      callerCross.includes(`${secretName}: \${{ secrets.${secretName} }}`),
      `caller-decisions-pr-review-cross-owner.yml: must explicitly pass ${secretName}`,
    );
  }

  // Validate BX-182 2-stage auto-dispatch and Layer 2 E2E VM separation templates.
  const signalTpl = await readFile(join(baseDir, 'harness/templates/caller-decisions-pr-signal.yml'), 'utf8');
  assert(/^permissions:\n  contents: read\n/m.test(signalTpl), 'caller-decisions-pr-signal.yml: must be contents:read only');
  assert(!/\bsecrets\./.test(signalTpl), 'caller-decisions-pr-signal.yml: must not reference secrets');
  const dispatchTpl = await readFile(join(baseDir, 'harness/templates/caller-decisions-pr-dispatch.yml'), 'utf8');
  assert(
    dispatchTpl.includes("workflows: ['Decisions PR Review Signal']") &&
      dispatchTpl.includes('repository: koikenosalmon/baynex-agent-skills') &&
      dispatchTpl.includes('REVIEW_BASE_BRANCH: ${{ github.event.repository.default_branch }}'),
    'caller-decisions-pr-dispatch.yml: invalid BX-182 dispatcher contract',
  );
  assert(!/\bsecrets\./.test(dispatchTpl), 'caller-decisions-pr-dispatch.yml: must use GITHUB_TOKEN only without secrets');
  const e2eTpl = await readFile(join(baseDir, 'harness/templates/caller-decisions-e2e-security-review.yml'), 'utf8');
  const e2eExtractSection = e2eTpl.split(/^  e2e-security-review:/m)[0] || '';
  assert(
    /^  extract:\n/m.test(e2eTpl) &&
      !/\bsecrets\./.test(e2eExtractSection) &&
      !/:\s*write\b/.test(e2eExtractSection),
    'caller-decisions-e2e-security-review.yml: extract job must be secret-free and read-only',
  );

  // Validate harness-export-manifest.json integrity.
  const manifest = JSON.parse(await readFile(join(baseDir, 'harness-export-manifest.json'), 'utf8'));
  assert(manifest.schemaVersion === 1 && Array.isArray(manifest.files) && manifest.files.length > 0, 'harness-export-manifest.json: invalid schema');
  assert(manifest.kitRepository === 'koikenosalmon/baynex-agent-skills', 'harness-export-manifest.json: kitRepository mismatch');
  for (const entry of manifest.files) {
    const bytes = await readFile(join(baseDir, entry.path));
    assert(sha256(bytes) === entry.sha256 && bytes.byteLength === entry.bytes, `harness-export-manifest.json: digest mismatch for ${entry.path}`);
  }

  // Validate markdown links, minimal quality-gate, and public-repo leakage rules across exported harness assets.
  const scanFiles = [
    ...(await listFilesRecursive(join(baseDir, 'harness'))).map((rel) => `harness/${rel}`),
    ...(await listFilesRecursive(join(baseDir, 'skills/baynex-dev'))).map((rel) => `skills/baynex-dev/${rel}`),
    ...(await listFilesRecursive(join(baseDir, 'review-lint'))).map((rel) => `review-lint/${rel}`),
    '.github/workflows/decisions-pr-review.yml',
    '.github/workflows/feature-5pillars-sync.yml',
    '.github/workflows/release-promotion.yml',
    '.github/workflows/storybook-gate.yml',
    'harness-export-manifest.json',
  ];
  for (const rel of scanFiles) {
    const abs = join(baseDir, rel);
    const bytes = await readFile(abs);
    assert(!bytes.includes(0), `${rel}: contains NUL byte`);
    const text = bytes.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const { rule, regex } of FORBIDDEN_PUBLIC_LEAK_PATTERNS) {
        assert(!regex.test(lines[i]), `${rel}:${i + 1}: public leak detected (${rule})`);
      }
    }
    if (rel.endsWith('.md')) {
      for (const link of extractLocalMarkdownLinks(text)) {
        const resolved = resolve(dirname(abs), link);
        const info = await stat(resolved).catch(() => null);
        assert(Boolean(info), `${rel}: broken local markdown link (${link})`);
      }
    }
  }

  for (const dir of ['harness', 'review-lint']) {
    const gate = await runQualityGate({ target: join(baseDir, dir), staged: false });
    assert(gate.ok, `${dir}: quality-gate failed: ${JSON.stringify(gate.failures)}`);
  }
}

await validateKitLayout();
await validateCommonHarnessLayout();

process.stdout.write('Distribution validation passed.\n');
