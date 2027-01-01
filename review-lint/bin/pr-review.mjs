import { fileURLToPath } from 'node:url';
import { readFileSync, realpathSync } from 'node:fs';

// Compared as real paths: Node resolves links in import.meta.url, and a runner may work in a linked folder.
const invokedAsCli = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
let reviewModules;
try {
  const modules = await Promise.all([
    import('../lib/pr-review-evidence.mjs'), import('../lib/config.mjs'), import('../lib/decisions.mjs'),
    import('../lib/gemini-pr-fixture.mjs'), import('../lib/gemini-pr-review.mjs'), import('../lib/gemini-pr-live.mjs'),
    import('../lib/git.mjs'), import('../lib/prompt.mjs'), import('../lib/pr-context.mjs'),
    import('../lib/pr-context-request.mjs'), import('../lib/pr-review-budget.mjs'), import('../lib/review-layers.mjs'),
    import('../lib/rules.mjs'), import('../lib/safety.mjs'), import('../lib/util.mjs'), import('../lib/parser.mjs'),
    import('../lib/related-tests.mjs'), import('../lib/review-reuse.mjs'), import('../lib/review-ledger.mjs'), import('../lib/ci-cost-review.mjs'),
  ]);
  const [{ reviewErrorRecord, reviewLogRecord }] = modules;
  if (typeof reviewErrorRecord !== 'function' || typeof reviewLogRecord !== 'function') throw new TypeError('Missing review formatter');
  reviewModules = modules;
} catch (error) {
  if (!invokedAsCli) throw error;
  // The regular formatter may itself be unavailable during startup.
  console.error(JSON.stringify({ status: 'incomplete', reason: 'review_startup_failed', exitCode: 2 }));
  process.exitCode = 2;
}

const regular = mode => ['000000', '100644', '100755'].includes(mode);

