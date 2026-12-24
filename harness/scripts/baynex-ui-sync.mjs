#!/usr/bin/env node
// Component 3: Headless UI Catalog SHA-256 Preflight & Delta Upload Sync CLI
// Scans captured PNGs + `.meta.json` sidecars, calls `POST /api/ci/v1/ui-catalog/preflight`
// (or MCP `manage_ui_catalog` `preflight`), and uploads ONLY visually changed PNGs.

import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  callWorkExecMcp,
  getGitHeadSha,
  isCliEntrypoint,
  postCiJson,
  resolveAuthContext,
  sha256Hex,
} from './feature-sync-client.mjs';
import { loadAndValidateManifest, normalizeStateKind, resolveFeatureKeys } from './feature-manifest.mjs';

const STATE_SORT_MAP = Object.freeze({
  normal: 0,
  empty: 10,
  loading: 20,
  error: 30,
  permission: 40,
  offline: 50,
  edge_case: 60,
});

export async function collectUiCaptures({
  captureDir,
  manifest = null,
  defaultSurface = 'default',
  commitSha = '',
} = {}) {
  const absDir = resolve(captureDir);
  const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
  const metaFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.meta.json')).map((e) => e.name).sort();
  const captures = [];
  const handledPngs = new Set();

  for (const metaName of metaFiles) {
    const meta = JSON.parse(await readFile(join(absDir, metaName), 'utf8'));
    const pngName = meta.file || `${metaName.replace(/\.meta\.json$/, '')}.png`;
    const pngPath = join(absDir, pngName);
    const bytes = await readFile(pngPath);
    handledPngs.add(pngName);

    const stateKey = String(meta.stateKey || 'normal');
    const stateKind = normalizeStateKind(meta.stateKind || stateKey);
    const variantGroup = String(meta.variantGroup || meta.screenKey || basename(pngName, '.png')).replace(/--[^-]+$/, '');
    const screenKey = String(meta.screenKey || (stateKey === 'normal' ? variantGroup : `${variantGroup}--${stateKey}`));
    let featureKey = meta.featureKey || null;
    if (!featureKey && manifest) {
      const resolved = resolveFeatureKeys(manifest, { screenKey: variantGroup }) || [];
      featureKey = resolved[0] || resolveFeatureKeys(manifest, { screenKey })[0] || null;
    }

    captures.push({
      screenKey,
      variantGroup,
      screenName: meta.screenName || variantGroup,
      featureKey,
      appSurface: meta.appSurface || defaultSurface,
      stateKey,
      stateKind,
      stateLabel: meta.stateLabel || (stateKind === 'normal' ? '通常' : stateKind),
      stateSortOrder: Number.isInteger(meta.stateSortOrder) ? meta.stateSortOrder : (STATE_SORT_MAP[stateKind] ?? 30),
      sourceCommitSha: commitSha || meta.sourceCommitSha || null,
      sha256: sha256Hex(bytes),
      byteSize: bytes.byteLength,
      pngPath,
      filename: pngName,
      bytes,
    });
  }

  // Also pick up standalone PNGs without sidecar metadata using filename conventions (<base>[--<state>].png)
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.png') || handledPngs.has(e.name)) continue;
    const pngPath = join(absDir, e.name);
    const bytes = await readFile(pngPath);
    const stem = basename(e.name, '.png');
    const parts = stem.split('--');
    const variantGroup = parts[0];
    const stateKey = parts[1] || 'normal';
    const stateKind = normalizeStateKind(stateKey);
    const resolved = manifest ? resolveFeatureKeys(manifest, { screenKey: variantGroup }) : [];
    captures.push({
      screenKey: stem,
      variantGroup,
      screenName: variantGroup,
      featureKey: resolved[0] || null,
      appSurface: defaultSurface,
      stateKey,
      stateKind,
      stateLabel: stateKind === 'normal' ? '通常' : stateKind,
      stateSortOrder: STATE_SORT_MAP[stateKind] ?? 30,
      sourceCommitSha: commitSha || null,
      sha256: sha256Hex(bytes),
      byteSize: bytes.byteLength,
      pngPath,
      filename: e.name,
      bytes,
    });
  }

  return captures;
}

