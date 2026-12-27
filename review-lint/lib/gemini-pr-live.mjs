import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { createGeminiDecisionTransport, DEFAULT_GEMINI_MAX_INPUT_BYTES, DEFAULT_GEMINI_MAX_USD } from './gemini-decisions.mjs';
import { openReviewLedger } from './review-ledger.mjs';
import { LintError } from './util.mjs';

async function resolveOutsideCheckout(targetPath, repo) {
  const checkout = await realpath(repo);
  const absolute = path.resolve(targetPath);
  const segments = [];
  let cursor = absolute;
  while (true) {
    try {
      const base = await realpath(cursor);
      const resolved = segments.length ? path.join(base, ...segments.reverse()) : base;
      if (resolved === checkout || resolved.startsWith(checkout + path.sep)) {
        throw new LintError('gemini_review_scope', 'Gemini state directory belongs outside the checkout');
      }
      return resolved;
    } catch (error) {
      if (error instanceof LintError) throw error;
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new LintError('gemini_review_scope', 'Gemini state directory cannot be resolved');
      }
      segments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** The ledger the trusted workflow hands to this step, signed with the key only this step holds. Null: judge everything. */
export async function ledgerFromEnvironment(env, options = {}) {
  const secret = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  const file = typeof env.DECISIONS_LEDGER_PATH === 'string' ? env.DECISIONS_LEDGER_PATH.trim() : '';
  return secret && file ? openReviewLedger({ ...options, file: path.resolve(file), secret }) : null;
}

// Live PR review binding for trusted workflow execution. Requires an explicit
// API key, an immutable PR identity, and a state directory outside the checkout.
export async function loadPrLive(env, repo) {
  const apiKey = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  const rawStateDir = typeof env.DECISIONS_STATE_DIR === 'string' ? env.DECISIONS_STATE_DIR.trim() : '';
  if (!apiKey || !rawStateDir) return null;
  if (
    !/^[1-9][0-9]*$/.test(env.PR_NUMBER ?? '') ||
    !/^[0-9a-f]{40}$/.test(env.BASE_SHA ?? '') ||
    !/^[0-9a-f]{40}$/.test(env.HEAD_SHA ?? '')
  ) {
    return null;
  }
  const stateDir = await resolveOutsideCheckout(rawStateDir, repo);
  const prNumber = Number(env.PR_NUMBER);
  const project =
    typeof env.REVIEW_PROJECT === 'string' && env.REVIEW_PROJECT.trim()
      ? env.REVIEW_PROJECT.trim()
      : typeof env.GITHUB_REPOSITORY === 'string' && env.GITHUB_REPOSITORY.trim()
        ? env.GITHUB_REPOSITORY.trim()
        : 'repository';
  const grant =
    typeof env.GITHUB_RUN_ID === 'string' && /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID)
      ? `github-actions-run-${env.GITHUB_RUN_ID}`
      : 'gemini-pr-review-live';
  const expectedPrefix = `${prNumber}/${env.BASE_SHA}/${env.HEAD_SHA}/`;
  const scope = {
    project,
    purpose: 'code_review',
    grant,
    handling: 'repository_diff',
    rubric: 'pr-v1'
  };
  return {
    ledger: await ledgerFromEnvironment(env),
    scope,
    prNumber,
    stateDir,
    timeoutMs: 300000,
    maxUsd: DEFAULT_GEMINI_MAX_USD,
    maxInputBytes: DEFAULT_GEMINI_MAX_INPUT_BYTES,
    verify: async (identity) => {
      if (
        identity.provider !== 'gemini-decisions' ||
        identity.evaluation !== 'provider' ||
        identity.scope?.purpose !== 'code_review' ||
        identity.scope?.project !== scope.project ||
        identity.scope?.grant !== scope.grant ||
        typeof identity.version !== 'string' ||
        !identity.version.startsWith(expectedPrefix)
      ) {
        return 'not_authorized';
      }
      return true;
    },
    transport: createGeminiDecisionTransport({ apiKey })
  };
}
