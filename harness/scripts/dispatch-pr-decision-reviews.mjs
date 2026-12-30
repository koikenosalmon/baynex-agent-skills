#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTEGRATION_BRANCH, carriedReviews, directMergeRefusal, readReleasePolicy, reviewContext } from './release-branches.mjs';

export const SOURCE_EXTENSION_RE = /\.(?:[cm]?[jt]sx?|py|dart|go|rs|swift|java|kt|kts|c|cc|cpp|h|hpp|cs|rb|php|vue|svelte|sh|ex|exs|scala|sql)$/;
export const CANARY_EXCLUDED_LABELS = Object.freeze(['canary-probe', 'do-not-merge']);

export const DEFAULT_WORKFLOWS = Object.freeze({
  codeDiff: {
    workflowFile: 'decisions-pr-review.yml',
    context: 'Decisions code diff review',
  },
  e2eSecurity: {
    workflowFile: 'decisions-e2e-security-review.yml',
    context: 'Decisions E2E Security Trace Review',
  },
});

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SHA_RE = /^[a-f0-9]{40}$/;

const SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|keystore|jks))$/i;
const GENERATED_PATH_RE = /(?:^|\/)(?:node_modules|dist|build|\.dart_tool|\.next|\.open-next|Pods|coverage|\.harness-stash)\/|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|pubspec\.lock|Podfile\.lock)$|\.(?:g|freezed|mocks|min)\.[a-z0-9]+$/i;

export function isPortableSecretPath(filePath) {
  const normalized = String(filePath || '').replaceAll('\\', '/').trim();
  if (!normalized) return false;
  if (/(?:^|\/)\.env\.(?:example|sample|template)$/i.test(normalized)) return false;
  return SECRET_FILE_RE.test(normalized);
}

export function isPortableGeneratedPath(filePath) {
  const normalized = String(filePath || '').replaceAll('\\', '/').trim();
  if (!normalized) return false;
  return GENERATED_PATH_RE.test(normalized);
}

export function isCanaryOrDoNotMergePr(pr) {
  const headRef = String(pr?.head?.ref || '');
  if (headRef.startsWith('canary/')) return true;
  const labels = Array.isArray(pr?.labels) ? pr.labels : [];
  return labels.some((label) => CANARY_EXCLUDED_LABELS.includes(label?.name));
}

export function isEligibleNormalPr(pr, { repo, baseBranch = 'main', expectedHeadSha = null } = {}) {
  if (!pr || typeof pr !== 'object') return { eligible: false, reason: 'pr_missing' };
  if (!Number.isSafeInteger(pr.number) || pr.number < 1) return { eligible: false, reason: 'invalid_pr_number' };
  if (pr.state !== 'open') return { eligible: false, reason: 'pr_not_open' };
  if (pr.draft) return { eligible: false, reason: 'draft_pr_excluded' };
  if (!reviewContext(pr.base?.ref, baseBranch, DEFAULT_WORKFLOWS.codeDiff.context)) return { eligible: false, reason: 'base_branch_mismatch' };
  if (!repo || pr.head?.repo?.full_name !== repo) return { eligible: false, reason: 'fork_pr_excluded' };
  if (!SHA_RE.test(pr.head?.sha || '')) return { eligible: false, reason: 'invalid_head_sha' };
  if (expectedHeadSha && pr.head.sha !== expectedHeadSha) return { eligible: false, reason: 'stale_head_sha' };
  if (isCanaryOrDoNotMergePr(pr)) return { eligible: false, reason: 'canary_or_do_not_merge_excluded' };
  return { eligible: true, reason: 'ok' };
}

export function hasReviewableSourceChange(changedFiles = []) {
  return changedFiles.some((file) => {
    const normalized = String(file || '').replaceAll('\\', '/').trim();
    return Boolean(
      normalized &&
      SOURCE_EXTENSION_RE.test(normalized) &&
      !isPortableSecretPath(normalized) &&
      !isPortableGeneratedPath(normalized),
    );
  });
}

// Settings that decide what CI runs, how often and where. They carry no source extension, so without this list a
// workflow-only pull request was reported as reviewed without anyone reading it. Kept in step with isCiFile in review-lint.
const CI_CONFIG_RE = /^\.github\/workflows\/[^/]+\.ya?ml$|^\.github\/actions\/.+\/action\.ya?ml$|^\.baynex\/ci-policy\.json$|^package\.json$|^(?:\.circleci\/|\.buildkite\/|\.gitlab-ci\.ya?ml$|\.travis\.ya?ml$|bitrise\.ya?ml$|codemagic\.ya?ml$|azure-pipelines\.ya?ml$|\.drone\.ya?ml$|\.cirrus\.ya?ml$|Jenkinsfile$)/;
export const hasCiConfigChange = (changedFiles = []) =>
  changedFiles.some((file) => CI_CONFIG_RE.test(String(file || '').replaceAll('\\', '/').trim()));

