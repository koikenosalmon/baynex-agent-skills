#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_WORK_EXEC_ENV_FILE = join(homedir(), '.config/baynex/work-exec.env');
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 2_500_000;
export const MAX_TOTAL_IMAGE_BYTES = 5_000_000;
export const MAX_CODE_CHARS = 60_000;
export const MAX_DIFF_CHARS = 60_000;
export const VALID_STAGES = Object.freeze(['mockup', 'screenshot', 'ui_diff', 'wireframe']);

const EXT_TO_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
});

export function detectImageContentType(bytes, filePath = '') {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 12) return null;
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  if (isPng) return 'image/png';
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (isJpeg) return 'image/jpeg';
  const isWebp = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  if (isWebp) return 'image/webp';
  const ext = extname(String(filePath || '')).toLowerCase();
  return EXT_TO_MIME[ext] ? null : null;
}

export function loadDesignReviewConfig(env = process.env) {
  const result = {
    endpoint: (env.BAYNEX_MCP_ENDPOINT || '').trim(),
    token: (env.BAYNEX_WORK_EXEC_TOKEN || env.BAYNEX_MCP_TOKEN || '').trim(),
    accessClientId: (env.CLOUDFLARE_ACCESS_CLIENT_ID || env.BAYNEX_MCP_WRITE_ACCESS_CLIENT_ID || '').trim(),
    accessClientSecret: (env.CLOUDFLARE_ACCESS_CLIENT_SECRET || env.BAYNEX_MCP_WRITE_ACCESS_CLIENT_SECRET || '').trim(),
  };
  const envFile = (env.BAYNEX_WORK_EXEC_ENV_FILE || '').trim()
    || (env.HOME ? join(env.HOME, '.config/baynex/work-exec.env') : DEFAULT_WORK_EXEC_ENV_FILE);

  if (!result.endpoint || !result.token || !result.accessClientId || !result.accessClientSecret) {
    try {
      const info = statSync(envFile);
      if (info.isFile() && (info.mode & 0o077) === 0) {
        const text = readFileSync(envFile, 'utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const eq = line.indexOf('=');
          if (eq <= 0) continue;
          const key = line.slice(0, eq).trim();
          const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (key === 'BAYNEX_MCP_ENDPOINT' && !result.endpoint) result.endpoint = val;
          else if ((key === 'BAYNEX_WORK_EXEC_TOKEN' || key === 'BAYNEX_MCP_TOKEN') && !result.token) result.token = val;
          else if ((key === 'CLOUDFLARE_ACCESS_CLIENT_ID' || key === 'BAYNEX_MCP_WRITE_ACCESS_CLIENT_ID') && !result.accessClientId) result.accessClientId = val;
          else if ((key === 'CLOUDFLARE_ACCESS_CLIENT_SECRET' || key === 'BAYNEX_MCP_WRITE_ACCESS_CLIENT_SECRET') && !result.accessClientSecret) result.accessClientSecret = val;
        }
      }
    } catch {
      // Optional local env file
    }
  }
  return result;
}

