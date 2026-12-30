import {
  decisionModel,
  decisionPlan,
  DEFAULT_GEMINI_MAX_INPUT_BYTES,
  DEFAULT_GEMINI_MAX_USD,
  liveDecisionTransport,
  runDecisions,
  sumUsage,
} from './gemini-decisions.mjs';
import {
  E2E_SECURITY_RUBRIC,
  E2E_SECURITY_RUBRIC_VERSION,
  E2E_SECURITY_RULES,
} from './e2e-security-rules.mjs';
import { hash, LintError } from './util.mjs';

const SINGLE_REQUEST_TIMEOUT_MS = 60_000;

function buildBundleReferences(bundle) {
  const refs = {};
  for (const fn of Array.isArray(bundle.functions) ? bundle.functions : []) {
    const tag = fn.executed ? fn.layer : `${fn.layer}, unexecuted`;
    refs[fn.id] = `${fn.file}:${fn.startLine}-${fn.endLine} (${fn.symbol} [${tag}])`;
  }
  for (const [idx, req] of (Array.isArray(bundle.requests) ? bundle.requests : []).entries()) {
    refs[`req_${idx}`] = `${req.method} ${req.path} -> ${req.statusCode ?? 'n/a'}`;
  }
  if (Object.keys(refs).length === 0) {
    refs.case_0 = `${bundle.caseId} (empty trace)`;
  }
  return refs;
}

function buildBundleItem(bundle, { version, threshold, ruleIds }) {
  const references = buildBundleReferences(bundle);
  if (Object.keys(references).length > 254) {
    throw new LintError('e2e_evidence_limit', `E2E bundle ${bundle.caseId} exceeds 254 reference anchors`);
  }
  return {
    id: bundle.caseId,
    version,
    threshold,
    references,
    data: {
      caseId: bundle.caseId,
      title: bundle.title,
      description: bundle.description,
      requests: bundle.requests,
      fileChain: bundle.fileChain,
      executionPath: bundle.executionPath,
      authMiddlewareExecuted: bundle.authMiddlewareExecuted,
      truncated: Boolean(bundle.truncated),
      functions: bundle.functions.map((fn) => ({
        id: fn.id,
        file: fn.file,
        symbol: fn.symbol,
        layer: fn.layer,
        lines: `${fn.startLine}-${fn.endLine}`,
        executed: fn.executed,
        includedReason: fn.includedReason,
        unexecutedBranchesPreserved: fn.unexecutedBranchesPreserved,
        code: fn.code,
      })),
    },
    criteria: ruleIds.map((ruleId) => {
      const rule = E2E_SECURITY_RULES[ruleId];
      return {
        name: ruleId,
        instructions: `Evaluate E2E trace bundle "${bundle.caseId}" under rule ${ruleId} (${rule.title}).`,
        choices: {
          compliant: rule.compliant,
          violation: rule.violation,
          insufficient_context: rule.insufficient_context,
        },
      };
    }),
  };
}

/**
 * Evaluates one or more E2E Security Trace Bundles through gemini-decision-2 using
 * the shared runDecisions foundation (write + readOnly readback + authorization recheck).
 */
