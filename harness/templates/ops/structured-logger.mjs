// Portable zero-dependency structured JSON logger with automatic secret/PII redaction.
// Runtime-compatible with Node.js 20+, Cloudflare Workers, and Cloud Functions.

const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const SENSITIVE_KEY = /(?:authorization|cookie|set-cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|credential|session[-_]?id|bearer|email|phone|ssn)/i;
const SENSITIVE_VALUE = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

function redactString(value) {
  let text = String(value);
  for (const regex of SENSITIVE_VALUE) {
    regex.lastIndex = 0;
    text = text.replace(regex, '[REDACTED]');
  }
  return text.length > 1000 ? `${text.slice(0, 1000)}...[truncated]` : text;
}

export function sanitizeLogValue(value, depth = 0) {
  if (depth > 4) return '[MAX_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      code: typeof value.code === 'string' ? value.code : undefined,
      message: redactString(value.message || ''),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      if (SENSITIVE_KEY.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeLogValue(entry, depth + 1);
      }
    }
    return out;
  }
  return redactString(String(value));
}

export async function hashActorId(rawActorId, salt = 'ops-log-v1') {
  if (!rawActorId) return undefined;
  const input = new TextEncoder().encode(`${salt}:${String(rawActorId)}`);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function createOpsLogger({
  service,
  env = 'production',
  release = undefined,
  minLevel = 'info',
  sink = (line, level) => (level === 'error' ? console.error(line) : level === 'warn' ? console.warn(line) : console.log(line)),
  now = () => new Date().toISOString(),
} = {}) {
  if (!service || typeof service !== 'string') {
    throw new Error('ops_logger_service_required');
  }
  const threshold = LEVELS[minLevel] ?? LEVELS.info;

  function emit(level, event, fields = {}) {
    if ((LEVELS[level] ?? LEVELS.info) < threshold) return null;
    const safeFields = sanitizeLogValue(fields);
    const record = {
      ts: now(),
      level,
      service,
      env,
      event: String(event || 'log'),
      ...(release ? { release } : {}),
      ...(safeFields && typeof safeFields === 'object' ? safeFields : { detail: safeFields }),
    };
    const line = JSON.stringify(record);
    sink(line, level, record);
    return record;
  }

  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    child(baseFields = {}) {
      const bound = sanitizeLogValue(baseFields);
      return {
        debug: (event, fields) => emit('debug', event, { ...bound, ...fields }),
        info: (event, fields) => emit('info', event, { ...bound, ...fields }),
        warn: (event, fields) => emit('warn', event, { ...bound, ...fields }),
        error: (event, fields) => emit('error', event, { ...bound, ...fields }),
      };
    },
  };
}