export async function reviewPullRequest({ repo, base, head, contextPaths = [], diagnose = false, gemini, transport, prNumber = gemini?.prNumber ?? null, withholdCredentials = false, format = null }) {
  const [
    { evidenceDiagnosticInstruction, evidenceQuestions, reviewRequestEvidence }, { loadPolicy, sectionsOf },
    { createTransport, validateResponse }, , { DEFAULT_GEMINI_MAX_QUESTIONS, geminiRequestBytes, liveDecisionTransport, reviewGeminiPlan }, , { git }, { compactQuestion, compactQuestionGuide, FULLY_WORDED_RULES, stablePrefix },
    { prContext, referencedContracts, smallHunkVersions }, { validateContextPaths },
    { MAX_DIFF_BYTES, planReviewRequests }, { reviewLayers }, { candidatesFor, RULES },
    { generatedPath, matches, redactSensitive, secretPath, sensitiveText }, { LintError }, { sourceExtension },
    { relatedTestChanges }, { changeLinks, contentMarks, judgmentKeys, unaskedChanges },
  ] = reviewModules;
  if (![base, head].every(sha => /^[0-9a-f]{40}$/.test(sha))) {
    throw new LintError('invalid_revision', 'Expected immutable base and head commits');
  }
  const requested = validateContextPaths(contextPaths);
  const { policy, docs: wholeDocs, docsMissing } = await loadPolicy(repo);
  // `compact` sends the same evidence and rubric once, without repeating a rule's wording in every question (#803).
  // It is the default, so that a repository without this setting does not pay for the longer one (#812); 'full' goes back.
  const compact = (format ?? policy.prReviewFormat ?? 'compact') === 'compact' && Boolean(gemini) && !diagnose;
  const docs = compact ? sectionsOf(wholeDocs, policy.prDocumentSections) : wholeDocs;
  if (docsMissing.some(doc => policy.architectureDocs.includes(doc.file))) {
    throw new LintError('missing_policy', 'A configured policy document is unavailable');
  }
  const range = `${base}...${head}`;
  const flags = ['--no-ext-diff', '--no-textconv', '--no-renames'];
  const raw = git(repo, ['diff', ...flags, '--raw', '-z', range, '--']).split('\0');
  const evidence = [];
  const expandedEvidence = [];
  const questions = [];
  const locations = new Map();
  const skipped = { excluded: 0, nonRegular: 0, noRules: 0, noText: 0 };
  const patchOf = (file, context) => git(repo, ['--literal-pathspecs', 'diff', ...flags, '--no-color', `--unified=${context}`, range, '--', file]);
  const changedFiles = raw.filter((_, index) => index % 2 === 1);
  // The CI entry point withholds credential-shaped literals and reviews the rest; a direct caller fails closed.
  const screened = patch => withholdCredentials ? redactSensitive(patch) : patch;
  const relatedTests = relatedTestChanges({ changedFiles, patchOf: file => redactSensitive(patchOf(file, 0)) });
  let diffBytes = 0;
  for (let i = 0; i < raw.length - 1; i += 2) {
    const file = raw[i + 1];
    if (!sourceExtension.test(file) || secretPath(file) || generatedPath(file)
        || !matches(file, policy.include) || matches(file, policy.exclude)) {
      skipped.excluded++;
      continue;
    }
    const [before, after] = raw[i].slice(1).split(' ');
    if (!regular(before) || !regular(after)) {
      skipped.nonRegular++;
      continue;
    }
    const patch = screened(patchOf(file, 3));
    // A mode change or an empty file has nothing to read; it must not stop the review of the others.
    if (!/^@@ /m.test(patch) && !/^Binary files /m.test(patch)) {
      skipped.noText++;
      continue;
    }
    if (sensitiveText(patch) || sensitiveText(file) || patch.includes('\uFFFD') || !/^@@ /m.test(patch)) {
      throw new LintError('unreviewable_patch', 'A changed source patch cannot be sent safely or has no text hunks');
    }
    diffBytes += Buffer.byteLength(patch);
    if (diffBytes > MAX_DIFF_BYTES) throw new LintError('diff_budget', 'Patch exceeds the total source-diff budget');
    const id = 'file_' + (evidence.length + 1);
    const rules = candidatesFor({ id, file, text: patch }, policy);
    if (!rules.length) {
      skipped.noRules++;
      continue;
    }
    const layers = reviewLayers(file, policy);
    const item = { id, file, layers, patch, contextLines: 3, relatedTests: relatedTests(file) };
    evidence.push(item);
    // Add only real lines from the same immutable diff. A protected line
    // outside the mandatory hunk must never leak through optional context.
    const expanded = patchOf(file, 12);
    const wider = expanded !== patch && Buffer.byteLength(expanded) <= Buffer.byteLength(patch) + 4096 &&
      !sensitiveText(expanded) && !expanded.includes('\uFFFD') ? { ...item, patch: expanded, contextLines: 12 } : item;
    expandedEvidence.push({ ...wider, hunkVersions: smallHunkVersions(wider.patch) });
    for (const rule of rules) {
      const name = id + '_' + rule.rule.replaceAll('-', '_');
      questions.push(compact && !FULLY_WORDED_RULES.includes(rule.rule) ? compactQuestion(name, rule.rule) : { type: 'choice', name, instructions: `Evaluate change ${id} under ${rule.rule}.`,
        choices: ['compliant', 'violation', 'insufficient_context'].map(value => ({
          value, description: RULES[rule.rule][value] || 'Relevant evidence is missing or conflicts, preventing a reliable decision on this rule.',
        })) });
      locations.set(name, { file, rule: rule.rule });
    }
  }
  const context = prContext(repo, head, policy, expandedEvidence, requested);
  if (!questions.length) return { status: 'no_eligible_changes', reason: 'no_eligible_changes', prNumber, base, head,
    provider: gemini ? 'gemini-decisions' : 'openai-decisions', evaluation: 'none', publishable: false, mode: 'observe', skipped,
    files: 0, requests: 0, checked: [], results: [], exitCode: 2 };
  const maxTotalQuestions = Math.min(2000, Math.max(400, policy.limits.maxRequests * policy.limits.maxQuestionsPerRequest));
  if (questions.length > maxTotalQuestions) throw new LintError('question_limit', 'Patch exceeds the Decisions question limit');
  const prefix = stablePrefix(policy, docs, 'baynex-pr-review');
  // Every question uses the same diff-reading rules; keep them in trusted input once per request.
  prefix.input[0].content.push({ type: 'input_text', text: 'Consider the actual layer responsibilities. Judge the resulting code: minus lines are removed, plus lines take effect. For each file compare each hunkVersions.base with hunkVersions.head when supplied. The head is the code under review. Follow referencedContracts for visible imports; evaluate observable effects on callers and persisted data. Judge visible direct effects even when unrelated callers are absent. A rule about an absent extension or interface does not require inventing one. Other lines and supplied contracts are supporting evidence. relatedTests holds the added lines of changed tests that belong to the file. <redacted-credential-literal> replaces a credential-shaped literal before sending: treat it as a hard-coded credential in product code, and as a synthetic value in tests, fixtures and detection patterns. Use insufficient_context when the relevant contract is missing.' });
  if (compact) prefix.input[0].content.push({ type: 'input_text', text: compactQuestionGuide });
  const ruleTitles = Object.fromEntries(policy.rules.map(id => [id, RULES[id].title]));
  prefix.input[0].content.push({ type: 'input_text', text: 'Rule titles by identifier: ' + JSON.stringify(ruleTitles) });
  // An answer the reviewer already gave for this very input is not paid for again: a pass stays a pass and a doubt stays
  // reported as a doubt. A violation, a doubt leaning to one, and every doubt of a run without a verdict are asked again.
  const ledger = diagnose ? null : gemini?.ledger;
  const reused = { checked: [], uncertainty: [] };
  let asked = questions, askedEvidence = evidence, askedExpanded = expandedEvidence, unasked = null, keys = null, marks = null;
  if (ledger) {
    const headText = file => { try { return git(repo, ['show', `${head}:${file}`]); } catch { return ''; } };
    const links = changeLinks(evidence.map(({ file }) => ({ file, text: headText(file) })));
    keys = judgmentKeys({ evidence, questions, locations, links, threshold: policy.confidenceThreshold,
      trusted: prefix.input.flatMap(message => message.content.map(part => part.text)), context: { ...context, docsMissing },
      scope: { project: gemini.scope.project, rubric: gemini.scope.rubric, prNumber, evaluation: liveDecisionTransport(gemini.transport) ? 'provider' : 'fixture' } });
    marks = contentMarks({ evidence, questions, locations, links, threshold: policy.confidenceThreshold,
      trusted: prefix.input.flatMap(message => message.content.map(part => part.text)) });
    asked = questions.filter(({ name }) => {
      const known = ledger.get(keys.get(name));
      const list = { compliant: reused.checked, unknown: reused.uncertainty, insufficient_context: reused.uncertainty }[known?.status];
      if (list) { const { mark, ...answer } = known; list.push({ ...answer, ...locations.get(name) }); }
      return !list;
    });
    const open = new Set(asked.map(({ name }) => locations.get(name).file));
    askedEvidence = evidence.filter(({ file }) => open.has(file));
    askedExpanded = expandedEvidence.filter(({ file }) => open.has(file));
    if (open.size && open.size < evidence.length) {
      unasked = unaskedChanges({ evidence, asked: open, links });
      if (unasked.length) prefix.input[0].content.push({ type: 'input_text', text: 'unaskedChanges holds other changes of the same pull request that need no answer now. Use them as supporting evidence for the files under review.' });
    }
  }
  const makeBody = (evidence, questions, context) => ({ model: policy.model, input: [...prefix.input, { role: 'user', content: [
    { type: 'input_text', text: JSON.stringify({ evidence: evidence.map(item => ({ ...item, referencedContracts: referencedContracts(item, context.selected) })), supportingContracts: context.selected, unavailableContext: [...docsMissing, ...context.missing], ...(unasked?.length ? { unaskedChanges: unasked } : {}) }) }] }], questions,
    prompt_cache_key: prefix.key, prompt_cache_options: { mode: 'explicit', ttl: '30m' } });
  if (diagnose) prefix.input[0].content.push({ type: 'input_text', text: evidenceDiagnosticInstruction });
  const reviewQuestions = diagnose ? evidenceQuestions(questions) : asked;
  const requests = !asked.length ? [] : planReviewRequests({ policy, evidence: askedEvidence, expandedEvidence: askedExpanded, questions: reviewQuestions, context, requested, makeBody,
    ...(gemini ? { maxQuestions: DEFAULT_GEMINI_MAX_QUESTIONS, measure: geminiRequestBytes({ gemini, base, head, policy, locations, diagnose }) } : {}) });
  if (gemini) {
    const result = await reviewGeminiPlan({ gemini, base, head, policy, requests, locations, evidence, skipped, diagnose, docs, docsMissing, reused });
    if (ledger) {
      const seen = new Set(ledger.values().map(value => value?.mark));
      const unexplained = asked.filter(({ name }) => seen.has(marks.get(name))).length;
      const settled = new Map([...result.checked.filter(entry => entry.status === 'compliant'),
        ...(result.exitCode === 2 ? [] : result.uncertainty).filter(entry => entry.rule && entry.leaning !== 'violation')]
        .map(entry => [entry.file + '\0' + entry.rule, entry]));
      for (const { name } of asked) {
        const { file, rule } = locations.get(name), entry = settled.get(file + '\0' + rule);
        if (entry) ledger.put(keys.get(name), { status: entry.status, reference: entry.reference, reusedFrom: head, mark: marks.get(name),
          ...(entry.status === 'compliant' ? {} : { reason: entry.reason, leaning: entry.leaning }) });
      }
      return { ...result, unexplained };
    }
    return result;
  }
  const send = transport === undefined ? createTransport() : transport;
  const answers = [];
  // Every planned file must receive all validated answers before reporting the
  // result. An invalid or missing batch propagates to the CLI's incomplete exit.
  for (const [index, { body }] of requests.entries()) {
    for (const [name, answer] of validateResponse(await send(body), body.questions, policy.model).answers) {
      answers.push({ ...locations.get(name), request: index + 1, answer });
    }
  }
  const requestEvidence = reviewRequestEvidence(requests, docs);
  if (diagnose) return { status: 'evidence_diagnostic', provider: 'openai-decisions', evaluation: transport ? 'fixture' : 'provider',
    requestEvidence, unavailableArchitectureDocuments: docsMissing,
    diagnoses: answers.map(({ answer, ...location }) => ({ ...location,
      neededEvidence: answer.confidence >= policy.confidenceThreshold ? answer.status : 'cannot_identify',
      providerChoice: answer.status, confidence: answer.confidence ?? null })), exitCode: 0 };
  const results = [];
  const uncertainty = [];
  for (const { file, rule, request, answer } of answers) {
    const status = answer.confidence >= policy.confidenceThreshold ? answer.status : 'insufficient_context';
    if (status === 'insufficient_context') {
      const reason = answer.reason || (answer.status === 'insufficient_context' ? 'missing_context' : 'below_confidence_threshold');
      uncertainty.push({ file, rule, request, reason, providerChoice: answer.status, confidence: answer.confidence ?? null });
    }
    if (status !== 'compliant') results.push({ file, rule, status });
  }
  const ruleGuide = Object.fromEntries([...new Set(results.map(result => result.rule))].map(id => {
    const { title, direction } = RULES[id];
    return [id, { title, direction }];
  }));
  const confirmedViolations = results.filter(item => item.status === 'violation');
  const incomplete = confirmedViolations.length === 0 && results.some(item => item.status !== 'violation');
  const missing = [...new Map(requests.flatMap(request => request.missing).map(item => [JSON.stringify(item), item])).values()];
  return { prNumber, base, head, provider: 'openai-decisions', evaluation: transport ? 'fixture' : 'provider',
    publishable: !transport && (confirmedViolations.length > 0 || !incomplete), reason: incomplete ? 'insufficient_context' : null,
    status: confirmedViolations.length ? 'findings' : incomplete ? 'incomplete' : 'passed',
    files: evidence.length, coverage: requests.flatMap(({ items }) => items.map(({ file, layers, contextLines }) => ({ file, layers, contextLines }))),
    requests: requests.length, requestEvidence, supportingContracts: [...new Set(requests.flatMap(({ selected }) => selected.map(item => item.file)))],
    unavailableContext: [...docsMissing, ...missing], ruleGuide, results, uncertainty, exitCode: confirmedViolations.length ? 1 : incomplete ? 2 : 0 };
}

