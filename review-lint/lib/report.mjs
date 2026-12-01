export function textReport(report) {
  const m = report.metrics;
  const lines = [
    `review-lint ${report.simulation ? '[SIMULATION] ' : ''}${report.mode}: ${report.scanComplete ? 'complete' : 'not evaluated completely'}`,
    `files=${report.counts.files} units=${report.counts.units} changed=${report.counts.changedUnits} candidates=${report.counts.candidates}`,
    `findings=${report.findings.length} deltaFindings=${report.deltaFindings.length} retainedFindings=${report.retainedFindings?.length ?? 0} unknown=${report.unknown.length} coverageIssues=${report.coverage.issues.length}`,
    `deltaClean=${report.deltaClean} repositoryClean=${report.repositoryClean} baselineAdvanced=${report.baselineAdvanced}`,
    `plannedRequests=${report.plan.requestCount} sendBytes=${report.plan.sendBytes} inputTokensUpperBound=${report.plan.inputTokensUpperBound} costReservationUsd=${report.plan.costUsdReservation ?? 'unknown'}`,
    `apiRequests=${m.apiRequests} localCacheHits=${m.localCacheHits} baselineHits=${m.baselineCandidateHits} providerCachedTokens=${m.providerCachedTokens} providerCacheWriteTokens=${m.providerCacheWriteTokens}`,
    `inputTokens=${m.inputTokens} outputTokens=${m.outputTokens} totalTokens=${m.totalTokens} unknownUsageRequests=${m.usageUnknownRequests} outstandingUnknownPosts=${report.outstandingUnknownPosts?.length ?? 0}`
  ];
  for (const error of report.errors) lines.push(`ERROR ${error.code}: ${error.message ?? error.requestHash ?? ''}`);
  for (const item of report.findings) lines.push(`${item.file}:${item.startLine}-${item.endLine} ${item.rule} confidence=${item.confidence} ${item.title}\n  ${item.direction}`);
  for (const item of report.retainedFindings ?? []) lines.push(`RETAINED ${item.file}:${item.startLine} ${item.rule} (last complete baseline; current result unresolved)`);
  for (const item of report.coverage.issues.slice(0, 20)) lines.push(`UNVERIFIED ${item.file ?? ''} ${item.reason}`);
  return lines.join('\n');
}
export function sarifReport(report) {
  const results = report.findings.map(f => ({ ruleId: f.rule, level: 'warning', message: { text: `${f.title}。${f.direction} (local template; confidence ${f.confidence})` }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file.split('/').map(encodeURIComponent).join('/') }, region: { startLine: f.startLine, endLine: f.endLine } } }], properties: { source: f.source, locationBasis: f.locationBasis ?? 'local import location', confidence: f.confidence } }));
  return { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'review-lint', version: '0.1.0' } }, results, invocations: [{ executionSuccessful: report.scanComplete, toolExecutionNotifications: [...report.errors.map(e => ({ level: 'error', message: { text: e.code } })), ...report.unknown.map(e => ({ level: 'warning', message: { text: `Unverified: ${e.reason}` } }))] }], properties: { simulation: report.simulation, deltaClean: report.deltaClean, repositoryClean: report.repositoryClean, retainedFindings: report.retainedFindings, counts: report.counts, coverage: report.coverage, metrics: report.metrics } }] };
}
