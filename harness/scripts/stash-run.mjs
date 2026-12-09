#!/usr/bin/env node
/**
 * Strands Stash-inspired Progressive Disclosure CLI & library.
 *
 * Isolates verbose command output into `.harness-stash/` on disk and returns
 * a compact preview + file path + drill-down hints to keep LLM context lean.
 * Zero external dependencies (Node.js built-ins only) for portable harness use.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_STASH_DIR = '.harness-stash';
export const METRICS_FILENAME = 'metrics.jsonl';
export const DEFAULT_MAX_BYTES = 4096;
export const DEFAULT_MAX_LINES = 60;
export const DEFAULT_TTL_DAYS = 7;
export const DEFAULT_MAX_TOTAL_MB = 50;
export const DEFAULT_HEAD_LINES = 6;
export const DEFAULT_TAIL_LINES = 6;
export const DEFAULT_ERROR_LINES = 8;
export const DEFAULT_MAX_PREVIEW_BYTES = 1536;
export const MAX_LINE_PREVIEW_CHARS = 160;
export const MAX_METRICS_BYTES = 5 * 1024 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const ALLOWED_EXTS = new Set(['log', 'json', 'md', 'txt']);

const NOTABLE_LINE_RE = /\b(?:error|err|fail(?:ed|ure)?|not ok|exception|fatal|critical|warn(?:ing)?|panic|traceback|assertionerror)\b/i;

const SECRET_REPLACEMENTS = [
  [
    /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  ],
  [/(Authorization\s*:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_OPENAI_KEY]'],
  [/\bsk_live_[A-Za-z0-9]{16,}\b/g, '[REDACTED_STRIPE_KEY]'],
  [/\bAKIA[A-Z0-9]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [
    /(["']?(?:oauth_token|api_token|api_key|access_token|refresh_token|client_secret|secret_key|auth_token|private_key|password|passwd)["']?\s*[:=]\s*["']?)([^\s"',;}{]{12,})(["']?)/gi,
    (match, prefix, value, suffix) => {
      if (/^(?:\[?REDACTED|YOUR_|PLACEHOLDER|EXAMPLE|DUMMY|<|\$\{)/i.test(value)) {
        return match;
      }
      return `${prefix}[REDACTED]${suffix}`;
    },
  ],
];

const round2 = (value) => Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;

export function maskSecrets(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function sanitizeSlug(input, fallback = 'cmd') {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

export function countLines(text) {
  if (!text) return 0;
  const parts = text.split(/\r?\n/);
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

export function formatBytes(bytes) {
  const n = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(2)}MB`;
}

export function detectOutputFormat(text, explicitExt = null) {
  if (explicitExt) {
    const normalized = String(explicitExt).replace(/^\./, '').toLowerCase();
    if (!ALLOWED_EXTS.has(normalized)) {
      throw new Error(`unsupported_ext:${explicitExt} (expected ${[...ALLOWED_EXTS].join('|')})`);
    }
    return { ext: normalized, parsedJson: null };
  }
  const trimmed = String(text || '').trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsedJson = JSON.parse(trimmed);
      return { ext: 'json', parsedJson };
    } catch {
      // Not valid JSON; fall through.
    }
  }
  if (!/^TAP version\b/i.test(trimmed) && /^#\s+\S/m.test(trimmed) && /^#{2,3}\s+\S/m.test(trimmed)) {
    return { ext: 'md', parsedJson: null };
  }
  return { ext: 'log', parsedJson: null };
}

function truncateLine(line, maxChars = MAX_LINE_PREVIEW_CHARS) {
  const clean = String(line ?? '').replace(/\r$/, '');
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(16, maxChars - 14))}...(+${clean.length - maxChars + 14}c)`;
}

function summarizeJsonStructure(parsed) {
  if (parsed === null || typeof parsed !== 'object') {
    return `json: primitive (${typeof parsed})`;
  }
  if (Array.isArray(parsed)) {
    const sampleKeys = parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0])
      ? Object.keys(parsed[0]).slice(0, 8)
      : [];
    return `json: array(len=${parsed.length})${sampleKeys.length ? ` itemKeys=[${sampleKeys.join(', ')}]` : ''}`;
  }
  const keys = Object.keys(parsed);
  const keyList = keys.slice(0, 12).join(', ') + (keys.length > 12 ? `, ...(+${keys.length - 12})` : '');
  const highlights = [];
  for (const field of ['ok', 'status', 'mode', 'service', 'error', 'revision']) {
    if (parsed[field] !== undefined && (typeof parsed[field] !== 'object' || parsed[field] === null)) {
      highlights.push(`${field}=${JSON.stringify(parsed[field])}`);
    }
  }
  for (const listField of ['errors', 'warnings', 'findings', 'failures', 'violations', 'projects', 'items']) {
    if (Array.isArray(parsed[listField])) {
      highlights.push(`${listField}=${parsed[listField].length}`);
    }
  }
  if (parsed.summary && typeof parsed.summary === 'object' && !Array.isArray(parsed.summary)) {
    const summarySnippet = JSON.stringify(parsed.summary);
    if (summarySnippet.length <= 220) {
      highlights.push(`summary=${summarySnippet}`);
    }
  }
  const parts = [`json: object keys=[${keyList}]`];
  if (highlights.length) parts.push(`highlights: ${highlights.join(' ')}`);
  return parts.join('\n');
}

function quoteShellPath(filePath) {
  return /[\s"'$`\\]/.test(filePath) ? `'${filePath.replace(/'/g, "'\\''")}'` : filePath;
}

export function buildProgressiveSummary({
  label,
  exitCode = 0,
  durationMs = 0,
  rawText,
  rawBytes,
  rawLines,
  displayPath,
  ext = 'log',
  parsedJson = null,
  headLines = DEFAULT_HEAD_LINES,
  tailLines = DEFAULT_TAIL_LINES,
  errorLines = DEFAULT_ERROR_LINES,
  maxPreviewBytes = DEFAULT_MAX_PREVIEW_BYTES,
}) {
  const safePath = quoteShellPath(displayPath);
  const header = `[harness-stash] label=${label} exit=${exitCode} duration=${durationMs}ms raw=${rawBytes}B (${formatBytes(rawBytes)}, ${rawLines} lines) -> ${displayPath}`;

  const inspectHint = ext === 'json'
    ? `Inspect: jq 'keys' ${safePath} | jq '.summary // .errors // .findings // .' ${safePath} | sed -n '1,80p' ${safePath}`
    : `Inspect: grep -nE 'ERROR|FAIL|WARN|not ok' ${safePath} | sed -n '1,80p' ${safePath} | tail -n 60 ${safePath}`;

  const lines = rawText ? rawText.split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const sections = [];

  if (ext === 'json') {
    let parsed = parsedJson;
    if (parsed === null && rawText) {
      try {
        parsed = JSON.parse(rawText.trim());
      } catch {
        parsed = null;
      }
    }
    if (parsed !== null) {
      sections.push(summarizeJsonStructure(parsed));
    }
  } else if (ext === 'md') {
    const headings = [];
    for (let i = 0; i < lines.length && headings.length < 10; i++) {
      if (/^#{1,3}\s+\S/.test(lines[i])) {
        headings.push(`L${i + 1}: ${truncateLine(lines[i], 120)}`);
      }
    }
    if (headings.length) {
      sections.push(`--- outline (${headings.length} headings) ---\n${headings.join('\n')}`);
    }
  }

  const headCount = Math.min(Math.max(0, headLines), lines.length);
  const tailStart = Math.max(headCount, lines.length - Math.max(0, tailLines));

  if (headCount > 0) {
    const headBlock = lines.slice(0, headCount).map((l) => truncateLine(l)).join('\n');
    sections.push(`--- head (${headCount} lines) ---\n${headBlock}`);
  }

  if (errorLines > 0 && tailStart > headCount) {
    const notable = [];
    const seen = new Set();
    for (let i = headCount; i < tailStart && notable.length < errorLines; i++) {
      const line = lines[i];
      if (!NOTABLE_LINE_RE.test(line)) continue;
      const trimmed = line.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      notable.push(`L${i + 1}: ${truncateLine(line)}`);
    }
    if (notable.length) {
      sections.push(`--- notable (${notable.length} matches) ---\n${notable.join('\n')}`);
    }
  }

  if (tailStart < lines.length) {
    const omitted = tailStart - headCount;
    const tailBlock = lines.slice(tailStart).map((l) => truncateLine(l)).join('\n');
    const omitNote = omitted > 0 ? ` (${omitted} lines omitted)` : '';
    sections.push(`--- tail (${lines.length - tailStart} lines)${omitNote} ---\n${tailBlock}`);
  }

  const footer = inspectHint;
  const full = [header, ...sections, footer].join('\n') + '\n';
  const effectiveMaxBytes = rawBytes >= 2400
    ? Math.min(maxPreviewBytes, Math.max(640, Math.floor(rawBytes * 0.25)))
    : maxPreviewBytes;

  if (Buffer.byteLength(full, 'utf8') <= effectiveMaxBytes) {
    return full;
  }

  // Fit strictly within effectiveMaxBytes while always preserving header + footer.
  const baseOverhead = Buffer.byteLength(`${header}\n${footer}\n`, 'utf8') + 32;
  const bodyBudget = Math.max(128, effectiveMaxBytes - baseOverhead);
  const joinedBody = sections.join('\n');
  const bodyBuf = Buffer.from(joinedBody, 'utf8');
  let clipped = bodyBuf.subarray(0, bodyBudget).toString('utf8');
  // Avoid cutting mid-UTF8-sequence or mid-line when possible.
  clipped = clipped.replace(/\uFFFD+$/, '');
  const lastNl = clipped.lastIndexOf('\n');
  if (lastNl > 64) clipped = clipped.slice(0, lastNl);
  return `${header}\n${clipped}\n... (preview truncated; see full output in ${displayPath})\n${footer}\n`;
}

function makeTimestampSlug(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\./g, '').replace(/Z$/, 'Z');
}

async function rotateMetricsIfNeeded(metricsPath, maxBytes = MAX_METRICS_BYTES) {
  const info = await stat(metricsPath).catch(() => null);
  if (!info || info.size <= maxBytes) return { rotated: false, bytes: info?.size ?? 0 };
  const raw = await readFile(metricsPath, 'utf8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const keepCount = Math.max(1, Math.floor(lines.length / 2));
  const kept = `${lines.slice(lines.length - keepCount).join('\n')}\n`;
  const tmpPath = `${metricsPath}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  await writeFile(tmpPath, kept, 'utf8');
  await rename(tmpPath, metricsPath);
  return { rotated: true, bytes: Buffer.byteLength(kept, 'utf8'), keptLines: keepCount };
}

export async function pruneStashDir({
  stashDir = DEFAULT_STASH_DIR,
  cwd = process.cwd(),
  ttlDays = DEFAULT_TTL_DAYS,
  maxTotalMb = DEFAULT_MAX_TOTAL_MB,
  nowMs = Date.now(),
  dryRun = false,
} = {}) {
  const absDir = resolve(cwd, stashDir);
  const dirInfo = await stat(absDir).catch(() => null);
  if (!dirInfo || !dirInfo.isDirectory()) {
    return {
      ok: true,
      stashDir: absDir,
      dryRun,
      deletedByTtl: [],
      deletedBySize: [],
      deletedCount: 0,
      freedBytes: 0,
      remainingFiles: 0,
      remainingBytes: 0,
      metricsBytes: 0,
    };
  }

  const entries = await readdir(absDir, { withFileTypes: true });
  const files = [];
  let metricsBytes = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const absPath = join(absDir, entry.name);
    const info = await lstat(absPath).catch(() => null);
    if (!info || !info.isFile()) continue;
    if (entry.name === METRICS_FILENAME) {
      metricsBytes = info.size;
      continue;
    }
    if (entry.name.startsWith('.')) continue;
    files.push({
      name: entry.name,
      absPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
    });
  }

  const cutoffMs = ttlDays > 0 ? nowMs - ttlDays * DAY_MS : -Infinity;
  const maxTotalBytes = Math.max(0, maxTotalMb) * 1024 * 1024;

  const deletedByTtl = [];
  const keptAfterTtl = [];
  let freedBytes = 0;

  for (const file of files) {
    if (ttlDays > 0 && file.mtimeMs < cutoffMs) {
      if (!dryRun) await unlink(file.absPath).catch(() => {});
      deletedByTtl.push(file.name);
      freedBytes += file.size;
    } else {
      keptAfterTtl.push(file);
    }
  }

  // Sort oldest first so size pruning evicts oldest stashed artifacts.
  keptAfterTtl.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let totalBytes = keptAfterTtl.reduce((sum, f) => sum + f.size, 0);
  const deletedBySize = [];
  const remaining = [];

  for (const file of keptAfterTtl) {
    if (totalBytes > maxTotalBytes) {
      if (!dryRun) await unlink(file.absPath).catch(() => {});
      deletedBySize.push(file.name);
      freedBytes += file.size;
      totalBytes -= file.size;
    } else {
      remaining.push(file);
    }
  }

  if (!dryRun && metricsBytes > MAX_METRICS_BYTES) {
    const rot = await rotateMetricsIfNeeded(join(absDir, METRICS_FILENAME));
    metricsBytes = rot.bytes;
  }

  return {
    ok: true,
    stashDir: absDir,
    dryRun,
    deletedByTtl,
    deletedBySize,
    deletedCount: deletedByTtl.length + deletedBySize.length,
    freedBytes,
    remainingFiles: remaining.length,
    remainingBytes: totalBytes,
    metricsBytes,
  };
}

export async function stashOutput({
  output,
  stdout = null,
  stderr = null,
  label = 'cmd',
  command = '',
  exitCode = 0,
  durationMs = 0,
  cwd = process.cwd(),
  stashDir = DEFAULT_STASH_DIR,
  maxBytes = DEFAULT_MAX_BYTES,
  maxLines = DEFAULT_MAX_LINES,
  headLines = DEFAULT_HEAD_LINES,
  tailLines = DEFAULT_TAIL_LINES,
  errorLines = DEFAULT_ERROR_LINES,
  maxPreviewBytes = DEFAULT_MAX_PREVIEW_BYTES,
  ext = null,
  forceStash = false,
  noStash = false,
  ttlDays = DEFAULT_TTL_DAYS,
  maxTotalMb = DEFAULT_MAX_TOTAL_MB,
  noPrune = false,
  noMetrics = false,
  now = new Date(),
} = {}) {
  const combinedRaw = typeof output === 'string'
    ? output
    : `${typeof stdout === 'string' ? stdout : ''}${typeof stderr === 'string' ? stderr : ''}`;
  const rawBytes = Buffer.byteLength(combinedRaw, 'utf8');
  const rawLines = countLines(combinedRaw);
  const shouldStash = !noStash && (forceStash || rawBytes > maxBytes || rawLines > maxLines);

  const absStashDir = resolve(cwd, stashDir);
  const slug = sanitizeSlug(label);
  let stashed = false;
  let stashPath = null;
  let displayPath = null;
  let returnedText = combinedRaw;
  let detectedExt = null;

  if (shouldStash) {
    await mkdir(absStashDir, { recursive: true });
    const maskedFull = maskSecrets(combinedRaw);
    const detected = detectOutputFormat(maskedFull, ext);
    detectedExt = detected.ext;
    const stamp = makeTimestampSlug(now);
    const nonce = randomBytes(2).toString('hex');
    const filename = `${stamp}-${slug}-${nonce}.${detected.ext}`;
    stashPath = join(absStashDir, filename);
    await writeFile(stashPath, maskedFull, 'utf8');
    const rel = relative(cwd, stashPath);
    displayPath = rel && !rel.startsWith('..') ? rel : stashPath;

    returnedText = buildProgressiveSummary({
      label: slug,
      exitCode,
      durationMs,
      rawText: maskedFull,
      rawBytes,
      rawLines,
      displayPath,
      ext: detected.ext,
      parsedJson: detected.parsedJson,
      headLines,
      tailLines,
      errorLines,
      maxPreviewBytes,
    });
    stashed = true;
  }

  const returnedBytes = Buffer.byteLength(returnedText, 'utf8');
  const savedBytes = stashed ? Math.max(0, rawBytes - returnedBytes) : 0;
  const reductionPct = stashed && rawBytes > 0 ? round2((savedBytes / rawBytes) * 100) : 0;

  const metric = {
    ts: now.toISOString(),
    label: slug,
    command: maskSecrets(String(command || '')).slice(0, 300),
    exitCode,
    durationMs: Math.max(0, Math.round(durationMs)),
    rawBytes,
    rawLines,
    returnedBytes,
    savedBytes,
    reductionPct,
    stashed,
    stashPath: displayPath,
    format: detectedExt,
  };

  if (!noMetrics) {
    await mkdir(absStashDir, { recursive: true });
    const metricsPath = join(absStashDir, METRICS_FILENAME);
    await appendFile(metricsPath, `${JSON.stringify(metric)}\n`, 'utf8');
  }

  let pruneResult = null;
  if (!noPrune && (stashed || !noMetrics)) {
    pruneResult = await pruneStashDir({
      stashDir: absStashDir,
      cwd,
      ttlDays,
      maxTotalMb,
      nowMs: now.getTime(),
      dryRun: false,
    });
  }

  return {
    stashed,
    stashPath,
    displayPath,
    returnedText,
    stdout: stashed ? returnedText : (stdout ?? combinedRaw),
    stderr: stashed ? '' : (stderr ?? ''),
    exitCode,
    metric,
    pruneResult,
  };
}

export async function runCommandWithStash({
  command,
  args = [],
  shell = false,
  cwd = process.cwd(),
  env = process.env,
  label = null,
  ...stashOpts
} = {}) {
  if (!command) throw new Error('command_required');
  const startedAt = Date.now();
  const effectiveLabel = label || (shell ? command.split(/\s+/)[0] : basename(command) + (args[0] && !args[0].startsWith('-') ? `-${basename(args[0])}` : ''));
  const commandDisplay = shell ? command : [command, ...args].join(' ');

  const captured = await new Promise((resolveRun) => {
    let stdout = '';
    let stderr = '';
    let combined = '';
    let spawnError = null;

    const child = shell
      ? spawn(command, { cwd, env, shell: true, stdio: ['inherit', 'pipe', 'pipe'] })
      : spawn(command, args, { cwd, env, shell: false, stdio: ['inherit', 'pipe', 'pipe'] });

    child.stdout?.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stdout += str;
      combined += str;
    });
    child.stderr?.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stderr += str;
      combined += str;
    });
    child.on('error', (err) => {
      spawnError = err;
    });
    child.on('close', (code, signal) => {
      if (spawnError) {
        const msg = `stash-run: failed to spawn "${command}": ${spawnError.message}\n`;
        resolveRun({ stdout, stderr: stderr + msg, combined: combined + msg, exitCode: 127 });
        return;
      }
      const exitCode = typeof code === 'number' ? code : (signal ? 128 : 1);
      resolveRun({ stdout, stderr, combined, exitCode });
    });
  });

  const durationMs = Date.now() - startedAt;
  return stashOutput({
    output: captured.combined,
    stdout: captured.stdout,
    stderr: captured.stderr,
    label: effectiveLabel,
    command: commandDisplay,
    exitCode: captured.exitCode,
    durationMs,
    cwd,
    ...stashOpts,
  });
}

export async function computeStashStats({
  stashDir = DEFAULT_STASH_DIR,
  cwd = process.cwd(),
  since = null,
  nowMs = Date.now(),
} = {}) {
  const absDir = resolve(cwd, stashDir);
  const metricsPath = join(absDir, METRICS_FILENAME);
  let sinceMs = -Infinity;
  if (since !== null && since !== undefined && since !== '') {
    const asDays = Number(since);
    if (Number.isFinite(asDays) && asDays >= 0 && !String(since).includes('-')) {
      sinceMs = nowMs - asDays * DAY_MS;
    } else {
      const parsed = Date.parse(String(since));
      if (!Number.isFinite(parsed)) throw new Error(`invalid_since:${since}`);
      sinceMs = parsed;
    }
  }

  const records = [];
  const rawMetrics = await readFile(metricsPath, 'utf8').catch(() => '');
  for (const line of rawMetrics.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (!rec || typeof rec !== 'object') continue;
      const tsMs = Date.parse(rec.ts || '');
      if (Number.isFinite(sinceMs) && sinceMs > -Infinity && Number.isFinite(tsMs) && tsMs < sinceMs) {
        continue;
      }
      records.push(rec);
    } catch {
      // Ignore malformed trailing lines safely.
    }
  }

  let stashedRuns = 0;
  let passthroughRuns = 0;
  let failedRuns = 0;
  let totalRawBytes = 0;
  let totalReturnedBytes = 0;
  let totalSavedBytes = 0;
  let sumPctAll = 0;
  let sumPctStashed = 0;
  const labelMap = new Map();

  for (const r of records) {
    const rawB = Number(r.rawBytes) || 0;
    const retB = Number(r.returnedBytes) || 0;
    const savedB = Number(r.savedBytes) || 0;
    const pct = Number(r.reductionPct) || 0;
    totalRawBytes += rawB;
    totalReturnedBytes += retB;
    totalSavedBytes += savedB;
    sumPctAll += pct;
    if (r.stashed) {
      stashedRuns += 1;
      sumPctStashed += pct;
    } else {
      passthroughRuns += 1;
    }
    if ((Number(r.exitCode) || 0) !== 0) failedRuns += 1;

    const lbl = String(r.label || 'unknown');
    const agg = labelMap.get(lbl) || {
      label: lbl,
      runs: 0,
      stashedRuns: 0,
      totalRawBytes: 0,
      totalReturnedBytes: 0,
      totalSavedBytes: 0,
    };
    agg.runs += 1;
    if (r.stashed) agg.stashedRuns += 1;
    agg.totalRawBytes += rawB;
    agg.totalReturnedBytes += retB;
    agg.totalSavedBytes += savedB;
    labelMap.set(lbl, agg);
  }

  const byLabel = [...labelMap.values()]
    .map((agg) => ({
      ...agg,
      reductionPct: agg.totalRawBytes > 0 ? round2((agg.totalSavedBytes / agg.totalRawBytes) * 100) : 0,
    }))
    .sort((a, b) => b.totalSavedBytes - a.totalSavedBytes || b.runs - a.runs);

  // Measure actual current disk usage in stashDir.
  let fileCount = 0;
  let totalBytes = 0;
  let metricsBytes = 0;
  const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const info = await lstat(join(absDir, entry.name)).catch(() => null);
    if (!info || !info.isFile()) continue;
    if (entry.name === METRICS_FILENAME) {
      metricsBytes = info.size;
    } else if (!entry.name.startsWith('.')) {
      fileCount += 1;
      totalBytes += info.size;
    }
  }

  const runs = records.length;
  return {
    ok: true,
    stashDir: absDir,
    runs,
    stashedRuns,
    passthroughRuns,
    failedRuns,
    totalRawBytes,
    totalReturnedBytes,
    totalSavedBytes,
    overallReductionPct: totalRawBytes > 0 ? round2((totalSavedBytes / totalRawBytes) * 100) : 0,
    avgReductionPctAll: runs > 0 ? round2(sumPctAll / runs) : 0,
    avgReductionPctStashed: stashedRuns > 0 ? round2(sumPctStashed / stashedRuns) : 0,
    byLabel,
    storage: {
      fileCount,
      totalBytes,
      metricsBytes,
      combinedBytes: totalBytes + metricsBytes,
    },
  };
}

export function formatStatsText(stats) {
  const lines = [
    `[harness-stash stats] dir=${stats.stashDir}`,
    `  runs: ${stats.runs} (stashed=${stats.stashedRuns}, passthrough=${stats.passthroughRuns}, failed=${stats.failedRuns})`,
    `  bytes: raw=${stats.totalRawBytes}B (${formatBytes(stats.totalRawBytes)}) -> returned=${stats.totalReturnedBytes}B (${formatBytes(stats.totalReturnedBytes)}) | saved=${stats.totalSavedBytes}B (${formatBytes(stats.totalSavedBytes)})`,
    `  reduction: overall=${stats.overallReductionPct}% | avg(stashed)=${stats.avgReductionPctStashed}% | avg(all)=${stats.avgReductionPctAll}%`,
    `  storage: ${stats.storage.fileCount} stash file(s), ${stats.storage.totalBytes}B (${formatBytes(stats.storage.totalBytes)}) + metrics=${stats.storage.metricsBytes}B (${formatBytes(stats.storage.metricsBytes)})`,
  ];
  if (stats.byLabel.length > 0) {
    lines.push('  by-label:');
    for (const row of stats.byLabel.slice(0, 12)) {
      lines.push(
        `    - ${row.label}: runs=${row.runs} (stashed=${row.stashedRuns}) raw=${formatBytes(row.totalRawBytes)} -> ret=${formatBytes(row.totalReturnedBytes)} saved=${formatBytes(row.totalSavedBytes)} (${row.reductionPct}%)`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

function parseNumberOption(raw, name, { min = 0 } = {}) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min) {
    throw new Error(`invalid_${name}:${raw}`);
  }
  return num;
}

function envNumber(env, key, fallback) {
  const raw = env?.[key];
  if (raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

export function parseCliArgs(argv, env = process.env) {
  const opts = {
    mode: 'run',
    label: null,
    stashDir: env?.HARNESS_STASH_DIR || DEFAULT_STASH_DIR,
    maxBytes: envNumber(env, 'HARNESS_STASH_MAX_BYTES', DEFAULT_MAX_BYTES),
    maxLines: envNumber(env, 'HARNESS_STASH_MAX_LINES', DEFAULT_MAX_LINES),
    headLines: DEFAULT_HEAD_LINES,
    tailLines: DEFAULT_TAIL_LINES,
    errorLines: DEFAULT_ERROR_LINES,
    maxPreviewBytes: DEFAULT_MAX_PREVIEW_BYTES,
    ttlDays: envNumber(env, 'HARNESS_STASH_TTL_DAYS', DEFAULT_TTL_DAYS),
    maxTotalMb: envNumber(env, 'HARNESS_STASH_MAX_TOTAL_MB', DEFAULT_MAX_TOTAL_MB),
    ext: null,
    cwd: process.cwd(),
    shell: null,
    stdin: false,
    forceStash: false,
    noStash: false,
    noPrune: false,
    noMetrics: false,
    dryRun: false,
    json: false,
    since: null,
    help: false,
    command: null,
    args: [],
  };

  let i = 0;
  if (argv[0] === 'prune') {
    opts.mode = 'prune';
    i = 1;
  } else if (argv[0] === 'stats' || argv[0] === 'summary') {
    opts.mode = 'stats';
    i = 1;
  }

  for (; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      const rest = argv.slice(i + 1);
      opts.command = rest[0] || null;
      opts.args = rest.slice(1);
      break;
    }
    if (!token.startsWith('-')) {
      opts.command = token;
      opts.args = argv.slice(i + 1);
      break;
    }
    if (token === '--help' || token === '-h') opts.help = true;
    else if (token === '--prune') opts.mode = 'prune';
    else if (token === '--stats' || token === '--summary') opts.mode = 'stats';
    else if (token === '--stdin') opts.stdin = true;
    else if (token === '--force-stash' || token === '--always-stash') opts.forceStash = true;
    else if (token === '--no-stash' || token === '--passthrough') opts.noStash = true;
    else if (token === '--no-prune') opts.noPrune = true;
    else if (token === '--no-metrics') opts.noMetrics = true;
    else if (token === '--dry-run') opts.dryRun = true;
    else if (token === '--json') opts.json = true;
    else {
      const eq = token.indexOf('=');
      const key = eq !== -1 ? token.slice(2, eq) : token.slice(2);
      const val = eq !== -1 ? token.slice(eq + 1) : argv[++i];
      if (val === undefined) throw new Error(`missing_value:--${key}`);
      if (key === 'label' || key === 'slug') opts.label = val;
      else if (key === 'stash-dir') opts.stashDir = val;
      else if (key === 'max-bytes') opts.maxBytes = parseNumberOption(val, 'max_bytes');
      else if (key === 'max-lines') opts.maxLines = parseNumberOption(val, 'max_lines');
      else if (key === 'head-lines') opts.headLines = parseNumberOption(val, 'head_lines');
      else if (key === 'tail-lines') opts.tailLines = parseNumberOption(val, 'tail_lines');
      else if (key === 'error-lines') opts.errorLines = parseNumberOption(val, 'error_lines');
      else if (key === 'max-preview-bytes') opts.maxPreviewBytes = parseNumberOption(val, 'max_preview_bytes', { min: 256 });
      else if (key === 'ttl-days') opts.ttlDays = parseNumberOption(val, 'ttl_days');
      else if (key === 'max-total-mb') opts.maxTotalMb = parseNumberOption(val, 'max_total_mb');
      else if (key === 'ext') opts.ext = val;
      else if (key === 'cwd') opts.cwd = resolve(val);
      else if (key === 'shell') opts.shell = val;
      else if (key === 'since') opts.since = val;
      else throw new Error(`unknown_option:--${key}`);
    }
  }

  return opts;
}

const HELP_TEXT = `Usage:
  stash-run [options] -- <command> [args...]
  stash-run [options] --shell "<shell command>"
  <cmd> | stash-run --stdin [--label <name>] [options]
  stash-run --stats [--since <days|ISO>] [--stash-dir <dir>] [--json]
  stash-run --prune [--ttl-days <n>] [--max-total-mb <n>] [--dry-run] [--json]

Strands Stash-inspired progressive disclosure wrapper:
  - Short outputs (<= 4KB and <= 60 lines by default) pass through untouched.
  - Verbose outputs are saved to .harness-stash/<timestamp>-<slug>.<ext> and
    replaced on stdout with a compact preview, saved file path, and grep/sed/jq hints.
  - Every run appends KPI metrics to .harness-stash/metrics.jsonl (secrets masked).

Options:
  --label, --slug <name>      Label for metrics and stashed filename
  --stash-dir <dir>           Stash directory (default: .harness-stash, env HARNESS_STASH_DIR)
  --max-bytes <n>             Stash threshold in bytes (default: 4096, env HARNESS_STASH_MAX_BYTES)
  --max-lines <n>             Stash threshold in lines (default: 60, env HARNESS_STASH_MAX_LINES)
  --head-lines <n>            Preview head lines (default: 6)
  --tail-lines <n>            Preview tail lines (default: 6)
  --error-lines <n>           Extracted error/warn lines from middle (default: 8)
  --ext <log|json|md|txt>     Force stashed file extension (auto-detected by default)
  --force-stash               Always stash even if below threshold
  --no-stash, --passthrough   Disable stashing and pass output through
  --ttl-days <n>              Auto-prune files older than N days (default: 7, env HARNESS_STASH_TTL_DAYS)
  --max-total-mb <n>          Auto-prune oldest files above N MB (default: 50, env HARNESS_STASH_MAX_TOTAL_MB)
  --no-prune                  Skip auto-prune after execution
  --no-metrics                Skip writing metrics.jsonl
  --cwd <dir>                 Working directory
  --stats, --summary          Show KPI reduction summary from metrics.jsonl
  --since <days|ISO>          Filter --stats by lookback days or ISO timestamp
  --prune                     Prune expired / over-quota files from stash directory
  --dry-run                   Preview --prune deletions without removing files
  --json                      Output --stats or --prune as JSON
  -h, --help                  Show this help message
`;

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseCliArgs(argv, env);
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (opts.mode === 'stats') {
    const stats = await computeStashStats({
      stashDir: opts.stashDir,
      cwd: opts.cwd,
      since: opts.since,
    });
    process.stdout.write(opts.json ? `${JSON.stringify(stats, null, 2)}\n` : formatStatsText(stats));
    return 0;
  }
  if (opts.mode === 'prune') {
    const res = await pruneStashDir({
      stashDir: opts.stashDir,
      cwd: opts.cwd,
      ttlDays: opts.ttlDays,
      maxTotalMb: opts.maxTotalMb,
      dryRun: opts.dryRun,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[harness-stash prune] dir=${res.stashDir} dryRun=${res.dryRun} deleted=${res.deletedCount} (ttl=${res.deletedByTtl.length}, size=${res.deletedBySize.length}) freed=${formatBytes(res.freedBytes)} remaining=${res.remainingFiles} files (${formatBytes(res.remainingBytes)})\n`,
      );
    }
    return 0;
  }

  if (opts.stdin) {
    const startedAt = Date.now();
    const inputText = await readStdinText();
    const res = await stashOutput({
      output: inputText,
      label: opts.label || 'stdin',
      command: 'stdin',
      exitCode: 0,
      durationMs: Date.now() - startedAt,
      cwd: opts.cwd,
      stashDir: opts.stashDir,
      maxBytes: opts.maxBytes,
      maxLines: opts.maxLines,
      headLines: opts.headLines,
      tailLines: opts.tailLines,
      errorLines: opts.errorLines,
      maxPreviewBytes: opts.maxPreviewBytes,
      ext: opts.ext,
      forceStash: opts.forceStash,
      noStash: opts.noStash,
      ttlDays: opts.ttlDays,
      maxTotalMb: opts.maxTotalMb,
      noPrune: opts.noPrune,
      noMetrics: opts.noMetrics,
    });
    process.stdout.write(res.stdout);
    return 0;
  }

  if (!opts.shell && !opts.command) {
    process.stderr.write('stash-run: missing command. Run with --help for usage.\n');
    return 2;
  }

  const res = await runCommandWithStash({
    command: opts.shell || opts.command,
    args: opts.shell ? [] : opts.args,
    shell: Boolean(opts.shell),
    cwd: opts.cwd,
    env,
    label: opts.label,
    stashDir: opts.stashDir,
    maxBytes: opts.maxBytes,
    maxLines: opts.maxLines,
    headLines: opts.headLines,
    tailLines: opts.tailLines,
    errorLines: opts.errorLines,
    maxPreviewBytes: opts.maxPreviewBytes,
    ext: opts.ext,
    forceStash: opts.forceStash,
    noStash: opts.noStash,
    ttlDays: opts.ttlDays,
    maxTotalMb: opts.maxTotalMb,
    noPrune: opts.noPrune,
    noMetrics: opts.noMetrics,
  });

  if (res.stashed) {
    process.stdout.write(res.stdout);
  } else {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  return res.exitCode;
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`stash-run error: ${maskSecrets(err?.message || String(err))}\n`);
      process.exitCode = 2;
    });
}
