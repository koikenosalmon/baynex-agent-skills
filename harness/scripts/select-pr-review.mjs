#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { directMergeRefusal, readReleasePolicy, reviewContext } from './release-branches.mjs';

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;
const SHA_PATTERN = /^[a-f0-9]{40}$/;

async function loadContextPathParser() {
  const candidates = [
    new URL('../../review-lint/lib/pr-context-request.mjs', import.meta.url),
    new URL('../../packages/baynex-review-lint/lib/pr-context-request.mjs', import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(fileURLToPath(url))) {
      const mod = await import(url.href);
      return mod.contextPathsFromPrBody;
    }
  }
  throw new Error('review_context_parser_unavailable');
}

export async function selectPrForReview(env = process.env, { cwd = process.cwd() } = {}) {
  const contextPathsFromPrBody = await loadContextPathParser();
  const repo = env.GITHUB_REPOSITORY || '';
  const allowedRepo = env.REVIEW_ALLOWED_REPOSITORY || '';
  const baseBranch = env.REVIEW_BASE_BRANCH || 'main';
  const defaultContext = env.REVIEW_STATUS_CONTEXT || 'Decisions code diff review';
  const requested = env.PR_NUMBER || '';
  const rolloutPath = env.REVIEW_ROLLOUT_PATH || '';

  if (
    !REPO_PATTERN.test(repo) ||
    (allowedRepo && repo !== allowedRepo) ||
    !BRANCH_PATTERN.test(baseBranch) ||
    baseBranch.includes('..') ||
    env.GITHUB_REF !== `refs/heads/${baseBranch}` ||
    (requested && !/^[1-9][0-9]{0,9}$/.test(requested))
  ) {
    throw new Error('invalid_review_context');
  }

  const command = (file, args) => {
    try {
      return execFileSync(file, args, {
        cwd,
        env,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      throw new Error('review_selection_command_failed');
    }
  };

  const api = (path) => {
    const response = command('gh', ['api', `repos/${repo}/${path}`]);
    try {
      return JSON.parse(response);
    } catch {
      throw new Error('review_selection_invalid_response');
    }
  };

  // A week covers delayed schedules and bounds idle API use. When a rollout
  // path is configured (e.g. Baynex's main repo), also bound by its first commit.
  let cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  if (rolloutPath) {
    const rollout = command('git', ['log', '-1', '--diff-filter=A', '--format=%ct', '--', rolloutPath]).trim();
    if (!/^\d{10}$/.test(rollout)) throw new Error('review_rollout_unknown');
    cutoff = Math.max(Number(rollout) * 1000, cutoff);
  }

  const policy = readReleasePolicy(cwd);
  function* candidates() {
    if (requested) {
      yield api(`pulls/${requested}`);
      return;
    }
    const encodedBase = encodeURIComponent(baseBranch);
    for (let page = 1; ; page++) {
      const batch = api(`pulls?state=all&base=${encodedBase}&sort=updated&direction=desc&per_page=100&page=${page}`);
      for (const pr of batch) {
        if (Date.parse(pr.updated_at) < cutoff) return;
        yield pr;
      }
      if (batch.length < 100) return;
    }
  }

  for (const pr of candidates()) {
    const context = reviewContext(pr.base?.ref, baseBranch, defaultContext);
    const isCanaryPr = Boolean(
      pr.head?.ref?.startsWith('canary/') ||
      (Array.isArray(pr.labels) && pr.labels.some((label) => label?.name === 'canary-probe')),
    );
    // Scheduled polling must never consume budget on canary probe PRs; explicit
    // workflow_dispatch with PR_NUMBER may review a Draft canary probe PR.
    if (!requested && isCanaryPr) continue;
    const draftAllowed = Boolean(requested && isCanaryPr);
    if (
      !Number.isSafeInteger(pr.number) ||
      pr.number < 1 ||
      (pr.draft && !draftAllowed) ||
      !context ||
      pr.head?.repo?.full_name !== repo ||
      (pr.state !== 'open' && !pr.merged_at) ||
      !SHA_PATTERN.test(pr.base?.sha || '') ||
      !SHA_PATTERN.test(pr.head?.sha || '')
    ) {
      continue;
    }
    // A manual start must not approve what the dispatcher refused. A draft canary probe is only there to be judged and is closed
    // afterwards; refusing it would silently stop the check that the reviewer still finds planted defects.
    const probe = draftAllowed && pr.draft && pr.labels?.some((label) => label?.name === 'do-not-merge');
    if (!pr.merged_at && !probe && directMergeRefusal(pr, policy)) continue;
    const statuses = api(`commits/${pr.head.sha}/status?per_page=100`).statuses || [];
    const previous = statuses.find((status) => status.context === context);
    // Only a fresh manual request can retry an incomplete review at the same head.
    if (previous && !(requested && previous.state === 'error')) continue;
    // After a merge, base branch may already contain the head. The first PR commit's
    // parent keeps the original patch available in that case.
    const base = pr.merged_at
      ? api(`pulls/${pr.number}/commits?per_page=1`)[0]?.parents?.[0]?.sha
      : pr.base.sha;
    if (!SHA_PATTERN.test(base || '')) throw new Error('review_base_missing');
    let contextPaths;
    try {
      contextPaths = contextPathsFromPrBody(pr.body);
    } catch (error) {
      if (error.code !== 'review_context_invalid') throw error;
      contextPaths = null; // Let the evaluator record an incomplete review on this head.
    }
    writeFileSync(env.PR_CONTEXT_FILE, JSON.stringify(contextPaths), { flag: 'wx', mode: 0o600 });
    appendFileSync(env.GITHUB_OUTPUT, `number=${pr.number}\nbase=${base}\nhead=${pr.head.sha}\ncontext=${context}\n`);
    console.log(`Selected PR #${pr.number} at ${pr.head.sha}`);
    return { number: pr.number, base, head: pr.head.sha, contextPaths };
  }
  return null;
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  selectPrForReview(process.env).catch(() => {
    console.error('review_selection_failed');
    process.exitCode = 2;
  });
}
