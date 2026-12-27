#!/usr/bin/env node
// Counts what the decision reviews spend per day and per pull request, warns early and stops a runaway.
//
//   check   before a review: writes `stop=<status description>` when today's limit is reached, otherwise an empty value
//   record  after a review: adds its input tokens to today's count and keeps the day's alert issue up to date
//   show    prints today's count
//
// Every review adds one check run to the first commit of the repository (see review-ledger-store.mjs for why there).
// Adding never overwrites what a review running at the same time has added. A stopped review reports "not evaluated":
// it blocks the merge, is never a pass, and decisions-pr-retry.yml asks again later. Canary pull requests are counted
// but never stopped, and a guard that cannot read its own count lets the review run: it saves money, it judges nothing.
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_API_ORIGIN, fetchGitHubOidcToken } from './feature-sync-client.mjs';
import { firstCommit, githubApi } from './review-ledger-store.mjs';

export const LIMITS = Object.freeze({ hourStop: 6_000_000, dayWarn: 8_000_000, dayStop: 20_000_000, prWarn: 2_000_000, prStop: 4_000_000 });
export const OVERRIDE_LABEL = 'decisions-budget-ok';
const USD_PER_TOKEN = 0.1 / 1_000_000;
// A request that did not report its usage counts as a large one, so that a missing number never hides cost.
const UNREPORTED_REQUEST_TOKENS = 60_000;
const PAGE = 100, MAX_PAGES = 20;
const LAYERS = { code: 'コードの差分審査', ui: '画面審査', e2e: 'E2Eセキュリティ審査', purpose: '機能の目的の審査' };
const CONTEXTS = { code: 'Decisions code diff review', ui: 'UI Design & Quality Review', e2e: 'Decisions E2E Security Trace Review' };

/** The calendar day in Japan, where the bill is read. */
export const dayOf = (now = Date.now()) => new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
const recordName = day => `decisions-usage-${day}`;

export function limitsFrom(env) {
  const names = { hourStop: 'DECISIONS_HOUR_STOP_TOKENS', dayWarn: 'DECISIONS_DAY_WARN_TOKENS', dayStop: 'DECISIONS_DAY_STOP_TOKENS', prWarn: 'DECISIONS_PR_WARN_TOKENS', prStop: 'DECISIONS_PR_STOP_TOKENS' };
  return Object.fromEntries(Object.entries(names).map(([key, name]) => [key, /^[1-9]\d{0,11}$/.test(env[name] ?? '') ? Number(env[name]) : LIMITS[key]]));
}

/** Input tokens of one review result; a request without a reported number is estimated. */
export function tokensOf(usage) {
  if (!usage) return 0;
  return Number.isSafeInteger(usage.inputTokens) ? usage.inputTokens : (usage.requests || 1) * UNREPORTED_REQUEST_TOKENS;
}

const valid = row => row && Object.hasOwn(LAYERS, row.layer) && Number.isSafeInteger(row.pr) && Number.isSafeInteger(row.tokens) && row.tokens >= 0;

export async function readDay({ api, anchor, day }) {
  const rows = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await api('GET', `commits/${anchor}/check-runs?check_name=${recordName(day)}&filter=all&per_page=${PAGE}&page=${page}`);
    const runs = data.check_runs ?? [];
    for (const run of runs) {
      if (run.app?.slug !== 'github-actions') continue;
      try { const row = JSON.parse(run.output?.title ?? ''); if (valid(row)) rows.push({ ...row, id: run.id, at: Date.parse(run.completed_at ?? '') }); } catch { /* Not one of ours. */ }
    }
    if (runs.length < PAGE) return rows;
  }
  throw new Error('too_many_records');
}

export function totals(rows) {
  const add = (map, key, tokens) => map.set(key, (map.get(key) ?? 0) + tokens);
  const byPr = new Map(), byLayer = new Map();
  let day = 0;
  for (const { layer, pr, tokens, canary } of rows) {
    day += tokens;
    add(byLayer, layer, tokens);
    add(byPr, canary ? 'canary' : pr, tokens);
  }
  return { day, byPr, byLayer };
}

