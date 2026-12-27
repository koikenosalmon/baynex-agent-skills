#!/usr/bin/env node
/**
 * Baynex Common Harness — merges a deployed release branch into the default branch.
 *
 * Runs after the deploy (or distribution) of a release branch succeeded. It opens the pull request, waits for the same
 * required checks every merge needs, and merges with a merge commit so the default branch contains the deployed commit
 * itself. It never deploys, never pushes and never merges anything GitHub would not let a person merge.
 *
 *   node harness/scripts/promote-release.mjs --repo owner/app --branch release1.0.0 --sha <deployed commit>
 *     [--base main] [--required a,b] [--wait-minutes 40]
 *     [--direct] [--deploy-workflows deploy.yml,distribute.yml]
 *
 * PR_TOKEN opens and merges the pull request (a GitHub App token, so the checks of the pull request start);
 * GITHUB_TOKEN reads. --direct is for a repository without such a token: the merge happens only when every commit of the
 * release arrived through a merged pull request with all --required checks passed. A protected default branch also takes
 * nothing but a pull request, and one opened with GITHUB_TOKEN would start no checks, so --direct merges the pull request a
 * person opened from the release branch, after the checks the protection asks for. --deploy-workflows names the workflows that deliver a release: a run of one on this commit
 * that is unfinished postpones the promotion to its own completion event, and one that failed refuses it. Exit: 0 merged or nothing to do, 1 refused or timed out.
 */
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { githubApi, isReleaseBranch, missingFromRelease, releaseVersion, requiredChecks, requiredStates, unreviewedCommits } from './release-branches.mjs';

const SHA = /^[0-9a-f]{40}$/;
const POLL_MS = 30_000;
const SETTLE_MS = 20_000;

/** 'running' while a delivery of this commit is unfinished; throws when the latest run of one failed. Workflows skipped by their path filter have no run. */
export async function deliveryState({ api, repo, branch, sha, workflows }) {
  const states = await Promise.all(workflows.map(async file => {
    if (!/^[\w.-]+\.ya?ml$/.test(file)) throw new Error('invalid_deploy_workflow');
    const runs = (await api(`repos/${repo}/actions/workflows/${file}/runs?branch=${branch}&head_sha=${sha}&per_page=20`))?.workflow_runs ?? [];
    const latest = runs.sort((left, right) => right.id - left.id)[0];
    return { file, state: !latest ? 'none' : latest.status !== 'completed' ? 'running' : latest.conclusion === 'success' ? 'success' : 'failure' };
  }));
  const failed = states.filter(item => item.state === 'failure');
  if (failed.length) throw new Error(`release_delivery_failed:${failed.map(item => item.file).join(',')}`);
  return states.some(item => item.state === 'running') ? 'running' : 'complete';
}

/** `releaseFlow` of the delivered commit; null for a repository without a policy. Anything unreadable refuses the promotion. */
async function releaseFlowOf({ api, repo, sha }) {
  let file;
  try { file = await api(`repos/${repo}/contents/.baynex/ci-policy.json?ref=${sha}`); }
  catch (error) { if (error.status === 404) return null; throw error; }
  return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')).releaseFlow ?? null;
}

/** One name per line, or separated by commas: a check name may itself contain a comma. */
export const listOf = text => (text ?? '').split(/\n/.test(text ?? '') ? '\n' : ',').map(item => item.trim()).filter(Boolean);

