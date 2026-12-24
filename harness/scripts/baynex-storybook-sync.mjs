#!/usr/bin/env node
/**
 * Portable Baynex Interactive Storybook Sync CLI (zero external dependencies).
 *
 * Builds a `ui_implementation_builds` manifest from a built Flutter Web or
 * Storybook Web directory, prepares the build on Baynex, uploads only missing
 * files via short-lived HMAC-signed URLs (OIDC mode) or static Bearer token
 * (token mode), and commits the environment head (`prod` or `dev`).
 *
 * Usage:
 *   node harness/scripts/baynex-storybook-sync.mjs \
 *     --dir apps/mobile/build/web \
 *     --screens-file .baynex/storybook-screens.json \
 *     [--manifest .baynex/spec-manifest.json] \
 *     [--project-id product-...] \
 *     [--repository-id my-mobile-storybook] \
 *     [--revision <40-hex-sha>] \
 *     [--branch main] \
 *     [--environment prod|dev] \
 *     [--kind flutter-web|storybook-web] \
 *     [--entry index.html] \
 *     [--story-url "{entry}?story={storyId}"] \
 *     [--api-origin https://api.baynex.jp] \
 *     [--mode auto|oidc|token] \
 *     [--ticket-id chg-...] \
 *     [--concurrency 4] \
 *     [--require-catalog-coverage] \
 *     [--dry-run]
 *
 * --require-catalog-coverage fails the run (after publishing) while any screen
 * registered in the Baynex UI catalog still has no touchable Storybook.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  getGitHeadSha,
  isCliEntrypoint,
  postCiJson,
  resolveAuthContext,
  sha256Hex,
} from './feature-sync-client.mjs';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,200}$/;
const REVISION_RE = /^[a-f0-9]{40,64}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._@+()-]{0,127}$/;
const CONTROL_RE = new RegExp('[\\u0000-\\u001f\\u007f\\\\]');
const KINDS = new Set(['flutter-web', 'storybook-web']);
const ENVIRONMENTS = new Set(['prod', 'dev']);

const MAX_BUILD_FILES = 4000;
const MAX_BUILD_BYTES = 200 * 1024 * 1024;
const MAX_FILE_BYTES = 40 * 1024 * 1024;
const UPLOAD_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

const MEDIA_TYPES = new Map([
  ['html', 'text/html; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['mjs', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['map', 'application/json; charset=utf-8'],
  ['webmanifest', 'application/manifest+json'],
  ['txt', 'text/plain; charset=utf-8'],
  ['wasm', 'application/wasm'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['ico', 'image/x-icon'],
  ['woff2', 'font/woff2'],
  ['ttf', 'font/ttf'],
  ['otf', 'font/otf'],
]);

const FLUTTER_RUNTIME_MEDIA_TYPES = new Map([
  ['assets/AssetManifest.bin', 'application/octet-stream'],
  ['assets/AssetManifest.bin.json', 'application/json; charset=utf-8'],
  ['assets/FontManifest.json', 'application/json; charset=utf-8'],
  ['assets/NOTICES', 'text/plain; charset=utf-8'],
  ['assets/shaders/ink_sparkle.frag', 'application/octet-stream'],
  ['assets/shaders/stretch_effect.frag', 'application/octet-stream'],
  ['flutter.js', 'text/javascript; charset=utf-8'],
  ['flutter_bootstrap.js', 'text/javascript; charset=utf-8'],
  ['flutter_service_worker.js', 'text/javascript; charset=utf-8'],
]);

const DEFAULT_SKIP_PATTERNS = [
  /^\.last_build_id$/,
  /^\.DS_Store$/,
  /\/\.DS_Store$/,
  /\.js\.symbols$/,
  /\.frag\.spirv$/,
  /^assets\/assets\/models\//,
  /^assets\/assets\/e2e\//,
  /^assets\/packages\/sherpa_onnx_web\//,
];

const DEFAULT_VIEWPORTS = {
  mobile: { width: 390, height: 844 },
  desktop: { width: 1280, height: 800 },
};

export function normalizeUiBuildPath(value) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 512) return null;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//') || CONTROL_RE.test(value)) return null;
  const segments = value.split('/');
  if (segments.length > 16 || segments.some((segment) => segment === '.' || segment === '..' || !SEGMENT_RE.test(segment))) {
    return null;
  }
  return value;
}

export function mediaTypeForPath(path) {
  const normalized = normalizeUiBuildPath(path);
  if (FLUTTER_RUNTIME_MEDIA_TYPES.has(normalized)) return FLUTTER_RUNTIME_MEDIA_TYPES.get(normalized);
  const ext = normalized && normalized.includes('.') ? normalized.slice(normalized.lastIndexOf('.') + 1).toLowerCase() : '';
  if (!normalized || !ext || !MEDIA_TYPES.has(ext)) {
    throw new Error(`unsupported_ui_implementation_media_type:${path}`);
  }
  return MEDIA_TYPES.get(ext);
}

function shouldSkipPath(relPath, skipPatterns = DEFAULT_SKIP_PATTERNS) {
  return skipPatterns.some((pattern) => pattern.test(relPath));
}

async function walkFiles(rootDir, currentDir = rootDir, out = [], skipPatterns = DEFAULT_SKIP_PATTERNS) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(rootDir, full, out, skipPatterns);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      if (!shouldSkipPath(rel, skipPatterns)) out.push({ full, path: rel });
    }
  }
  return out;
}

const OPAQUE_ORIGIN_SHIM_MARKER = 'data-baynex-opaque-origin-shim';
const OPAQUE_ORIGIN_SHIM_SCRIPT = `<script ${OPAQUE_ORIGIN_SHIM_MARKER}>(function(){
  try { void navigator.serviceWorker; } catch (_) {
    try {
      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          register: function(){ return Promise.reject(new DOMException("Disabled in opaque origin", "SecurityError")); },
          getRegistration: function(){ return Promise.resolve(undefined); },
          getRegistrations: function(){ return Promise.resolve([]); },
          ready: new Promise(function(){}),
          addEventListener: function(){},
          removeEventListener: function(){},
        },
        configurable: true,
      });
    } catch (__) {}
  }
  function makeMemoryStorage() {
    var map = Object.create(null);
    return {
      getItem: function(k){ return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
      setItem: function(k, v){ map[String(k)] = String(v); },
      removeItem: function(k){ delete map[String(k)]; },
      clear: function(){ map = Object.create(null); },
      key: function(i){ var keys = Object.keys(map); return i >= 0 && i < keys.length ? keys[i] : null; },
      get length(){ return Object.keys(map).length; },
    };
  }
  ["localStorage", "sessionStorage"].forEach(function(name){
    try { void window[name]; } catch (_) {
      try { Object.defineProperty(window, name, { value: makeMemoryStorage(), configurable: true }); } catch (__) {}
    }
  });
  try {
    if (typeof history !== "undefined") {
      if (typeof history.pushState === "function") {
        var origPush = history.pushState.bind(history);
        history.pushState = function(){ try { return origPush.apply(history, arguments); } catch (_) {} };
      }
      if (typeof history.replaceState === "function") {
        var origReplace = history.replaceState.bind(history);
        history.replaceState = function(){ try { return origReplace.apply(history, arguments); } catch (_) {} };
      }
    }
  } catch (_) {}
})();</script>`;

export function prepareFlutterWebIndexHtml(bytes) {
  let text = bytes.toString('utf8');
  text = text.replace(/<base\s+href="\/"\s*\/?>/i, '<base href="./">');
  if (!text.includes(OPAQUE_ORIGIN_SHIM_MARKER)) {
    if (/<head(?:\s[^>]*)?>/i.test(text)) {
      text = text.replace(/<head(?:\s[^>]*)?>/i, (match) => `${match}\n  ${OPAQUE_ORIGIN_SHIM_SCRIPT}`);
    } else {
      text = `${OPAQUE_ORIGIN_SHIM_SCRIPT}\n${text}`;
    }
  }
  return Buffer.from(text, 'utf8');
}

export function patchFlutterBootstrapJs(bytes) {
  let text = bytes.toString('utf8');
  // 1. Force local CanvasKit so sandboxed opaque-origin frames never depend on CDN.
  text = text.replace(
    /(_flutter\.buildConfig\s*=\s*)(\{[^\n;]*\})(\s*;)/,
    (match, prefix, jsonText, suffix) => {
      try {
        const parsed = JSON.parse(jsonText);
        if (parsed && typeof parsed === 'object' && !parsed.useLocalCanvasKit) {
          parsed.useLocalCanvasKit = true;
          return `${prefix}${JSON.stringify(parsed)}${suffix}`;
        }
      } catch { /* Leave unchanged if format is unexpected. */ }
      return match;
    },
  );
  // 2. Strip deprecated serviceWorkerSettings block so Flutter never attempts
  //    to touch navigator.serviceWorker in sandboxed opaque-origin previews.
  text = text.replace(
    /(\b_flutter\.loader\.load\s*\(\s*\{)([\s\S]*?)(\}\s*\)\s*;)/,
    (match, open, body, close) => {
      const stripped = body
        .replace(/serviceWorkerSettings\s*:\s*\{[^{}]*\}\s*,?/g, '')
        .replace(/,\s*(?=\S)/g, (m) => m)
        .replace(/^\s*,\s*/, '')
        .replace(/,\s*$/, '')
        .trim();
      return `${open}${stripped ? `\n  ${stripped}\n` : ''}${close}`;
    },
  );
  return Buffer.from(text, 'utf8');
}

