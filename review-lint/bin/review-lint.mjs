#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { review, syntheticSmokePayload } from '../lib/engine.mjs';
import { textReport, sarifReport } from '../lib/report.mjs';

const help = `review-lint <plan|check|rebaseline|report|smoke-payload> [options]
  --repo <path>          Git repository/worktree (default cwd)
  --config <relative>    Project policy (default optional .review-lint.json)
  --state-dir <path>     External durable state/cache directory
  --format text|json|sarif
  --dry-run             Read-only plan; never sends or changes baseline
  --full                Explicit full inventory, including on policy drift
  --retry-unknown       Explicitly permit resending a POST with unknown outcome
  --retry-incomplete    Explicitly retry refusal/low-confidence/invalid answers
  --simulate compliant|violation|insufficient_context
                        Synthetic transport, isolated state, never calls API
  --help
Exit: 0 repository clean (or successful plan), 1 findings, 2 incomplete/error.
API key: OPENAI_API_KEY environment only. No --api-key or provider fallback.
smoke-payload emits ONLY the built-in public synthetic example, never repo code.`;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    repo: { type: 'string' }, config: { type: 'string' }, 'state-dir': { type: 'string' }, format: { type: 'string', default: 'text' },
    'dry-run': { type: 'boolean' }, full: { type: 'boolean' }, 'retry-unknown': { type: 'boolean' }, 'retry-incomplete': { type: 'boolean' }, simulate: { type: 'string' }, help: { type: 'boolean' }
  } });
  const command = positionals[0] ?? 'plan';
  if (values.help) { console.log(help); process.exitCode = 0; }
  else if (command === 'smoke-payload') console.log(JSON.stringify(await syntheticSmokePayload(), null, 2));
  else {
    if (positionals.length > 1 || !['plan', 'check', 'rebaseline', 'report'].includes(command)) throw Object.assign(new Error('Unknown command; use --help'), { code: 'invalid_arguments' });
    if (!['text', 'json', 'sarif'].includes(values.format)) throw Object.assign(new Error('Unknown output format'), { code: 'invalid_arguments' });
    if (values.simulate && !['compliant', 'violation', 'insufficient_context'].includes(values.simulate)) throw Object.assign(new Error('Unknown simulation choice'), { code: 'invalid_arguments' });
    const result = await review({ command, repo: values.repo, config: values.config, stateDir: values['state-dir'], dryRun: values['dry-run'], full: values.full, retryUnknown: values['retry-unknown'], retryIncomplete: values['retry-incomplete'], simulate: values.simulate });
    console.log(values.format === 'text' ? textReport(result) : JSON.stringify(values.format === 'sarif' ? sarifReport(result) : result, null, 2));
    process.exitCode = result.exitCode;
  }
} catch (error) {
  // Never print stacks/provider bodies/source/config values or secret-bearing argv.
  const result = { error: error.code ?? 'internal_error', message: error.code?.startsWith('ERR_PARSE_ARGS') ? 'Invalid CLI arguments; use --help' : error.code ? error.message : 'Review failed; raw error suppressed', exitCode: 2 };
  console.error(JSON.stringify(result)); process.exitCode = 2;
}
