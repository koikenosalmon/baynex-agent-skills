#!/usr/bin/env node
// Component 4: M:N E2E Video Marker v2 Parser & Upload Sync CLI
// Parses `@@BX_E2E_START@@` / `@@BX_E2E_STEP@@` / `@@BX_E2E_END@@` (plus legacy
// `@@E2E_START@@` / `@@E2E_END@@`) to derive M:N feature chapter timestamps,
// optionally transcodes MP4 for instant mobile playback, and uploads via
// `POST /api/ci/v1/e2e-videos/prepare` -> signed PUT -> `complete` (or MCP).

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  callWorkExecMcp,
  getGitHeadSha,
  isCliEntrypoint,
  postCiJson,
  putSignedBinary,
  resolveAuthContext,
  sha256Hex,
} from './feature-sync-client.mjs';
import { loadAndValidateManifest, normalizeStateKind } from './feature-manifest.mjs';
import {
  detectLeadingBlankDuration,
  normalizeE2eVideoFile,
  pickBestThumbnailSeekSec,
} from './e2e-video-normalize.mjs';

function parseMarkerPayload(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return { raw: trimmed };
    }
  }
  const out = {};
  for (const part of trimmed.split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  if (Object.keys(out).length === 0) out.scenarioKey = trimmed;
  return out;
}

function extractLeadingTimestampMs(line) {
  const iso = line.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/);
  if (iso) {
    const ms = Date.parse(iso[1]);
    if (Number.isFinite(ms)) return ms;
  }
  const bracket = line.match(/^\[(\d+(?:\.\d+)?)s?\]/);
  if (bracket) return Math.round(Number.parseFloat(bracket[1]) * 1000);
  return null;
}

/**
 * Parses v2 (`@@BX_E2E_START/STEP/END@@`) and legacy (`@@E2E_START/END@@`) log lines
 * into scenario descriptors with M:N `featureLinks` (`startSec`, `endSec`, `stateKind`).
 */