export async function loadScreensConfig(screensFile) {
  const raw = JSON.parse(await readFile(resolve(screensFile), 'utf8'));
  const config = Array.isArray(raw) ? { screens: raw } : raw;
  if (!config || typeof config !== 'object' || !Array.isArray(config.screens)) {
    throw new Error('invalid_screens_file: expected JSON array or { screens: [...] }');
  }
  const screens = config.screens.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') throw new Error(`invalid_screen_entry:${idx}`);
    const { screenId, stateId, storyId, viewport } = entry;
    if (!ID_RE.test(screenId || '') || !ID_RE.test(stateId || '') || !STORY_ID_RE.test(storyId || '')) {
      throw new Error(`invalid_screen_entry:${idx}`);
    }
    return {
      screenId,
      stateId,
      storyId,
      ...(viewport ? { viewport } : {}),
      // Read by storybook-gate.mjs only; never part of the published manifest.
      ...(entry.title ? { title: String(entry.title) } : {}),
      ...(entry.appSurface ? { appSurface: String(entry.appSurface) } : {}),
      ...(Array.isArray(entry.sources) ? { sources: entry.sources.map(String) } : {}),
    };
  });
  return {
    gate: config.gate || null,
    screens,
    projectId: config.projectId || null,
    repositoryId: config.repositoryId || null,
    kind: config.kind || null,
    entry: config.entry || null,
    storyUrl: config.storyUrl || null,
    viewports: config.viewports || null,
  };
}

