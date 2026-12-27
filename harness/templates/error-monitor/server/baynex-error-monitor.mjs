// Baynex runtime error SDK for servers: Cloudflare Workers (fetch / scheduled / queue), Node.js and other Fetch runtimes.
// Zero dependencies; copy this file together with ./telemetry/.
// It adds no response latency (ctx.waitUntil), never throws into application code, and masks everything before it is sent.

import { correlationFromHeaders, correlationFromQueueMessage, createCorrelation } from './telemetry/correlation.mjs';
import { createBaynexLogger } from './telemetry/logger.mjs';
import { sanitizeBreadcrumbs, sanitizeFields, sanitizeRoute, sanitizeStackTrace, sanitizeText } from './telemetry/privacy.mjs';
import { ERROR_CLASSES, normalizeAppEnv } from './telemetry/taxonomy.mjs';

const DEFAULT_ENDPOINT_BASE = 'https://api.baynex.jp';
const CATEGORIES = new Set(['crash', 'silent_anomaly', 'api_error', 'permission_error', 'watchdog', 'other']);
const requestCorrelations = new WeakMap();

/** Correlation ids of the request being served; pass them to loggers, queues and calls to your own backend. */
export function getRequestCorrelation(request) {
  let correlation = requestCorrelations.get(request);
  if (!correlation) {
    correlation = correlationFromHeaders(request?.headers);
    if (request && typeof request === 'object') requestCorrelations.set(request, correlation);
  }
  return correlation;
}

function requestRoute(request) {
  try {
    return sanitizeRoute(`${request.method || 'GET'} ${new URL(request.url).pathname}`) || 'HTTP unknown';
  } catch {
    return 'HTTP unknown';
  }
}