/**
 * Pure BX-182 planner deciding which Decision AI workflows to dispatch or mark cleanly
 * skipped for a verified same-repo normal PR. Works for any default base branch (main / dev / etc.).
 */
export function planPortablePrDecisionDispatches({
  prNumber,
  changedFiles = [],
  existingStatuses = [],
  codeDiffWorkflowFile = DEFAULT_WORKFLOWS.codeDiff.workflowFile,
  codeDiffContext = DEFAULT_WORKFLOWS.codeDiff.context,
  enableE2eSecurity = false,
  e2eSecurityWorkflowFile = DEFAULT_WORKFLOWS.e2eSecurity.workflowFile,
  e2eSecurityContext = DEFAULT_WORKFLOWS.e2eSecurity.context,
}) {
  const normalizedFiles = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => String(f || '').replaceAll('\\', '/').trim())
    .filter(Boolean);
  const statusByContext = new Map();
  for (const entry of Array.isArray(existingStatuses) ? existingStatuses : []) {
    if (entry?.context && !statusByContext.has(entry.context)) {
      statusByContext.set(entry.context, entry.state);
    }
  }
  const alreadyCovered = (context) => ['pending', 'success', 'failure'].includes(statusByContext.get(context));
  const hasSource = hasReviewableSourceChange(normalizedFiles);

  const dispatches = [];
  const statusesToPublish = [];
  const skipped = [];

  // Layer 1: Decisions code diff review
  if (alreadyCovered(codeDiffContext)) {
    skipped.push({ layer: 'codeDiff', reason: 'status_already_present' });
  } else if (hasSource || hasCiConfigChange(normalizedFiles)) {
    dispatches.push({
      layer: 'codeDiff',
      workflowFile: codeDiffWorkflowFile,
      inputs: { pr_number: String(prNumber) },
    });
  } else {
    statusesToPublish.push({
      context: codeDiffContext,
      state: 'success',
      description: `${codeDiffContext}: no reviewable source changes (skipped)`,
    });
    skipped.push({ layer: 'codeDiff', reason: 'no_reviewable_source_changes' });
  }

  // Optional Layer 2: Decisions E2E Security Trace Review (only when workflow is installed in target repo)
  if (enableE2eSecurity) {
    if (alreadyCovered(e2eSecurityContext)) {
      skipped.push({ layer: 'e2eSecurity', reason: 'status_already_present' });
    } else if (hasSource) {
      dispatches.push({
        layer: 'e2eSecurity',
        workflowFile: e2eSecurityWorkflowFile,
        inputs: { pr_number: String(prNumber) },
      });
    } else {
      statusesToPublish.push({
        context: e2eSecurityContext,
        state: 'success',
        description: `${e2eSecurityContext}: no reviewable source changes (skipped)`,
      });
      skipped.push({ layer: 'e2eSecurity', reason: 'no_reviewable_source_changes' });
    }
  }

  return {
    prNumber,
    changedFileCount: normalizedFiles.length,
    dispatches,
    statusesToPublish,
    skipped,
  };
}

