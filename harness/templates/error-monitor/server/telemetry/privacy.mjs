// Baynex telemetry privacy core. Zero dependencies; runs on Workers, Node.js and browsers.
// Shared by the server SDK, the structured logger, Baynex ingest and ticket/notification rendering.
//
// Two rules hold everywhere:
//   1. Free text is masked by pattern.
//   2. Structured fields are kept only when their key is on the allowlist and their value looks like code, never prose.

export const PRIVACY_POLICY_VERSION = '2.0.0';
export const MAX_SCAN_CHARS = 16_000;

const FULLWIDTH_RE = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\uFF20\uFF0E\uFF0D\uFF3F\uFF0B]/g;
const INVISIBLE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g;

const VALUE = `"(?:[^"\\\\]|\\\\.){0,2000}"|'(?:[^'\\\\]|\\\\.){0,2000}'|[^\\s,;&)}\\]]{1,2000}`;
// Any key that ends in one of these words names a secret or a person, whatever its prefix (userEmail, x_api_key).
const STRONG_KEYS = 'password|passwd|passphrase|passcode|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|session[_-]?id|session|cookie|email|e-mail|phone(?:[_-]?number)?|address|postal[_-]?code|birth(?:day|date)|(?:first|last|full|family|given|user|display|nick|real|student|coach|parent|customer|member)[_-]?name|card[_-]?number|transcript';
// These words are common inside other identifiers, so they count only as a whole key.
const EXACT_KEYS = 'pwd|otp|pin|cvc|cvv|card|mail|tel|mobile|addr|zip|dob|name|kana|comment|memo|note|bio|prompt|query|body|input|content|text|value';
const JA_LABELS = '氏名|お?名前|姓名|フリガナ|ふりがな|ユーザー名|生徒名?|受講者名?|講師名|コーチ名|保護者名?|住所|電話番号|電話|携帯番号|携帯|メールアドレス|メール|生年月日|誕生日|パスワード|暗証番号|認証コード|カード番号|口座番号|本文|コメント|メモ|自由記述|入力内容|入力値|相談内容|質問内容';

function luhnValid(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return sum % 10 === 0;
}

