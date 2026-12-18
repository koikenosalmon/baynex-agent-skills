import { realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REDACTED_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'token',
  'access_token',
  'accessToken',
  'password',
  'secret',
  'privateKey',
  'private_key',
]);

function sanitizeMetadata(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.slice(0, 240);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeMetadata(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value).slice(0, 24)) {
      if (REDACTED_KEYS.has(key.toLowerCase())) {
        out[key] = '[redacted]';
      } else {
        out[key] = sanitizeMetadata(val, depth + 1);
      }
    }
    return out;
  }
  return String(value).slice(0, 120);
}

export function createTraceRecorder() {
  const requests = [];
  return {
    recordRequest({ method = 'GET', path: reqPath = '/', authContext = null, statusCode = null, responseSummary = null } = {}) {
      requests.push({
        method: String(method).toUpperCase(),
        path: String(reqPath).slice(0, 240),
        authContext: authContext ? sanitizeMetadata(authContext) : null,
        statusCode: Number.isFinite(Number(statusCode)) ? Number(statusCode) : null,
        ...(responseSummary !== null && responseSummary !== undefined
          ? { responseSummary: sanitizeMetadata(responseSummary) }
          : {}),
      });
    },
    wrapFetch(baseFetch = globalThis.fetch, { authContextResolver } = {}) {
      return async (input, init = {}) => {
        const urlStr = typeof input === 'string' ? input : input?.url || String(input);
        let reqPath = urlStr;
        try {
          const parsed = new URL(urlStr);
          reqPath = parsed.pathname + (parsed.search ? '?[query]' : '');
        } catch {
          // keep relative path as-is
        }
        const method = init?.method || (typeof input === 'object' && input?.method) || 'GET';
        const response = await baseFetch(input, init);
        const authContext = typeof authContextResolver === 'function'
          ? authContextResolver(input, init, response)
          : null;
        this.recordRequest({
          method,
          path: reqPath,
          authContext,
          statusCode: response?.status ?? null,
        });
        return response;
      };
    },
    snapshot() {
      return requests.map((r) => ({ ...r }));
    },
  };
}

function canonicalizePath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function urlToRepoRelativePath(scriptUrl, repoRoot) {
  if (typeof scriptUrl !== 'string' || !scriptUrl.startsWith('file://')) return null;
  let absolutePath;
  try {
    absolutePath = fileURLToPath(scriptUrl);
  } catch {
    return null;
  }
  const normalizedRoot = canonicalizePath(repoRoot);
  const resolved = canonicalizePath(absolutePath);
  const rel = path.relative(normalizedRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

export function normalizeV8CoverageEntries(rawResult, repoRoot) {
  const byFile = new Map();
  for (const script of Array.isArray(rawResult) ? rawResult : []) {
    const relativePath = urlToRepoRelativePath(script?.url, repoRoot);
    if (!relativePath) continue;
    if (relativePath.includes('node_modules/') || relativePath.startsWith('node_modules/')) continue;
    const normalizedFunctions = (Array.isArray(script.functions) ? script.functions : []).map((fn) => ({
      functionName: typeof fn?.functionName === 'string' ? fn.functionName : '',
      isBlockCoverage: Boolean(fn?.isBlockCoverage),
      ranges: (Array.isArray(fn?.ranges) ? fn.ranges : [])
        .filter((r) => Number.isInteger(r?.startOffset) && Number.isInteger(r?.endOffset) && r.endOffset >= r.startOffset)
        .map((r) => ({
          startOffset: r.startOffset,
          endOffset: r.endOffset,
          count: Number(r.count) || 0,
        })),
    }));
    const existing = byFile.get(relativePath);
    if (existing) {
      existing.functions.push(...normalizedFunctions);
    } else {
      byFile.set(relativePath, {
        url: script.url,
        relativePath,
        functions: normalizedFunctions,
      });
    }
  }
  return [...byFile.values()];
}

/**
 * Executes a single E2E case under V8 precise coverage using node:inspector/promises.
 * Captures exact function/block coverage for only this case's start-to-finish window,
 * alongside sanitized API request metadata recorded via the provided TraceRecorder.
 */
export async function collectV8CoverageForCase({ caseId, setupFn = null, runFn, repoRoot }) {
  if (typeof caseId !== 'string' || !caseId.trim()) throw new Error('invalid_e2e_case_id');
  if (typeof runFn !== 'function') throw new Error('invalid_e2e_run_fn');
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) throw new Error('invalid_repo_root');

  const setupContext = typeof setupFn === 'function' ? await setupFn() : undefined;
  const recorder = createTraceRecorder();
  const session = new Session();
  const startedAt = Date.now();
  let runResult = null;
  let rawCoverage = [];

  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    try {
      runResult = await runFn(recorder, setupContext);
    } finally {
      const taken = await session.post('Profiler.takePreciseCoverage').catch(() => ({ result: [] }));
      rawCoverage = Array.isArray(taken?.result) ? taken.result : [];
      await session.post('Profiler.stopPreciseCoverage').catch(() => {});
      await session.post('Profiler.disable').catch(() => {});
    }
  } finally {
    session.disconnect();
  }

  return {
    caseId,
    durationMs: Date.now() - startedAt,
    scripts: normalizeV8CoverageEntries(rawCoverage, repoRoot),
    requests: recorder.snapshot(),
    runResult,
  };
}

/**
 * Loads V8 coverage JSON files emitted via NODE_V8_COVERAGE=<dir> from an external E2E subprocess
 * (Node --test, Vitest, Playwright worker, etc.) and normalizes them to repo-relative paths.
 */
export async function loadNodeV8CoverageDir({ dir, repoRoot }) {
  const entries = await readdir(dir);
  const allScripts = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue;
    const raw = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    if (Array.isArray(raw?.result)) {
      allScripts.push(...raw.result);
    }
  }
  return normalizeV8CoverageEntries(allScripts, repoRoot);
}