export function createBaynexErrorMonitor({
  projectId,
  token,
  endpointBase = DEFAULT_ENDPOINT_BASE,
  source = 'server_worker',
  environment = undefined,
  appEnv = environment ?? 'production',
  appVersion = null,
  releaseSha = null,
  platform = 'server',
  cooldownMs = 30_000,
  timeoutMs = 10_000,
  upstreamFailureThreshold = 3,
  fetch: fetcher = globalThis.fetch,
} = {}) {
  const sentByKey = new Map();
  const consecutiveUpstreamFailures = new Map();
  const base = String(endpointBase || DEFAULT_ENDPOINT_BASE).replace(/\/+$/, '');
  const targetUrl = projectId ? `${base}/api/v2/projects/${encodeURIComponent(projectId)}/runtime-errors` : null;

  async function sendPayload(payload) {
    if (!targetUrl || !token || typeof fetcher !== 'function') return { skipped: true };
    const key = `${payload.source}|${payload.category}|${payload.errorCode}|${payload.location || ''}`;
    const now = Date.now();
    const previous = sentByKey.get(key);
    if (cooldownMs > 0 && previous && now - previous.at < cooldownMs) {
      previous.suppressed += 1;
      return { skipped: true, reason: 'cooldown' };
    }
    // Reports held back during the cooldown are not lost: the next one carries their number.
    const repeatCount = (previous?.suppressed || 0) + 1;
    sentByKey.delete(key);
    sentByKey.set(key, { at: now, suppressed: 0 });
    if (sentByKey.size > 256) sentByKey.delete(sentByKey.keys().next().value);
    try {
      const response = await fetcher(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
        body: JSON.stringify(repeatCount > 1 ? { ...payload, repeatCount } : payload),
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
      });
      return { ok: Boolean(response?.ok), status: response?.status ?? 0 };
    } catch {
      // Monitoring must never fail the host application.
      return { ok: false, swallowed: true };
    }
  }

  function buildPayload(input) {
    const code = sanitizeText(String(input.errorCode || 'SERVER_ERROR'), 120) || 'SERVER_ERROR';
    const message = sanitizeText(String(input.message || input.title || code), 1800) || code;
    const ids = createCorrelation(input.correlation);
    const location = input.location ? sanitizeText(String(input.location), 220) : null;
    const route = sanitizeRoute(input.route || input.location || '');
    const stackTrace = sanitizeStackTrace(input.stackTrace);
    return {
      source: input.source || source,
      category: CATEGORIES.has(input.category) ? input.category : 'other',
      severity: input.severity || 'high',
      errorCode: code,
      ...(ERROR_CLASSES.includes(input.errorClass) ? { errorClass: input.errorClass } : {}),
      ...(input.handled ? { handled: true } : {}),
      title: sanitizeText(String(input.title || message.split(/\r?\n/)[0]), 160) || code,
      message,
      environment: normalizeAppEnv(appEnv),
      platform,
      selfRecovered: Boolean(input.selfRecovered),
      occurredAt: new Date().toISOString(),
      ...ids,
      ...(appVersion ? { appVersion } : {}),
      ...(releaseSha ? { releaseSha } : {}),
      ...(location ? { location } : {}),
      ...(route ? { route } : {}),
      ...(stackTrace ? { stackTrace } : {}),
      breadcrumbs: sanitizeBreadcrumbs(input.breadcrumbs),
      context: sanitizeFields(input.context).fields,
    };
  }

  async function reportError(error, opts = {}) {
    try {
      const err = error instanceof Error ? error : new Error(String(error ?? 'Unknown error'));
      return await sendPayload(buildPayload({
        category: 'api_error',
        ...opts,
        errorCode: opts.errorCode || err.name || 'UNHANDLED_EXCEPTION',
        title: opts.title || `${opts.location ? `${opts.location}: ` : ''}${err.message || err.name}`,
        message: opts.message || err.message || err.name,
        stackTrace: opts.stackTrace || err.stack,
      }));
    } catch {
      return { ok: false, swallowed: true };
    }
  }

  async function reportAnomaly(opts = {}) {
    try {
      return await sendPayload(buildPayload({
        category: 'silent_anomaly',
        errorCode: 'SILENT_ANOMALY',
        ...opts,
        title: opts.title || opts.errorCode || 'サイレント異常を検知',
        message: opts.message || opts.title || 'Silent anomaly detected',
      }));
    } catch {
      return { ok: false, swallowed: true };
    }
  }

  const reportCronFailure = (jobName, error, context = {}, correlation = undefined) => reportError(error, {
    source: 'batch', category: 'watchdog', errorClass: 'background_job', errorCode: 'CRON_JOB_FAILED',
    title: `Cronジョブ失敗: ${jobName}`, location: `cron:${jobName}`, context: { jobName, ...context }, correlation,
  });

  const reportQueueFailure = (queueName, error, context = {}, correlation = undefined) => reportError(error, {
    source: 'batch', category: 'watchdog', errorClass: 'background_job', errorCode: 'QUEUE_CONSUMER_FAILED',
    title: `Queue処理失敗: ${queueName}`, location: `queue:${queueName}`, context: { queue: queueName, ...context }, correlation,
  });

  function recordUpstreamSuccess(upstreamName) {
    consecutiveUpstreamFailures.delete(upstreamName);
  }

  async function recordUpstreamFailure(upstreamName, error, context = {}, correlation = undefined) {
    const count = (consecutiveUpstreamFailures.get(upstreamName) || 0) + 1;
    consecutiveUpstreamFailures.set(upstreamName, count);
    if (count < upstreamFailureThreshold) return { skipped: true, reason: 'below_consecutive_threshold', consecutiveFailures: count };
    return reportError(error, {
      errorClass: 'external_api', errorCode: 'UPSTREAM_CONSECUTIVE_FAILURE', title: `外部API連続失敗 (${upstreamName})`,
      location: `upstream:${upstreamName}`, context: { upstreamName, consecutiveFailures: count, ...context }, correlation,
    });
  }

  return {
    reportError, reportAnomaly, reportCronFailure, reportQueueFailure, recordUpstreamSuccess, recordUpstreamFailure,
    logger: createBaynexLogger({ service: projectId, appEnv, appVersion, releaseSha, platform }),
  };
}

function echoRequestId(response, requestId) {
  if (!response?.headers || response.status === 101 || response.webSocket || response.headers.has('x-request-id')) return response;
  try {
    response.headers.set('x-request-id', requestId);
    return response;
  } catch {
    // Responses from fetch() have immutable headers.
    const copy = new Response(response.body, response);
    copy.headers.set('x-request-id', requestId);
    return copy;
  }
}

/**
 * Wraps a Worker (or a fetch handler). Reports unhandled exceptions, HTTP 5xx, cron failures and queue failures,
 * and returns x-request-id so a client can quote the failing request.
 */
