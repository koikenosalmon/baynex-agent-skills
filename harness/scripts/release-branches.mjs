/**
 * Baynex Common Harness — release branch rules shared by the review dispatcher, the deploy guard and the promotion.
 *
 * Flow: pull requests → release<version> → distribution and production → one automatic merge into the default branch.
 * Zero external dependencies.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const RELEASE_BRANCH = /^release(\d+(?:\.\d+){1,3})$/;
const SHA = /^[0-9a-f]{40}$/;
// Longer than any release so far; past it the evidence walk refuses instead of guessing.
const MAX_COMMITS = 300;

/** The CI policy of the trusted checkout, or null when the product has none yet. A broken file throws. */
export function readReleasePolicy(root) {
  const file = path.join(root, '.baynex/ci-policy.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}
export const releaseVersion = branch => RELEASE_BRANCH.exec(String(branch ?? ''))?.[1] ?? null;
export const isReleaseBranch = branch => releaseVersion(branch) !== null;
/** A pull request is reviewed when it targets the default branch or a release branch. */
export const acceptsBase = (base, defaultBranch = 'main') => base === defaultBranch || isReleaseBranch(base);
/** Where a product collects work before the default branch. Its pull requests are reviewed too, once the signal workflow lists it. */
export const INTEGRATION_BRANCH = 'dev';
/**
 * The status name a review of a pull request into `base` reports under, or null when that base is not reviewed.
 * A commit status belongs to a commit, not to a pull request. The integration branch therefore has its own name: a small change
 * passed there must not satisfy the same commit's pull request into the default branch, which can carry far more.
 */
export function reviewContext(base, defaultBranch, context) {
  if (acceptsBase(base, defaultBranch)) return context;
  return base === INTEGRATION_BRANCH ? `${context} (${INTEGRATION_BRANCH})` : null;
}
/** The automatic merge of a deployed release into the default branch. */
export const isPromotion = (pr, defaultBranch = 'main') => pr?.base?.ref === defaultBranch && isReleaseBranch(pr?.head?.ref)
  && pr.head?.repo?.full_name === pr.base?.repo?.full_name;

/**
 * Why a pull request may not go into the default branch directly, or null. `policy` is .baynex/ci-policy.json of the trusted
 * checkout. Only a release branch passes; for a `release-only` app GitHub then lets nobody but the owner's own operation merge it.
 */
export function directMergeRefusal(pr, policy, now = Date.now()) {
  const defaultBranch = policy?.defaultBranch ?? 'main';
  const from = Date.parse(policy?.releaseBranchRequiredFrom ?? '');
  if (pr?.base?.ref !== defaultBranch || !(now >= from)) return null;
  if (!['internal', 'release-only'].includes(policy.releaseFlow) || isPromotion(pr, defaultBranch)) return null;
  return `${defaultBranch} への直接マージは終了。base を release<version> に変更`;
}

/** Latest state of each required name on a commit: 'success', 'failure', 'pending' or 'missing'. `api(path)` resolves to JSON. */
export async function requiredStates({ api, repo, sha, required }) {
  if (!SHA.test(sha ?? '')) throw new Error('invalid_commit');
  const [status, checks] = await Promise.all([api(`repos/${repo}/commits/${sha}/status?per_page=100`),
    api(`repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=latest`)]);
  return Object.fromEntries(required.map(name => {
    const found = [];
    const reported = (status?.statuses ?? []).find(item => item.context === name);
    if (reported) found.push(reported.state === 'error' ? 'failure' : reported.state);
    for (const run of (checks?.check_runs ?? []).filter(item => item.name === name)) {
      found.push(run.status !== 'completed' ? 'pending' : ['success', 'neutral', 'skipped'].includes(run.conclusion) ? 'success' : 'failure');
    }
    // Two results for one name must agree before it counts as passed.
    const state = !found.length ? 'missing' : found.includes('failure') ? 'failure' : found.includes('pending') ? 'pending' : 'success';
    return [name, state];
  }));
}

/**
 * How many commits of the default branch a release lacks, from GitHub's comparison `<default>...<release>`.
 * A promotion leaves a merge commit on the default branch that the release branch never gets. It adds no content: the default
 * branch then has the very tree of the last commit both share, so the next change of the same version may follow.
 */
export function missingFromRelease(comparison) {
  const tree = commit => commit?.commit?.tree?.sha;
  const shared = tree(comparison?.merge_base_commit);
  return comparison.behind_by > 0 && SHA.test(shared ?? '') && shared === tree(comparison.base_commit) ? 0 : comparison.behind_by;
}

/**
 * Walks a release branch from its head back to the default branch and returns every commit that did not arrive through a
 * merged pull request into this branch with all `required` checks passed. An empty list is the evidence that the branch
 * contains reviewed changes only.
 */
export async function unreviewedCommits({ api, repo, branch, head, defaultBranch = 'main', required }) {
  if (!isReleaseBranch(branch) || !SHA.test(head ?? '')) throw new Error('invalid_release_branch');
  // Everything the default branch already has was reviewed on its way there, also when it came in through a merge of that branch.
  const ahead = new Set();
  for (let page = 1; ; page++) {
    const comparison = await api(`repos/${repo}/compare/${encodeURIComponent(defaultBranch)}...${head}?per_page=100&page=${page}`);
    if (!Array.isArray(comparison?.commits) || !Number.isInteger(comparison.ahead_by)) throw new Error('release_base_unknown');
    if (comparison.ahead_by > MAX_COMMITS) throw new Error('release_too_long');
    for (const commit of comparison.commits) ahead.add(commit.sha);
    if (ahead.size >= comparison.ahead_by) break;
    if (!comparison.commits.length) throw new Error('release_history_unknown');
  }
  if (ahead.size && !ahead.has(head)) throw new Error('release_history_unknown');
  const refused = [];
  // Each commit is looked at once, so even a history that contradicts itself ends.
  for (let sha = head; ahead.delete(sha);) {
    const [commit, pulls] = await Promise.all([api(`repos/${repo}/commits/${sha}`), api(`repos/${repo}/commits/${sha}/pulls?per_page=100`)]);
    const pull = (Array.isArray(pulls) ? pulls : []).find(item => item.merged_at && item.merge_commit_sha === sha && item.base?.ref === branch
      && item.base?.repo?.full_name === repo);
    if (!pull) refused.push({ sha, reason: 'no_pull_request' });
    else {
      const states = await requiredStates({ api, repo, sha: pull.head.sha, required });
      const missing = Object.entries(states).filter(([, state]) => state !== 'success').map(([name, state]) => `${name}=${state}`);
      // The reviews run on the default branch, so its newest commit also collects their records for other pull requests.
      // A pull request that only brought the default branch over needs no second review.
      const known = missing.length && (await api(`repos/${repo}/compare/${encodeURIComponent(defaultBranch)}...${pull.head.sha}?per_page=1`))?.ahead_by === 0;
      if (missing.length && !known) refused.push({ sha, pull: pull.number, reason: missing.join(', ') });
    }
    const parent = commit?.parents?.[0]?.sha;
    if (!SHA.test(parent ?? '')) throw new Error('release_history_unknown');
    sha = parent;
  }
  return refused;
}

/**
 * The promotion pull request repeats changes that were each reviewed on their way into the release branch. When the evidence
 * is complete, the reviews carry over as successes; otherwise null, and the promotion is reviewed like any other change.
 */
export async function carriedReviews({ api, repo, pr, contexts, defaultBranch = 'main' }) {
  if (!isPromotion(pr, defaultBranch)) return null;
  const refused = await unreviewedCommits({ api, repo, branch: pr.head.ref, head: pr.head.sha, defaultBranch, required: contexts });
  if (refused.length) return null;
  return contexts.map(context => ({ context, state: 'success', description: `${pr.head.ref} へのマージ時に全変更を審査済み` }));
}

/** GitHub REST reader and writer on fetch, for scripts that run without gh. */
export function githubApi(token, { fetcher = fetch, timeoutMs = 20_000, waitMs = 2_000 } = {}) {
  if (!token) throw new Error('github_token_required');
  const send = async (path, { method, body }) => {
    const response = await fetcher(`https://api.github.com/${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        'user-agent': 'Baynex-Release-Flow/1.0', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!response.ok) throw Object.assign(new Error(`github_http_${response.status}`), { status: response.status, path });
    return response.status === 204 ? null : response.json();
  };
  // A read changes nothing, so a timeout or a 5xx is asked again twice. A write is never repeated: GitHub may have applied it.
  return async (path, { method = 'GET', body } = {}) => {
    for (let left = method === 'GET' ? 2 : 0; ; left -= 1) {
      try { return await send(path, { method, body }); } catch (error) {
        if (!left || (error.status && error.status < 500)) throw error;
        await new Promise(done => setTimeout(done, waitMs));
      }
    }
  };
}

/** Names the default branch requires, read from GitHub so a release can never ask for less than a direct merge would. */
export async function requiredChecks({ api, repo, defaultBranch = 'main' }) {
  const branch = await api(`repos/${repo}/branches/${encodeURIComponent(defaultBranch)}`);
  const names = branch?.protection?.required_status_checks?.contexts ?? [];
  if (!names.length) throw new Error('required_checks_unknown');
  return names;
}
