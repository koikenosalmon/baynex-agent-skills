// Correlation ids shared by Native, Server, Queue and Cron.
//   traceId   - one user action end to end (W3C traceparent, 32 hex)
//   requestId - one HTTP request or one queue/cron execution (UUID or 16-32 hex)
//   sessionId - one app launch (random UUID; never an account, device or login id)
// An id in any other format is replaced, so an email or a user id can never travel as a correlation id.

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_ID_RE = /^[0-9a-f]{16,32}$/;
const ZERO_RE = /^0+$/;

function randomHex(bytes) {
  const out = new Uint8Array(bytes);
  crypto.getRandomValues(out);
  return [...out].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const newTraceId = () => randomHex(16);
export const newSpanId = () => randomHex(8);

export function normalizeTraceId(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase().replace(/-/g, '') : '';
  return /^[0-9a-f]{32}$/.test(text) && !ZERO_RE.test(text) ? text : null;
}

export function normalizeCorrelationId(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase().replace(/-[a-z]{3}$/, '') : '';
  return UUID_RE.test(text) || HEX_ID_RE.test(text) ? text : null;
}

export function parseTraceparent(value) {
  const match = TRACEPARENT_RE.exec(typeof value === 'string' ? value.trim().toLowerCase() : '');
  return match && !ZERO_RE.test(match[1]) && !ZERO_RE.test(match[2]) ? { traceId: match[1], parentSpanId: match[2] } : null;
}

export function createCorrelation({ traceId, requestId, sessionId } = {}) {
  return {
    traceId: normalizeTraceId(traceId) || newTraceId(),
    requestId: normalizeCorrelationId(requestId) || crypto.randomUUID(),
    sessionId: normalizeCorrelationId(sessionId),
  };
}

export function correlationFromHeaders(headers) {
  const get = (name) => headers?.get?.(name) ?? headers?.[name] ?? null;
  return createCorrelation({
    traceId: parseTraceparent(get('traceparent'))?.traceId,
    requestId: normalizeCorrelationId(get('x-request-id')) || get('cf-ray'),
    sessionId: get('x-session-id'),
  });
}

/** Headers for a call to your own backend. Do not send them to third parties. */
export function correlationHeaders(correlation) {
  const { traceId, requestId, sessionId } = createCorrelation(correlation);
  return {
    traceparent: `00-${traceId}-${newSpanId()}-01`,
    'x-request-id': requestId,
    ...(sessionId ? { 'x-session-id': sessionId } : {}),
  };
}

/** Adds the ids to a queue message body; the consumer reads them with correlationFromQueueMessage. */
export function withQueueCorrelation(body, correlation) {
  const { traceId, requestId, sessionId } = createCorrelation(correlation);
  return { ...body, _correlation: { traceId, parentRequestId: requestId, ...(sessionId ? { sessionId } : {}) } };
}

/** Same trace as the producer, new requestId for this execution. */
export function correlationFromQueueMessage(message) {
  const source = message?.body?._correlation ?? message?._correlation ?? {};
  return createCorrelation({ traceId: source.traceId, sessionId: source.sessionId });
}
