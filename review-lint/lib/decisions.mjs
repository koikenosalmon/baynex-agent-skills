import { LintError } from './util.mjs';
import { collectProviderDiagnostics } from './provider-diagnostics.mjs';

export const ENDPOINT = 'https://api.openai.com/v1/decisions';
export function createTransport({ apiKey = process.env.OPENAI_API_KEY, timeoutMs = 60000, fetchImpl = fetch } = {}) {
  return async body => {
    if (!apiKey) throw new LintError('api_key_missing', 'Set OPENAI_API_KEY using your environment or secret manager');
    let response;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      response = await fetchImpl(ENDPOINT, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal, redirect: 'error' });
    } catch { throw new LintError('unknown_post', 'POST outcome is unknown. No automatic retry; inspect billing and use --retry-unknown explicitly.'); }
    if (!response.ok) {
      const providerDiagnostics = await collectProviderDiagnostics(response, { signal, secret: apiKey });
      const details = { status: response.status, providerDiagnostics };
      if (response.status >= 500 || response.status === 408) throw new LintError('unknown_post', `HTTP ${response.status}; POST execution/billing outcome is unknown`, details);
      throw new LintError('http_rejected', `Decisions request rejected with HTTP ${response.status}`, details);
    }
    try { return await response.json(); } catch { throw new LintError('unknown_post', 'Successful HTTP response could not be read; POST billing outcome is unknown'); }
  };
}

const probability = x => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
const token = x => Number.isInteger(x) && x >= 0;
export function validateResponse(response, questions, model) {
  if (!response || response.model !== model || !Array.isArray(response.answers) || response.answers.length !== questions.length) throw new LintError('bad_response', 'Decisions returned a mismatched model or answer count');
  const answers = new Map();
  for (let i = 0; i < questions.length; i++) {
    const answer = response.answers[i]; const question = questions[i];
    if (!answer || answer.name !== question.name || answers.has(answer.name)) throw new LintError('bad_response', 'Answer names/order must exactly match questions');
    if (answer.type === 'refusal') { answers.set(answer.name, { status: 'unknown', reason: 'refusal' }); continue; }
    const choices = question.choices.map(choice => choice.value);
    if (answer.type !== 'choice' || !choices.includes(answer.choice) || !probability(answer.confidence) || !Array.isArray(answer.probabilities) || answer.probabilities.length !== choices.length) throw new LintError('bad_response', 'Invalid typed choice answer');
    const values = new Set(answer.probabilities.map(p => p.value));
    if (values.size !== choices.length || !choices.every(c => values.has(c)) || !answer.probabilities.every(p => probability(p.probability)) || Math.abs(answer.probabilities.reduce((n, p) => n + p.probability, 0) - 1) > 0.02) throw new LintError('bad_response', 'Invalid choice probability distribution');
    answers.set(answer.name, { status: answer.choice, confidence: answer.confidence, probabilities: answer.probabilities });
  }
  const usage = response.usage;
  if (!usage || ![usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.input_tokens_details?.cached_tokens, usage.input_tokens_details?.cache_write_tokens, usage.output_tokens_details?.reasoning_tokens].every(token) || usage.total_tokens !== usage.input_tokens + usage.output_tokens || usage.input_tokens_details.cached_tokens + usage.input_tokens_details.cache_write_tokens > usage.input_tokens || usage.output_tokens_details.reasoning_tokens > usage.output_tokens) throw new LintError('bad_response', 'Invalid or missing token usage');
  return { answers, usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, totalTokens: usage.total_tokens, providerCachedTokens: usage.input_tokens_details.cached_tokens, providerCacheWriteTokens: usage.input_tokens_details.cache_write_tokens } };
}
export function simulationTransport(choice = 'compliant') {
  return async body => ({ model: body.model, answers: body.questions.map(q => ({ type: 'choice', name: q.name, choice, confidence: 0.95, probabilities: q.choices.map(c => ({ value: c.value, probability: c.value === choice ? 0.96 : 0.02 })) })), usage: { input_tokens: 2000, output_tokens: body.questions.length * 20, total_tokens: 2000 + body.questions.length * 20, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } });
}
