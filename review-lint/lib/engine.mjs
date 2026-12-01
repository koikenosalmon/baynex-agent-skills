import path from 'node:path';
import os from 'node:os';
import { repository } from './git.mjs';
import { loadPolicy } from './config.mjs';
import { inventory, contextFor, structuralFindings } from './inventory.mjs';
import { candidatesFor } from './rules.mjs';
import { stablePrefix, buildRequest, requestEstimate, usageCost } from './prompt.mjs';
import { createTransport, simulationTransport, validateResponse } from './decisions.mjs';
import { safeProviderDiagnostics } from './provider-diagnostics.mjs';
import { Store } from './store.mjs';
import { hash, canonical, bytes, LintError } from './util.mjs';

const emptyMetrics = () => ({ apiRequests: 0, localCacheHits: 0, baselineCandidateHits: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, providerCachedTokens: 0, providerCacheWriteTokens: 0, estimatedCostUsdReserved: 0, estimatedKnownUsageCostUsd: 0, usageUnknownRequests: 0 });
export const defaultStateDir = () => process.env.REVIEW_LINT_STATE_DIR ?? path.join(process.env.XDG_STATE_HOME ?? process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'baynex-review-lint');

export async function prepare(options) {
  const identity = await repository(options.repo ?? process.cwd());
  const loaded = await loadPolicy(identity.root, options.config);
  const store = new Store(options.stateDir ?? defaultStateDir(), identity, options.simulate);
  const baseline = await store.baseline();
  const stale = Boolean(baseline && baseline.policyHash !== loaded.policyHash);
  const full = Boolean(options.full || options.command === 'rebaseline' || !baseline);
  const inv = await inventory(identity.root, loaded.policy);
  const prefix = stablePrefix(loaded.policy, loaded.docs, identity.repoId);
  const entries = [];
  for (const file of inv.files) for (const unit of file.units) {
    const context = contextFor(unit, inv, loaded.policy);
    const fingerprint = hash({ unit: { text: unit.text, coverage: unit.coverage }, context, policyHash: loaded.policyHash });
    const candidates = candidatesFor(unit, loaded.policy);
    const previous = baseline?.units[unit.id];
    const changed = full || previous?.fingerprint !== fingerprint;
    entries.push({ unit, context, fingerprint, candidates: candidates.map(candidate => ({ ...candidate, cacheKey: hash({ fingerprint, id: candidate.id }) })), changed, previous, reason: full ? 'explicit_or_initial_full' : !previous ? 'new_unit' : previous.contentHash !== hash(unit.text) ? 'code_changed' : previous.fingerprint !== fingerprint ? 'context_changed' : 'unchanged' });
  }
  const currentIds = new Set(entries.map(entry => entry.unit.id));
  const deletedUnits = Object.keys(baseline?.units ?? {}).filter(id => !currentIds.has(id));
  return { identity, ...loaded, store, baseline, stale, full, inv, prefix, entries, deletedUnits };
}

function finding(candidate, result) {
  return { ...Object.fromEntries(Object.entries(candidate).filter(([key]) => !['criteria', 'cacheKey'].includes(key))), confidence: result.confidence, source: 'decisions-choice/local-template', locationBasis: 'local AST candidate range, not a model-generated violation line', explanationBasis: 'local rule template; Decisions returns no free-text explanation' };
}
function resultStatus(result, threshold) {
  if (result.status === 'unknown') return result;
  if (result.status === 'insufficient_context') return { ...result, status: 'unknown', reason: 'insufficient_context' };
  if (result.confidence < threshold) return { ...result, status: 'unknown', reason: 'low_confidence' };
  return result;
}