export function withBaynexErrorMonitor(workerOrFetch, configOrFactory) {
  let cached = null;
  // One monitor per isolate: cooldowns and consecutive-failure counts would be useless if every request started afresh.
  const resolveMonitor = (env) => {
    const config = typeof configOrFactory === 'function' ? configOrFactory(env) : configOrFactory;
    if (!config?.projectId || !config.token) return null;
    const key = JSON.stringify([config.projectId, config.token, config.endpointBase, config.appEnv ?? config.environment, config.releaseSha]);
    if (cached?.key !== key) cached = { key, monitor: createBaynexErrorMonitor(config) };
    return cached.monitor;
  };
  const background = (ctx, task) => { if (ctx?.waitUntil) ctx.waitUntil(task); };

  const wrapFetch = (fetchFn) => async function monitoredFetch(request, env, ctx) {
    const route = requestRoute(request);
    const correlation = getRequestCorrelation(request);
    try {
      const response = await fetchFn(request, env, ctx);
      if (response?.status >= 500) {
        const code = `HTTP_${response.status}`;
        const monitor = resolveMonitor(env);
        monitor?.logger.forCorrelation(correlation, { route }).error('http.request.failed', { status: response.status, method: request.method });
        if (monitor) background(ctx, monitor.reportAnomaly({
          category: 'api_error', errorCode: code, title: `HTTP ${response.status} on ${route}`, message: `HTTP ${response.status} on ${route}`,
          location: route, route, context: { status: response.status, method: request.method }, correlation,
        }));
      }
      return echoRequestId(response, correlation.requestId);
    } catch (error) {
      const monitor = resolveMonitor(env);
      monitor?.logger.forCorrelation(correlation, { route }).error('http.request.crashed', { method: request.method, error });
      if (monitor) background(ctx, monitor.reportError(error, {
        category: 'crash', severity: 'critical', errorCode: error?.name || 'UNHANDLED_WORKER_EXCEPTION',
        title: `Worker未処理例外 ${route}`, location: route, route, context: { method: request.method }, correlation,
      }));
      throw error;
    }
  };

  if (typeof workerOrFetch === 'function') return wrapFetch(workerOrFetch);

  return {
    ...workerOrFetch,
    ...(typeof workerOrFetch.fetch === 'function' ? { fetch: wrapFetch(workerOrFetch.fetch.bind(workerOrFetch)) } : {}),
    ...(typeof workerOrFetch.scheduled === 'function' ? {
      scheduled: async (event, env, ctx) => {
        try {
          return await workerOrFetch.scheduled(event, env, ctx);
        } catch (error) {
          const monitor = resolveMonitor(env);
          const correlation = createCorrelation();
          monitor?.logger.forCorrelation(correlation, { route: 'CRON scheduled' }).error('cron.job.failed', { cron: event?.cron, error });
          if (monitor) background(ctx, monitor.reportCronFailure(event?.cron || 'scheduled', error, {}, correlation));
          throw error;
        }
      },
    } : {}),
    ...(typeof workerOrFetch.queue === 'function' ? {
      queue: async (batch, env, ctx) => {
        try {
          return await workerOrFetch.queue(batch, env, ctx);
        } catch (error) {
          const monitor = resolveMonitor(env);
          const messages = batch?.messages || [];
          const correlation = correlationFromQueueMessage(messages[0]);
          const detail = { batchSize: messages.length, attempts: Math.max(0, ...messages.map((message) => Number(message?.attempts) || 0)) };
          monitor?.logger.forCorrelation(correlation, { route: `QUEUE ${batch?.queue || 'unknown'}` }).error('queue.batch.failed', { ...detail, error });
          if (monitor) background(ctx, monitor.reportQueueFailure(batch?.queue || 'unknown', error, detail, correlation));
          throw error;
        }
      },
    } : {}),
  };
}

/** Express / Connect error middleware. */
export function createNodeErrorMonitorMiddleware(config) {
  const monitor = createBaynexErrorMonitor({ source: 'server_api', platform: 'node', ...config });
  return function baynexErrorMiddleware(err, req, res, next) {
    const status = Number(err?.status || err?.statusCode || 500);
    if (status >= 500) {
      const route = sanitizeRoute(`${req?.method || 'GET'} ${req?.route?.path || req?.path || '/unknown'}`) || 'HTTP unknown';
      const correlation = correlationFromHeaders(req?.headers);
      monitor.logger.forCorrelation(correlation, { route }).error('http.request.failed', { status, error: err });
      void monitor.reportError(err, {
        category: 'api_error', errorCode: err?.code || err?.name || `HTTP_${status}`, title: `サーバーエラー (${status}) ${route}`,
        location: route, route, context: { status }, correlation,
      });
    }
    if (typeof next === 'function') next(err);
  };
}

/** Reports an uncaught exception, then exits as Node.js would have. Unhandled rejections arrive here too. */
export function installNodeCrashHandler(config, { process: proc = globalThis.process, graceMs = 2_000 } = {}) {
  const monitor = createBaynexErrorMonitor({ source: 'server_api', platform: 'node', ...config });
  proc.once('uncaughtException', async (error) => {
    monitor.logger.fatal('process.crashed', { error });
    await Promise.race([
      monitor.reportError(error, { category: 'crash', severity: 'critical', location: 'process:uncaughtException' }),
      new Promise((resolve) => { setTimeout(resolve, graceMs); }),
    ]);
    proc.exit(1);
  });
  return monitor;
}