// This is the scheduled/manual CLI boundary. Selecting Gemini requires a
// trusted host composition with exact-input grants and durable storage.
export async function reviewFromEnvironment(env, { repo = env.REVIEW_REPO || process.cwd(), diagnose = false, gemini, transport } = {}) {
  const [, , , { loadPrFixture }, , { loadPrLive }, , , , , , , , , { LintError }] = reviewModules;
  const { combineReviews, reviewCiCost } = reviewModules.at(-1);
  const { closeReviewLedger } = reviewModules.at(-2);
  const provider = env.DECISIONS_REVIEW_PROVIDER ?? (gemini || (env.GEMINI_API_KEY && !env.OPENAI_API_KEY && !transport) ? 'gemini' : 'openai');
  if (provider === 'gemini') gemini ??= (await loadPrFixture(env, repo)) ?? (await loadPrLive(env, repo));
  if (provider === 'gemini' && !gemini)
    throw new LintError('gemini_review_unconfigured', 'Gemini review authorization is unavailable');
  if (!['openai', 'gemini'].includes(provider))
    throw new LintError('unconfigured_provider', 'Review provider is unavailable');
  const rawContext = env.PR_CONTEXT_FILE ? readFileSync(env.PR_CONTEXT_FILE, 'utf8') : (env.PR_CONTEXT_PATHS || '[]');
  // Changes to CI are judged for cost and branch flow before anything else, by gemini-decision-2 whatever reviews the source.
  const judge = gemini ?? (diagnose || transport ? null : await loadPrLive(env, repo));
  const ci = diagnose ? null : await reviewCiCost({ repo, base: env.BASE_SHA, head: env.HEAD_SHA, gemini: judge });
  const source = async () => reviewPullRequest({ withholdCredentials: true,
    repo,
    base: env.BASE_SHA,
    head: env.HEAD_SHA,
    prNumber: /^[1-9][0-9]*$/.test(env.PR_NUMBER ?? '') ? Number(env.PR_NUMBER) : null,
    contextPaths: JSON.parse(rawContext),
    diagnose,
    gemini: provider === 'gemini' ? gemini : undefined,
    transport
  });
  const reportFile = env.DECISIONS_LEDGER_REPORT || null;
  const review = combineReviews(await source().catch(async error => {
    // A source review that cannot finish must not hide a CI setting that was already refused.
    if (ci?.exitCode !== 1) {
      await closeReviewLedger(judge?.ledger, { reused: ci?.reused ?? 0, reportFile });
      throw error;
    }
    return { status: 'incomplete', reason: error.code ?? 'review_error', exitCode: 2, evaluation: ci.evaluation,
      provider: provider === 'gemini' ? 'gemini-decisions' : 'openai-decisions', prNumber: Number(env.PR_NUMBER) || null, base: env.BASE_SHA, head: env.HEAD_SHA };
  }), ci);
  const ledger = diagnose ? null : await closeReviewLedger(judge?.ledger, { reused: review.reused ?? 0, unexplained: review.unexplained, reportFile });
  return {
    ...review,
    ...(ledger ? { ledger } : {}),
    providerSelection: env.DECISIONS_REVIEW_PROVIDER ? 'explicit' : 'default',
    reason: review.reason ?? (review.evaluation === 'fixture' ? 'fixture_observation' : review.status)
  };
}