const lastHour = (rows, now) => totals(rows.filter(({ at }) => at > now - 3600_000)).day;

/** Why the next review must wait, or null. */
export function stopReason({ rows, pr, canary = false, allowed = false, limits = LIMITS, now = Date.now() }) {
  if (canary || allowed) return null;
  const spent = totals(rows);
  if (spent.day >= limits.dayStop) return 'day_token_limit';
  if ((spent.byPr.get(pr) ?? 0) >= limits.prStop) return 'pr_token_limit';
  if (lastHour(rows, now) >= limits.hourStop) return 'hour_token_limit';
  return null;
}

/** The lines of the alert; empty while the day is within its usual cost. */
export function warnings({ rows, limits = LIMITS, now = Date.now() }) {
  const spent = totals(rows), lines = [];
  const at = (tokens, warn, stop, name) => {
    if (tokens >= stop) lines.push(`${name}が上限に達しました（${amount(tokens)}）。以後の審査を止めています`);
    else if (tokens >= warn) lines.push(`${name}が目安を超えました（${amount(tokens)}、上限 ${amount(stop)}）`);
  };
  at(spent.day, limits.dayWarn, limits.dayStop, '今日の合計');
  at(lastHour(rows, now), limits.hourStop / 2, limits.hourStop, 'この1時間の合計');
  for (const [pr, tokens] of spent.byPr) if (pr !== 'canary') at(tokens, limits.prWarn, limits.prStop, `#${pr} の今日の審査`);
  return lines;
}

const amount = tokens => `${(tokens / 10_000).toLocaleString('ja-JP', { maximumFractionDigits: 1 })}万トークン・$${(tokens * USD_PER_TOKEN).toFixed(2)}`;

export function dayReport(rows) {
  const { day, byPr, byLayer } = totals(rows);
  const list = (map, name) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([key, tokens]) => `- ${name(key)}: ${amount(tokens)}`);
  return [`合計: ${amount(day)}（審査 ${rows.length} 回）`, '', '種別', ...list(byLayer, key => LAYERS[key]), '', '多い順', ...list(byPr, key => (key === 'canary' ? '検出力の定期確認' : `#${key}`))].join('\n');
}

const titleOf = day => `判断AIの費用が目安を超えました: ${day}`;

/** One issue per day: opened by the first warning, rewritten with the latest numbers, closed by the first review of another day. */
export async function keepAlert({ api, day, rows, limits, owner, runUrl, now }) {
  const { data } = await api('GET', 'issues?state=open&creator=github-actions%5Bbot%5D&per_page=100');
  const ours = data.filter(issue => !issue.pull_request && issue.title.startsWith(titleOf('')));
  for (const { number, title } of ours) if (title !== titleOf(day)) await api('PATCH', `issues/${number}`, { state: 'closed', state_reason: 'completed' });
  const lines = warnings({ rows, limits, now });
  if (!lines.length) return 'within_limits';
  const body = [...lines.map(line => `- ${line}`), '', dayReport(rows), '',
    `止まった審査は合格にはならず、1時間の上限は1時間以内、1日の上限は日付が変わると自動で再開します。すぐ続けるときは、PRにラベル \`${OVERRIDE_LABEL}\` を付けて審査をやり直すか、リポジトリ変数 \`DECISIONS_DAY_STOP_TOKENS\`・\`DECISIONS_PR_STOP_TOKENS\` を上げます。`,
    '', `実行記録: ${runUrl}`].join('\n');
  const open = ours.find(({ title }) => title === titleOf(day));
  if (open) await api('PATCH', `issues/${open.number}`, { body });
  else await api('POST', 'issues', { title: titleOf(day), body, assignees: [owner] });
  return open ? 'updated' : 'opened';
}

/**
 * Sends measurements of the factory to Baynex with the identity of the running workflow; there is no secret to hold.
 * Only a workflow with `id-token: write` can: everywhere else this does nothing and says so.
 */
