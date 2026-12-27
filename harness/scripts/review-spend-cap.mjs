#!/usr/bin/env node
// Stops a runaway review in the repositories that call the shared workflow. They cannot keep the count in check runs as
// Baynex does (review-budget.mjs): their callers do not grant `checks: write`. The day's count travels in the Actions cache.
//
//   check   before a review: writes `stop=<status description>` when a limit is reached, otherwise nothing
//   record  after a review: adds its input tokens to today's count
//
// A stopped review is "not evaluated": it blocks the merge and is never a pass. A count that cannot be read lets the
// review run: this saves money, it judges nothing. Two reviews that end at the same moment may keep only one count;
// Baynex's own watch over Google's count (src/ai-spend-watch.js) sees the total either way.
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dayOf, limitsFrom, OVERRIDE_LABEL, stopReason, tokensOf } from './review-budget.mjs';

/** One repository outside Baynex: about 160 yen a day. The limits per pull request and per hour are Baynex's. */
export const DAY_STOP_TOKENS = 10_000_000;

const valid = row => row && Number.isSafeInteger(row.pr) && Number.isSafeInteger(row.tokens) && row.tokens >= 0 && Number.isFinite(row.at);

export function readRows(file, now = Date.now()) {
  try {
    const rows = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(rows) ? rows.filter(row => valid(row) && dayOf(row.at) === dayOf(now)) : [];
  } catch { return []; }
}

const json = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

export function run(command, env, now = Date.now()) {
  const file = env.DECISIONS_SPEND_FILE, pr = Number(env.PR_NUMBER);
  if (!file || !Number.isSafeInteger(pr) || pr <= 0) throw new Error('DECISIONS_SPEND_FILE and PR_NUMBER are required');
  const rows = readRows(file, now);
  if (command === 'record') {
    const receipt = json(env.DECISIONS_PR_RECEIPT_PATH);
    // A review that broke off before it could say what it used may have paid for it.
    const tokens = tokensOf(receipt ? receipt.usage : { requests: 1 });
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify([...rows, { layer: 'code', pr, tokens, at: now }]));
    return { tokens };
  }
  if (command !== 'check') throw new Error('Usage: review-spend-cap.mjs check|record');
  const limits = limitsFrom({ DECISIONS_DAY_STOP_TOKENS: String(DAY_STOP_TOKENS), ...Object.fromEntries(Object.entries(env).filter(([, value]) => value)) });
  const allowed = String(env.PR_LABELS ?? '').split(',').includes(OVERRIDE_LABEL);
  const reason = stopReason({ rows, pr, allowed, limits, now });
  if (reason && env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `stop=not evaluated (${reason}): label ${OVERRIDE_LABEL} and rerun to continue\n`);
  return { reason, today: rows.reduce((sum, row) => sum + row.tokens, 0), limits };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify({ event: 'decisions_spend_cap', command: process.argv[2], ...run(process.argv[2], process.env) }));
}