export async function syncUiCaptures({
  captureDir = '.harness-stash/ui-captures',
  manifestPath = DEFAULT_MANIFEST_PATH,
  repoRoot = process.cwd(),
  projectId = null,
  commitSha = null,
  defaultSurface = 'default',
  notifyPush = false,
  authMode = 'auto',
  apiOrigin = DEFAULT_API_ORIGIN,
  mcpUrl = '',
  envFile = '',
  dryRun = false,
  onlyNew = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  let manifest = null;
  try {
    const loaded = await loadAndValidateManifest(manifestPath, repoRoot);
    if (loaded.validation.ok) manifest = loaded.manifest;
  } catch {
    manifest = null;
  }

  const resolvedProjectId = projectId || manifest?.projectId || env.BAYNEX_PROJECT_ID || '';
  if (!resolvedProjectId && !dryRun) {
    throw new Error('project_id_required: pass --project-id or set manifest.projectId');
  }
  const resolvedSha = commitSha || env.GITHUB_SHA || getGitHeadSha(repoRoot) || '';
  const captures = await collectUiCaptures({
    captureDir: resolve(repoRoot, captureDir),
    manifest,
    defaultSurface,
    commitSha: resolvedSha,
  });

  const preflightItems = captures.map((c) => ({
    screenKey: c.screenKey,
    sha256: c.sha256,
    ...(c.featureKey ? { featureKey: c.featureKey } : {}),
    ...(c.appSurface ? { appSurface: c.appSurface } : {}),
    stateKey: c.stateKey,
    stateKind: c.stateKind,
    ...(resolvedSha ? { sourceCommitSha: resolvedSha } : {}),
  }));

  if (dryRun || captures.length === 0) {
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      total: captures.length,
      uploadNeededCount: captures.length,
      uploadedCount: 0,
      skippedCount: 0,
      preflightItems,
    };
  }

  const auth = await resolveAuthContext({ mode: authMode, apiOrigin, mcpUrl, envFile, env, fetchImpl });

  let preflightRes;
  if (auth.mode === 'oidc') {
    preflightRes = await postCiJson('/api/ci/v1/ui-catalog/preflight', {
      projectId: resolvedProjectId,
      items: preflightItems,
    }, auth, { fetchImpl });
  } else {
    preflightRes = await callWorkExecMcp('manage_ui_catalog', {
      action: 'preflight',
      projectId: resolvedProjectId,
      items: preflightItems,
    }, auth, { fetchImpl });
  }

  const neededByKey = new Map(
    (preflightRes?.results || []).map((r) => [r.screenKey, Boolean(r.uploadNeeded)]),
  );

  // A registered screen keeps the screenshot it has; a Storybook capture only fills in screens the catalog lacks.
  const registeredKeys = new Set((preflightRes?.results || []).filter((r) => r.screenId).map((r) => r.screenKey));

  let uploadedCount = 0;
  let skippedCount = 0;
  const uploads = [];

  for (const c of captures) {
    const needed = onlyNew && registeredKeys.has(c.screenKey) ? false
      : neededByKey.has(c.screenKey) ? neededByKey.get(c.screenKey) : true;
    if (!needed) {
      skippedCount += 1;
      continue;
    }
    const uploadPayload = {
      projectId: resolvedProjectId,
      screenKey: c.screenKey,
      screenName: c.screenName,
      ...(c.featureKey ? { featureKey: c.featureKey } : {}),
      ...(c.appSurface ? { appSurface: c.appSurface } : {}),
      variantGroup: c.variantGroup,
      stateKey: c.stateKey,
      stateLabel: c.stateLabel,
      stateKind: c.stateKind,
      stateSortOrder: c.stateSortOrder,
      ...(resolvedSha ? { sourceCommitSha: resolvedSha } : {}),
      dataBase64: c.bytes.toString('base64'),
      filename: c.filename,
      contentType: 'image/png',
      sourceKind: 'live_capture',
      notifyPush: Boolean(notifyPush),
    };
    const resp = auth.mode === 'oidc'
      ? await postCiJson('/api/ci/v1/ui-catalog/upload', uploadPayload, auth, {
        idempotencyKey: `ui-up-${resolvedProjectId}-${c.screenKey}-${c.sha256.slice(0, 12)}`,
        fetchImpl,
      })
      : await callWorkExecMcp('manage_ui_catalog', { action: 'upsert_screen', ...uploadPayload }, auth, { fetchImpl });
    uploadedCount += 1;
    uploads.push({ screenKey: c.screenKey, sha256: c.sha256, ok: true, revision: resp?.screen?.latestRevision ?? null });
  }

  return {
    ok: true,
    transport: auth.mode,
    total: captures.length,
    uploadedCount,
    skippedCount,
    uploads,
  };
}

function parseCli(argv) {
  const opts = {};
  const flags = new Set(['dry-run', 'notify-push', 'only-new', 'json']);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) throw new Error(`unexpected_arg:${tok}`);
    const eq = tok.indexOf('=');
    if (eq !== -1) opts[tok.slice(2, eq)] = tok.slice(eq + 1);
    else {
      const k = tok.slice(2);
      if (flags.has(k)) opts[k] = true;
      else if (argv[i + 1] !== undefined) opts[k] = argv[++i];
      else throw new Error(`missing_value:--${k}`);
    }
  }
  return opts;
}

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log([
      'Usage:',
      '  baynex-ui-sync [--dir .harness-stash/ui-captures] [--manifest .baynex/spec-manifest.json] [--project-id <id>] [--commit-sha <sha>] [--surface <surface>] [--mode auto|oidc|mcp] [--api-origin <url>] [--mcp-url <url>] [--notify-push] [--only-new] [--dry-run] [--json]',
    ].join('\n'));
    return;
  }
  const opts = parseCli(argv);
  const result = await syncUiCaptures({
    captureDir: opts.dir || '.harness-stash/ui-captures',
    manifestPath: opts.manifest || DEFAULT_MANIFEST_PATH,
    repoRoot: opts.target || process.cwd(),
    projectId: opts['project-id'] || null,
    commitSha: opts['commit-sha'] || null,
    defaultSurface: opts.surface || 'default',
    notifyPush: Boolean(opts['notify-push']),
    authMode: opts.mode || 'auto',
    apiOrigin: opts['api-origin'] || DEFAULT_API_ORIGIN,
    mcpUrl: opts['mcp-url'] || '',
    envFile: opts['env-file'] || '',
    onlyNew: Boolean(opts['only-new']),
    dryRun: Boolean(opts['dry-run']),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 2;
  });
}
