import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { hash, readJSON, LintError } from './util.mjs';

// This offline CLI binding has no network transport. The approved fixture and
// journal are outside the checkout so a PR cannot override the test oracle.
export async function loadPrFixture(env, repo) {
  if (!env.DECISIONS_PR_FIXTURE) return null;
  const checkout = await realpath(repo);
  const file = await realpath(env.DECISIONS_PR_FIXTURE);
  if (file.startsWith(checkout + path.sep))
    throw new LintError('fixture_scope', 'Fixture belongs outside the checkout');
  const initial = await readJSON(file, null);
  const matches = (grant) =>
    grant?.purpose === 'gemini-pr-fixture-v1' &&
    grant.repo === checkout &&
    grant.base === env.BASE_SHA &&
    grant.head === env.HEAD_SHA &&
    Number.isSafeInteger(grant.pr) &&
    grant.pr > 0 &&
    String(grant.pr) === env.PR_NUMBER &&
    grant.scope?.purpose === 'code_review' &&
    grant.scope.handling === 'synthetic' &&
    hash(grant.scope) === hash(initial.scope) &&
    hash(grant.limits ?? {}) === hash(initial.limits ?? {});
  if (!initial || !matches(initial)) throw new LintError('fixture_scope', 'Invalid fixture scope');
  return {
    scope: initial.scope,
    prNumber: initial.pr,
    stateDir: file + '.observations',
    timeoutMs: 20000,
    maxUsd: initial.limits?.maxUsd,
    maxInputBytes: initial.limits?.maxInputBytes,
    verify: async (identity) => {
      const grant = await readJSON(file, null);
      if (!matches(grant) || identity.evaluation !== 'fixture' || identity.provider !== 'gemini-decisions')
        return 'not_authorized';
      if (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now()) return 'expired';
      return grant.grants?.[identity.id] === identity.inputDigest || 'unapproved_data';
    },
    transport: async (body) => {
      const response = initial.responses?.[hash(body)];
      if (typeof response !== 'string') throw Error('provider_rejected');
      return response;
    }
  };
}