export async function collectStorybookBundle({
  dir,
  projectId,
  repositoryId,
  revision,
  kind = 'flutter-web',
  entry = 'index.html',
  storyUrl = null,
  viewports = DEFAULT_VIEWPORTS,
  screens = [],
  skipPatterns = DEFAULT_SKIP_PATTERNS,
}) {
  if (!ID_RE.test(projectId || '')) throw new Error('invalid_project_id');
  if (!ID_RE.test(repositoryId || '')) throw new Error('invalid_repository_id');
  if (!REVISION_RE.test(revision || '')) throw new Error('invalid_revision');
  if (!KINDS.has(kind)) throw new Error(`invalid_kind:${kind}`);

  const absDir = resolve(dir);
  const rawFiles = await walkFiles(absDir, absDir, [], skipPatterns);
  if (!rawFiles.length) throw new Error('storybook_build_dir_empty');
  if (rawFiles.length > MAX_BUILD_FILES) throw new Error('storybook_file_count_exceeded');

  const files = [];
  const contents = new Map();
  let totalBytes = 0;

  for (const item of rawFiles) {
    const normalizedPath = normalizeUiBuildPath(item.path);
    if (!normalizedPath) throw new Error(`invalid_storybook_path:${item.path}`);
    const mediaType = mediaTypeForPath(normalizedPath);
    let bytes = await readFile(item.full);
    if (kind === 'flutter-web' && normalizedPath === entry) {
      bytes = prepareFlutterWebIndexHtml(bytes);
    } else if (kind === 'flutter-web' && normalizedPath === 'flutter_bootstrap.js') {
      bytes = patchFlutterBootstrapJs(bytes);
    }
    const size = bytes.byteLength;
    if (size > MAX_FILE_BYTES) throw new Error(`storybook_file_too_large:${normalizedPath}`);
    totalBytes += size;
    if (totalBytes > MAX_BUILD_BYTES) throw new Error('storybook_total_bytes_exceeded');
    const sha256 = sha256Hex(bytes);
    files.push({ path: normalizedPath, sha256, size, mediaType });
    contents.set(normalizedPath, bytes);
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!files.some((file) => file.path === entry)) {
    throw new Error(`storybook_entry_missing:${entry}`);
  }

  const resolvedStoryUrl = storyUrl || (kind === 'flutter-web' ? '{entry}?story={storyId}' : '{entry}?id={storyId}&viewMode=story');
  const manifest = {
    schemaVersion: 1,
    repositoryId,
    productId: projectId,
    kind,
    entry,
    storyUrl: resolvedStoryUrl,
    viewports,
    screens: screens.map(({ screenId, stateId, storyId, viewport }) => ({ screenId, stateId, storyId, ...(viewport ? { viewport } : {}) })),
    components: [],
  };

  return { manifest, files, contents, totalBytes, revision };
}

