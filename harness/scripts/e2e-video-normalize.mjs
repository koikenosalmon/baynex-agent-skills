// Shared E2E video blank-intro detection, safe frame-accurate trimming,
// H.264/yuv420p/+faststart MP4 normalization, and non-blank PNG thumbnail selection.
// Used by the batch repair CLI, Baynex E2E upload sync, and thumbnail backfill.
// Zero external dependencies beyond Node built-ins and ffmpeg/ffprobe.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

export const DEFAULT_SAMPLE_WIDTH = 80;
export const DEFAULT_SAMPLE_HEIGHT = 80;
export const DEFAULT_MAX_VIDEO_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_TRIM_SEC = 30;
export const DEFAULT_MAX_TRIM_RATIO = 0.85;
export const DEFAULT_MIN_REMAINING_SEC = 0.5;

const round2 = (n) => Number(Number(n).toFixed(2));

/**
 * Pure pixel analyzer for an RGB24 frame.
 * Distinguishes pure-white and Playwright white+gray-band blank frames from
 * real light-themed UI pages (which have crisp text/icons across many rows).
 *
 * Measured separation on real Baynex & AI Lesson recordings (80x80 RGB24):
 * - Blank white / white+gray band: activeRows=0..2, horizEdges=0, uniqueBuckets=1..6
 * - Real light-theme UI page:      activeRows=21..70, horizEdges=150..1023, uniqueBuckets=23..217
 */
export function analyzeRgbFrame(raw, offset, width, height) {
  const totalPx = width * height;
  if (!raw || totalPx <= 0 || offset < 0 || offset + totalPx * 3 > raw.length) {
    return {
      blank: false,
      activeRows: 0,
      horizEdges: 0,
      vertEdges: 0,
      uniqueBuckets: 0,
      whiteFrac: 0,
      neutralGrayFrac: 0,
      contentScore: 0,
    };
  }

  let activeRows = 0;
  let horizEdges = 0;
  let vertEdges = 0;
  let whitePx = 0;
  let neutralGrayPx = 0;
  const buckets = new Set();

  for (let y = 0; y < height; y += 1) {
    let rowMinLuma = 255;
    let rowMaxLuma = 0;
    const rowOff = offset + y * width * 3;
    for (let x = 0; x < width; x += 1) {
      const i = rowOff + x * 3;
      const r = raw[i];
      const g = raw[i + 1];
      const b = raw[i + 2];
      const luma = r * 0.299 + g * 0.587 + b * 0.114;
      if (luma < rowMinLuma) rowMinLuma = luma;
      if (luma > rowMaxLuma) rowMaxLuma = luma;

      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const sat = maxC - minC;

      if (r >= 240 && g >= 240 && b >= 240) {
        whitePx += 1;
      } else if (sat <= 16 && luma >= 100 && luma <= 245) {
        neutralGrayPx += 1;
      }

      buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));

      if (x + 1 < width) {
        const j = i + 3;
        const dr = Math.abs(r - raw[j]);
        const dg = Math.abs(g - raw[j + 1]);
        const db = Math.abs(b - raw[j + 2]);
        if (dr > 16 || dg > 16 || db > 16) horizEdges += 1;
      }
      if (y + 1 < height) {
        const j = i + width * 3;
        const dr = Math.abs(r - raw[j]);
        const dg = Math.abs(g - raw[j + 1]);
        const db = Math.abs(b - raw[j + 2]);
        if (dr > 16 || dg > 16 || db > 16) vertEdges += 1;
      }
    }
    if (rowMaxLuma - rowMinLuma > 12) activeRows += 1;
  }

  const whiteFrac = whitePx / totalPx;
  const neutralGrayFrac = neutralGrayPx / totalPx;
  const uniqueBuckets = buckets.size;

  const blank = (whiteFrac + neutralGrayFrac >= 0.90)
    && (whiteFrac >= 0.50)
    && (activeRows <= 3)
    && (horizEdges <= 12)
    && (uniqueBuckets <= 12);

  // Content richness score for choosing clear, representative non-blank thumbnails.
  const contentScore = blank
    ? 0
    : Math.round(activeRows * 12 + horizEdges * 1.5 + Math.min(uniqueBuckets, 200) * 4);

  return {
    blank,
    activeRows,
    horizEdges,
    vertEdges,
    uniqueBuckets,
    whiteFrac: Number(whiteFrac.toFixed(4)),
    neutralGrayFrac: Number(neutralGrayFrac.toFixed(4)),
    contentScore,
  };
}

