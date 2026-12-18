#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const E2E_SECURITY_COMMENT_MARKER = '<!-- baynex-e2e-security-review -->';
export const E2E_SECURITY_CHECK_CONTEXT = 'Decisions E2E Security Trace Review';

const SHA_RE = /^[a-f0-9]{40}$/;

async function loadReviewLintModules() {
  const roots = [
    new URL('../../review-lint/lib/', import.meta.url),
    new URL('../../packages/baynex-review-lint/lib/', import.meta.url),
  ];
  for (const base of roots) {
    const probe = new URL('e2e-security-review.mjs', base);
    if (existsSync(fileURLToPath(probe))) {
      const [astExtractor, secReview, v8Coverage, geminiDecisions] = await Promise.all([
        import(new URL('e2e-ast-extractor.mjs', base).href),
        import(new URL('e2e-security-review.mjs', base).href),
        import(new URL('e2e-v8-coverage.mjs', base).href),
        import(new URL('gemini-decisions.mjs', base).href),
      ]);
      return { astExtractor, secReview, v8Coverage, geminiDecisions };
    }
  }
  throw new Error('review_lint_e2e_modules_unavailable');
}

export function listChangedFiles(repo, baseSha, headSha) {
  if (!SHA_RE.test(baseSha || '') || !SHA_RE.test(headSha || '')) {
    throw new Error('invalid_base_or_head_sha');
  }
  const out = execFileSync(
    'git',
    ['diff', '--no-renames', '--name-only', '-z', `${baseSha}...${headSha}`, '--'],
    { cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  );
  return out
    .split('\0')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function loadSpecManifest(repoRoot) {
  try {
    return JSON.parse(await readFile(path.join(repoRoot, '.baynex/spec-manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

export async function loadRegisteredE2ECases(targetRepoRoot, env = process.env) {
  const cases = [];
  const configured = String(env.E2E_SECURITY_CASES_MODULE || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const candidates = configured.length > 0
    ? configured
    : ['.baynex/e2e-security-cases.mjs', 'scripts/e2e-security-cases.mjs'];

  for (const rel of candidates) {
    const abs = path.resolve(targetRepoRoot, rel);
    if (!existsSync(abs)) continue;
    const mod = await import(`${pathToFileURL(abs).href}?t=${Date.now()}`);
    const list =
      (Array.isArray(mod?.E2E_SECURITY_CASES) && mod.E2E_SECURITY_CASES) ||
      (Array.isArray(mod?.default) && mod.default) ||
      null;
    if (list) cases.push(...list);
  }
  return cases;
}

export async function extractE2ESecurityBundles({
  targetRepoRoot,
  changedFiles = [],
  runAll = false,
  caseIds = [],
  baseSha = null,
  headSha = null,
  env = process.env,
}) {
  const { astExtractor, v8Coverage } = await loadReviewLintModules();
  const allCases = await loadRegisteredE2ECases(targetRepoRoot, env);
  const specManifest = await loadSpecManifest(targetRepoRoot);

  let selected;
  if (Array.isArray(caseIds) && caseIds.length > 0) {
    const idSet = new Set(caseIds);
    selected = allCases.filter((c) => idSet.has(c.caseId));
  } else {
    selected = astExtractor.selectCasesForChangedFiles(allCases, changedFiles, { runAll, specManifest });
  }

  const bundles = [];
  for (const entry of selected) {
    const coverageResult = await v8Coverage.collectV8CoverageForCase({
      caseId: entry.caseId,
      setupFn: entry.setup,
      runFn: entry.run,
      repoRoot: targetRepoRoot,
    });
    const bundle = await astExtractor.buildE2ESecurityTraceBundle({
      caseId: entry.caseId,
      title: entry.title,
      description: entry.description,
      repoRoot: targetRepoRoot,
      coverageResult,
      changedFiles,
    });
    bundles.push(bundle);
  }

  return {
    schemaVersion: 1,
    extractedAt: new Date().toISOString(),
    baseSha,
    headSha,
    changedFiles,
    selectedCaseIds: selected.map((c) => c.caseId),
    bundles,
  };
}

export function formatE2ESecurityComment(report) {
  const badge = report.status === 'passed' ? 'PASS' : report.status === 'findings' ? 'FAIL' : 'ERROR';
  const lines = [
    E2E_SECURITY_COMMENT_MARKER,
    `### ${E2E_SECURITY_CHECK_CONTEXT} (${badge})`,
    '',
    `- **Engine**: \`${report.model || 'gemini-decision-2'}\` / \`e2e-security-trace-v${report.rubricVersion || '1.0.0'}\` (Layer 2: V8 Precise Coverage + AST Whole-Function Bundle)`,
    `- **Verdict**: \`${report.status}\` (cases evaluated: \`${report.caseSummaries?.length ?? 0}\`)`,
    `- **Detected Rule IDs**: ${report.detectedRuleIds?.length ? report.detectedRuleIds.map((r) => `\`${r}\``).join(', ') : 'None'}`,
    '',
  ];

  if (Array.isArray(report.caseSummaries) && report.caseSummaries.length > 0) {
    lines.push(
      '| E2E Case | Execution Path (Cross-File) | Auth MW | Functions | Bundle Size | Verdict |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const c of report.caseSummaries) {
      const chain = c.fileChain?.length
        ? c.fileChain.map((f) => path.basename(f)).join(' -> ')
        : '-';
      const fnCount = `${c.metrics?.extractedFunctions ?? 0} (unexec-branches: ${c.metrics?.unexecutedBranchesPreservedCount ?? 0})`;
      const sizeKb = c.metrics?.bundleBytes ? `${(c.metrics.bundleBytes / 1024).toFixed(1)} KB` : '-';
      const verdict =
        c.status === 'passed'
          ? 'PASS'
          : c.status === 'findings'
            ? `FAIL (${c.violations.map((v) => v.rule).join(', ')})`
            : 'INCOMPLETE';
      lines.push(
        `| \`${c.caseId}\` | \`${chain}\` | ${c.authMiddlewareExecuted ? 'Yes' : 'No'} | ${fnCount} | ${sizeKb} | ${verdict} |`,
      );
    }
    lines.push('');
  }

  if (Array.isArray(report.findings) && report.findings.length > 0) {
    lines.push('#### Cross-File Security Findings');
    for (const f of report.findings) {
      const chain = f.fileChain?.length ? f.fileChain.join(' -> ') : '-';
      lines.push(
        `- **[\`${f.rule}\`]** ${f.ruleTitle} — Case \`${f.caseId}\` | Path: \`${chain}\` | Anchor: \`${f.reference || 'n/a'}\` (confidence=${Math.round((f.confidence || 0) * 100)}%)`,
      );
      if (f.direction) {
        lines.push(`  - Guidance: ${f.direction}`);
      }
    }
    lines.push('');
  }

  if (Array.isArray(report.uncertainty) && report.uncertainty.length > 0 && report.findings?.length === 0) {
    lines.push('#### Incomplete / Uncertain Evaluations (Fail-Closed)');
    for (const u of report.uncertainty) {
      lines.push(`- Case \`${u.caseId}\` rule \`${u.rule || '*'}\`: ${u.reason || 'insufficient_context'}`);
    }
    lines.push('');
  }

  if (report.status === 'passed' && (!report.caseSummaries || report.caseSummaries.length === 0)) {
    lines.push('No security-boundary E2E cases were impacted by the files changed in this PR.');
  } else if (report.status === 'passed') {
    lines.push('All executed cross-file security boundaries passed authentication, tenant/IDOR isolation, taint flow, and secret-leakage checks.');
  }

  return lines.join('\n') + '\n';
}

export async function buildLiveGeminiConfig(env) {
  const { geminiDecisions } = await loadReviewLintModules();
  const apiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) throw new Error('gemini_api_key_missing');
  const stateDir =
    typeof env.DECISIONS_STATE_DIR === 'string' && env.DECISIONS_STATE_DIR.trim()
      ? path.resolve(env.DECISIONS_STATE_DIR.trim())
      : path.join(tmpdir(), `baynex-e2e-sec-state-${process.pid}`);
  const project =
    typeof env.GITHUB_REPOSITORY === 'string' && env.GITHUB_REPOSITORY.trim()
      ? env.GITHUB_REPOSITORY.trim()
      : 'local/repository';
  const grant =
    typeof env.GITHUB_RUN_ID === 'string' && /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)
      ? `github-actions-run-${env.GITHUB_RUN_ID}`
      : 'e2e-security-trace-live';

  const scope = {
    project,
    purpose: 'e2e_security_trace_review',
    grant,
    handling: 'e2e_security_trace_bundle',
    rubric: 'e2e-security-v1',
  };
  return {
    scope,
    stateDir,
    timeoutMs: 120_000,
    maxUsd: geminiDecisions.DEFAULT_GEMINI_MAX_USD,
    maxInputBytes: geminiDecisions.DEFAULT_GEMINI_MAX_INPUT_BYTES,
    verify: async (identity) => {
      if (
        identity.provider !== 'gemini-decisions' ||
        identity.evaluation !== 'provider' ||
        identity.scope?.purpose !== 'e2e_security_trace_review' ||
        identity.scope?.project !== scope.project ||
        identity.scope?.grant !== scope.grant
      ) {
        return 'not_authorized';
      }
      return true;
    },
    transport: geminiDecisions.createGeminiDecisionTransport({ apiKey }),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const extractOnly = args.has('--extract-only');
  const evaluateOnly = args.has('--evaluate-only');
  const runAll = args.has('--all') || process.env.E2E_SECURITY_RUN_ALL === 'true';

  const targetRepoRoot = path.resolve(process.env.TARGET_REPO_ROOT || process.cwd());
  const bundlesPath = process.env.E2E_BUNDLES_PATH || '';
  const reportPath = process.env.E2E_SECURITY_REPORT_PATH || '';
  const commentPath = process.env.E2E_SECURITY_COMMENT_PATH || '';
  const baseSha = process.env.BASE_SHA || null;
  const headSha = process.env.HEAD_SHA || null;
  const prNumber = /^[1-9][0-9]*$/.test(process.env.PR_NUMBER || '') ? Number(process.env.PR_NUMBER) : null;
  const explicitCaseIds = String(process.env.E2E_SECURITY_CASE_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  let payload;
  if (!evaluateOnly) {
    let changedFiles = [];
    if (process.env.CHANGED_FILES) {
      changedFiles = process.env.CHANGED_FILES.split(/\r?\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (baseSha && headSha) {
      changedFiles = listChangedFiles(targetRepoRoot, baseSha, headSha);
    }
    payload = await extractE2ESecurityBundles({
      targetRepoRoot,
      changedFiles,
      runAll,
      caseIds: explicitCaseIds,
      baseSha,
      headSha,
      env: process.env,
    });
    if (bundlesPath) {
      await mkdir(path.dirname(path.resolve(bundlesPath)), { recursive: true, mode: 0o700 });
      await writeFile(bundlesPath, JSON.stringify(payload, null, 2) + '\n');
    }
    if (extractOnly) {
      console.log(
        JSON.stringify({
          mode: 'extract-only',
          selectedCaseIds: payload.selectedCaseIds,
          bundleCount: payload.bundles.length,
          metrics: payload.bundles.map((b) => ({
            caseId: b.caseId,
            fileChain: b.fileChain,
            authMiddlewareExecuted: b.authMiddlewareExecuted,
            ...b.metrics,
          })),
        }),
      );
      return;
    }
  } else {
    if (!bundlesPath) throw new Error('e2e_bundles_path_required');
    payload = JSON.parse(await readFile(path.resolve(bundlesPath), 'utf8'));
  }

  const { secReview } = await loadReviewLintModules();
  const gemini = await buildLiveGeminiConfig(process.env);
  const report = await secReview.reviewE2ESecurityBundles({
    bundles: payload.bundles || [],
    gemini,
    baseSha: payload.baseSha ?? baseSha,
    headSha: payload.headSha ?? headSha,
    prNumber,
  });

  if (reportPath) {
    await mkdir(path.dirname(path.resolve(reportPath)), { recursive: true, mode: 0o700 });
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  if (commentPath) {
    await mkdir(path.dirname(path.resolve(commentPath)), { recursive: true, mode: 0o700 });
    await writeFile(commentPath, formatE2ESecurityComment(report));
  }

  console.log(JSON.stringify(report));
  process.exitCode = report.publishable === false ? 2 : report.exitCode;
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  main().catch((error) => {
    console.error(
      JSON.stringify({
        status: 'error',
        exitCode: 2,
        error: error?.message || 'e2e_security_review_crashed',
      }),
    );
    process.exitCode = 2;
  });
}