function maskUrl(match, scheme, rest) {
  const trailing = /[.,;:)]+$/.exec(rest)?.[0] || '';
  const body = trailing ? rest.slice(0, -trailing.length) : rest;
  const cut = body.search(/[?#]/);
  const beforeQuery = cut < 0 ? body : body.slice(0, cut);
  const slash = beforeQuery.indexOf('/');
  const authority = slash < 0 ? beforeQuery : beforeQuery.slice(0, slash);
  const path = slash < 0 ? '' : beforeQuery.slice(slash);
  const host = authority.slice(authority.lastIndexOf('@') + 1);
  return `${scheme}${host}${sanitizePath(path)}${cut < 0 ? '' : '?[REDACTED_QUERY]'}${trailing}`;
}

// Order matters: whole credentials first, then links, labelled values, people, and finally bare numbers and blobs.
const TEXT_RULES = [
  ['secret', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{0,8000}?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, '[REDACTED_KEY]'],
  ['binary', /data:[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,60}(?:;[a-z0-9=._-]{1,60}){0,4};base64,[A-Za-z0-9+/=_-]*/gi, '[REDACTED_BINARY]'],
  ['auth', /\b((?:proxy-)?authorization|(?:set-)?cookie|x-api-key|x-goog-api-key|x-amz-security-token)\b["']?\s*[:=]\s*[^\r\n]*/gi, '$1: [REDACTED_AUTH]'],
  ['auth', /\b(?:Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED_AUTH]'],
  ['secret', /\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,}){1,4}/g, '[REDACTED_JWT]'],
  ['secret', /\b(?:bxem|bxfb|bm|rt|gh[pousr]|github_pat|glpat|npm|hf|whsec|(?:sk|pk|rk)_(?:live|test))[_-][A-Za-z0-9_-]{12,}/g, '[REDACTED_TOKEN]'],
  ['secret', /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{16,}|xox[abeoprs]-[0-9A-Za-z-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g, '[REDACTED_TOKEN]'],
  ['payment', /\b(?:cus|pi|pm|ch|card|cs|sub|si|in|seti|src|tok|acct|evt|py|re|txn|ba)_(?:(?:test|live)_)?[A-Za-z0-9]{14,}(?:_secret_[A-Za-z0-9]+)?/g, '[REDACTED_PAYMENT_ID]'],
  ['url', /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s"'<>`）」、。]+)/gi, maskUrl],
  ['contact', /[A-Za-z0-9._%+-]{1,64}(?:@|%40)[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,6}/g, '[REDACTED_EMAIL]'],
  ['url', /([?&][A-Za-z0-9_.[\]-]{1,80}=)(?!\[REDACTED)[^&\s#"']+/g, '$1[REDACTED]'],
  ['labelled', new RegExp(`(?<![A-Za-z0-9])([A-Za-z0-9_.-]{0,40}(?:${STRONG_KEYS}))(["']?\\s*[:=]\\s*)(?!\\[REDACTED)(?:${VALUE})`, 'gi'), '$1$2[REDACTED]'],
  ['labelled', new RegExp(`(?<![A-Za-z0-9_.-])(${EXACT_KEYS})(["']?\\s*[:=]\\s*)(?!\\[REDACTED)(?:${VALUE})`, 'gi'), '$1$2[REDACTED]'],
  ['labelled', new RegExp(`(${JA_LABELS})(\\s*[:=：＝「]\\s*)(?!\\[REDACTED)[^\\s、。,;)）」]{1,2000}`, 'g'), '$1$2[REDACTED]'],
  ['address', /〒\s*\d{3}\s*[-ー−]?\s*\d{4}/g, '[REDACTED_ADDRESS]'],
  ['address', /(?:東京都|北海道|大阪府|京都府|(?:神奈川|和歌山|鹿児島|\p{Script=Han}{2})県)[^\s、。,;"'）)]{1,60}/gu, '[REDACTED_ADDRESS]'],
  ['name', /[\p{Script=Han}\p{Script=Katakana}々ヶー]{1,12}(?:さん|さま|くん|ちゃん|先生|コーチ)/gu, '[REDACTED_NAME]'],
  ['name', /[\p{Script=Han}\p{Script=Katakana}々ヶー]{0,11}(?![仕同模多一異])[\p{Script=Han}\p{Script=Katakana}々ヶー]様(?![子式々相])/gu, '[REDACTED_NAME]'],
  ['name', /\b(?:Mr|Mrs|Ms|Dr)\.?\s+[A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30})?/g, '[REDACTED_NAME]'],
  ['name', /\b(user|student|coach|customer|member|parent|teacher)\s+[A-Z][a-z]{1,30}\s+[A-Z][a-z]{1,30}/g, '$1 [REDACTED_NAME]'],
  ['payment', /(?<!\d)[3-6]\d{3}[ -]?\d{4}[ -]?\d{4}[ -]?\d{1,7}(?!\d)/g, (m) => (luhnValid(m.replace(/\D/g, '')) ? '[REDACTED_CARD]' : m)],
  ['contact', /(?<![\d.])(?:\+\d{1,3}[\s-]?(?:\(0\))?|\(?0)\d{1,4}\)?[\s-]?\d{1,4}[\s-]?\d{3,4}(?!\d)/g, '[REDACTED_PHONE]'],
  ['id', /(?<!\d)\d{4}[ -]\d{4}[ -]\d{4}(?!\d)/g, '[REDACTED_ID]'],
  ['id', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>'],
  ['network', /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, '[REDACTED_IP]'],
  ['network', /(?<![0-9a-f:])(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}(?![0-9a-f:])/gi, '[REDACTED_IP]'],
  ['binary', /[A-Za-z0-9+/]{100,}={0,2}/g, '[REDACTED_BINARY]'],
  ['secret', /\b[0-9a-f]{32,}\b/gi, '[REDACTED_HEX]'],
  ['secret', /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{0,200}\d)(?=[A-Za-z0-9_-]{0,200}[a-z])(?=[A-Za-z0-9_-]{0,200}[A-Z])[A-Za-z0-9_-]{32,}/g, '[REDACTED_TOKEN]'],
  ['path', /(\/(?:Users|home)\/|[A-Z]:\\Users\\)[^/\\\s:"')]+/g, '$1<user>'],
  ['id', /\d{7,}/g, '[NUM]'],
  // Parsers and validators quote the value they refused; a quoted Japanese sentence is what somebody wrote.
  ['quoted', /(["“])(?=[^"“”\n]{0,400}\p{Script=Hiragana})[^"“”\n]{8,400}(["”])/gu, '$1[TEXT]$2'],
];

// Rewrites that only normalize; seeing one does not mean the sender leaked anything.
const NEUTRAL_KINDS = new Set(['id', 'path', 'url', 'network', 'quoted']);

/** Masks free text and reports how many matches of each kind were replaced. */
export function maskSensitiveText(value, maxChars = 2000) {
  if (typeof value !== 'string' || !value) return { text: '', redactions: {} };
  const redactions = {};
  let out = value
    .slice(0, MAX_SCAN_CHARS)
    .replace(INVISIBLE_RE, '')
    .replace(FULLWIDTH_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  for (const [kind, re, replacement] of TEXT_RULES) {
    out = out.replace(re, (...args) => {
      const next = typeof replacement === 'function'
        ? replacement(...args)
        : replacement.replace(/\$(\d)/g, (_, n) => args[Number(n)] ?? '');
      if (next !== args[0]) redactions[kind] = (redactions[kind] || 0) + 1;
      return next;
    });
  }
  out = out.trim();
  const chars = [...out];
  if (chars.length > maxChars) out = `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
  return { text: out, redactions };
}

export function sanitizeText(value, maxChars = 2000) {
  return maskSensitiveText(value, maxChars).text;
}

/** Number of matches that show personal data or a secret reached this layer unmasked. */
export function countLeaks(redactions) {
  return Object.entries(redactions || {}).reduce((sum, [kind, count]) => (NEUTRAL_KINDS.has(kind) ? sum : sum + count), 0);
}

// A source file with its line and column, as a stack frame names it.
const SOURCE_FILE_RE = /^[A-Za-z0-9_$.-]{1,100}\.(?:[cm]?[jt]sx?|dart|swift|kt|java|html|css|json)(?::\d{1,7}){0,2}$/;

/** Collapses ids and user-supplied path segments so a path names a route, not a person. */
export function sanitizePath(path) {
  return String(path || '').split('/').map((segment) => {
    if (!segment || /^[:{<$]/.test(segment)) return segment;
    if (/[^\x21-\x7E]|%/.test(segment) || segment.includes('@')) return ':text';
    if (/^\d+$/.test(segment)) return ':id';
    if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(segment) || /^[0-9a-f]{16,}$/i.test(segment)) return ':id';
    if (segment.length >= 16 && /\d/.test(segment) && !SOURCE_FILE_RE.test(segment)) return ':id';
    return segment;
  }).join('/');
}

export function sanitizeRoute(value, maxChars = 200) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const match = /^(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|QUEUE|CRON|RPC)\s+)?(\S+)$/i.exec(value.trim());
  if (!match) return null;
  const path = sanitizePath(match[2].replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '').split(/[?#]/)[0]);
  if (!path || /[^\x21-\x7E]/.test(path)) return null;
  return `${match[1] ? `${match[1].toUpperCase()} ` : ''}${path}`.slice(0, maxChars);
}

const CODE_LIKE_RE = /^[A-Za-z0-9_<:/$#{[][A-Za-z0-9_.:/<>{}$#+,[\]*=-]*$/;

/** True for identifiers, codes and versions; false for anything a person could have typed as a sentence. */
export function isCodeLike(value, maxChars = 160) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars && CODE_LIKE_RE.test(value)
    && countLeaks(maskSensitiveText(value, maxChars).redactions) === 0;
}

export const ALLOWED_FIELD_KEYS = Object.freeze([
  'action', 'appId', 'attempt', 'attempts', 'batchSize', 'bufferCount', 'buildRequestId', 'bundleId', 'bytes', 'cause', 'channel',
  'code', 'component', 'connected', 'consecutiveFailures', 'count', 'cron', 'dispatchTaskId', 'durationMs', 'elapsedMs', 'errorCode',
  'errorName', 'failed', 'feature', 'frames', 'from', 'grpcCode', 'hostId', 'httpStatus', 'job', 'jobName', 'key', 'kind', 'lastError',
  'library', 'limit', 'maxAttempts', 'method', 'mode', 'model', 'modelRequests', 'modelTokens', 'networkType', 'online', 'operation',
  'phase', 'platform', 'provider', 'queue', 'reason', 'recoveryAttempted', 'repository', 'result', 'retryable', 'route', 'rpc', 'runId', 'sampleRate', 'screen',
  'silent', 'sizeBytes', 'sourceWorkItemId', 'stage', 'stallDurationMs', 'state', 'status', 'statusCode', 'step', 'subsystem', 'taskId', 'threshold',
  'timeoutMs', 'to', 'type', 'upstream', 'upstreamName', 'version', 'targetBranch',
]);
const ALLOWED_FIELD_SET = new Set(ALLOWED_FIELD_KEYS);
const ID_FIELD_RE = /^(?:appId|buildRequestId|dispatchTaskId|hostId|runId|sourceWorkItemId|taskId)$/;

function sanitizeFieldValue(key, value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) < 1e9 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (key === 'route' || key === 'operation') return sanitizeRoute(text) ?? '[TEXT]';
  if (ID_FIELD_RE.test(key) && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(text)) return text;
  return isCodeLike(text) ? text : '[TEXT]';
}

/**
 * Keeps allowlisted keys with code-like values. `metrics` may carry project-defined numbers.
 * Everything else is dropped and only counted, so a new field can never leak by default.
 */
export function sanitizeFields(input, { maxKeys = 32 } = {}) {
  const fields = {};
  let dropped = 0;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { fields, dropped };
  for (const [key, value] of Object.entries(input)) {
    if (value === null || value === undefined) continue;
    if (key === 'metrics' && typeof value === 'object' && !Array.isArray(value)) {
      const metrics = {};
      for (const [name, metric] of Object.entries(value).slice(0, 20)) {
        if (/^[a-z][A-Za-z0-9_]{0,39}$/.test(name) && typeof metric === 'number' && Number.isFinite(metric) && Math.abs(metric) < 1e9) metrics[name] = metric;
        else dropped += 1;
      }
      if (Object.keys(metrics).length) fields.metrics = metrics;
      continue;
    }
    const clean = ALLOWED_FIELD_SET.has(key) && Object.keys(fields).length < maxKeys ? sanitizeFieldValue(key, value) : null;
    if (clean === null) dropped += 1;
    else fields[key] = clean;
  }
  return { fields, dropped };
}

export const BREADCRUMB_TYPES = Object.freeze([
  'navigation', 'ui', 'http', 'rpc', 'lifecycle', 'connectivity', 'state', 'audio', 'video', 'watchdog', 'job', 'queue', 'db', 'event',
]);
const BREADCRUMB_TYPE_SET = new Set(BREADCRUMB_TYPES);

/** A breadcrumb message is an event name or `METHOD /route 503`; prose becomes [TEXT]. */
export function sanitizeBreadcrumbMessage(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  const http = /^([A-Z]{3,7} \S+)(?: (\d{3}))?$/.exec(text);
  const route = http ? sanitizeRoute(http[1]) : null;
  if (route) return `${route}${http[2] ? ` ${http[2]}` : ''}`;
  if (text.startsWith('/')) return sanitizeRoute(text) ?? '[TEXT]';
  return isCodeLike(text, 120) ? text : '[TEXT]';
}

export function sanitizeBreadcrumbs(input, max = 30) {
  if (!Array.isArray(input)) return [];
  return input.slice(-max).filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)).map((entry) => {
    const at = Date.parse(entry.at ?? entry.timestamp ?? '');
    const data = sanitizeFields(entry.data, { maxKeys: 12 }).fields;
    return {
      at: Number.isFinite(at) ? new Date(at).toISOString() : null,
      type: BREADCRUMB_TYPE_SET.has(entry.type) ? entry.type : 'event',
      message: sanitizeBreadcrumbMessage(entry.message ?? entry.event),
      ...(Object.keys(data).length ? { data } : {}),
    };
  });
}

const FRAME_RE = /^(?:at\s+\S.*|#\d+\s+\S.*|<asynchronous suspension>|\d+\s+\S+\s+0x[0-9a-f]+\s+\S.*|(?:package|dart):\S+\s+\d+:\d+\s+\S.*|File "[^"]+", line \d+, in \S+|[\w$.<>/]*@\S+:\d+:\d+)$/i;

/** Keeps call frames only. The first line of a stack repeats the exception message, which can hold user input. */
export function sanitizeStackTrace(value, { maxFrames = 60, maxChars = 6000 } = {}) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const frames = [];
  for (const raw of value.slice(0, MAX_SCAN_CHARS * 2).split(/\r?\n/)) {
    const line = raw.trim();
    const cause = /^Caused by:\s*([\w.$]+)/.exec(line);
    if (cause) frames.push(`Caused by: ${cause[1]}`);
    else if (FRAME_RE.test(line)) frames.push(sanitizeText(line, 400));
    if (frames.length >= maxFrames) break;
  }
  return frames.length ? frames.join('\n').slice(0, maxChars) : null;
}

/** Short device/version labels. A device named after its owner is not ASCII-simple and is dropped. */
export function sanitizeLabel(value, maxChars = 80) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return /^[A-Za-z0-9][A-Za-z0-9 ._,()+/-]*$/.test(text) && text.length <= maxChars && countLeaks(maskSensitiveText(text).redactions) === 0 ? text : null;
}

const STRUCTURAL_TEXT_RE = /^(?:(?:Worker returned )?HTTP \d{3}(?: (?:on|for) [A-Z]{3,7} [\w/:{}.<>-]+)?|[A-Z][A-Z0-9_]{2,119})$/;

/** Text that cannot carry user input: a bare error code or an HTTP status on a route pattern. */
export function isStructuralText(value) {
  return typeof value === 'string' && STRUCTURAL_TEXT_RE.test(value.trim());
}