export function parseE2eMarkers(logText, { videoDurationSec = null, defaultSurface = 'default' } = {}) {
  const scenarios = [];
  let current = null;
  const markerRe = /@@(BX_E2E_START|BX_E2E_STEP|BX_E2E_END|E2E_START|E2E_END)(?::([\s\S]*?)@@|@@\s*(.*))/;

  const finalizeScenario = (endMeta = {}, endTsMs = null) => {
    if (!current) return;
    const totalDur = endMeta.durationSec != null && Number.isFinite(Number(endMeta.durationSec))
      ? Number(endMeta.durationSec)
      : (videoDurationSec != null && Number.isFinite(Number(videoDurationSec))
        ? Number(videoDurationSec)
        : (endTsMs !== null && current.startTsMs !== null
          ? Math.max(0, (endTsMs - current.startTsMs) / 1000)
          : null));

    const steps = current.steps;
    const links = [];

    if (steps.length > 0) {
      for (let i = 0; i < steps.length; i += 1) {
        const st = steps[i];
        const nextSt = steps[i + 1] || null;
        const startSec = Number(st.startSec.toFixed(2));
        const endSec = nextSt
          ? Number(nextSt.startSec.toFixed(2))
          : (totalDur !== null ? Number(Math.max(startSec, totalDur).toFixed(2)) : null);
        const featureKeys = Array.isArray(st.features) && st.features.length > 0
          ? st.features
          : (st.featureKey ? [st.featureKey] : []);
        for (const fk of featureKeys) {
          links.push({
            featureKey: fk,
            appSurface: st.surface || st.appSurface || current.appSurface || defaultSurface,
            stateKind: normalizeStateKind(st.stateKind || current.stateKind),
            stateLabel: st.label || st.stateLabel || (normalizeStateKind(st.stateKind || current.stateKind) === 'normal' ? '通常' : st.stateKind),
            startSec,
            ...(endSec !== null ? { endSec } : {}),
          });
        }
      }
    }

    // Ensure any top-level declared `features` not covered by explicit steps still receive a 0s link.
    const covered = new Set(links.map((l) => l.featureKey));
    for (const fk of current.declaredFeatures) {
      if (!covered.has(fk)) {
        links.push({
          featureKey: fk,
          appSurface: current.appSurface || defaultSurface,
          stateKind: current.stateKind,
          stateLabel: current.stateKind === 'normal' ? '通常' : current.stateKind,
          startSec: 0,
          ...(totalDur !== null ? { endSec: Number(totalDur.toFixed(2)) } : {}),
        });
      }
    }

    // Deduplicate by (featureKey, appSurface, stateKind), keeping the earliest startSec.
    const dedup = new Map();
    for (const l of links) {
      const key = `${l.featureKey}::${l.appSurface}::${l.stateKind}`;
      if (!dedup.has(key) || l.startSec < dedup.get(key).startSec) {
        dedup.set(key, l);
      }
    }

    scenarios.push({
      scenarioKey: current.scenarioKey,
      title: current.title,
      description: current.description,
      appSurface: current.appSurface,
      primaryStateKind: current.stateKind,
      status: endMeta.status || 'passed',
      durationSec: totalDur ?? 0,
      featureLinks: [...dedup.values()].sort((a, b) => a.startSec - b.startSec),
    });
    current = null;
  };

  for (const line of String(logText || '').split(/\r?\n/)) {
    const m = line.match(markerRe);
    if (!m) continue;
    const tag = m[1];
    const payload = parseMarkerPayload(m[2] ?? m[3] ?? '');
    const lineTsMs = Number.isFinite(Number(payload.timestampMs))
      ? Number(payload.timestampMs)
      : extractLeadingTimestampMs(line);

    if (tag === 'BX_E2E_START' || tag === 'E2E_START') {
      if (current) finalizeScenario({}, lineTsMs);
      const scenarioKey = String(payload.scenarioKey || payload.scenario || payload.id || `e2e-${scenarios.length + 1}`);
      const declaredFeatures = Array.isArray(payload.features)
        ? payload.features.map(String)
        : (payload.featureKey ? [String(payload.featureKey)] : []);
      current = {
        scenarioKey,
        title: String(payload.title || scenarioKey),
        description: String(payload.description || ''),
        appSurface: String(payload.surface || payload.appSurface || defaultSurface),
        stateKind: normalizeStateKind(payload.stateKind || 'normal'),
        declaredFeatures,
        startTsMs: lineTsMs,
        steps: [],
      };
    } else if (tag === 'BX_E2E_STEP' && current) {
      let startSec = 0;
      if (Number.isFinite(Number(payload.offsetSec))) {
        startSec = Math.max(0, Number(payload.offsetSec));
      } else if (Number.isFinite(Number(payload.startSec))) {
        startSec = Math.max(0, Number(payload.startSec));
      } else if (Number.isFinite(Number(payload.t))) {
        startSec = Math.max(0, Number(payload.t));
      } else if (lineTsMs !== null && current.startTsMs !== null) {
        startSec = Math.max(0, (lineTsMs - current.startTsMs) / 1000);
      }
      current.steps.push({
        featureKey: payload.featureKey ? String(payload.featureKey) : null,
        features: Array.isArray(payload.features) ? payload.features.map(String) : null,
        surface: payload.surface || payload.appSurface || null,
        stateKind: payload.stateKind || null,
        label: payload.label || payload.stateLabel || '',
        startSec,
      });
    } else if (tag === 'BX_E2E_END' || tag === 'E2E_END') {
      finalizeScenario(payload, lineTsMs);
    }
  }
  if (current) finalizeScenario({}, null);

  return scenarios;
}

/**
 * Extracts a single aspect-preserving representative PNG frame using `ffmpeg`.
 * Falls back to `seekSec=0` if the requested offset yields no output (e.g. short clips),
 * and returns `null` safely if `ffmpeg` is missing or fails.
 */
