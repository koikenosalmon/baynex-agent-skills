#!/usr/bin/env node
// Carries the signed verdict ledger of a decision review from one run to the next, on whichever runner either one lands.
//
//   take   before the review: fetches the ledger of the last run
//   keep   after the review: stores it, reads it back, and raises an alert when the ledger does not do its job
//   check  the alert alone, for a review that keeps its ledger elsewhere and says in LEDGER_KEEP_ERROR how that went
//
// The store is the output of a check run on the first commit of the repository. A runner's disk or actions/cache would
// not do: the reviews move between our own Mac and hosted runners, which share neither, and a cache that fails to save
// only prints a warning (#803: ten of ten saves were lost that way without anybody noticing).
// A check run is reached through the same API everywhere, and one on the first commit shows up on no pull request.
// The entries are signed by the review step, so what another job writes here counts as absent.
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

const PART = 65_000; // GitHub takes 65,535 characters in each of the two output fields.
const CAPACITY = 2 * PART;
const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const NAME = /^[a-z0-9-]{1,60}$/;

const encode = ledger => gzipSync(JSON.stringify(ledger), { level: 9 }).toString('base64');

/** The ledger as text that fits the store. Entries are in order of use, so the ones that do not fit are the least needed. */
export function packLedger(ledger, capacity = CAPACITY) {
  const entries = Object.entries(ledger.entries ?? {});
  const packed = count => encode({ ...ledger, entries: Object.fromEntries(entries.slice(0, count)) });
  let count = entries.length;
  if (packed(count).length > capacity) {
    let tooMany = count;
    count = 0;
    while (tooMany - count > 1) {
      const middle = Math.floor((count + tooMany) / 2);
      if (packed(middle).length <= capacity) count = middle; else tooMany = middle;
    }
  }
  return { text: packed(count), count, dropped: entries.length - count };
}

export const unpackLedger = text => JSON.parse(gunzipSync(Buffer.from(text, 'base64'), { maxOutputLength: MAX_LEDGER_BYTES }).toString('utf8'));

/** GitHub's REST API with the job token. Every failure is thrown; the caller decides what a failure means. */
export function githubApi({ repo, token, fetchImpl = globalThis.fetch, url = 'https://api.github.com' }) {
  return async (method, route, body) => {
    const response = await fetchImpl(`${url}/repos/${repo}/${route}`, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`github_${response.status}:${method} ${route.split('?')[0]}`);
    return { data: response.status === 204 ? null : await response.json(), link: response.headers.get('link') ?? '' };
  };
}

/** The first commit of the default branch: it never changes and belongs to no open pull request. */
export async function firstCommit(api) {
  const { data, link } = await api('GET', 'commits?per_page=1');
  const last = /[?&]page=(\d+)[^>]*>; rel="last"/.exec(link)?.[1];
  const [commit] = last ? (await api('GET', `commits?per_page=1&page=${last}`)).data : data;
  if (!/^[0-9a-f]{40}$/.test(commit?.sha ?? '')) throw new Error('first_commit_unknown');
  return commit.sha;
}

async function find(api, anchor, name) {
  const { data } = await api('GET', `commits/${anchor}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`);
  return (data.check_runs ?? []).filter(run => run.name === name && run.app?.slug === 'github-actions').sort((a, b) => b.id - a.id)[0] ?? null;
}

const payload = run => (run?.output?.summary ?? '').trim() + (run?.output?.text ?? '').trim();

/** The stored ledger, or null when this review has never kept one. */
export async function takeLedger({ api, name }) {
  const run = await find(api, await firstCommit(api), name);
  return run ? unpackLedger(payload(run)) : null;
}

/** Stores the ledger and proves it by reading it back through the way the next run will use. */
export async function keepLedger({ api, name, ledger }) {
  const { text, count, dropped } = packLedger(ledger);
  const anchor = await firstCommit(api), earlier = await find(api, anchor, name);
  const output = { title: `${count} verdicts`, summary: text.slice(0, PART), text: text.slice(PART) || ' ' };
  const body = { name, status: 'completed', conclusion: 'neutral', output };
  if (earlier) await api('PATCH', `check-runs/${earlier.id}`, body);
  else await api('POST', 'check-runs', { ...body, head_sha: anchor });
  if (payload(await find(api, anchor, name)) !== text) throw new Error('ledger_differs_after_saving');
  return { count, dropped };
}