function ghJson(args, env, cwd) {
  const out = execFileSync('gh', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.trim() ? JSON.parse(out) : null;
}

function ghLines(args, env, cwd) {
  const out = execFileSync('gh', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function resolveTargetPr({ repo, baseBranch, headBranch, headSha, prNumbersRaw, env, cwd }) {
  const explicitNumbers = String(prNumbersRaw || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[1-9][0-9]*$/.test(s));

  for (const num of explicitNumbers) {
    const pr = ghJson(['api', `repos/${repo}/pulls/${num}`], env, cwd);
    if (pr && (!headSha || pr.head?.sha === headSha)) return pr;
  }

  if (headBranch) {
    const owner = repo.split('/')[0];
    const query = `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${headBranch}`)}&per_page=10`;
    const list = ghJson(['api', query], env, cwd);
    if (Array.isArray(list)) {
      const exact = list.find((pr) => reviewContext(pr.base?.ref, baseBranch, DEFAULT_WORKFLOWS.codeDiff.context) && (!headSha || pr.head?.sha === headSha));
      if (exact) return exact;
    }
  }
  return null;
}

export async function dispatchPrDecisionReviews(env = process.env, { cwd = process.cwd() } = {}) {
  const repo = env.GITHUB_REPOSITORY || '';
  const baseBranch = env.REVIEW_BASE_BRANCH || 'main';
  const headBranch = env.WORKFLOW_RUN_HEAD_BRANCH || '';
  const headSha = env.WORKFLOW_RUN_HEAD_SHA || '';
  const prNumbersRaw = env.WORKFLOW_RUN_PR_NUMBERS || '';
  const runUrl = env.GITHUB_RUN_URL || '';
  const codeDiffWorkflowFile = env.CODE_DIFF_WORKFLOW_FILE || DEFAULT_WORKFLOWS.codeDiff.workflowFile;
  const e2eSecurityWorkflowFile = env.E2E_SECURITY_WORKFLOW_FILE || DEFAULT_WORKFLOWS.e2eSecurity.workflowFile;

  if (!REPO_RE.test(repo)) {
    throw new Error('invalid_github_repository');
  }
  if (!BRANCH_RE.test(baseBranch) || baseBranch.includes('..')) {
    throw new Error('invalid_base_branch');
  }
  if (env.GITHUB_REF && env.GITHUB_REF !== `refs/heads/${baseBranch}`) {
    throw new Error('untrusted_dispatcher_ref');
  }

  const pr = await resolveTargetPr({
    repo,
    baseBranch,
    headBranch,
    headSha: SHA_RE.test(headSha) ? headSha : null,
    prNumbersRaw,
    env,
    cwd,
  });

  const check = isEligibleNormalPr(pr, {
    repo,
    baseBranch,
    expectedHeadSha: SHA_RE.test(headSha) ? headSha : null,
  });
  if (!check.eligible) {
    const res = { ok: true, dispatched: false, reason: check.reason, prNumber: pr?.number ?? null };
    console.log(JSON.stringify(res));
    return res;
  }

  const changedFiles = ghLines(
    ['api', `repos/${repo}/pulls/${pr.number}/files?per_page=100`, '--paginate', '--jq', '.[].filename'],
    env,
    cwd,
  );
  const statusPayload = ghJson(['api', `repos/${repo}/commits/${pr.head.sha}/status?per_page=100`], env, cwd);
  const existingStatuses = Array.isArray(statusPayload?.statuses) ? statusPayload.statuses : [];

  // The integration branch gets the code review only; the security trace runs on the way into the default branch.
  const intoIntegration = pr.base.ref === INTEGRATION_BRANCH && baseBranch !== INTEGRATION_BRANCH;
  const enableE2eSecurity = !intoIntegration && (
    env.DISPATCH_E2E_SECURITY === 'true' ||
    (env.DISPATCH_E2E_SECURITY !== 'false' &&
      existsSync(path.join(cwd, '.github/workflows', e2eSecurityWorkflowFile))));

  const codeDiffContext = reviewContext(pr.base.ref, baseBranch, DEFAULT_WORKFLOWS.codeDiff.context), contexts = [codeDiffContext, ...(enableE2eSecurity ? [DEFAULT_WORKFLOWS.e2eSecurity.context] : [])];
  // `error`, not `failure`: after the base was changed the same commit is reviewed normally.
  const refusal = directMergeRefusal(pr, readReleasePolicy(cwd));
  const carried = refusal ? null : await carriedReviews({ api: async route => ghJson(['api', route], env, cwd), repo, pr, contexts, defaultBranch: baseBranch });
  const plan = refusal ? { dispatches: [], statusesToPublish: [{ context: codeDiffContext, state: 'error', description: refusal }] }
    : carried ? { dispatches: [], statusesToPublish: carried } : planPortablePrDecisionDispatches({
    prNumber: pr.number,
    changedFiles,
    existingStatuses,
    codeDiffWorkflowFile,
    codeDiffContext,
    enableE2eSecurity,
    e2eSecurityWorkflowFile,
  });

  for (const item of plan.dispatches) {
    execFileSync(
      'gh',
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/actions/workflows/${item.workflowFile}/dispatches`,
        '-f',
        `ref=${baseBranch}`,
        '-f',
        `inputs[pr_number]=${item.inputs.pr_number}`,
      ],
      { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }

  for (const st of plan.statusesToPublish) {
    const args = [
      'api',
      '--method',
      'POST',
      `repos/${repo}/statuses/${pr.head.sha}`,
      '--silent',
      '-f',
      `context=${st.context}`,
      '-f',
      `state=${st.state}`,
      '-f',
      `description=${st.description.slice(0, 135)}`,
    ];
    if (runUrl) args.push('-f', `target_url=${runUrl}`);
    execFileSync('gh', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  const result = { ok: true, dispatched: true, baseBranch, headSha: pr.head.sha, ...plan };
  console.log(JSON.stringify(result));
  return result;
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
  dispatchPrDecisionReviews(process.env).catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error?.message || 'dispatch_failed' }));
    process.exitCode = 2;
  });
}
