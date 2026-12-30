import {
  decisionModel,
  decisionPlan,
  DEFAULT_GEMINI_MAX_INPUT_BYTES,
  DEFAULT_GEMINI_MAX_QUESTIONS,
  DEFAULT_GEMINI_MAX_USD,
  liveDecisionTransport,
  runDecisions,
  sumUsage
} from './gemini-decisions.mjs';
import { reviewRequestEvidence } from './pr-review-evidence.mjs';
import { hash, LintError } from './util.mjs';
import { RULES } from './rules.mjs';

export { DEFAULT_GEMINI_MAX_QUESTIONS, liveDecisionTransport };

const COMPACT_REFERENCE_THRESHOLD = 24;
const SINGLE_REQUEST_TIMEOUT_MS = 60000;

function hunkReferences(file, patch) {
  const refs = {};
  let base = 0,
    head = 0,
    inHunk = false;
  for (const line of patch.split('\n')) {
    const start = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (start) {
      base = Number(start[1]);
      head = Number(start[2]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      refs['head_' + head] = file + ':' + head;
      head++;
    } else if (line.startsWith('-')) {
      refs['base_' + base] = file + ':' + base + ' (base)';
      base++;
    } else if (line.startsWith(' ')) {
      base++;
      head++;
    }
  }
  // Prefer locations in the resulting code; allow citations to removed lines.
  const ordered = Object.entries(refs).sort(
    ([a], [b]) => Number(b.startsWith('head_')) - Number(a.startsWith('head_'))
  );
  if (ordered.length <= COMPACT_REFERENCE_THRESHOLD) return Object.fromEntries(ordered);
  // Larger edits still include every changed line while avoiding exploding
  // per-criterion anchor choices. Group consecutive lines on the same side of
  // the diff, preserving exact citation endpoints.
  const ranges = [];
  for (const [key] of ordered) {
    const [side, number] = key.split('_');
    const line = Number(number);
    const last = ranges.at(-1);
    if (last?.side === side && last.end + 1 === line && line - last.start < 32) last.end = line;
    else ranges.push({ side, start: line, end: line });
  }
  let compacted = ranges;
  if (compacted.length > 48) {
    const bySide = { head: [], base: [] };
    for (const r of compacted) bySide[r.side === 'base' ? 'base' : 'head'].push(r);
    const merged = [];
    const maxPerSide = bySide.head.length && bySide.base.length ? 24 : 48;
    for (const side of ['head', 'base']) {
      const list = bySide[side];
      if (!list.length) continue;
      const stride = Math.max(1, Math.ceil(list.length / maxPerSide));
      for (let i = 0; i < list.length; i += stride) {
        const slice = list.slice(i, i + stride);
        merged.push({ side, start: slice[0].start, end: slice.at(-1).end });
      }
    }
    compacted = merged;
  }
  return Object.fromEntries(
    compacted.map(({ side, start, end }) => [
      side + '_' + start,
      file + ':' + start + (end === start ? '' : '-' + end) + (side === 'base' ? ' (base)' : '')
    ])
  );
}

/** What the provider receives for one planned request: the shared context, and one item with its questions per file. */
function geminiJob({ body, items: files }, { locations, version, threshold, diagnose }) {
  const payload = JSON.parse(body.input.at(-1).content[0].text);
  const context = {
    defensiveReview:
      'Classify the supplied change only. Do not produce exploit code, reproduce attacks, execute commands, or contact any target.',
    rubric: body.input.slice(0, -1).flatMap((message) => message.content.map((part) => part.text)),
    supportingContracts: payload.supportingContracts,
    unavailableContext: payload.unavailableContext,
    ...(payload.unaskedChanges ? { unaskedChanges: payload.unaskedChanges } : {})
  };
  const items = files.map((file) => {
    const item = {
      id: file.file,
      version,
      threshold,
      data: payload.evidence.find((e) => e.id === file.id),
      // Enough to point at the line of a violation that was already found.
      citationData: { file: file.file, patch: file.patch, ...(file.hunkVersions ? { hunkVersions: file.hunkVersions } : {}) },
      references: hunkReferences(file.file, file.patch),
      criteria: body.questions
        .filter((q) => q.name.startsWith(file.id + '_'))
        .map((q) => {
          const rule = locations.get(q.name).rule;
          if (q.defined) return { name: rule, defined: true, instructions: q.instructions, violation: RULES[rule].violation,
            choices: Object.fromEntries(q.choices.map((c) => [c.value, c.description])) };
          return {
            name: rule,
            instructions: q.instructions + (diagnose ? '' : ' ' + RULES[rule].title),
            choices: Object.fromEntries(
              q.choices.map((c) => [c.value, c.description || (!diagnose && RULES[rule][c.value]) || c.value])
            )
          };
        })
    };
    // A choice has at most 255 options, including the explicit unknown.
    if (Object.keys(item.references).length > 254)
      throw new LintError('evidence_limit', 'Changed file exceeds the line citation limit');
    return item;
  });
  return { context, items };
}

/** Size of a planned request as it will be sent, so that the planner does not leave a remainder to a request of its own. */
export const geminiRequestBytes = ({ gemini, base, head, policy, locations, diagnose = false }) => (request) => {
  const version = [gemini.prNumber, base, head, '0'.repeat(64)].join('/');
  const { context, items } = geminiJob(request, { locations, version, threshold: policy.confidenceThreshold, diagnose });
  return decisionPlan(gemini.scope, items, context).bytes;
};

// Not evaluated at all, for a reason that a smaller request may not have. Key, billing, quota and content refusals have
// reasons of their own and are never asked again here.
const refusedAsAWhole = ({ items }) =>
  items.every((item) => item.reason === 'provider_rejected' && !item.findings?.length);

/**
 * Runs every job and halves the ones the provider refused, down to one file per request. Returns the jobs that hold the
 * outcome: a file refused on its own, or one there is no budget left to split for, stays unchecked and fails the review.
 */
async function runHalvingRefused(jobs, { run, planOf, fitsRun }) {
  const settled = [];
  const pending = [...jobs];
  let sent = 0;
  while (pending.length) {
    const job = pending.shift();
    const receipt = await run(job);
    sent++;
    const middle = Math.ceil(job.items.length / 2);
    const halves = [job.items.slice(0, middle), job.items.slice(middle)].map((items) => ({ ...job, items }));
    // A refused request was not evaluated: its halves take its place in the cost, but it still counts as a request.
    const split =
      job.items.length > 1 &&
      refusedAsAWhole(receipt) &&
      fitsRun([...settled, ...halves, ...pending].map(planOf), sent + halves.length + pending.length);
    if (split) pending.unshift(...halves);
    else settled.push(job);
  }
  return settled;
}

export async function reviewGeminiPlan({
  gemini,
  base,
  head,
  policy,
  requests,
  locations,
  evidence,
  skipped,
  diagnose = false,
  docs = [],
  docsMissing = [],
  reused = { checked: [], uncertainty: [] }
}) {
  const { scope, prNumber } = gemini;
  if (scope?.purpose !== 'code_review' || !Number.isSafeInteger(prNumber) || prNumber < 1)
    throw Error('invalid_pr_scope');
  const diffDigest = hash(evidence.map(({ file, patch }) => ({ file, patch })));
  const version = [prNumber, base, head, diffDigest].join('/');
  const planned = [];
  const maxInputBytes = Math.min(gemini.maxInputBytes, policy.limits.maxRequestBytes, DEFAULT_GEMINI_MAX_INPUT_BYTES);
  const maxUsd = Math.min(gemini.maxUsd, policy.limits.maxCostUsd, DEFAULT_GEMINI_MAX_USD);
  for (const [requestIndex, { body, items: files }] of requests.entries()) {
    const job = geminiJob({ body, items: files }, { locations, version, threshold: policy.confidenceThreshold, diagnose });
    const { context } = job;
    let items = [];
    for (const item of job.items) {
      const combined = decisionPlan(scope, [...items, item], context);
      if (items.length && (combined.bytes > maxInputBytes || Object.keys(combined.body.questions).length > DEFAULT_GEMINI_MAX_QUESTIONS)) {
        planned.push({ context, items, requestIndex: requestIndex + 1 });
        items = [];
      }
      items.push(item);
    }
    planned.push({ context, items, requestIndex: requestIndex + 1 });
  }
  const planOf = (job) => decisionPlan(scope, job.items, job.context);
  const fitsRun = (plans, requestCount) =>
    requestCount <= policy.limits.maxRequests &&
    plans.every((p) => p.bytes <= maxInputBytes) &&
    plans.reduce((s, p) => s + p.cost, 0) <= maxUsd &&
    plans.reduce((s, p) => s + p.bytes + 512, 0) <= policy.limits.maxInputTokens;
  if (!fitsRun(planned.map(planOf), planned.length))
    throw new LintError('request_budget', 'Gemini requests exceed authorized review limits');
  const checked = [...reused.checked],
    uncertainty = [...reused.uncertainty],
    operationalUncertainty = [],
    jobIds = [];
  const deadline = Date.now() + gemini.timeoutMs;
  const remainingTimeout = () => Math.min(SINGLE_REQUEST_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
  const run = (job) => runDecisions({ ...gemini, ...job, maxInputBytes, maxUsd, timeoutMs: remainingTimeout() });
  const jobs = await runHalvingRefused(planned, { run, planOf, fitsRun });
  // Recheck earlier groups as well when combining the verdict. A missing
  // receipt is never submitted by this readback.
  const receipts = [];
  for (const job of jobs) {
    receipts.push(
      await runDecisions({
        ...gemini,
        ...job,
        maxInputBytes,
        maxUsd,
        timeoutMs: remainingTimeout(),
        readOnly: true
      })
    );
  }
  // A later group's storage read may outlive an earlier group's grant.
  // Reauthorize every recovered item at the PR publication boundary.
  const verified = await Promise.all(
    receipts.map(async (receipt) =>
      Promise.all(
        receipt.items.map(async (item) => {
          if (!item.findings?.length) return item;
          let permission;
          try {
            permission = await gemini.verify({
              scope: { ...scope },
              provider: 'gemini-decisions',
              model: decisionModel,
              evaluation: receipt.evaluation,
              id: item.id,
              version: item.version,
              inputDigest: item.inputDigest,
              jobId: receipt.jobId
            });
          } catch {
            permission = 'not_authorized';
          }
          if (permission === true && Date.now() < deadline) return item;
          const reason =
            permission === true
              ? 'deadline_exceeded'
              : ['permission_revoked', 'stale_version', 'unapproved_data', 'expired'].includes(permission)
                ? permission
                : 'not_authorized';
          return { id: item.id, inputDigest: item.inputDigest, reason };
        })
      )
    )
  );
  if (diagnose) {
    const diagnoses = [];
    for (const [index, items] of verified.entries()) {
      const request = jobs[index].requestIndex;
      for (const item of items) {
        if (!item.findings?.length) {
          const planned = jobs[index].items.find((entry) => entry.id === item.id);
          for (const criterion of planned?.criteria || []) {
            diagnoses.push({
              file: item.id,
              rule: criterion.name,
              request,
              neededEvidence: 'cannot_identify',
              providerChoice: 'unknown',
              confidence: null
            });
          }
          continue;
        }
        for (const finding of item.findings) {
          const providerChoice = finding.choice || 'unknown';
          const confident = providerChoice !== 'unknown' && finding.confidence >= policy.confidenceThreshold;
          diagnoses.push({
            file: item.id,
            rule: finding.criterion,
            request,
            neededEvidence: confident ? providerChoice : 'cannot_identify',
            providerChoice,
            confidence: finding.confidence ?? null
          });
        }
      }
    }
    return {
      status: 'evidence_diagnostic',
      provider: 'gemini-decisions',
      evaluation: liveDecisionTransport(gemini.transport) ? 'provider' : 'fixture',
      requestEvidence: reviewRequestEvidence(requests, docs),
      unavailableArchitectureDocuments: docsMissing,
      diagnoses,
      exitCode: 0
    };
  }
  for (const [index, items] of verified.entries()) {
    jobIds.push(receipts[index].jobId);
    for (const item of items) {
      if (!item.findings?.length) {
        const opEntry = { file: item.id, reason: item.reason, inputDigest: item.inputDigest };
        uncertainty.push(opEntry);
        operationalUncertainty.push(opEntry);
        continue;
      }
      for (const finding of item.findings) {
        const entry = {
          file: item.id,
          rule: finding.criterion,
          reference: finding.reference,
          status: finding.choice,
          inputDigest: item.inputDigest
        };
        if (['compliant', 'violation'].includes(finding.choice)) checked.push(entry);
        else uncertainty.push({ ...entry, reason: 'insufficient_context', leaning: finding.leaning });
      }
    }
  }
  const results = checked.filter((item) => item.status === 'violation');
  // Confirmed violations always take precedence (exitCode 1).
  // Operational/auth/transport/budget failures or zero verified criteria fail closed (exitCode 2).
  // When all requests completed cleanly with 0 violations and >=1 verified criterion, partial
  // diff-context uncertainty is preserved transparently as advisory rather than crashing CI with error.
  const hasOperationalFailure = operationalUncertainty.length > 0 || (results.length === 0 && checked.length === 0);
  const exitCode = results.length ? 1 : hasOperationalFailure ? 2 : 0;
  return {
    mode: 'observe',
    evaluation: liveDecisionTransport(gemini.transport) ? 'provider' : 'fixture',
    publishable: liveDecisionTransport(gemini.transport) && (results.length > 0 || !hasOperationalFailure),
    provider: 'gemini-decisions',
    prNumber,
    base,
    head,
    diffDigest,
    requests: jobs.length,
    reused: reused.checked.length + reused.uncertainty.length,
    usage: sumUsage(receipts.map((receipt) => receipt.usage)),
    jobIds,
    files: evidence.length,
    coverage: requests.flatMap((r) =>
      r.items.map(({ file, layers, contextLines }) => ({ file, layers, contextLines }))
    ),
    checked,
    results,
    uncertainty,
    skipped,
    status: ['passed', 'findings', 'incomplete'][exitCode],
    reason: exitCode === 0 && uncertainty.length ? 'passed_with_partial_context' : ['passed', 'findings', 'incomplete'][exitCode],
    exitCode
  };
}