/**
 * What is wrong with the way the ledger served this run, in words for the alert; empty when it works. A verdict never
 * depends on any of this: a ledger that is lost costs a full review, which is exactly what must not go unnoticed.
 */
export function ledgerProblems({ takeError = null, report, keepError = null }) {
  const problems = [];
  if (takeError) problems.push(`前回の台帳を読めませんでした（${takeError}）`);
  if (keepError) problems.push(`台帳を保存できませんでした（${keepError}）`);
  if (!report) return problems;
  if (report.unreadable) problems.push('受け取った台帳のファイルが壊れています');
  if (report.kept === null) problems.push('審査が台帳のファイルを書けませんでした');
  if (report.rejected > 0) problems.push(`${report.stored} 件中 ${report.rejected} 件の署名が合いません（鍵の変更か改ざん）`);
  if (report.known > 0 && report.reused === 0 && report.unexplained > 0)
    problems.push(`変更も規約も前回と同じ問いが ${report.unexplained} 件あるのに、1件も再利用されていません`);
  return problems;
}

/** One open issue per review: it opens with the first problem and closes with the next run that has none. */
export async function reportProblems({ api, label, problems, runUrl, owner }) {
  const title = `判断AIの台帳（キャッシュ）が働いていません: ${label}`;
  const { data } = await api('GET', 'issues?state=open&creator=github-actions%5Bbot%5D&per_page=100');
  const open = data.filter(issue => issue.title === title && !issue.pull_request);
  if (problems.length && !open.length) {
    await api('POST', 'issues', { title, assignees: [owner],
      body: `判定には影響ありませんが、同じ入力を毎回有料で審査しています。直ると、この課題は自動で閉じます。\n\n${problems.map(text => `- ${text}`).join('\n')}\n\n実行記録: ${runUrl}` });
    return 'opened';
  }
  if (!problems.length) for (const { number } of open) {
    await api('POST', `issues/${number}/comments`, { body: `台帳の保存と読み戻しを確認しました。実行記録: ${runUrl}` });
    await api('PATCH', `issues/${number}`, { state: 'closed', state_reason: 'completed' });
  }
  return problems.length ? 'still_open' : open.length ? 'closed' : 'healthy';
}

const readJson = file => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);

export async function main([command], env = process.env, { fetchImpl } = {}) {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo = '', LEDGER_NAME: name = '', DECISIONS_LEDGER_PATH: file = '' } = env;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !NAME.test(name) || !file) throw new Error('ledger_store_unconfigured');
  const api = githubApi({ repo, token, ...(fetchImpl ? { fetchImpl } : {}) });
  const storeName = `decisions-ledger-${name}`;
  if (command === 'take') {
    let takeError = '';
    try {
      const ledger = await takeLedger({ api, name: storeName });
      if (ledger) {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify(ledger), { mode: 0o600 });
      }
      console.log(JSON.stringify({ event: 'ledger_taken', name, entries: ledger ? Object.keys(ledger.entries ?? {}).length : null }));
    } catch (error) {
      takeError = error.message.slice(0, 200).replaceAll('\n', ' ');
      console.log(`::error title=判断AIの台帳を読めません::${takeError}`);
    }
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `error=${takeError}\n`);
    return 0; // The review goes on without it and pays in full; `keep` raises the alert.
  }
  if (!['keep', 'check'].includes(command)) throw new Error('unknown_command');
  const report = readJson(env.DECISIONS_LEDGER_REPORT);
  let keepError = env.LEDGER_KEEP_ERROR || null, stored = null;
  if (report && command === 'keep') {
    try { stored = await keepLedger({ api, name: storeName, ledger: readJson(file) ?? { entries: {} } }); } catch (error) { keepError = error.message.slice(0, 200); }
  }
  const problems = ledgerProblems({ takeError: env.LEDGER_TAKE_ERROR || null, report, keepError });
  console.log(JSON.stringify({ event: 'ledger_kept', name, stored, report, problems }));
  for (const problem of problems) console.log(`::error title=判断AIの台帳が働いていません::${problem}`);
  // A review that ended before it could use a ledger says nothing about the ledger: leave the issue as it is.
  if (!report && !problems.length) return 0;
  await reportProblems({ api, label: env.LEDGER_LABEL || name, problems, owner: repo.split('/')[0],
    runUrl: `${env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` });
  return problems.length ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.log(`::error title=判断AIの台帳の確認が失敗しました::${error.message}`);
    process.exitCode = 1;
  });
}
