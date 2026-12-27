#!/usr/bin/env node
// CI cost guard from the command line. Rules: ../lib/ci-cost-guard.mjs, guide: harness/CI_COST_GUARD_GUIDE.md
//   node packages/baynex-review-lint/bin/ci-cost-guard.mjs                        every CI file of this checkout
//   node packages/baynex-review-lint/bin/ci-cost-guard.mjs --base <sha> --head <sha>   what a change adds or touches
//   node packages/baynex-review-lint/bin/ci-cost-guard.mjs --canary [--summary <file>]  planted waste through gemini-decision-2
// Exit: 0 fine, 1 violation or canary mismatch, 2 not judged.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CI_COST_CASES, CI_COST_CASE_POLICY } from '../fixtures/ci-cost/cases.mjs';
import { analyzeTree, CI_RULES, loadCiPolicy } from '../lib/ci-cost-guard.mjs';
import { commitTree, reviewCiCase, reviewCiStatically, trustedCiPolicy } from '../lib/ci-cost-review.mjs';

const { values } = parseArgs({ options: { base: { type: 'string' }, head: { type: 'string', default: 'HEAD' }, repo: { type: 'string', default: process.cwd() },
  canary: { type: 'boolean', default: false }, summary: { type: 'string' } } });

/** Passed only when neither judge let the planted waste through: the static half names it, and the reviewer calls it a violation or
 * withholds its answer, which refuses the change as well. `alone: ['static']` marks waste a single file cannot show the reviewer. */
export function caseResult(item, review) {
  const rules = judge => [...new Set(review.violations.filter(entry => (entry.judge === 'static') === (judge === 'static')).map(entry => entry.rule))];
  const byRules = rules('static'), byModel = rules('model');
  const blocked = review.exitCode === 1;
  const ok = item.expect === 'pass' ? review.exitCode === 0
    : blocked && item.rules.every(rule => byRules.includes(rule)) && (item.alone?.includes('static') || byModel.length > 0 || review.unanswered.some(entry => item.rules.includes(entry.rule)));
  return { id: item.id, expect: item.expect, ok, exitCode: review.exitCode, static: byRules, model: byModel, unanswered: review.unanswered.map(entry => entry.rule ? `${entry.rule}=${entry.status}@${entry.confidence?.toFixed(2) ?? '-'}` : entry.reason) };
}

async function canary() {
  const { loadPrLive } = await import('../lib/gemini-pr-live.mjs');
  const policy = loadCiPolicy(CI_COST_CASE_POLICY), results = [];
  const base = '0'.repeat(40);
  // Every case has its own head: the review receipts are scoped to one pull request state.
  const headOf = item => createHash('sha1').update(JSON.stringify(item.files)).digest('hex');
  const queue = [...CI_COST_CASES];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const head = headOf(item);
      const gemini = await loadPrLive({ ...process.env, BASE_SHA: base, HEAD_SHA: head, PR_NUMBER: '1' }, values.repo);
      const review = await reviewCiCase({ files: item.files, policy, base, head, gemini });
      results.push(caseResult(item, review));
    }
  }));
  const count = (expect, test = () => true) => results.filter(item => item.expect === expect && test(item)).length;
  const lines = [`無駄CIの見本: ${count('block', item => item.exitCode === 1)}/${count('block')} 件をブロック、準拠構成: ${count('pass', item => item.exitCode === 0)}/${count('pass')} 件が通過`,
    '', '| 見本 | 期待 | 結果 | 静的検査 | gemini-decision-2 |', '| --- | --- | --- | --- | --- |',
    ...results.sort((a, b) => a.id.localeCompare(b.id)).map(item => `| ${item.id} | ${item.expect} | ${item.ok ? 'ok' : `NG (exit ${item.exitCode})`} | ${item.static.join(' ') || '-'} | ${[...item.model, ...item.unanswered.map(reason => `保留 ${reason}`)].join(' ') || '-'} |`)];
  console.log(lines.join('\n'));
  if (values.summary) appendFileSync(values.summary, `${lines.join('\n')}\n`);
  return results.every(item => item.ok) ? 0 : 1;
}

function check() {
  const policy = trustedCiPolicy(values.repo);
  const findings = values.base ? reviewCiStatically({ repo: values.repo, base: values.base, head: values.head, policy }).findings
    : analyzeTree({ tree: commitTree(values.repo, values.head), policy }).findings;
  for (const item of findings) console.log(`::error file=${item.file},line=${item.line},title=${item.rule}::${CI_RULES[item.rule].title ?? item.rule}: ${item.detail.replaceAll('\n', ' ')}`);
  console.log(findings.length ? `CIのルール違反 ${findings.length}件（harness/CI_COST_GUARD_GUIDE.md）` : 'CIのルール違反なし');
  return findings.length ? 1 : 0;
}

if (import.meta.main ?? process.argv[1]?.endsWith('ci-cost-guard.mjs')) {
  try { process.exitCode = values.canary ? await canary() : check(); }
  catch (error) { console.error(`CI cost guard could not judge: ${error?.code ?? error?.message}`); process.exitCode = 2; }
}