export async function review(options = {}) {
  const p = await prepare(options);
  if (options.command === 'report') {
    const last = await p.store.lastReport();
    if (!last) throw new LintError('report_missing', 'No report exists for this repository/worktree/mode');
    return { ...last, storedReport: true, currentPolicyStale: p.stale };
  }
  const { policy, store, entries } = p;
  const report = {
    schemaVersion: 1, simulation: options.simulate ?? false, mode: p.stale && !options.full && options.command !== 'rebaseline' ? 'stale' : p.full ? 'full' : 'incremental',
    repo: p.identity.root, repoId: p.identity.repoId, worktreeId: p.identity.cursorId, policyHash: p.policyHash,
    model: policy.model, scanComplete: false, baselineAdvanced: false, deltaClean: false, repositoryClean: false,
    counts: { files: p.inv.files.length, units: entries.length, changedUnits: entries.filter(e => e.changed).length, candidates: entries.reduce((n, e) => n + e.candidates.length, 0), deletedUnits: p.deletedUnits.length },
    coverage: { supported: ['JavaScript', 'TypeScript', 'Python', 'Dart'], unit: 'AST symbols + module residual', issues: [...p.inv.issues, ...p.docsMissing.map(item => ({ ...item, reason: `architecture_${item.reason}` }))], excluded: p.inv.excluded, untrackedNotAllowed: p.inv.untrackedNotAllowed, contextLimitations: [], wholeProgramProof: false },
    findings: [], deltaFindings: [], retainedFindings: [], unknown: [], errors: [], budgets: policy.limits, metrics: emptyMetrics(),
    promptCache: { key: p.prefix.key, prefixHash: hash(p.prefix.input), prefixBytes: bytes(p.prefix.input), minimumProviderTokens: 1024, prefixTokensMeasured: false, breakpoints: 2, questionsReusable: false, hitGuaranteed: false },
    plan: { requests: [], requestCount: 0, candidateCount: 0, sendBytes: 0, inputTokensUpperBound: 0, costUsdReservation: policy.pricing ? 0 : null, includesSource: true, sendsInPlan: false, pricingKnown: Boolean(policy.pricing), sourceFiles: [] }
  };
  if (report.mode === 'stale') {
    report.errors.push({ code: 'policy_stale', message: 'Policy/model/docs/parser changed. No implicit full scan. Inspect plan, then use rebaseline or --full explicitly.' });
    report.findings = p.baseline.findings ?? [];
    if (options.command === 'plan' || options.dryRun) report.findings = report.findings.map(({ snippet, ...item }) => item);
    report.unknown.push({ reason: 'policy_stale', units: entries.length });
    report.exitCode = 2;
    return report;
  }
  const pending = [];
  const results = new Map();
  for (const entry of entries) {
    if (entry.context.missing.length) report.coverage.contextLimitations.push({ unitId: entry.unit.id, missing: entry.context.missing });
    if (entry.unit.oversized) {
      report.coverage.issues.push({ file: entry.unit.file, unitId: entry.unit.id, reason: entry.unit.coverage === 'line-chunks-unverified' ? 'fallback_unverified' : 'unit_too_large', bytes: bytes(entry.unit.text) });
      continue;
    }
    for (const candidate of entry.candidates) {
      let cached;
      if (!entry.changed && entry.previous?.results[candidate.id]) { cached = entry.previous.results[candidate.id]; report.metrics.baselineCandidateHits++; }
      else { cached = await store.cache(candidate.cacheKey); if (cached && !(options.retryIncomplete && cached.status === 'unknown')) report.metrics.localCacheHits++; }
      if (cached && !(options.retryIncomplete && cached.status === 'unknown')) results.set(candidate.id, cached);
      else pending.push({ entry, candidate });
    }
  }
  // Keep requests for one symbol together. Context and question order are stable.
  const batches = [];
  for (const entry of entries) {
    const candidates = pending.filter(item => item.entry === entry).map(item => item.candidate);
    for (let i = 0; i < candidates.length; i += policy.limits.maxQuestionsPerRequest) {
      const selected = candidates.slice(i, i + policy.limits.maxQuestionsPerRequest);
      const body = buildRequest(p.prefix, policy, entry.unit, entry.context, selected);
      const estimate = requestEstimate(body, policy.pricing);
      const id = hash(body);
      if (estimate.bytes > policy.limits.maxRequestBytes) {
        for (const candidate of selected) results.set(candidate.id, { status: 'unknown', reason: 'request_too_large' });
        report.coverage.issues.push({ file: entry.unit.file, unitId: entry.unit.id, reason: 'request_too_large', bytes: estimate.bytes });
        continue;
      }
      batches.push({ id, body, selected, estimate });
      report.plan.requests.push({ requestHash: id, unitId: entry.unit.id, file: entry.unit.file, symbol: entry.unit.symbol, reason: entry.reason, contextFiles: entry.context.selected.map(c => c.file), ...estimate });
    }
  }
  report.plan.requestCount = batches.length;
  report.plan.candidateCount = batches.reduce((n, b) => n + b.selected.length, 0);
  report.plan.sendBytes = batches.reduce((n, b) => n + b.estimate.bytes, 0);
  report.plan.inputTokensUpperBound = batches.reduce((n, b) => n + b.estimate.inputTokensUpperBound, 0);
  report.plan.costUsdReservation = policy.pricing ? batches.reduce((n, b) => n + b.estimate.costUsdReservation, 0) : null;
  report.plan.sourceFiles = [...new Set(batches.flatMap(b => [b.selected[0].file, ...report.plan.requests.find(r => r.requestHash === b.id).contextFiles, ...p.docs.map(d => d.file)]))].sort();
  const dry = options.command === 'plan' || options.dryRun;
  let journal;
  if (!dry) await store.acquire();
  try {
    journal = await store.journal();
    const transport = options.transport ?? (options.simulate ? simulationTransport(options.simulate) : createTransport({ timeoutMs: policy.limits.timeoutMs }));
    let reservedTokens = 0; let reservedCost = 0;
    for (const batch of batches) {
      if (dry) continue;
      const prior = journal.requests[batch.id];
      const overlapping = Object.entries(journal.requests).filter(([, request]) => request.candidateKeys.some(key => batch.selected.some(candidate => candidate.cacheKey === key)));
      if (overlapping.some(([, request]) => ['pending', 'unknown'].includes(request.status)) && !options.retryUnknown) {
        report.errors.push({ code: 'unknown_post', requestHash: batch.id, message: 'A previous POST may have executed. Explicit --retry-unknown is required.' });
        report.metrics.usageUnknownRequests++;
        continue;
      }
      if (overlapping.some(([, request]) => request.status === 'invalid_response') && !options.retryIncomplete) {
        report.errors.push({ code: 'bad_response_checkpoint', requestHash: batch.id, message: 'Previous response was invalid; --retry-incomplete explicitly permits a potentially billed retry.' });
        continue;
      }
      const over = report.metrics.apiRequests >= policy.limits.maxRequests || reservedTokens + batch.estimate.inputTokensUpperBound > policy.limits.maxInputTokens || (policy.pricing && reservedCost + batch.estimate.costUsdReservation > policy.limits.maxCostUsd);
      if (over) { report.errors.push({ code: 'budget_exceeded', requestHash: batch.id }); continue; }
      if (!options.simulate && !options.transport && !policy.pricing) { report.errors.push({ code: 'pricing_required', message: 'Set documented pricing reservations before paid check; plan requires no key.' }); break; }
      if (!options.simulate && !options.transport && !process.env.OPENAI_API_KEY) { report.errors.push({ code: 'api_key_missing', message: 'Set OPENAI_API_KEY via environment or 1Password wrapper.' }); break; }
      reservedTokens += batch.estimate.inputTokensUpperBound;
      reservedCost += batch.estimate.costUsdReservation ?? 0;
      journal.requests[batch.id] = { status: 'pending', candidateKeys: batch.selected.map(c => c.cacheKey), attempts: (prior?.attempts ?? 0) + 1 };
      await store.saveJournal(journal); // Durable before the non-idempotent POST.
      report.metrics.apiRequests++;
      try {
        const response = await transport(batch.body);
        const validated = validateResponse(response, batch.body.questions, policy.model);
        for (const key of Object.keys(validated.usage)) report.metrics[key] += validated.usage[key];
        report.metrics.estimatedKnownUsageCostUsd += usageCost(validated.usage, policy.pricing) ?? 0;
        for (const candidate of batch.selected) {
          const result = resultStatus(validated.answers.get(candidate.id), policy.confidenceThreshold);
          await store.saveCache(candidate.cacheKey, result);
          results.set(candidate.id, result);
        }
        journal.requests[batch.id] = { ...journal.requests[batch.id], status: 'completed', usage: validated.usage };
      } catch (e) {
        const code = e.code ?? 'unknown_post';
        const uncertain = !['http_rejected', 'bad_response', 'api_key_missing'].includes(code);
        const diagnostics = e.details?.providerDiagnostics ? { providerDiagnostics: safeProviderDiagnostics(e.details.providerDiagnostics) } : {};
        journal.requests[batch.id] = { ...journal.requests[batch.id], status: uncertain ? 'unknown' : code === 'bad_response' ? 'invalid_response' : 'rejected', error: code, ...diagnostics };
        report.errors.push({ code, requestHash: batch.id, message: e instanceof LintError ? e.message : 'Transport failed; response/source suppressed', ...diagnostics });
        if (uncertain || code === 'bad_response') report.metrics.usageUnknownRequests++;
      }
      await store.saveJournal(journal);
    }
    report.metrics.estimatedCostUsdReserved = reservedCost;
    report.outstandingUnknownPosts = Object.entries(journal.requests).filter(([, request]) => ['pending', 'unknown'].includes(request.status)).map(([requestHash, request]) => ({ requestHash, status: request.status, attempts: request.attempts }));
    report.findings.push(...structuralFindings(p.inv, policy));
    const changedFiles = new Set(entries.filter(e => e.changed).map(e => e.unit.file));
    report.deltaFindings.push(...report.findings.filter(f => changedFiles.has(f.file)));
    const nextUnits = {};
    for (const entry of entries) {
      const perUnit = {};
      for (const candidate of entry.candidates) {
        const result = results.get(candidate.id);
        if (!result) {
          if (!dry || !entry.changed) report.unknown.push({ candidateId: candidate.id, file: candidate.file, reason: entry.unit.oversized ? 'unverified_coverage' : 'not_evaluated' });
          continue;
        }
        perUnit[candidate.id] = result;
        if (result.status === 'violation') { const item = finding(candidate, result); report.findings.push(item); if (entry.changed) report.deltaFindings.push(item); }
        else if (result.status === 'unknown') report.unknown.push({ candidateId: candidate.id, file: candidate.file, reason: result.reason, confidence: result.confidence });
      }
      nextUnits[entry.unit.id] = { fingerprint: entry.fingerprint, contentHash: hash(entry.unit.text), results: perUnit };
    }
    if (!dry && !report.errors.length && !report.unknown.length && !report.coverage.issues.length) {
      try {
        const current = await prepare(options);
        if (current.policyHash !== p.policyHash || hash(current.entries.map(e => [e.unit.id, e.fingerprint])) !== hash(entries.map(e => [e.unit.id, e.fingerprint])) || hash(current.inv.excluded) !== hash(p.inv.excluded) || current.inv.issues.length) report.errors.push({ code: 'snapshot_changed', message: 'Repository inputs changed during review; checkpoints retained, baseline not advanced.' });
      } catch { report.errors.push({ code: 'snapshot_changed', message: 'Repository inputs could not be verified after review; baseline not advanced.' }); }
    }
    const currentCandidateIds = new Set(entries.flatMap(entry => entry.candidates.map(candidate => candidate.id)));
    report.retainedFindings = (p.baseline?.findings ?? []).filter(item => currentCandidateIds.has(item.id) && (!results.has(item.id) || results.get(item.id).status === 'unknown') && !report.findings.some(current => current.id === item.id)).map(item => ({ ...item, current: false, retainedFromBaseline: true }));
    report.scanComplete = !dry && !report.errors.length && !report.unknown.length && !report.coverage.issues.length;
    report.deltaClean = report.scanComplete && report.deltaFindings.length === 0;
    report.repositoryClean = report.scanComplete && report.findings.length === 0;
    report.counts.findings = report.findings.length; report.counts.deltaFindings = report.deltaFindings.length; report.counts.unknown = report.unknown.length;
    if (report.scanComplete) {
      await store.saveBaseline({ version: 1, policyHash: p.policyHash, units: nextUnits, findings: report.findings, scanComplete: true });
      report.baselineAdvanced = true;
    }
    report.exitCode = dry ? 0 : report.errors.length || report.unknown.length || report.coverage.issues.length ? 2 : report.findings.length ? 1 : 0;
    if (dry) {
      report.findings = report.findings.map(({ snippet, ...item }) => item);
      report.deltaFindings = report.deltaFindings.map(({ snippet, ...item }) => item);
      report.retainedFindings = report.retainedFindings.map(({ snippet, ...item }) => item);
    } else await store.saveReport(report);
    return report;
  } finally { if (!dry) await store.release(); }
}

// Only synthetic fixtures should be exported. Source-bearing payloads are never logged by plan/check.
export async function syntheticSmokePayload() {
  const policy = { project: 'public-synthetic-demo', model: 'gpt-6-luna', conventions: ['All failures must preserve the last known valid state.'], layers: [], exceptions: [] };
  const prefix = stablePrefix(policy, [], 'public-synthetic-demo');
  const unit = { id: 'synthetic#save', file: 'synthetic.ts', symbol: 'save', coverage: 'ast-symbol', text: 'function save(write) { try { write(); } catch {} return true; }' };
  return buildRequest(prefix, policy, unit, { selected: [], missing: [] }, candidatesFor({ ...unit, startLine: 1, endLine: 1 }, { ...policy, rules: ['error-handling'] }));
}