async function uploadSingleFile(file, bytes, { token = null, fetchImpl = globalThis.fetch, maxRetries = 2, retryBaseMs = 400 } = {}) {
  const isSignedUrl = /[?&]sig=/.test(file.upload.url);
  const headers = {
    ...(file.upload.headers || {}),
    'content-length': String(bytes.byteLength),
  };
  if (!isSignedUrl && token) {
    headers.authorization = `Bearer ${token}`;
  }
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const res = await fetchImpl(file.upload.url, {
      method: 'PUT',
      headers,
      body: bytes,
    });
    if (res.ok) return;
    const errText = await res.text().catch(() => '');
    lastError = new Error(`upload_failed:${file.path}:${res.status}:${errText.slice(0, 200)}`);
    if (!UPLOAD_RETRY_STATUSES.has(res.status) || attempt >= maxRetries) {
      throw lastError;
    }
    const delayMs = retryBaseMs * (2 ** attempt);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  }
  throw lastError;
}

async function uploadPendingFiles(pending, contents, { token = null, concurrency = 4, fetchImpl = globalThis.fetch } = {}) {
  let cursor = 0;
  let uploadedCount = 0;
  const workerCount = Math.max(1, Math.min(concurrency, pending.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < pending.length) {
      const idx = cursor;
      cursor += 1;
      const file = pending[idx];
      const bytes = contents.get(file.path);
      if (!bytes) throw new Error(`missing_local_file:${file.path}`);
      await uploadSingleFile(file, bytes, { token, fetchImpl });
      uploadedCount += 1;
    }
  });
  await Promise.all(workers);
  return uploadedCount;
}