export async function promoteRelease({ repo, branch, sha, base = 'main', required = null, direct = false, deployWorkflows = [], read, write, waitMs = 40 * 60_000,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now, log = console.log }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !isReleaseBranch(branch) || !SHA.test(sha ?? '')) throw new Error('invalid_promotion');
  const version = releaseVersion(branch);
  // An app whose owner moves the default branch by hand is never promoted, whoever starts this. The policy travels with the release.
  if (await releaseFlowOf({ api: read, repo, sha }) === 'release-only') return { status: 'owner_merges_by_hand', version };
  const headOf = async () => (await read(`repos/${repo}/git/ref/heads/${branch}`))?.object?.sha;
  // A newer merge into the release branch has its own deploy, and that run promotes both.
  if (await headOf() !== sha) return { status: 'newer_release_pending', version };
  if (deployWorkflows.length) {
    // All workflows of one push are created together, but the list may lag behind them for a moment.
    await wait(SETTLE_MS);
    if (await deliveryState({ api: read, repo, branch, sha, workflows: deployWorkflows }) === 'running') return { status: 'delivery_running', version };
  }
  const comparison = await read(`repos/${repo}/compare/${encodeURIComponent(base)}...${sha}?per_page=1`);
  if (comparison.ahead_by === 0) return { status: 'already_promoted', version };
  // The default branch would become a mix that never ran in production.
  if (missingFromRelease(comparison) !== 0) throw new Error(`release_behind_${base}`);
  if (direct) {
    if (!required?.length) throw new Error('required_checks_unknown');
    const refused = await unreviewedCommits({ api: read, repo, branch, head: sha, defaultBranch: base, required });
    if (refused.length) throw new Error(`release_contains_unreviewed_commits:${refused.map(item => `${item.sha.slice(0, 12)} ${item.reason}`).join('; ')}`);
    if (await headOf() !== sha) return { status: 'newer_release_pending', version };
  }
  // Read from GitHub: the names a caller lists are the evidence of each change, not what the default branch asks for.
  const protectedNames = direct ? await requiredChecks({ api: read, repo, defaultBranch: base }).catch(error => {
    if (error.message === 'required_checks_unknown') return null;
    throw error;
  }) : null;
  if (direct && !protectedNames) {
    const merged = await write(`repos/${repo}/merges`, { method: 'POST', body: { base, head: sha, commit_message: `chore(release): promote ${branch}\n\nDeployed commit: ${sha}` } });
    return { status: 'promoted', version, commit: merged?.sha };
  }
  const owner = repo.split('/')[0];
  const query = `repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&head=${encodeURIComponent(`${owner}:${branch}`)}`;
  const opened = (await read(query))[0];
  if (direct && !opened) throw new Error('promotion_pull_request_missing');
  const pull = opened ?? await write(`repos/${repo}/pulls`, { method: 'POST', body: { base, head: branch,
    title: `chore(release): ${version} を ${base} へ反映`,
    body: `## ${version}\n\n配布・本番反映が成功した \`${branch}\`（${sha.slice(0, 12)}）を \`${base}\` へ取り込む。\n共通の昇格ワークフローが作成し、必須チェックがすべて通った後に自動でマージする。` } });
  log(`promotion_pull_request:#${pull.number}`);
  const names = protectedNames ?? required ?? await requiredChecks({ api: read, repo, defaultBranch: base });
  const deadline = now() + waitMs;
  for (;;) {
    const states = await requiredStates({ api: read, repo, sha, required: names });
    const failed = names.filter(name => states[name] === 'failure');
    if (failed.length) throw Object.assign(new Error(`promotion_checks_failed:${failed.join(',')}`), { pull: pull.number });
    const open = names.filter(name => states[name] !== 'success');
    if (!open.length) break;
    if (now() >= deadline) throw Object.assign(new Error(`promotion_checks_timeout:${open.join(',')}`), { pull: pull.number });
    log(`waiting:${open.join(',')}`);
    await wait(POLL_MS);
  }
  if (await headOf() !== sha) return { status: 'newer_release_pending', version, pull: pull.number };
  // GitHub enforces the branch protection here; `sha` refuses a head that moved in between.
  const merged = await write(`repos/${repo}/pulls/${pull.number}/merge`, { method: 'PUT', body: { sha, merge_method: 'merge',
    commit_title: `chore(release): promote ${branch} (#${pull.number})`, commit_message: `Deployed commit: ${sha}` } });
  return { status: 'promoted', version, pull: pull.number, commit: merged.sha };
}

async function main() {
  const { values } = parseArgs({ options: { repo: { type: 'string', default: process.env.GITHUB_REPOSITORY }, branch: { type: 'string' }, sha: { type: 'string' },
    base: { type: 'string', default: 'main' }, required: { type: 'string' }, 'wait-minutes': { type: 'string', default: '40' },
    direct: { type: 'boolean', default: false }, 'deploy-workflows': { type: 'string', default: '' } } });
  const minutes = Number(values['wait-minutes']);
  if (!(minutes > 0 && minutes <= 120)) throw new Error('invalid_wait_minutes');
  const result = await promoteRelease({ repo: values.repo, branch: values.branch, sha: values.sha, base: values.base, direct: values.direct,
    required: values.required ? listOf(values.required) : null, deployWorkflows: listOf(values['deploy-workflows']),
    read: githubApi(process.env.GITHUB_TOKEN), write: githubApi(process.env.PR_TOKEN || process.env.GITHUB_TOKEN), waitMs: minutes * 60_000 });
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`${values.branch}\` → \`${values.base}\`: ${result.status}${result.pull ? `（#${result.pull}）` : ''}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`promotion_refused:${error.message}${error.pull ? ` (#${error.pull})` : ''}`); process.exitCode = 1; });
}