/**
 * Checks whether an MP4 buffer has its `moov` atom before `mdat` (web faststart).
 */
export function hasFaststartMoovBeforeMdat(bytes) {
  if (!bytes || bytes.length < 16) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let moovOffset = -1;
  let mdatOffset = -1;
  let guard = 0;
  while (offset + 8 <= bytes.length && guard < 1000) {
    guard += 1;
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    if (size === 1) {
      if (offset + 16 > bytes.length) break;
      size = Number(view.getBigUint64(offset + 8));
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < 8 || offset + size > bytes.length) break;
    if (type === 'moov' && moovOffset < 0) moovOffset = offset;
    if (type === 'mdat' && mdatOffset < 0) mdatOffset = offset;
    if (moovOffset >= 0 && mdatOffset >= 0) break;
    offset += size;
  }
  return moovOffset >= 0 && (mdatOffset < 0 || moovOffset < mdatOffset);
}

/**
 * Probes a video file's primary video stream and container metadata using ffprobe.
 */
export function probeVideo(filePath, {
  timeoutMs = 15_000,
  spawnImpl = spawnSync,
} = {}) {
  const res = spawnImpl('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,pix_fmt,width,height:format=duration,size,format_name',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8', timeout: timeoutMs });

  if (res?.error?.code === 'ENOENT') {
    throw new Error('ffprobe_not_found');
  }
  if (res?.error) {
    throw new Error(`ffprobe_failed:${res.error.message}`);
  }
  if (res?.status !== 0) {
    throw new Error(`ffprobe_exit_${res?.status ?? 'unknown'}:${String(res?.stderr || '').slice(-200)}`);
  }

  const parsed = JSON.parse(res.stdout || '{}');
  const stream = parsed.streams?.[0] || null;
  const format = parsed.format || null;
  if (!stream || !stream.width || !stream.height) {
    throw new Error(`unplayable_video_stream:${basename(filePath)}`);
  }
  const durationSec = Number(format?.duration || 0);
  return {
    codec: stream.codec_name || 'unknown',
    pixFmt: stream.pix_fmt || 'unknown',
    width: Number(stream.width),
    height: Number(stream.height),
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? round2(durationSec) : 0,
    sizeBytes: Number(format?.size || 0),
    formatName: format?.format_name || 'unknown',
  };
}

/**
 * Samples RGB24 frames via ffmpeg at `fps` starting at `startSec` for `maxSec`.
 */
export function sampleRgbFrames(filePath, {
  startSec = 0,
  maxSec = 30,
  fps = 10,
  width = DEFAULT_SAMPLE_WIDTH,
  height = DEFAULT_SAMPLE_HEIGHT,
  timeoutMs = 30_000,
  spawnImpl = spawnSync,
} = {}) {
  const safeStart = Math.max(0, Number(startSec) || 0);
  const safeMax = Math.max(0.2, Number(maxSec) || 30);
  const safeFps = Math.max(0.5, Math.min(30, Number(fps) || 10));
  const args = [
    '-v', 'error',
    '-i', filePath,
    ...(safeStart > 0 ? ['-ss', String(safeStart)] : []),
    '-t', String(safeMax),
    '-vf', `fps=${safeFps},scale=${width}:${height}`,
    '-f', 'rawvideo',
    '-pix_fmt', 'rgb24',
    '-',
  ];
  const res = spawnImpl('ffmpeg', args, {
    encoding: 'buffer',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res?.error?.code === 'ENOENT') return null;
  if (res?.status !== 0 || !res?.stdout || res.stdout.length === 0) return [];

  const raw = res.stdout;
  const frameSize = width * height * 3;
  const count = Math.floor(raw.length / frameSize);
  const frames = [];
  for (let idx = 0; idx < count; idx += 1) {
    const t = round2(safeStart + idx / safeFps);
    frames.push({
      t,
      ...analyzeRgbFrame(raw, idx * frameSize, width, height),
    });
  }
  return frames;
}

/**
 * Detects leading blank white or white+gray-band frames and applies safety guards
 * so intentional all-blank recordings or nearly-all-blank clips are never destroyed.
 */
export function detectLeadingBlankDuration(filePath, {
  durationSec = 0,
  maxScanSec = DEFAULT_MAX_TRIM_SEC,
  fps = 10,
  maxTrimRatio = DEFAULT_MAX_TRIM_RATIO,
  maxTrimSec = DEFAULT_MAX_TRIM_SEC,
  minRemainingSec = DEFAULT_MIN_REMAINING_SEC,
  timeoutMs = 30_000,
  spawnImpl = spawnSync,
} = {}) {
  const safeDuration = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
    ? Number(durationSec)
    : 0;
  const scanLimit = safeDuration > 0 ? Math.min(safeDuration, maxScanSec) : maxScanSec;
  const frames = sampleRgbFrames(filePath, {
    startSec: 0,
    maxSec: scanLimit,
    fps,
    timeoutMs,
    spawnImpl,
  });

  if (frames === null) {
    return {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: null,
      allBlank: false,
      scannedFrames: 0,
      fps,
      reason: 'ffmpeg_not_found',
    };
  }
  if (frames.length === 0) {
    return {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: null,
      allBlank: false,
      scannedFrames: 0,
      fps,
      reason: 'no_frames_sampled',
    };
  }

  if (!frames[0].blank) {
    return {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: 0,
      allBlank: false,
      scannedFrames: frames.length,
      fps,
      reason: 'starts_with_content',
    };
  }

  const firstOk = frames.find((f) => !f.blank) || null;
  if (!firstOk) {
    return {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: null,
      allBlank: true,
      scannedFrames: frames.length,
      fps,
      reason: 'all_blank_guard',
    };
  }

  const cutSec = round2(firstOk.t);
  if (cutSec > maxTrimSec) {
    return {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: cutSec,
      allBlank: false,
      scannedFrames: frames.length,
      fps,
      reason: 'exceeds_max_trim_sec',
    };
  }
  if (safeDuration > 0 && (cutSec / safeDuration > maxTrimRatio || safeDuration - cutSec < minRemainingSec)) {
    return {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: cutSec,
      allBlank: false,
      scannedFrames: frames.length,
      fps,
      reason: 'exceeds_trim_ratio_guard',
    };
  }

  return {
    leadingBlankSec: cutSec,
    trimApplied: cutSec > 0,
    firstNonBlankSec: cutSec,
    allBlank: false,
    scannedFrames: frames.length,
    fps,
    reason: 'trimmed_leading_blank',
  };
}

/**
 * Picks a non-blank, visually representative thumbnail timestamp (seconds).
 * Never selects a blank white / white+gray frame if any rendered frame exists.
 */
export function pickBestThumbnailSeekSec(filePath, {
  durationSec = 0,
  preferredSeekSec = 1,
  maxScanSec = 12,
  fps = 4,
  timeoutMs = 30_000,
  spawnImpl = spawnSync,
} = {}) {
  const safeDuration = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
    ? Number(durationSec)
    : 0;
  const fallbackSeek = safeDuration > 0
    ? round2(Math.max(0, Math.min(preferredSeekSec, safeDuration / 2)))
    : Math.max(0, round2(preferredSeekSec));

  const scanLimit = safeDuration > 0 ? Math.min(safeDuration, maxScanSec) : maxScanSec;
  const frames = sampleRgbFrames(filePath, {
    startSec: 0,
    maxSec: scanLimit,
    fps,
    timeoutMs,
    spawnImpl,
  });

  if (!frames || frames.length === 0) {
    return {
      seekSec: fallbackSeek,
      selectedBlank: false,
      sampledCount: 0,
      nonBlankCount: 0,
      firstNonBlankSec: null,
      contentScore: 0,
      reason: 'sample_unavailable_fallback',
    };
  }

  const nonBlank = frames.filter((f) => !f.blank);
  if (nonBlank.length === 0) {
    return {
      seekSec: fallbackSeek,
      selectedBlank: true,
      sampledCount: frames.length,
      nonBlankCount: 0,
      firstNonBlankSec: null,
      contentScore: 0,
      reason: 'all_sampled_frames_blank',
    };
  }

  const best = nonBlank.reduce((acc, cur) => (cur.contentScore > acc.contentScore ? cur : acc), nonBlank[0]);
  // Prefer a frame near preferredSeekSec only if it is genuinely rich (prevents
  // grabbing mid-fade or sparse loading frames when a full UI screen follows).
  const preferredFrame = nonBlank.reduce((closest, cur) => (
    Math.abs(cur.t - preferredSeekSec) < Math.abs(closest.t - preferredSeekSec) ? cur : closest
  ), nonBlank[0]);

  const usePreferred = Math.abs(preferredFrame.t - preferredSeekSec) <= 0.75
    && preferredFrame.contentScore >= best.contentScore * 0.65;
  const chosen = usePreferred ? preferredFrame : best;

  return {
    seekSec: round2(chosen.t),
    selectedBlank: false,
    sampledCount: frames.length,
    nonBlankCount: nonBlank.length,
    firstNonBlankSec: round2(nonBlank[0].t),
    contentScore: chosen.contentScore,
    reason: usePreferred ? 'preferred_non_blank' : 'best_non_blank',
  };
}

/**
 * Generates an aspect-preserving PNG thumbnail at a chosen timestamp, falling back
 * to frame 0 if seeking yields no output.
 */
export function extractThumbnailPng(inputPath, outputPath, {
  seekSec = 0,
  maxWidth = 540,
  maxHeight = 960,
  timeoutMs = 30_000,
  spawnImpl = spawnSync,
  fileExists = existsSync,
  fileSize = (p) => statSync(p).size,
} = {}) {
  const scaleFilter = `scale=${maxWidth}:${maxHeight}:force_original_aspect_ratio=decrease`;
  const safeSeek = Number.isFinite(Number(seekSec)) && Number(seekSec) > 0
    ? round2(Number(seekSec))
    : 0;

  const attempts = safeSeek > 0
    ? [
      ['-y', '-ss', String(safeSeek), '-i', inputPath, '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outputPath],
      ['-y', '-i', inputPath, '-ss', String(safeSeek), '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outputPath],
      ['-y', '-i', inputPath, '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outputPath],
    ]
    : [
      ['-y', '-i', inputPath, '-frames:v', '1', '-update', '1', '-vf', scaleFilter, outputPath],
    ];

  for (const args of attempts) {
    const res = spawnImpl('ffmpeg', args, { encoding: 'utf8', timeout: timeoutMs });
    if (res?.error?.code === 'ENOENT') return null;
    if (res?.status === 0 && fileExists(outputPath) && fileSize(outputPath) > 0) {
      return outputPath;
    }
  }
  return null;
}

/**
 * Normalizes an E2E recording to H.264 / yuv420p / +faststart MP4 with safe
 * leading-blank frame trimming and a non-blank PNG thumbnail.
 */
export async function normalizeE2eVideoFile(inputPath, outputDir, {
  outputStem = null,
  maxBytes = DEFAULT_MAX_VIDEO_BYTES,
  trimLeadingBlank = true,
  maxTrimSec = DEFAULT_MAX_TRIM_SEC,
  maxTrimRatio = DEFAULT_MAX_TRIM_RATIO,
  minRemainingSec = DEFAULT_MIN_REMAINING_SEC,
  maxWidth = 1280,
  maxHeight = 1280,
  crf = 26,
  preset = 'fast',
  thumbnailMaxWidth = 540,
  thumbnailMaxHeight = 960,
  thumbnailSeekSec = null,
  skipThumbnail = false,
  timeoutMs = 120_000,
  probeTimeoutMs = 15_000,
  spawnImpl = spawnSync,
} = {}) {
  await mkdir(outputDir, { recursive: true });
  const rawStem = outputStem || basename(inputPath).replace(/\.(mp4|webm|mov|mkv)$/i, '');
  const safeStem = String(rawStem).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120) || 'video';
  const outMp4 = join(outputDir, `${safeStem}.mp4`);
  const outThumb = join(outputDir, `${safeStem}.thumb.png`);

  const sourceProbe = probeVideo(inputPath, { timeoutMs: probeTimeoutMs, spawnImpl });
  const sourceBytes = await readFile(inputPath);
  const sourceFaststart = inputPath.toLowerCase().endsWith('.mp4') && hasFaststartMoovBeforeMdat(sourceBytes);

  const trim = trimLeadingBlank
    ? detectLeadingBlankDuration(inputPath, {
      durationSec: sourceProbe.durationSec,
      maxTrimSec,
      maxTrimRatio,
      minRemainingSec,
      timeoutMs: Math.min(timeoutMs, 45_000),
      spawnImpl,
    })
    : {
      leadingBlankSec: 0,
      trimApplied: false,
      firstNonBlankSec: null,
      allBlank: false,
      scannedFrames: 0,
      reason: 'trim_disabled',
    };

  const needsTranscode = trim.trimApplied
    || !inputPath.toLowerCase().endsWith('.mp4')
    || sourceProbe.codec !== 'h264'
    || sourceProbe.pixFmt !== 'yuv420p'
    || sourceBytes.byteLength > maxBytes;
  const needsRemux = !needsTranscode && !sourceFaststart;

  let activeVideoPath = inputPath;
  let finalBytes = sourceBytes;
  let mode = 'unchanged';

  if (needsTranscode) {
    const scaleFilter = sourceProbe.width > maxWidth || sourceProbe.height > maxHeight
      ? `scale='min(${maxWidth},iw)':'min(${maxHeight},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`
      : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
    // Output-side -ss after -i guarantees frame-accurate trimming on VP8 WebM and keyframe-sparse MP4.
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      ...(trim.trimApplied && trim.leadingBlankSec > 0 ? ['-ss', String(trim.leadingBlankSec)] : []),
      '-an',
      '-vf', scaleFilter,
      '-c:v', 'libx264',
      '-preset', preset,
      '-crf', String(crf),
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outMp4,
    ];
    const enc = spawnImpl('ffmpeg', args, { encoding: 'utf8', timeout: timeoutMs });
    if (enc?.error?.code === 'ENOENT') throw new Error('ffmpeg_not_found');
    if (enc?.status !== 0) {
      throw new Error(`ffmpeg_transcode_failed:${String(enc?.stderr || enc?.error?.message || `exit_${enc?.status}`).slice(-300)}`);
    }
    activeVideoPath = outMp4;
    finalBytes = await readFile(outMp4);
    mode = trim.trimApplied ? 'trimmed_and_transcoded' : 'transcoded';
  } else if (needsRemux) {
    const remux = spawnImpl('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-an',
      '-c:v', 'copy',
      '-movflags', '+faststart',
      outMp4,
    ], { encoding: 'utf8', timeout: Math.min(timeoutMs, 60_000) });
    if (remux?.error?.code === 'ENOENT') throw new Error('ffmpeg_not_found');
    if (remux?.status !== 0) {
      throw new Error(`ffmpeg_remux_failed:${String(remux?.stderr || remux?.error?.message || `exit_${remux?.status}`).slice(-300)}`);
    }
    activeVideoPath = outMp4;
    finalBytes = await readFile(outMp4);
    mode = 'remuxed_faststart';
  }

  if (finalBytes.byteLength === 0 || finalBytes.byteLength > maxBytes) {
    throw new Error(`normalized_video_size_out_of_bounds:${finalBytes.byteLength}`);
  }

  const outputProbe = activeVideoPath === inputPath
    ? sourceProbe
    : probeVideo(activeVideoPath, { timeoutMs: probeTimeoutMs, spawnImpl });

  let postTrimFirstFrameBlank = null;
  if (trim.trimApplied) {
    const postCheck = sampleRgbFrames(activeVideoPath, {
      startSec: 0,
      maxSec: 0.4,
      fps: 5,
      timeoutMs: 15_000,
      spawnImpl,
    });
    if (postCheck && postCheck.length > 0) {
      postTrimFirstFrameBlank = Boolean(postCheck[0].blank);
    }
  }

  let thumbnail = null;
  let thumbnailPath = null;
  let thumbnailBytes = 0;
  if (!skipThumbnail) {
    const preferred = thumbnailSeekSec != null && Number.isFinite(Number(thumbnailSeekSec))
      ? Number(thumbnailSeekSec)
      : (outputProbe.durationSec > 0 ? Math.min(1, outputProbe.durationSec / 2) : 0);
    thumbnail = pickBestThumbnailSeekSec(activeVideoPath, {
      durationSec: outputProbe.durationSec,
      preferredSeekSec: preferred,
      timeoutMs: 30_000,
      spawnImpl,
    });
    const generated = extractThumbnailPng(activeVideoPath, outThumb, {
      seekSec: thumbnail.seekSec,
      maxWidth: thumbnailMaxWidth,
      maxHeight: thumbnailMaxHeight,
      timeoutMs: 30_000,
      spawnImpl,
    });
    if (generated) {
      thumbnailPath = generated;
      thumbnailBytes = statSync(generated).size;
    }
  }

  const sha256 = createHash('sha256').update(finalBytes).digest('hex');
  return {
    mode,
    changed: mode !== 'unchanged',
    videoPath: activeVideoPath,
    mediaType: 'video/mp4',
    byteSize: finalBytes.byteLength,
    sha256,
    durationSec: outputProbe.durationSec,
    width: outputProbe.width,
    height: outputProbe.height,
    thumbnailPath,
    thumbnailBytes,
    thumbnail,
    trim,
    postTrimFirstFrameBlank,
    sourceProbe,
    outputProbe,
  };
}