if (invokedAsCli && reviewModules) {
  const [{ reviewErrorRecord, reviewLogRecord }] = reviewModules;
  const explicitProvider = process.env.DECISIONS_REVIEW_PROVIDER;
  try {
    const diagnose = process.argv.includes('--diagnose-evidence');
    const result = await reviewFromEnvironment(process.env, { diagnose });
    if (diagnose) {
      console.log(JSON.stringify(reviewLogRecord(result)));
      process.exitCode = result.exitCode;
    } else if (explicitProvider === 'gemini' || result.provider === 'gemini-decisions') {
      console.log(JSON.stringify(result));
      // One short line: the full result of a large pull request does not survive in the job log.
      console.error(JSON.stringify({ event: 'decisions_review_usage', prNumber: result.prNumber, head: result.head, status: result.status, files: result.files,
        requests: result.usage?.requests ?? 0, inputTokens: result.usage?.inputTokens ?? null, cachedTokens: result.usage?.cachedTokens ?? null, verdicts: result.checked?.length ?? 0, reused: result.reused ?? 0, ledger: result.ledger ?? null }));
      process.exitCode = result.publishable === false ? 2 : result.exitCode;
    } else {
      console.log(JSON.stringify(reviewLogRecord(result)));
      process.exitCode = result.exitCode;
    }
  } catch (error) {
    if (explicitProvider && explicitProvider !== 'openai') {
      const env = process.env;
      const identity = (sha) => (/^[a-f0-9]{40}$/.test(sha ?? '') ? sha : null);
      const record = {
        status: 'incomplete',
        providerSelection: 'explicit',
        reason: error.code ?? 'review_error',
        evaluation: 'none',
        publishable: false,
        prNumber: /^[1-9][0-9]*$/.test(env.PR_NUMBER ?? '') ? Number(env.PR_NUMBER) : null,
        base: identity(env.BASE_SHA),
        head: identity(env.HEAD_SHA),
        provider: explicitProvider === 'gemini' ? 'gemini-decisions' : 'unconfigured',
        checked: []
      };
      console.log(JSON.stringify(record));
      console.error(JSON.stringify({ status: record.status, reason: record.reason }));
    } else {
      console.error(JSON.stringify(reviewErrorRecord(error)));
    }
    process.exitCode = 2;
  }
}
