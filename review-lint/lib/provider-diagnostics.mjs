// Provider text is untrusted. Persist only this finite vocabulary and shaped IDs.
export const DIAGNOSTIC_SCHEMA_VERSION = 1;
export const MAX_DIAGNOSTIC_BYTES = 8192;
const codes = new Set(['invalid_api_key', 'insufficient_quota', 'rate_limit_exceeded', 'model_not_found',
  'permission_denied', 'access_denied', 'unsupported_country_region_territory', 'invalid_request', 'server_error']);
const types = new Set(['invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error',
  'rate_limit_error', 'insufficient_quota', 'server_error', 'api_error']);
const unknown = 'unknown';
const requestIdPattern = /^(?:req_[a-f0-9]{8,64}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;

export function safeProviderDiagnostics(value, secret = '') {
  const safe = (candidate, valid) => typeof candidate === 'string' && valid(candidate)
    && !(secret && candidate.includes(secret)) ? candidate : unknown;
  return {
    schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    httpStatus: Number.isInteger(value?.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599 ? value.httpStatus : unknown,
    errorCode: safe(value?.errorCode, x => codes.has(x)),
    errorType: safe(value?.errorType, x => types.has(x)),
    requestId: safe(value?.requestId, x => requestIdPattern.test(x))
  };
}

async function boundedJson(response, signal) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let abort;
  const deadline = new Promise((_, reject) => {
    abort = () => reject(new Error('diagnostic_read_timeout'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    const chunks = []; let bytes = 0;
    while (true) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_DIAGNOSTIC_BYTES) return null;
      chunks.push(value);
    }
    const all = new Uint8Array(bytes); let offset = 0;
    for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(all));
  } catch { return null; }
  finally {
    signal?.removeEventListener('abort', abort);
    // Do not wait for an untrusted stream's cancellation to finish.
    void reader.cancel().catch(() => {});
  }
}

export async function collectProviderDiagnostics(response, { signal, secret = '' } = {}) {
  const body = await boundedJson(response, signal);
  return safeProviderDiagnostics({ httpStatus: response.status, errorCode: body?.error?.code,
    errorType: body?.error?.type, requestId: response.headers?.get('x-request-id') }, secret);
}
