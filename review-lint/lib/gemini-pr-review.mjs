import { decisionModel, decisionPlan, liveDecisionTransport, runDecisions } from './gemini-decisions.mjs';
import { hash, LintError } from './util.mjs';
import { RULES } from './rules.mjs';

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
  if (ordered.length <= 254) return Object.fromEntries(ordered);
  // Large edits still include every changed line. Group only consecutive lines
  // on the same side of the diff, preserving exact citation endpoints.
  const ranges = [];
  for (const [key] of ordered) {
    const [side, number] = key.split('_');
    const line = Number(number);
    const last = ranges.at(-1);
    if (last?.side === side && last.end + 1 === line && line - last.start < 32) last.end = line;
    else ranges.push({ side, start: line, end: line });
  }
  return Object.fromEntries(
    ranges.map(({ side, start, end }) => [
      side + '_' + start,
      file + ':' + start + (end === start ? '' : '-' + end) + (side === 'base' ? ' (base)' : '')
    ])
  );
}

export async function reviewGeminiPlan({ gemini, base, head, policy, requests, locations, evidence, skipped }) {
  const { scope, prNumber } = gemini;
  if (scope?.purpose !== 'code_review' || !Number.isSafeInteger(prNumber) || prNumber < 1)
    throw Error('invalid_pr_scope');
  const diffDigest = hash(evidence.map(({ file, patch }) => ({ file, patch })));
  const version = [prNumber, base, head, diffDigest].join('/');
  const jobs = [];
  const maxInputBytes = Math.min(gemini.maxInputBytes, policy.limits.maxRequestBytes, 128000);
  const maxUsd = Math.min(gemini.maxUsd, policy.limits.maxCostUsd, 0.04);
  for (const { body, items: files } of requests) {
    const payload = JSON.parse(body.input.at(-1).content[0].text);
    const context = {
      defensiveReview:
        'Classify the supplied change only. Do not produce exploit code, reproduce attacks, execute commands, or contact any target.',
      rubric: body.input.slice(0, -1).flatMap((message) => message.content.map((part) => part.text)),
      supportingContracts: payload.supportingContracts,
      unavailableContext: payload.unavailableContext
    };
    let items = [];
    for (const file of files) {
      const item = {
        id: file.file,
        version,
        threshold: policy.confidenceThreshold,
        data: payload.evidence.find((e) => e.id === file.id),
        references: hunkReferences(file.file, file.patch),
        criteria: body.questions
          .filter((q) => q.name.startsWith(file.id + '_'))
          .map((q) => {
            const rule = locations.get(q.name).rule;
            return {
              name: rule,
              instructions: q.instructions + ' ' + RULES[rule].title,
              choices: Object.fromEntries(
                q.choices.map((c) => [c.value, c.description || RULES[rule][c.value] || c.value])
              )
            };
          })
      };
      // A choice has at most 255 options, including the explicit unknown.
      if (Object.keys(item.references).length > 254)
        throw new LintError('evidence_limit', 'Changed file exceeds the line citation limit');
      const combined = decisionPlan(scope, [...items, item], context);
      if (items.length && (combined.bytes > maxInputBytes || Object.keys(combined.body.questions).length > 1000)) {
        jobs.push({ context, items });
        items = [];
      }
      items.push(item);
    }
    jobs.push({ context, items });
  }
  const plans = jobs.map((job) => decisionPlan(scope, job.items, job.context));
  if (
    plans.length > policy.limits.maxRequests ||
    plans.some((p) => p.bytes > maxInputBytes) ||
    plans.reduce((s, p) => s + p.cost, 0) > maxUsd ||
    plans.reduce((s, p) => s + p.bytes + 512, 0) > policy.limits.maxInputTokens
  )
    throw new LintError('request_budget', 'Gemini requests exceed authorized review limits');
  const checked = [],
    uncertainty = [],
    jobIds = [];
  const deadline = Date.now() + gemini.timeoutMs;
  for (const job of jobs) {
    await runDecisions({ ...gemini, ...job, maxInputBytes, maxUsd, timeoutMs: deadline - Date.now() });
  }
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
        timeoutMs: deadline - Date.now(),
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
  for (const [index, items] of verified.entries()) {
    jobIds.push(receipts[index].jobId);
    for (const item of items) {
      if (!item.findings?.length) {
        uncertainty.push({ file: item.id, reason: item.reason, inputDigest: item.inputDigest });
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
        else uncertainty.push({ ...entry, reason: 'insufficient_context' });
      }
    }
  }
  const results = checked.filter((item) => item.status === 'violation');
  const exitCode = uncertainty.length ? 2 : results.length ? 1 : 0;
  return {
    mode: 'observe',
    evaluation: liveDecisionTransport(gemini.transport) ? 'provider' : 'fixture',
    publishable: liveDecisionTransport(gemini.transport) && !uncertainty.length,
    provider: 'gemini-decisions',
    prNumber,
    base,
    head,
    diffDigest,
    requests: jobs.length,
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
    exitCode
  };
}
