// Portable zero-dependency Baynex Runtime Error & Silent Anomaly Monitor SDK for servers.
// Works on Cloudflare Workers (ctx.waitUntil non-blocking), Node.js (Express/Fastify/Next), and generic Fetch runtimes.
// Guarantees zero added response latency (async waitUntil) and never throws back into application code.

const DEFAULT_ENDPOINT_BASE = 'https://api.baynex.jp';
const SENSITIVE_KEY_RE = /(?:passw(?:or)?d|secret|token|api[_-]?key|auth(?:orization)?|cookie|private[_-]?key|credential|audio|pcm|screenshot|image|transcript|email|phone|tel|address)/i;
const BEARER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const TOKEN_RE = /\b(?:bxem|bxfb|bm|rt|ghp|gho|sk)_[A-Za-z0-9_-]{12,}/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function sanitizeText(value, maxChars = 1800) {
  if (typeof value !== 'string') return '';
  let out = value
    .replace(/\u0000/g, '')
    .replace(BEARER_RE, '[REDACTED_AUTH]')
    .replace(TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .trim();
  if (out.length > maxChars) out = `${out.slice(0, Math.max(1, maxChars - 1))}…`;
  return out;
}

function sanitizeContext(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return sanitizeText(value, 400);
  if (depth >= 3) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 16).map((item) => sanitizeContext(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value).slice(0, 24)) {
      out[key] = SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : sanitizeContext(val, depth + 1);
    }
    return out;
  }
  return null;
}

function safeRoutePattern(request) {
  try {
    const url = new URL(request.url);
    const normalizedPath = url.pathname
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ':uuid')
      .replace(/\/\d+(?=\/|$)/g, '/:id');
    return `${request.method || 'GET'} ${normalizedPath}`;
  } catch {
    return 'HTTP unknown';
  }
}