export function generateVideoThumbnail(inputPath, outputDir, {
  seekSec = 1,
  maxWidth = 540,
  maxHeight = 960,
  timeoutMs = 30_000,
  avoidBlank = true,
  spawnImpl = spawnSync,
  fileExists = existsSync,
  fileSize = (p) => statSync(p).size,
  warn = (msg) => process.stderr.write(`${msg}\n`),
} = {}) {
  const stem = basename(inputPath).replace(/\.[^.]+$/, '');
  const outThumb = join(outputDir, `${stem}.thumb.png`);
  const scaleFilter = `scale=${maxWidth}:${maxHeight}:force_original_aspect_ratio=decrease`;
  let requestedSeek = Number.isFinite(Number(seekSec)) && Number(seekSec) > 0
    ? Number(Number(seekSec).toFixed(2))
    : 0;
  // When using real ffmpeg, avoid blank white / white+gray frames automatically.
  if (avoidBlank && spawnImpl === spawnSync) {
    try {
      const picked = pickBestThumbnailSeekSec(inputPath, {
        preferredSeekSec: requestedSeek || 1,
        timeoutMs: Math.min(timeoutMs, 30_000),
        spawnImpl,
      });
      if (picked && Number.isFinite(picked.seekSec)) {
        requestedSeek = picked.seekSec;
      }
    } catch {
      // Fall back to requestedSeek safely.
    }
  }
  const normalizedSeek = Number.isFinite(requestedSeek) && requestedSeek > 0
    ? Number(requestedSeek.toFixed(2))
    : 0;

  // Try fast keyframe seek first, then accurate post-input seek (needed for
  // keyframe-sparse iOS Simulator H.264 recordings where pre-input -ss can exit
  // 0 with an empty output), then frame 0 as a final fallback.
  const attempts = normalizedSeek > 0
    ? [
      ['-y', '-ss', String(normalizedSeek), '-i', inputPath, '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outThumb],
      ['-y', '-i', inputPath, '-ss', String(normalizedSeek), '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outThumb],
      ['-y', '-i', inputPath, '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outThumb],
    ]
    : [
      ['-y', '-i', inputPath, '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outThumb],
    ];

  let lastDetail = '';
  for (const args of attempts) {
    const res = spawnImpl('ffmpeg', args, { encoding: 'utf8', timeout: timeoutMs });
    if (res?.error?.code === 'ENOENT') {
      warn(JSON.stringify({ ok: false, warning: 'ffmpeg_not_found_thumbnail_skipped' }));
      return null;
    }
    if (res?.status === 0 && fileExists(outThumb) && fileSize(outThumb) > 0) {
      return outThumb;
    }
    lastDetail = String(res?.stderr || res?.error?.message || `exit_${res?.status ?? 'unknown'}`).slice(-240);
  }
  warn(JSON.stringify({ ok: false, warning: 'thumbnail_generation_failed', detail: lastDetail }));
  return null;
}

export function transcodeMobileMp4(inputPath, outputDir, { trimLeadingBlank = true } = {}) {
  const stem = basename(inputPath).replace(/\.[^.]+$/, '');
  const outMp4 = join(outputDir, `${stem}.mobile.mp4`);

  let trimStartSec = 0;
  if (trimLeadingBlank) {
    try {
      const detected = detectLeadingBlankDuration(inputPath, { timeoutMs: 30_000 });
      if (detected.trimApplied && detected.leadingBlankSec > 0) {
        trimStartSec = detected.leadingBlankSec;
      }
    } catch {
      trimStartSec = 0;
    }
  }

  const enc = spawnSync('ffmpeg', [
    '-y',
    '-i', inputPath,
    ...(trimStartSec > 0 ? ['-ss', String(trimStartSec)] : []),
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-vf', "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-an',
    outMp4,
  ], { encoding: 'utf8', timeout: 120_000 });
  if (enc.status !== 0) {
    throw new Error(`ffmpeg_transcode_failed:${(enc.stderr || '').slice(-400)}`);
  }

  const outThumb = generateVideoThumbnail(outMp4, outputDir, { seekSec: 1 });

  const probe = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'csv=p=0',
    outMp4,
  ], { encoding: 'utf8', timeout: 15_000 });
  const durationSec = Number.parseFloat((probe.stdout || '').trim()) || 0;

  return {
    videoPath: outMp4,
    thumbnailPath: outThumb,
    durationSec,
  };
}

export async function uploadE2eVideo({
  videoPath,
  thumbnailPath = null,
  thumbnailSeekSec = null,
  autoThumbnail = true,
  autoNormalize = true,
  trimLeadingBlank = true,
  scenarioKey,
  title,
  description = '',
  appSurface = 'default',
  primaryStateKind = 'normal',
  durationSec = 0,
  featureLinks = [],
  projectId = null,
  commitSha = null,
  releaseVersion = null,
  manifestPath = DEFAULT_MANIFEST_PATH,
  repoRoot = process.cwd(),
  transcode = false,
  authMode = 'auto',
  apiOrigin = DEFAULT_API_ORIGIN,
  mcpUrl = '',
  envFile = '',
  dryRun = false,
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
  const resolvedSha = commitSha || env.GITHUB_SHA || getGitHeadSha(repoRoot) || null;

  let activeVideoPath = resolve(repoRoot, videoPath);
  let activeThumbPath = thumbnailPath ? resolve(repoRoot, thumbnailPath) : null;
  let activeDuration = Number(durationSec || 0);
  let activeWidth = null;
  let activeHeight = null;
  let tempThumbDir = null;

  try {
    if (!dryRun && (transcode || autoNormalize)) {
      const workDir = transcode
        ? resolve(repoRoot, '.harness-stash/e2e-transcoded')
        : await mkdtemp(join(tmpdir(), 'bx-e2e-norm-'));
      if (!transcode) tempThumbDir = workDir;
      else await mkdir(workDir, { recursive: true });
      try {
        const res = await normalizeE2eVideoFile(activeVideoPath, workDir, {
          trimLeadingBlank,
          skipThumbnail: Boolean(activeThumbPath) || !autoThumbnail,
          thumbnailSeekSec,
        });
        activeVideoPath = res.videoPath;
        if (!activeThumbPath && res.thumbnailPath) activeThumbPath = res.thumbnailPath;
        if (res.durationSec > 0) activeDuration = res.durationSec;
        if (res.width > 0) activeWidth = res.width;
        if (res.height > 0) activeHeight = res.height;
      } catch (err) {
        if (transcode) throw err;
        // Synthetic unit-test fixtures or hosts without ffmpeg fall back cleanly.
      }
    }

    const videoBytes = await readFile(activeVideoPath);
    const videoSha = sha256Hex(videoBytes);
    const mediaType = activeVideoPath.endsWith('.webm') ? 'video/webm' : 'video/mp4';

    if (!dryRun && !activeThumbPath && autoThumbnail) {
      if (!tempThumbDir) tempThumbDir = await mkdtemp(join(tmpdir(), 'bx-e2e-thumb-'));
      const preferredSeek = thumbnailSeekSec != null && Number.isFinite(Number(thumbnailSeekSec))
        ? Number(thumbnailSeekSec)
        : (activeDuration > 0 ? Math.min(1, activeDuration / 2) : 1);
      const generated = generateVideoThumbnail(activeVideoPath, tempThumbDir, { seekSec: preferredSeek });
      if (generated) {
        const st = await stat(generated).catch(() => null);
        if (st && st.size > 0) activeThumbPath = generated;
      }
    }

    let thumbBytes = null;
    if (activeThumbPath) {
      const rawThumb = await readFile(activeThumbPath).catch(() => null);
      if (rawThumb && rawThumb.byteLength > 0) thumbBytes = rawThumb;
    }

    const preparePayload = {
      projectId: resolvedProjectId || 'dry-run-project',
      scenarioKey,
      title: title || scenarioKey,
      description,
      appSurface,
      primaryStateKind: normalizeStateKind(primaryStateKind),
      mediaType,
      byteSize: videoBytes.byteLength,
      sha256: videoSha,
      durationSec: activeDuration,
      ...(activeWidth ? { width: activeWidth } : {}),
      ...(activeHeight ? { height: activeHeight } : {}),
      ...(resolvedSha ? { commitSha: resolvedSha } : {}),
      ...(releaseVersion ? { releaseVersion } : {}),
      hasThumbnail: Boolean(thumbBytes),
      featureLinks,
    };

    if (dryRun) {
      return { ok: true, dryRun: true, preparePayload };
    }

    const auth = await resolveAuthContext({ mode: authMode, apiOrigin, mcpUrl, envFile, env, fetchImpl });

    const prepared = auth.mode === 'oidc'
      ? await postCiJson('/api/ci/v1/e2e-videos/prepare', preparePayload, auth, {
        idempotencyKey: `e2e-prep-${resolvedProjectId}-${scenarioKey}-${videoSha.slice(0, 12)}`,
        fetchImpl,
      })
      : await callWorkExecMcp('manage_feature_explainers', {
        action: 'prepare_e2e_video',
        ...preparePayload,
      }, auth, { fetchImpl });

    if (prepared.duplicate) {
      let thumbnailUploaded = false;
      if (prepared.thumbnailUploadNeeded && thumbBytes && prepared?.upload?.thumbnailUrl) {
        await putSignedBinary(prepared.upload.thumbnailUrl, thumbBytes, {
          contentType: 'image/png',
          auth,
          fetchImpl,
        });
        thumbnailUploaded = true;
      }
      return {
        ok: true,
        transport: auth.mode,
        duplicate: true,
        thumbnailUploaded,
        videoId: prepared.videoId,
        featureLinksCount: featureLinks.length,
      };
    }

    const contentUrl = prepared?.upload?.contentUrl;
    if (!contentUrl) {
      throw new Error(`e2e_prepare_missing_upload_url:${JSON.stringify(prepared)}`);
    }
    await putSignedBinary(contentUrl, videoBytes, { contentType: mediaType, auth, fetchImpl });

    let thumbnailUploaded = false;
    if (thumbBytes && prepared?.upload?.thumbnailUrl) {
      await putSignedBinary(prepared.upload.thumbnailUrl, thumbBytes, {
        contentType: 'image/png',
        auth,
        fetchImpl,
      });
      thumbnailUploaded = true;
    }

    const completed = auth.mode === 'oidc'
      ? await postCiJson('/api/ci/v1/e2e-videos/complete', {
        projectId: resolvedProjectId,
        videoId: prepared.videoId,
      }, auth, { fetchImpl })
      : await callWorkExecMcp('manage_feature_explainers', {
        action: 'complete_e2e_video',
        projectId: resolvedProjectId,
        videoId: prepared.videoId,
      }, auth, { fetchImpl });

    return {
      ok: true,
      transport: auth.mode,
      duplicate: false,
      thumbnailUploaded,
      videoId: prepared.videoId,
      featureLinksCount: featureLinks.length,
      completed,
    };
  } finally {
    if (tempThumbDir) {
      await rm(tempThumbDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const flags = new Set(['transcode', 'dry-run', 'json']);
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (!tok.startsWith('--')) throw new Error(`unexpected_arg:${tok}`);
    const eq = tok.indexOf('=');
    if (eq !== -1) opts[tok.slice(2, eq)] = tok.slice(eq + 1);
    else {
      const k = tok.slice(2);
      if (flags.has(k)) opts[k] = true;
      else if (rest[i + 1] !== undefined) opts[k] = rest[++i];
      else throw new Error(`missing_value:--${k}`);
    }
  }
  return { command, opts };
}

async function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log([
      'Usage:',
      '  baynex-e2e-sync parse --log <log-file> [--duration <sec>] [--surface <surface>]',
      '  baynex-e2e-sync upload --video <mp4> --log <log-file> [--scenario <key>] [--thumbnail <png>] [--transcode] [--project-id <id>] [--commit-sha <sha>] [--mode auto|oidc|mcp] [--api-origin <url>] [--mcp-url <url>] [--dry-run]',
    ].join('\n'));
    return;
  }
  const { command, opts } = parseCli(argv);
  const cwd = opts.target || process.cwd();

  if (command === 'parse') {
    if (!opts.log) throw new Error('missing_required:--log');
    const logText = await readFile(resolve(cwd, opts.log), 'utf8');
    const scenarios = parseE2eMarkers(logText, {
      videoDurationSec: opts.duration ? Number(opts.duration) : null,
      defaultSurface: opts.surface || 'default',
    });
    console.log(JSON.stringify({ ok: true, scenarios }, null, 2));
    return;
  }

  if (command === 'upload') {
    if (!opts.video) throw new Error('missing_required:--video');
    let scenario = null;
    if (opts.log) {
      const logText = await readFile(resolve(cwd, opts.log), 'utf8');
      const parsed = parseE2eMarkers(logText, {
        videoDurationSec: opts.duration ? Number(opts.duration) : null,
        defaultSurface: opts.surface || 'default',
      });
      scenario = opts.scenario
        ? parsed.find((s) => s.scenarioKey === opts.scenario)
        : parsed[0];
    }
    const featureLinks = scenario?.featureLinks?.length
      ? scenario.featureLinks
      : (opts.features
        ? String(opts.features).split(',').map((fk) => ({
          featureKey: fk.trim(),
          appSurface: opts.surface || 'default',
          stateKind: normalizeStateKind(opts['state-kind'] || 'normal'),
          stateLabel: opts['state-label'] || '通常',
          startSec: 0,
        }))
        : []);
    if (featureLinks.length === 0) {
      throw new Error('feature_links_required: provide --log with markers or --features <key1,key2>');
    }
    const result = await uploadE2eVideo({
      videoPath: opts.video,
      thumbnailPath: opts.thumbnail || null,
      scenarioKey: opts.scenario || scenario?.scenarioKey || basename(opts.video, '.mp4'),
      title: opts.title || scenario?.title || opts.scenario || basename(opts.video, '.mp4'),
      description: opts.description || scenario?.description || '',
      appSurface: opts.surface || scenario?.appSurface || 'default',
      primaryStateKind: opts['state-kind'] || scenario?.primaryStateKind || 'normal',
      durationSec: opts.duration ? Number(opts.duration) : (scenario?.durationSec || 0),
      featureLinks,
      projectId: opts['project-id'] || null,
      commitSha: opts['commit-sha'] || null,
      releaseVersion: opts['release-version'] || null,
      manifestPath: opts.manifest || DEFAULT_MANIFEST_PATH,
      repoRoot: cwd,
      transcode: Boolean(opts.transcode),
      authMode: opts.mode || 'auto',
      apiOrigin: opts['api-origin'] || DEFAULT_API_ORIGIN,
      mcpUrl: opts['mcp-url'] || '',
      envFile: opts['env-file'] || '',
      dryRun: Boolean(opts['dry-run']),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error(`unknown_command:${command}`);
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 2;
  });
}
