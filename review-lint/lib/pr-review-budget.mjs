import { requestEstimate } from './prompt.mjs';
import { LintError } from './util.mjs';

export const MAX_REQUEST_BYTES = 256_000;
export const MAX_DIFF_BYTES = 2_000_000;
export const MAX_COST_USD = 0.5;

// Return the final provider payloads together with the manifest of the evidence
// each contains. Throw before any transport call if a complete plan cannot fit.
export function planReviewRequests({ policy, evidence, expandedEvidence, questions, context, requested, makeBody, measure = null, maxQuestions = Infinity }) {
  const { limits, pricing } = policy;
  const bytes = Math.min(MAX_REQUEST_BYTES, limits.maxRequestBytes);
  const cost = Math.min(MAX_COST_USD, limits.maxCostUsd);
  // A `defined` question is short already and its reviewer does not restore a dropped description: the provider was sent
  // questions without any choice and refused the whole review (#917).
  const compact = questions.map(question => question.defined ? question : ({ ...question, choices: question.choices.map(({ value }) => ({ value })) }));
  const required = context.selected.filter(({ file }) => requested.includes(file));
  const optional = context.selected.filter(({ file }) => !requested.includes(file));
  function draft(items, questions, selected) {
    const missing = [...context.missing, ...optional.filter(item => !selected.includes(item))
      .map(({ file }) => ({ file, reason: 'request_budget' }))];
    const body = makeBody(items, questions, { selected, missing });
    const estimate = requestEstimate(body, pricing);
    // The provider may take the request in another shape: the size limit applies to what is really sent.
    return { body, items, selected, missing, estimate: measure ? { ...estimate, bytes: measure({ body, items }) } : estimate };
  }
  function fitsRequest({ estimate, body }) {
    return estimate.bytes <= bytes && body.questions.length <= maxQuestions;
  }
  function fitsRun(requests) {
    return requests.length <= limits.maxRequests && requests.every(fitsRequest) &&
      requests.reduce((total, request) => total + request.estimate.inputTokensUpperBound, 0) <= limits.maxInputTokens &&
      requests.reduce((total, request) => total + request.estimate.costUsdReservation, 0) <= cost;
  }

  // The full rubric remains in the common prefix when choices are compacted.
  for (const [items, choices] of [[expandedEvidence, questions], [evidence, questions], [evidence, compact]]) {
    const request = draft(items, choices, context.selected);
    if (fitsRun([request])) return [request];
  }

  // Keep each changed file and all of its questions together. Reserve every
  // batch and its required contracts before using any budget for optional ones.
  // Prefer richer expandedEvidence (12 context lines + full choice descriptions)
  // across batches first, falling back to compact 3-line patches only when needed.
  function packBatches(sourceItems, choiceQuestions) {
    const batched = [];
    const batch = items => draft(items, choiceQuestions.filter(({ name }) =>
      items.some(({ id }) => name.startsWith(id + '_'))), required);
    for (const item of sourceItems) {
      const previous = batched.at(-1);
      const combined = previous && batch([...previous.items, item]);
      if (combined && fitsRequest(combined)) batched[batched.length - 1] = combined;
      else batched.push(batch([item]));
    }
    return batched;
  }

  let requests = null;
  for (const [sourceItems, choiceQuestions] of [
    [expandedEvidence, questions],
    [evidence, questions],
    [evidence, compact],
  ]) {
    const candidate = packBatches(sourceItems, choiceQuestions);
    if (fitsRun(candidate)) {
      requests = candidate;
      break;
    }
  }
  if (!requests) throw new LintError('request_budget', 'Review and requested contracts exceed the request or run budget');

  for (const [index, request] of requests.entries()) {
    for (const contract of optional) {
      const current = requests[index];
      requests[index] = draft(request.items, request.body.questions, [...current.selected, contract]);
      if (!fitsRun(requests)) requests[index] = current;
    }
  }
  return requests;
}