export async function sendFactoryMetrics(body, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) return 'no_identity';
  const origin = env.BAYNEX_CI_ORIGIN || DEFAULT_API_ORIGIN;
  const token = await fetchGitHubOidcToken({ requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL, requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, audience: `${origin}/ci/v1/factory-metrics`, fetchImpl });
  const response = await fetchImpl(`${origin}/api/ci/v1/factory-metrics`, { method: 'POST', signal: AbortSignal.timeout(20_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`factory_metrics_${response.status}`);
  return 'sent';
}

export async function main([command], env = process.env, { fetchImpl, now = Date.now() } = {}) {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo = '', REVIEW_LAYER: layer = '', PR_NUMBER = '' } = env;
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('review_budget_unconfigured');
  const api = githubApi({ repo, token, ...(fetchImpl ? { fetchImpl } : {}) });
  const day = dayOf(now), limits = limitsFrom(env), anchor = await firstCommit(api);
  if (command === 'show') { console.log(dayReport(await readDay({ api, anchor, day }))); return 0; }
  if (!['check', 'record'].includes(command) || !Object.hasOwn(LAYERS, layer) || !/^[1-9]\d*$/.test(PR_NUMBER)) throw new Error('review_budget_unconfigured');
  const pr = Number(PR_NUMBER);
  const { data: pull } = await api('GET', `pulls/${pr}`);
  const canary = String(pull.head?.ref ?? '').startsWith('canary/');
  if (command === 'check') {
    const allowed = (pull.labels ?? []).some(({ name }) => name === OVERRIDE_LABEL);
    const rows = await readDay({ api, anchor, day });
    const reason = stopReason({ rows, pr, canary, allowed, limits, now });
    console.log(JSON.stringify({ event: 'review_budget_checked', layer, pr, day, spent: totals(rows).day, spentByPr: totals(rows).byPr.get(pr) ?? 0, reason }));
    if (reason && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `stop=${CONTEXTS[layer]}: not evaluated (${reason}), retried automatically\n`);
    if (reason) console.log(`::error title=判断AIの費用の上限::${reason}`);
    return 0;
  }
  const result = existsSync(env.REVIEW_RESULT_PATH ?? '') ? JSON.parse(readFileSync(env.REVIEW_RESULT_PATH, 'utf8')) : null;
  // A review that broke off before it could say what it used may have paid for it.
  const usage = result?.usage ?? (['failure', 'cancelled'].includes(env.REVIEW_OUTCOME) ? { requests: 1 } : undefined);
  const row = { layer, pr, tokens: tokensOf(usage), requests: usage?.requests ?? 0,
    ...(usage && !Number.isSafeInteger(usage.inputTokens) ? { estimated: true } : {}), ...(canary ? { canary } : {}), run: Number(env.GITHUB_RUN_ID) || 0 };
  if (row.tokens) {
    await api('POST', 'check-runs', { name: recordName(day), head_sha: anchor, status: 'completed', conclusion: 'neutral',
      output: { title: JSON.stringify(row), summary: `${LAYERS[layer]} #${pr}: ${amount(row.tokens)}` } });
  }
  const rows = await readDay({ api, anchor, day });
  const alert = await keepAlert({ api, day, rows, limits, now, owner: repo.split('/')[0],
    runUrl: `${env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` });
  // Baynex keeps one ledger for the Worker and CI. The whole day goes every time, so a delivery that failed is made up by the next.
  const yesterday = dayOf(now - 6 * 3600_000);
  const sent = await (async () => sendFactoryMetrics({ kind: 'ai_spend', rows: [...rows, ...(yesterday === day ? [] : await readDay({ api, anchor, day: yesterday }))] }, { env, fetchImpl }))()
    .catch(error => { console.log(`::warning title=判断AIの費用をBaynexへ送れませんでした::${error.message}（次の審査がまとめて送り直します）`); return 'failed'; });
  console.log(JSON.stringify({ event: 'review_budget_recorded', ...row, day, spent: totals(rows).day, alert, sent }));
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.log(`::error title=判断AIの費用の記録が失敗しました::${error.message}`);
    // `check` must not stand in the way of a review; a count that is not kept turns the finished run red.
    process.exitCode = process.argv[2] === 'check' ? 0 : 1;
  });
}