export async function loadLocalImages(imageSpecs) {
  if (!Array.isArray(imageSpecs) || imageSpecs.length === 0) return [];
  if (imageSpecs.length > MAX_IMAGES) {
    throw new Error(`Too many images (${imageSpecs.length}); maximum is ${MAX_IMAGES}`);
  }
  const images = [];
  let totalBytes = 0;
  for (const spec of imageSpecs) {
    const filePath = typeof spec === 'string' ? spec : spec.path;
    const abs = resolve(filePath);
    const buffer = await readFile(abs);
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Image too large (${bytes.byteLength} bytes > ${MAX_IMAGE_BYTES}): ${filePath}`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(`Total image size exceeds ${MAX_TOTAL_IMAGE_BYTES} bytes`);
    }
    const contentType = detectImageContentType(bytes, abs);
    if (!contentType) {
      throw new Error(`Unsupported or invalid image file (expected PNG/JPEG/WebP): ${filePath}`);
    }
    const label = (typeof spec === 'object' && spec.label) ? spec.label : basename(abs);
    images.push({
      contentType,
      dataBase64: buffer.toString('base64'),
      label,
      filename: basename(abs),
      ...(typeof spec === 'object' && spec.viewport ? { viewport: spec.viewport } : {}),
      ...(typeof spec === 'object' && spec.role ? { role: spec.role } : {}),
    });
  }
  return images;
}

export async function buildDesignReviewArguments(options) {
  const args = {};
  if (options.projectId) args.projectId = options.projectId;
  if (options.projectName) args.projectName = options.projectName;
  if (options.workItemId) args.workItemId = options.workItemId;
  if (options.screenName) args.screenName = options.screenName;
  if (options.stage) {
    if (!VALID_STAGES.includes(options.stage)) {
      throw new Error(`Invalid --stage: ${options.stage} (expected ${VALID_STAGES.join('|')})`);
    }
    args.stage = options.stage;
  }
  if (options.targetAudience) args.targetAudience = options.targetAudience;
  if (options.screenPurpose) args.screenPurpose = options.screenPurpose;
  if (options.designContext) args.designContext = options.designContext;
  if (options.designContextFile) {
    args.designContext = (await readFile(resolve(options.designContextFile), 'utf8')).trim();
  }
  if (Array.isArray(options.projectRules) && options.projectRules.length > 0) {
    args.projectRules = options.projectRules;
  }
  if (options.notes) args.notes = options.notes;
  if (Array.isArray(options.mediaIds) && options.mediaIds.length > 0) {
    args.mediaIds = options.mediaIds;
  }
  if (options.includeWorkItemMedia) {
    args.includeWorkItemMedia = true;
  }
  if (options.codeFile) {
    const text = await readFile(resolve(options.codeFile), 'utf8');
    if (text.length > MAX_CODE_CHARS) throw new Error(`Code file exceeds ${MAX_CODE_CHARS} characters`);
    args.code = text;
  } else if (options.code) {
    args.code = options.code;
  }
  if (options.diffFile) {
    const text = await readFile(resolve(options.diffFile), 'utf8');
    if (text.length > MAX_DIFF_CHARS) throw new Error(`Diff file exceeds ${MAX_DIFF_CHARS} characters`);
    args.diff = text;
  } else if (options.diff) {
    args.diff = options.diff;
  }
  const images = await loadLocalImages(options.images || []);
  if (images.length > 0) args.images = images;

  if (!args.images && !args.mediaIds && !args.code && !args.diff && !(args.workItemId && args.projectId)) {
    throw new Error('Provide at least one of --image, --media-id, --code-file, --diff-file, or (--project-id + --work-item-id)');
  }
  return args;
}

export async function callMcpDesignReview({
  endpoint,
  token,
  accessClientId = '',
  accessClientSecret = '',
  args,
  fetchImpl = globalThis.fetch,
  timeoutMs = 70_000,
}) {
  if (!endpoint || !/^https?:\/\//i.test(endpoint)) {
    throw new Error('BAYNEX_MCP_ENDPOINT is required (pass --endpoint or configure BAYNEX_MCP_ENDPOINT in env / ~/.config/baynex/work-exec.env)');
  }
  if (!token) {
    throw new Error('BAYNEX_WORK_EXEC_TOKEN (or BAYNEX_MCP_TOKEN) is required');
  }
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (accessClientId && accessClientSecret) {
    headers['CF-Access-Client-Id'] = accessClientId;
    headers['CF-Access-Client-Secret'] = accessClientSecret;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      redirect: 'manual',
      signal: controller.signal,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'review_design',
          arguments: args,
        },
      }),
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`MCP HTTP ${response.status}; check endpoint and credentials`);
  }
  const envelope = await response.json();
  if (envelope?.error) {
    throw new Error(envelope.error.message || 'MCP JSON-RPC error');
  }
  const result = envelope?.result;
  if (result?.isError) {
    const text = result.content?.find((item) => item?.type === 'text')?.text || 'review_design_failed';
    throw new Error(`review_design error: ${text}`);
  }
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const rawText = result?.content?.find((item) => item?.type === 'text')?.text;
  if (!rawText) throw new Error('Invalid MCP response: empty review_design payload');
  return JSON.parse(rawText);
}

export function formatDesignReviewSummary(review) {
  const verdictBadge = review.verdict === 'pass'
    ? 'PASS (オーナー提示OK)'
    : review.verdict === 'needs_revision'
      ? 'NEEDS REVISION (修正後に再レビュー必須)'
      : 'FAIL (オーナー提示不可)';
  const lines = [
    `=== 判断AIデザインレビュー結果: ${verdictBadge} ===`,
    `- reviewId: ${review.reviewId}`,
    `- stage: ${review.stage} | model: ${review.model} | rubric: ${review.rubricVersion}`,
    `- readyForOwner: ${review.readyForOwner ? 'true' : 'false'}`,
    `- AI感リスク (aiSlopRisk): ${review.aiSlopRisk?.level || 'unknown'} (score=${review.aiSlopRisk?.score ?? '?'}/100)`,
  ];
  if (review.aiSlopRisk?.detectedRuleIds?.length) {
    lines.push(`  - 検出ルール: ${review.aiSlopRisk.detectedRuleIds.join(', ')}`);
  }
  if (review.aiSlopRisk?.signals?.length) {
    lines.push(`  - AI感シグナル: ${review.aiSlopRisk.signals.join(' / ')}`);
  }
  lines.push('', '## 総評', review.summary || '(なし)');

  lines.push('', `## Blocking Issues (${review.blockingIssues?.length || 0}件・提示前に修正必須)`);
  if (!review.blockingIssues?.length) {
    lines.push('- なし');
  } else {
    review.blockingIssues.forEach((issue, idx) => {
      lines.push(`${idx + 1}. [${issue.severity.toUpperCase()} / ${issue.ruleId}] ${issue.title} (${issue.location})`);
      lines.push(`   - 理由: ${issue.reason}`);
      lines.push(`   - 修正案: ${issue.fix}`);
    });
  }

  if (review.nonBlockingSuggestions?.length) {
    lines.push('', `## Non-Blocking Suggestions (${review.nonBlockingSuggestions.length}件・任意の改善)`);
    review.nonBlockingSuggestions.forEach((item, idx) => {
      lines.push(`${idx + 1}. [${item.ruleId}] ${item.title} (${item.location}): ${item.suggestion}`);
    });
  }

  if (review.strengths?.length) {
    lines.push('', '## 良い点');
    review.strengths.forEach((strength) => lines.push(`- ${strength}`));
  }
  return lines.join('\n');
}

export function parseDesignReviewCliArgs(argv) {
  const opts = {
    images: [],
    mediaIds: [],
    projectRules: [],
    json: false,
    failOnIssues: true,
    includeWorkItemMedia: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${token}`);
      return argv[++i];
    };
    if (token === '--help' || token === '-h') opts.help = true;
    else if (token === '--json') opts.json = true;
    else if (token === '--no-fail-on-issues') opts.failOnIssues = false;
    else if (token === '--include-work-item-media') opts.includeWorkItemMedia = true;
    else if (token === '--endpoint') opts.endpoint = next();
    else if (token === '--project-id') opts.projectId = next();
    else if (token === '--project-name') opts.projectName = next();
    else if (token === '--work-item-id') opts.workItemId = next();
    else if (token === '--screen' || token === '--screen-name') opts.screenName = next();
    else if (token === '--stage') opts.stage = next();
    else if (token === '--audience' || token === '--target-audience') opts.targetAudience = next();
    else if (token === '--purpose' || token === '--screen-purpose') opts.screenPurpose = next();
    else if (token === '--design-context') opts.designContext = next();
    else if (token === '--design-context-file') opts.designContextFile = next();
    else if (token === '--rule' || token === '--project-rule') opts.projectRules.push(next());
    else if (token === '--notes') opts.notes = next();
    else if (token === '--image') opts.images.push({ path: next() });
    else if (token === '--viewport') {
      const vp = next();
      if (opts.images.length > 0) opts.images[opts.images.length - 1].viewport = vp;
    }
    else if (token === '--media-id') opts.mediaIds.push(next());
    else if (token === '--code-file' || token === '--code') opts.codeFile = next();
    else if (token === '--diff-file' || token === '--diff') opts.diffFile = next();
    else throw new Error(`Unknown option: ${token}`);
  }
  return opts;
}

const USAGE = [
  'Usage: design-review.mjs [options]',
  '',
  'Run Baynex judgment-AI design review via MCP without CI.',
  '',
  'Options:',
  '  --image <path>              Local PNG/JPEG/WebP file (repeatable, max 4)',
  '  --viewport <WxH>            Viewport metadata for the preceding --image (e.g. 390x844)',
  '  --media-id <rma-...>        Existing Baynex review media attachment ID (repeatable)',
  '  --code-file <path>          UI code file (HTML/CSS/React/Flutter/etc.)',
  '  --diff-file <path>          UI diff file',
  '  --stage <stage>             mockup (default) | screenshot | ui_diff | wireframe',
  '  --project-id <id>           Baynex projectId (optional for generic projects)',
  '  --project-name <name>       Human-readable project name',
  '  --work-item-id <id>         Baynex workItemId to link audit record / media',
  '  --include-work-item-media   Include attached media from --work-item-id',
  '  --screen <name>             Screen or mockup name',
  '  --audience <text>           Target audience description',
  '  --purpose <text>            Screen purpose / primary task',
  '  --design-context <text>     Project design policy and constraints',
  '  --design-context-file <p>   Read design context from file',
  '  --rule <text>               Project-specific rule or prohibition (repeatable)',
  '  --notes <text>              Additional notes for the reviewer',
  '  --endpoint <url>            Override BAYNEX_MCP_ENDPOINT',
  '  --json                      Output raw structured JSON',
  '  --no-fail-on-issues         Exit 0 even when verdict is needs_revision or fail',
  '',
  'Environment / ~/.config/baynex/work-exec.env:',
  '  BAYNEX_MCP_ENDPOINT, BAYNEX_WORK_EXEC_TOKEN (or BAYNEX_MCP_TOKEN),',
  '  CLOUDFLARE_ACCESS_CLIENT_ID, CLOUDFLARE_ACCESS_CLIENT_SECRET',
].join('\n');

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const opts = parseDesignReviewCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exitCode = 0;
    } else {
      const cfg = loadDesignReviewConfig(process.env);
      const args = await buildDesignReviewArguments(opts);
      const review = await callMcpDesignReview({
        endpoint: opts.endpoint || cfg.endpoint,
        token: cfg.token,
        accessClientId: cfg.accessClientId,
        accessClientSecret: cfg.accessClientSecret,
        args,
      });
      console.log(opts.json ? JSON.stringify(review, null, 2) : formatDesignReviewSummary(review));
      if (opts.failOnIssues && !review.readyForOwner) {
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(`design-review: ${error.message}`);
    process.exitCode = 2;
  }
}
