import Ajv from 'ajv';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { hash, LintError } from './util.mjs';
import { safeRead, sensitiveText } from './safety.mjs';
import { RULES, RUBRIC_VERSION } from './rules.mjs';

const schema = JSON.parse(await readFile(new URL('../schemas/config.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv({ allErrors: true }).compile(schema);
export const DEFAULT_LIMITS = Object.freeze({ maxFileBytes: 300000, maxUnitBytes: 24000, maxContextBytes: 60000, maxRequestBytes: 256000, maxRequests: 100, maxQuestionsPerRequest: 80, maxInputTokens: 5000000, maxCostUsd: 5, concurrency: 1, timeoutMs: 60000 });
export const DEFAULT_PRICING = Object.freeze({ inputPerMillion: 0.10, cacheReadPerMillion: 0.01, cacheWritePerMillion: 0.125, multiplier: 1, source: 'https://developers.openai.com/api/docs/guides/decisions + https://developers.openai.com/api/docs/pricing (2026-11-06 standard <=272K, output free)' });
export async function loadPolicy(repo, configFile) {
  const file = configFile ?? '.review-lint.json';
  let raw;
  try { raw = JSON.parse(await safeRead(repo, file, 200000)); }
  catch (e) { if (e.code === 'ENOENT' && !configFile) raw = { version: 1 }; else throw e; }
  if (!validate(raw)) throw new LintError('config_invalid', 'Policy does not match config.schema.json', { errors: validate.errors.map(e => ({ path: e.instancePath, message: e.message })) });
  if (sensitiveText(JSON.stringify(raw))) throw new LintError('sensitive_policy', 'Policy contains credential-like content');
  const policy = { version: 1, project: 'repository-policy', model: 'gpt-6-luna', include: ['**/*'], exclude: [], includeUntracked: [], architectureDocs: [], contextFiles: [], conventions: [], layers: [], exceptions: [], rules: Object.keys(RULES), confidenceThreshold: 0.8, pricing: DEFAULT_PRICING, ...raw, limits: { ...DEFAULT_LIMITS, ...raw.limits } };
  const docs = []; const docsMissing = []; let docsBytes = 0;
  const autoDocs = ['AGENTS.md', 'README.md', 'ARCHITECTURE.md', 'DESIGN.md', 'docs/architecture.md', 'docs/architecture/README.md'];
  for (const name of [...new Set([...autoDocs, ...policy.architectureDocs])].sort()) {
    try {
      const content = await safeRead(repo, name, policy.limits.maxContextBytes);
      if (sensitiveText(content)) throw new LintError('sensitive_document', 'Architecture document contains credential-like content', { file: name });
      if (docsBytes + Buffer.byteLength(content) > policy.limits.maxContextBytes) { docsMissing.push({ file: name, reason: 'document_budget_exceeded' }); continue; }
      docs.push({ file: name, text: content }); docsBytes += Buffer.byteLength(content);
    } catch (e) {
      if (autoDocs.includes(name) && !policy.architectureDocs.includes(name) && ['ENOENT', 'file_too_large', 'symlink_excluded'].includes(e.code)) { if (e.code !== 'ENOENT') docsMissing.push({ file: name, reason: e.code }); continue; }
      throw e;
    }
  }
  const semantic = { ...policy, limits: undefined, pricing: undefined, $schema: undefined };
  delete semantic.limits; delete semantic.pricing; delete semantic.$schema;
  return { policy, docs, docsMissing, policyHash: hash({ semantic, docs, docsMissing, rubric: RUBRIC_VERSION, parser: 'ast-grep-0.51.1/python-0.0.6/dart-0.0.7/selector-v1' }) };
}

/**
 * The documents a pull request review needs, reduced to the sections the policy names; an empty list leaves a document out.
 * A heading is matched by its start. When one no longer exists the whole document is sent: a renamed heading may cost
 * tokens but must never hide a rule from the reviewer.
 */
export function sectionsOf(docs, wanted = {}) {
  return docs.flatMap(doc => {
    if (!Object.hasOwn(wanted, doc.file)) return [doc];
    const parts = doc.text.split(/^(?=## )/m);
    const found = wanted[doc.file].map(name => parts.find(part => part.startsWith('## ' + name)));
    if (found.includes(undefined)) return [doc];
    return found.length ? [{ file: doc.file, text: found.join('') }] : [];
  });
}