export async function reviewE2ESecurityBundles({
  bundles,
  gemini,
  confidenceThreshold = 0.85,
  ruleIds = Object.keys(E2E_SECURITY_RULES),
  baseSha = null,
  headSha = null,
  prNumber = null,
}) {
  if (!Array.isArray(bundles) || bundles.length === 0) {
    return {
      schemaVersion: 1,
      status: 'passed',
      reason: 'no_impacted_e2e_cases',
      exitCode: 0,
      provider: 'gemini-decisions',
      model: decisionModel,
      rubricVersion: E2E_SECURITY_RUBRIC_VERSION,
      evaluation: 'none',
      publishable: true,
      prNumber,
      baseSha,
      headSha,
      detectedRuleIds: [],
      findings: [],
      uncertainty: [],
      caseSummaries: [],
      requests: 0,
      jobIds: [],
    };
  }

  for (const ruleId of ruleIds) {
    if (!Object.hasOwn(E2E_SECURITY_RULES, ruleId)) {
      throw new LintError('unknown_e2e_security_rule', `Unknown E2E security rule: ${ruleId}`);
    }
  }

  const { scope } = gemini || {};
  if (!scope || scope.purpose !== 'e2e_security_trace_review') {
    throw new LintError('invalid_e2e_scope', 'Gemini E2E security review requires purpose=e2e_security_trace_review');
  }

  const maxInputBytes = Math.min(gemini.maxInputBytes ?? DEFAULT_GEMINI_MAX_INPUT_BYTES, DEFAULT_GEMINI_MAX_INPUT_BYTES);
  const maxUsd = Math.min(gemini.maxUsd ?? DEFAULT_GEMINI_MAX_USD, DEFAULT_GEMINI_MAX_USD);
  const bundleDigest = hash(bundles.map((b) => ({ caseId: b.caseId, functions: b.functions, requests: b.requests })));
  const version = [prNumber ?? 'local', baseSha ?? 'none', headSha ?? 'none', bundleDigest].join('/');

  const context = {
    defensiveReview:
      'Classify the supplied E2E Security Trace Bundle only. Do not produce exploit payloads, execute commands, or contact any target.',
    rubricVersion: E2E_SECURITY_RUBRIC_VERSION,
    rubric: E2E_SECURITY_RUBRIC,
  };

  // Pack bundles into bounded Decisions API jobs
  const jobs = [];
  let currentItems = [];
  for (const bundle of bundles) {
    const item = buildBundleItem(bundle, { version, threshold: confidenceThreshold, ruleIds });
    const probe = decisionPlan(scope, [...currentItems, item], context);
    if (
      currentItems.length > 0 &&
      (probe.bytes > maxInputBytes || Object.keys(probe.body.questions).length > 1000)
    ) {
      jobs.push({ context, items: currentItems });
      currentItems = [];
    }
    currentItems.push(item);
  }
  if (currentItems.length > 0) {
    jobs.push({ context, items: currentItems });
  }

  const plans = jobs.map((job) => decisionPlan(scope, job.items, job.context));
  if (
    plans.some((p) => p.bytes > maxInputBytes) ||
    plans.reduce((sum, p) => sum + p.cost, 0) > maxUsd
  ) {
    throw new LintError('request_budget', 'E2E security trace review exceeds Gemini Decisions budget');
  }

  const totalTimeoutMs = gemini.timeoutMs ?? 120_000;
  const deadline = Date.now() + totalTimeoutMs;
  const remainingTimeout = () => Math.min(SINGLE_REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now()));

  for (const job of jobs) {
    await runDecisions({
      ...gemini,
      ...job,
      remember: gemini.ledger,
      maxInputBytes,
      maxUsd,
      timeoutMs: remainingTimeout(),
    });
  }

  const receipts = [];
  for (const job of jobs) {
    receipts.push(
      await runDecisions({
        ...gemini,
        ...job,
        maxInputBytes,
        maxUsd,
        timeoutMs: remainingTimeout(),
        readOnly: true,
      }),
    );
  }

  const bundleById = new Map(bundles.map((b) => [b.caseId, b]));
  const findings = [];
  const uncertainty = [];
  const caseSummaries = [];
  const jobIds = [];

  for (const receipt of receipts) {
    jobIds.push(receipt.jobId);
    for (const item of receipt.items) {
      const bundle = bundleById.get(item.id);
      const violations = [];
      const compliantRules = [];
      const uncertainRules = [];

      if (!item.findings?.length) {
        uncertainty.push({
          caseId: item.id,
          rule: null,
          reason: item.reason || 'unchecked',
          inputDigest: item.inputDigest,
        });
        uncertainRules.push({ rule: null, reason: item.reason || 'unchecked' });
      } else {
        for (const f of item.findings) {
          if (f.choice === 'violation') {
            const ruleMeta = E2E_SECURITY_RULES[f.criterion];
            const entry = {
              caseId: item.id,
              title: bundle?.title || item.id,
              rule: f.criterion,
              ruleTitle: ruleMeta?.title || f.criterion,
              direction: ruleMeta?.direction || '',
              reference: f.reference,
              confidence: f.confidence,
              fileChain: bundle?.fileChain || [],
              executionPath: bundle?.executionPath || [],
            };
            findings.push(entry);
            violations.push(entry);
          } else if (f.choice === 'compliant') {
            compliantRules.push({
              rule: f.criterion,
              confidence: f.confidence,
              reference: f.reference,
            });
          } else {
            const entry = {
              caseId: item.id,
              rule: f.criterion,
              reason: f.reason || 'insufficient_context',
              confidence: f.confidence,
              reference: f.reference,
            };
            uncertainty.push(entry);
            uncertainRules.push(entry);
          }
        }
      }

      // Code that ran but did not reach the judge was not reviewed, whatever the judge answered about the rest.
      if (bundle?.omittedFunctions?.length) {
        const entry = { caseId: item.id, rule: null, reason: `trace_truncated: ${bundle.omittedFunctions.join(', ')}` };
        uncertainty.push(entry);
        uncertainRules.push(entry);
      }

      const caseStatus = violations.length > 0 ? 'findings' : uncertainRules.length > 0 ? 'incomplete' : 'passed';
      caseSummaries.push({
        caseId: item.id,
        title: bundle?.title || item.id,
        status: caseStatus,
        requests: bundle?.requests || [],
        fileChain: bundle?.fileChain || [],
        executionPath: bundle?.executionPath || [],
        authMiddlewareExecuted: Boolean(bundle?.authMiddlewareExecuted),
        metrics: bundle?.metrics || {},
        violations,
        compliantRules,
        uncertainRules,
      });
    }
  }

  // Confirmed violations always take precedence over unrelated rule uncertainty;
  // when no violation is confirmed, any uncertainty fails closed (exitCode 2).
  const exitCode = findings.length > 0 ? 1 : uncertainty.length > 0 ? 2 : 0;
  const evaluation = liveDecisionTransport(gemini.transport) ? 'provider' : 'fixture';
  const detectedRuleIds = [...new Set(findings.map((f) => f.rule))];

  return {
    schemaVersion: 1,
    status: ['passed', 'findings', 'incomplete'][exitCode],
    exitCode,
    provider: 'gemini-decisions',
    model: decisionModel,
    rubricVersion: E2E_SECURITY_RUBRIC_VERSION,
    evaluation,
    publishable: liveDecisionTransport(gemini.transport) && (findings.length > 0 || uncertainty.length === 0),
    prNumber,
    baseSha,
    headSha,
    bundleDigest,
    detectedRuleIds,
    findings,
    uncertainty,
    caseSummaries,
    requests: jobs.length,
    usage: sumUsage(receipts.map((receipt) => receipt.usage)),
    jobIds,
  };
}