export async function publishStorybookBundle({
  bundle,
  repositoryId,
  branch = 'main',
  environment = 'prod',
  ticketIds = [],
  mode = 'auto',
  apiOrigin = DEFAULT_API_ORIGIN,
  publisherToken = process.env.BAYNEX_UI_PUBLISHER_TOKEN || '',
  concurrency = 4,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  if (!ENVIRONMENTS.has(environment)) throw new Error(`invalid_environment:${environment}`);
  const origin = new URL(apiOrigin).origin;
  const hasOidc = Boolean(env.BAYNEX_OIDC_TOKEN || (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN));
  const effectiveMode = mode === 'auto'
    ? (hasOidc ? 'oidc' : (publisherToken ? 'token' : ''))
    : mode;
  if (!['oidc', 'token'].includes(effectiveMode)) {
    throw new Error('auth_not_configured: set GitHub OIDC env vars or BAYNEX_UI_PUBLISHER_TOKEN');
  }

  const prepareBody = {
    repositoryId,
    revision: bundle.revision,
    kind: bundle.manifest.kind,
    branch,
    environment,
    ticketIds,
    manifest: bundle.manifest,
    files: bundle.files,
  };

  let prepared;
  let uploadedCount = 0;
  let committed;

  if (effectiveMode === 'oidc') {
    const auth = await resolveAuthContext({ mode: 'oidc', apiOrigin: origin, env, fetchImpl });
    prepared = await postCiJson('/api/ci/v1/ui-implementations/prepare', prepareBody, auth, { fetchImpl });
    const pending = (prepared.files || []).filter((file) => !file.alreadyPresent && file.upload?.url);
    uploadedCount = await uploadPendingFiles(pending, bundle.contents, { token: null, concurrency, fetchImpl });
    committed = await postCiJson('/api/ci/v1/ui-implementations/commit', {
      buildId: prepared.buildId,
      repositoryId,
      revision: bundle.revision,
      environment,
    }, auth, { fetchImpl });
  } else {
    const token = String(publisherToken || '').trim();
    if (!token) throw new Error('missing_BAYNEX_UI_PUBLISHER_TOKEN');
    const authHeaders = {
      authorization: `Bearer ${token}`,
      'x-baynex-repository-id': repositoryId,
      'content-type': 'application/json',
    };
    const prepareRes = await fetchImpl(`${origin}/api/v2/ui-implementations/builds/prepare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify(prepareBody),
    });
    if (!prepareRes.ok) {
      const errText = await prepareRes.text().catch(() => '');
      throw new Error(`prepare_failed:${prepareRes.status}:${errText.slice(0, 200)}`);
    }
    prepared = await prepareRes.json();
    const pending = (prepared.files || []).filter((file) => !file.alreadyPresent && file.upload?.url);
    uploadedCount = await uploadPendingFiles(pending, bundle.contents, { token, concurrency, fetchImpl });
    const commitRes = await fetchImpl(`${origin}/api/v2/ui-implementations/builds/${encodeURIComponent(prepared.buildId)}/commit`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repositoryId,
        revision: bundle.revision,
        environment,
      }),
    });
    if (!commitRes.ok) {
      const errText = await commitRes.text().catch(() => '');
      throw new Error(`commit_failed:${commitRes.status}:${errText.slice(0, 200)}`);
    }
    committed = await commitRes.json();
  }

  return { mode: effectiveMode, uploadedCount, skippedCount: (prepared.files || []).length - uploadedCount, committed };
}

function parseArgs(argv) {
  const args = {
    dir: '',
    manifest: DEFAULT_MANIFEST_PATH,
    screensFile: '.baynex/storybook-screens.json',
    apiOrigin: process.env.BAYNEX_API_ORIGIN || DEFAULT_API_ORIGIN,
    environment: 'prod',
    branch: process.env.GITHUB_REF_NAME || 'main',
    mode: 'auto',
    ticketIds: [],
    concurrency: 4,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run') {
      args.dryRun = true;
      continue;
    }
    if (flag === '--require-catalog-coverage') {
      args.requireCatalogCoverage = true;
      continue;
    }
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) throw new Error(`missing_value_for_${flag}`);
    switch (flag) {
      case '--dir': args.dir = next; break;
      case '--manifest': args.manifest = next; break;
      case '--screens-file': args.screensFile = next; break;
      case '--project-id': args.projectId = next; break;
      case '--repository-id': args.repositoryId = next; break;
      case '--revision': args.revision = next; break;
      case '--branch': args.branch = next; break;
      case '--environment': args.environment = next; break;
      case '--kind': args.kind = next; break;
      case '--entry': args.entry = next; break;
      case '--story-url': args.storyUrl = next; break;
      case '--api-origin':
      case '--origin': args.apiOrigin = next; break;
      case '--mode': args.mode = next; break;
      case '--ticket-id': args.ticketIds.push(next); break;
      case '--concurrency': args.concurrency = Number(next) || 4; break;
      default: throw new Error(`unknown_flag_${flag}`);
    }
    i += 1;
  }
  return args;
}

/** Reason to fail after publishing, or null. An answer without coverage is a failure: it proves nothing. */
export function catalogCoverageProblem(coverage) {
  if (!coverage || !Number.isInteger(coverage.registered) || !Number.isInteger(coverage.missingCount)) return 'catalog_coverage_unavailable';
  if (coverage.registered === 0) return 'catalog_has_no_screens';
  if (coverage.missingCount === 0) return null;
  const keys = (coverage.missing || []).map((screen) => screen.screenKey);
  return `storybook_catalog_incomplete:${coverage.missingCount}/${coverage.registered}:${keys.join(',')}`;
}

async function readManifestDefaults(manifestPath) {
  try {
    const parsed = JSON.parse(await readFile(resolve(manifestPath), 'utf8'));
    return {
      projectId: parsed.projectId || null,
      repositoryId: parsed.repositoryId || null,
    };
  } catch {
    return { projectId: null, repositoryId: null };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir) throw new Error('required: --dir');
  const dirStat = await stat(resolve(args.dir));
  if (!dirStat.isDirectory()) throw new Error(`storybook_dir_not_found:${args.dir}`);

  const manifestDefaults = await readManifestDefaults(args.manifest);
  const screensCfg = await loadScreensConfig(args.screensFile);
  const projectId = args.projectId || process.env.BAYNEX_PROJECT_ID || screensCfg.projectId || manifestDefaults.projectId;
  const kind = args.kind || screensCfg.kind || 'flutter-web';
  const repositoryId = args.repositoryId || screensCfg.repositoryId || (manifestDefaults.repositoryId ? `${manifestDefaults.repositoryId}-storybook` : '');
  const revision = (args.revision || process.env.GITHUB_SHA || getGitHeadSha() || '').toLowerCase();
  const entry = args.entry || screensCfg.entry || (kind === 'flutter-web' ? 'index.html' : 'iframe.html');
  const storyUrl = args.storyUrl || screensCfg.storyUrl || null;
  const viewports = screensCfg.viewports || DEFAULT_VIEWPORTS;

  if (!projectId || !repositoryId || !revision) {
    throw new Error('required: --project-id, --repository-id, --revision (or manifest/screens-file/git defaults)');
  }

  const bundle = await collectStorybookBundle({
    dir: args.dir,
    projectId,
    repositoryId,
    revision,
    kind,
    entry,
    storyUrl,
    viewports,
    screens: screensCfg.screens,
  });

  if (args.dryRun) {
    console.log(JSON.stringify({
      dryRun: true,
      kind: bundle.manifest.kind,
      repositoryId: bundle.manifest.repositoryId,
      productId: bundle.manifest.productId,
      revision: bundle.revision,
      fileCount: bundle.files.length,
      totalBytes: bundle.totalBytes,
      entry: bundle.manifest.entry,
      storyUrl: bundle.manifest.storyUrl,
      screens: bundle.manifest.screens.length,
    }, null, 2));
    return;
  }

  const result = await publishStorybookBundle({
    bundle,
    repositoryId,
    branch: args.branch,
    environment: args.environment,
    ticketIds: args.ticketIds,
    mode: args.mode,
    apiOrigin: args.apiOrigin,
    concurrency: args.concurrency,
  });

  console.log(JSON.stringify({
    committed: true,
    mode: result.mode,
    buildId: result.committed.buildId,
    status: result.committed.status,
    revision: result.committed.revision,
    environment: result.committed.environment,
    fileCount: bundle.files.length,
    uploadedCount: result.uploadedCount,
    skippedCount: result.skippedCount,
    totalBytes: bundle.totalBytes,
    screens: bundle.manifest.screens.length,
    catalogCoverage: result.committed.catalogCoverage ?? null,
    servePath: `/ui-implementations/r/${encodeURIComponent(repositoryId)}/${bundle.revision}/${entry}`,
  }, null, 2));
  const problem = args.requireCatalogCoverage ? catalogCoverageProblem(result.committed.catalogCoverage) : null;
  if (problem) throw new Error(problem);
}

if (isCliEntrypoint(import.meta.url)) {
  await main();
}
