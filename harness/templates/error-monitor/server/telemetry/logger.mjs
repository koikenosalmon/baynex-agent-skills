// Structured logger: one JSON line per event, correlation ids on every line, no prose and no exception messages.
//
// Levels: debug = local diagnosis; info = a business step finished; warn = recovered or degraded;
//         error = a request or job failed; fatal = the process cannot continue.
// error/fatal/warn are always kept. info/debug are sampled per trace, so a sampled trace is complete.

import { isCodeLike, sanitizeFields, sanitizeLabel, sanitizeRoute, sanitizeStackTrace } from './privacy.mjs';
import { createCorrelation } from './correlation.mjs';
import { normalizeAppEnv } from './taxonomy.mjs';

export const LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error', 'fatal']);
export const DEFAULT_SAMPLE_RATES = Object.freeze({
  production: Object.freeze({ debug: 0, info: 0.1 }),
  staging: Object.freeze({ debug: 0.1, info: 1 }),
  development: Object.freeze({ debug: 1, info: 1 }),
  unknown: Object.freeze({ debug: 0, info: 0.1 }),
});
export const MAX_LINE_BYTES = 4096;
export const MAX_LINES_PER_SCOPE = 60;

const EVENT_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){0,5}$/;

/** Deterministic: every service that sees the same trace makes the same choice. */
export function isTraceSampled(traceId, rate) {
  if (rate >= 1) return true;
  if (!(rate > 0)) return false;
  return Number.parseInt(String(traceId).slice(-8), 16) / 0x1_0000_0000 < rate;
}

export function describeError(error) {
  if (!error || typeof error !== 'object') return { errorName: 'NonErrorThrown' };
  const code = error.code ?? error.status;
  const frames = sanitizeStackTrace(error.stack, { maxFrames: 8, maxChars: 1600 });
  return {
    errorName: isCodeLike(error.name, 80) ? error.name : 'Error',
    ...(typeof code === 'number' || isCodeLike(code, 80) ? { errorCode: String(code) } : {}),
    ...(frames ? { stack: frames.split('\n') } : {}),
  };
}

export function createBaynexLogger({
  service,
  appEnv = 'unknown',
  releaseSha = null,
  appVersion = null,
  platform = 'server',
  sampleRates = {},
  sink = null,
  now = () => new Date(),
} = {}) {
  const environment = normalizeAppEnv(appEnv);
  const rates = { ...DEFAULT_SAMPLE_RATES[environment], ...sampleRates };
  const base = {
    service: sanitizeLabel(service, 60) || 'unknown',
    appEnv: environment,
    ...(/^[0-9a-f]{7,40}$/i.test(releaseSha || '') ? { releaseSha: releaseSha.toLowerCase() } : {}),
    ...(sanitizeLabel(appVersion, 40) ? { appVersion: sanitizeLabel(appVersion, 40) } : {}),
    platform: sanitizeLabel(platform, 40) || 'server',
  };
  const write = typeof sink === 'function' ? sink : (level, line) => {
    const method = level === 'error' || level === 'fatal' ? 'error' : level === 'warn' ? 'warn' : 'log';
    globalThis.console[method](line);
  };

  function scope(correlation, route) {
    const ids = createCorrelation(correlation);
    let lines = 0;
    let droppedLines = 0;

    function emit(level, event, { error = null, ...input } = {}) {
      try {
        const severe = level !== 'debug' && level !== 'info';
        if (!severe && !isTraceSampled(ids.traceId, rates[level])) return false;
        // Failures still get through after the line budget is spent.
        if (lines >= MAX_LINES_PER_SCOPE && (!severe || lines >= MAX_LINES_PER_SCOPE * 2)) {
          droppedLines += 1;
          return false;
        }
        const { fields, dropped } = sanitizeFields(input);
        const record = {
          ts: now().toISOString(), level, event: EVENT_RE.test(event) ? event : 'invalid_event_name', ...base, ...ids,
          ...(route ? { route } : {}),
          ...(Object.keys(fields).length ? { fields } : {}),
          ...(error ? { error: describeError(error) } : {}),
          ...(dropped ? { droppedFields: dropped } : {}),
          ...(droppedLines ? { droppedLines } : {}),
        };
        let line = JSON.stringify(record);
        if (new TextEncoder().encode(line).byteLength > MAX_LINE_BYTES) {
          const { fields: _fields, ...rest } = record;
          line = JSON.stringify({ ...rest, ...(record.error ? { error: { ...record.error, stack: record.error.stack?.slice(0, 3) } } : {}), truncated: true });
        }
        lines += 1;
        write(level, line);
        return true;
      } catch {
        // Logging must never break the caller; a failed line is dropped.
        return false;
      }
    }

    return {
      correlation: ids,
      ...Object.fromEntries(LOG_LEVELS.map((level) => [level, (event, input) => emit(level, event, input)])),
      child: (next = {}) => scope({ ...ids, ...next.correlation }, next.route ? sanitizeRoute(next.route) : route),
    };
  }

  return {
    forCorrelation: (correlation, { route = null } = {}) => scope(correlation, route ? sanitizeRoute(route) : null),
    ...scope({}, null),
  };
}