export function createBaynexErrorMonitor({
  projectId,
  token,
  endpointBase = DEFAULT_ENDPOINT_BASE,
  source = 'server_worker',
  environment = 'production',
  appVersion = null,
  releaseSha = null,
  cooldownMs = 30_000,
  timeoutMs = 5_000,
  upstreamFailureThreshold = 3,
  fetch: fetcher = globalThis.fetch,
} = {}) {
  const lastSent = new Map();
  const consecutiveUpstreamFailures = new Map();
  const base = String(endpointBase || DEFAULT_ENDPOINT_BASE).replace(/\/+$/, '');
  const targetUrl = projectId
    ? `${base}/api/v2/projects/${encodeURIComponent(projectId)}/runtime-errors`
    : null;

  async function sendPayload(payload) {
    if (!targetUrl || !token || typeof fetcher !== 'function') return { skipped: true };
    const key = `${payload.source}|${payload.category}|${payload.errorCode}|${payload.location || ''}`;
    const now = Date.now();
    const prev = lastSent.get(key) || 0;
    if (cooldownMs > 0 && now - prev < cooldownMs) {
      return { skipped: true, reason: 'cooldown' };
    }
    lastSent.set(key, now);
    if (lastSent.size > 256) {
      lastSent.delete(lastSent.keys().next().value);
    }

    try {
      const response = await fetcher(targetUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      return { ok: Boolean(response?.ok), status: response?.status ?? 0 };
    } catch {
      // Never throw back into the host application.
      return { ok: false, swallowed: true };
    }
  }

  function buildPayload({
    category = 'api_error',
    severity = 'high',
    errorCode = 'SERVER_ERROR',
    title,
    message,
    selfRecovered = false,
    location = null,
    stackTrace = null,
    breadcrumbs = [],
    context = {},
    sourceOverride = null,
  }) {
    const cleanMessage = sanitizeText(message || title || errorCode, 1800) || errorCode;
    return {
      source: sourceOverride || source,
      category,
      severity,
      errorCode: sanitizeText(errorCode, 120) || 'SERVER_ERROR',
      title: sanitizeText(title || cleanMessage.split(/\r?\n/)[0], 160) || errorCode,
      message: cleanMessage,
      environment,
      selfRecovered: Boolean(selfRecovered),
      occurredAt: new Date().toISOString(),
      ...(appVersion ? { appVersion } : {}),
      ...(releaseSha ? { releaseSha } : {}),
      ...(location ? { location: sanitizeText(location, 220) } : {}),
      ...(stackTrace ? { stackTrace: sanitizeText(stackTrace, 6000) } : {}),
      breadcrumbs: Array.isArray(breadcrumbs) ? breadcrumbs.slice(-30) : [],
      context: sanitizeContext(context) || {},
    };
  }

  async function reportError(error, opts = {}) {
    try {
      const errObj = error instanceof Error ? error : new Error(String(error ?? 'Unknown error'));
      const payload = buildPayload({
        category: opts.category || 'api_error',
        severity: opts.severity || 'high',
        errorCode: opts.errorCode || errObj.name || 'UNHANDLED_EXCEPTION',
        title: opts.title || `${opts.location ? `${opts.location}: ` : ''}${errObj.message || errObj.name}`,
        message: opts.message || errObj.message || String(error),
        selfRecovered: opts.selfRecovered || false,
        location: opts.location || null,
        stackTrace: opts.stackTrace || errObj.stack || null,
        breadcrumbs: opts.breadcrumbs || [],
        context: opts.context || {},
        sourceOverride: opts.source || null,
      });
      return await sendPayload(payload);
    } catch {
      return { ok: false, swallowed: true };
    }
  }

  async function reportAnomaly(opts = {}) {
    try {
      const payload = buildPayload({
        category: opts.category || 'silent_anomaly',
        severity: opts.severity || 'high',
        errorCode: opts.errorCode || 'SILENT_ANOMALY',
        title: opts.title || opts.errorCode || 'サイレント異常を検知',
        message: opts.message || opts.title || 'Silent anomaly detected',
        selfRecovered: opts.selfRecovered || false,
        location: opts.location || null,
        stackTrace: opts.stackTrace || null,
        breadcrumbs: opts.breadcrumbs || [],
        context: opts.context || {},
        sourceOverride: opts.source || null,
      });
      return await sendPayload(payload);
    } catch {
      return { ok: false, swallowed: true };
    }
  }

  async function reportCronFailure(jobName, error, context = {}) {
    return reportError(error, {
      source: 'batch',
      category: 'watchdog',
      severity: 'high',
      errorCode: 'CRON_JOB_FAILED',
      title: `Cronジョブ失敗: ${jobName}`,
      location: `cron:${jobName}`,
      context: { jobName, ...context },
    });
  }

  function recordUpstreamSuccess(upstreamName) {
    consecutiveUpstreamFailures.delete(upstreamName);
  }

  async function recordUpstreamFailure(upstreamName, error, context = {}) {
    const count = (consecutiveUpstreamFailures.get(upstreamName) || 0) + 1;
    consecutiveUpstreamFailures.set(upstreamName, count);
    if (count < upstreamFailureThreshold) {
      return { skipped: true, reason: 'below_consecutive_threshold', consecutiveFailures: count };
    }
    return reportError(error, {
      category: 'api_error',
      severity: 'high',
      errorCode: 'UPSTREAM_CONSECUTIVE_FAILURE',
      title: `外部API連続失敗 (${upstreamName})`,
      location: `upstream:${upstreamName}`,
      context: { upstreamName, consecutiveFailures: count, ...context },
    });
  }

  return {
    reportError,
    reportAnomaly,
    reportCronFailure,
    recordUpstreamSuccess,
    recordUpstreamFailure,
  };
}

/**
 * Wrap a Cloudflare Worker (or Fetch handler) so unhandled exceptions and HTTP 5xx responses
 * are reported asynchronously via ctx.waitUntil without adding response latency.
 */
export function withBaynexErrorMonitor(workerOrFetch, configOrFactory) {
  const resolveMonitor = (env) => {
    const cfg = typeof configOrFactory === 'function' ? configOrFactory(env) : configOrFactory;
    if (!cfg || !cfg.projectId || !cfg.token) return null;
    return createBaynexErrorMonitor(cfg);
  };

  const wrapFetch = (fetchFn) => async function monitoredFetch(request, env, ctx) {
    const location = safeRoutePattern(request);
    try {
      const response = await fetchFn(request, env, ctx);
      if (response && response.status >= 500) {
        const monitor = resolveMonitor(env);
        if (monitor) {
          const task = monitor.reportError(new Error(`HTTP ${response.status} on ${location}`), {
            category: 'api_error',
            severity: 'high',
            errorCode: `HTTP_${response.status}`,
            title: `サーバー5xx (${response.status}) ${location}`,
            location,
            context: { status: response.status, method: request.method },
          });
          if (ctx?.waitUntil) ctx.waitUntil(task);
          else void task;
        }
      }
      return response;
    } catch (error) {
      const monitor = resolveMonitor(env);
      if (monitor) {
        const task = monitor.reportError(error, {
          category: 'crash',
          severity: 'critical',
          errorCode: error?.name || 'UNHANDLED_WORKER_EXCEPTION',
          title: `Worker未処理例外 ${location}`,
          location,
          context: { method: request.method },
        });
        if (ctx?.waitUntil) ctx.waitUntil(task);
        else void task;
      }
      throw error;
    }
  };

  if (typeof workerOrFetch === 'function') {
    return wrapFetch(workerOrFetch);
  }

  return {
    ...workerOrFetch,
    ...(typeof workerOrFetch.fetch === 'function' ? { fetch: wrapFetch(workerOrFetch.fetch.bind(workerOrFetch)) } : {}),
    ...(typeof workerOrFetch.scheduled === 'function'
      ? {
        scheduled: async (event, env, ctx) => {
          try {
            return await workerOrFetch.scheduled(event, env, ctx);
          } catch (error) {
            const monitor = resolveMonitor(env);
            if (monitor) {
              const task = monitor.reportCronFailure(event?.cron || 'scheduled', error);
              if (ctx?.waitUntil) ctx.waitUntil(task);
              else void task;
            }
            throw error;
          }
        },
      }
      : {}),
  };
}

/**
 * Express / Connect compatible Node.js error middleware.
 */
export function createNodeErrorMonitorMiddleware(config) {
  const monitor = createBaynexErrorMonitor({ source: 'server_api', ...config });
  return function baynexErrorMiddleware(err, req, res, next) {
    const status = Number(err?.status || err?.statusCode || 500);
    if (status >= 500) {
      const location = `${req?.method || 'HTTP'} ${req?.route?.path || req?.path || 'unknown'}`;
      void monitor.reportError(err, {
        category: 'api_error',
        severity: status >= 500 ? 'high' : 'medium',
        errorCode: err?.code || err?.name || `HTTP_${status}`,
        title: `サーバーエラー (${status}) ${location}`,
        location,
        context: { status },
      });
    }
    if (typeof next === 'function') next(err);
  };
}
