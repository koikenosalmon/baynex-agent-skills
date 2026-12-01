import { RULES } from './rules.mjs';

const evidenceKinds = {
  public_contract: 'The API, data schema, compatibility, or other explicit caller guarantee is absent or incomplete.',
  code_path: 'The relevant implementation, caller, dependency, or error path is outside the supplied patch and contracts.',
  test_assertion: 'The relevant test scenario, setup, or assertion is absent or incomplete.',
  execution_record: 'A test, release, or other operational record is needed and was not supplied.',
  project_rule: 'The applicable project policy or ownership decision is absent or incomplete.',
  evidence_present: 'The material needed to evaluate the rule is already supplied.',
  cannot_identify: 'No specific missing evidence kind can be identified from this input.',
};

export const evidenceDiagnosticInstruction = 'For this diagnostic run, identify what material is needed for each rule. Do not return a compliance verdict. Report a specific missing evidence kind only when the supplied input supports identifying it. Evidence options: ' + JSON.stringify(evidenceKinds);

export function evidenceQuestions(questions) {
  const choices = Object.entries(evidenceKinds).map(([value, description]) => ({ value, description }));
  return questions.map(question => ({ ...question, choices,
    instructions: `${question.instructions} Identify what material is missing for that evaluation.` }));
}

export function reviewRequestEvidence(requests, docs) {
  return requests.map(({ items, selected, missing }, index) => ({
    request: index + 1,
    files: items.map(({ file }) => file),
    architectureDocuments: docs.map(({ file }) => file),
    supportingContracts: selected.map(({ file }) => file),
    unavailableContext: missing,
  }));
}

const outcomes = ['passed', 'findings', 'incomplete', 'no_eligible_changes', 'evidence_diagnostic'];
const choices = ['compliant', 'violation', 'insufficient_context', ...Object.keys(evidenceKinds)];
const missingReasons = ['file_too_large', 'document_budget_exceeded', 'symlink_excluded', 'request_budget',
  'context_not_approved', 'context_path_excluded', 'context_not_regular_or_missing', 'context_budget_exceeded',
  'context_content_excluded'];
const errorReasons = ['invalid_revision', 'missing_policy', 'unreviewable_patch', 'diff_budget', 'question_limit',
  'request_budget', 'review_context_invalid', 'git_failed', 'config_invalid', 'sensitive_policy', 'api_key_missing',
  'unknown_post', 'http_rejected', 'bad_response', ...missingReasons.map(reason => 'review_' + reason)];
const known = (value, allowed) => allowed.includes(value) ? value : 'unknown';
const count = value => Array.isArray(value) ? value.length : 0;
const ordinal = value => Number.isSafeInteger(value) && value >= 1 && value <= 400 ? value : null;
const confidence = value => Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;

function missingCounts(entries = []) {
  const counts = {};
  for (const entry of entries) {
    const kind = known(entry.reason, missingReasons);
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

// CI retains stdout/stderr. Keep repository paths and all model/repository text
// in memory and emit only rule identifiers, coverage ordinals and counts.
export function reviewLogRecord(result) {
  const files = new Map((result.requestEvidence ?? []).flatMap(entry => entry.files).map((file, i) => [file, i + 1]));
  const location = row => ({ file: ordinal(files.get(row.file)), rule: known(row.rule, Object.keys(RULES)) });
  return {
    status: known(result.status, outcomes),
    ...(result.provider ? { provider: known(result.provider, ['openai-decisions', 'gemini-decisions', 'unconfigured']) } : {}),
    ...(result.evaluation ? { evaluation: known(result.evaluation, ['provider', 'fixture', 'none']) } : {}),
    files: files.size,
    exitCode: [0, 1, 2].includes(result.exitCode) ? result.exitCode : 2,
    requestEvidence: (result.requestEvidence ?? []).map(entry => ({ request: ordinal(entry.request),
      files: entry.files.map(file => ordinal(files.get(file))), architectureDocuments: count(entry.architectureDocuments),
      supportingContracts: count(entry.supportingContracts), unavailableContext: missingCounts(entry.unavailableContext) })),
    unavailableArchitectureDocuments: missingCounts(result.unavailableArchitectureDocuments),
    unavailableContext: missingCounts(result.unavailableContext),
    results: result.results?.map(row => ({ ...location(row), status: known(row.status, choices) })),
    uncertainty: result.uncertainty?.map(row => ({ ...location(row), request: ordinal(row.request),
      reason: known(row.reason, ['refusal', 'missing_context', 'below_confidence_threshold']),
      providerChoice: known(row.providerChoice, choices), confidence: confidence(row.confidence) })),
    diagnoses: result.diagnoses?.map(row => ({ ...location(row), request: ordinal(row.request),
      neededEvidence: known(row.neededEvidence, Object.keys(evidenceKinds)),
      providerChoice: known(row.providerChoice, choices), confidence: confidence(row.confidence) })),
  };
}

export function reviewErrorRecord(error) {
  const httpStatus = error?.details?.providerDiagnostics?.httpStatus;
  const status = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? httpStatus : null;
  return { status: 'incomplete', reason: known(error?.code, errorReasons),
    ...(status ? { provider: { httpStatus: status } } : {}), exitCode: 2 };
}
