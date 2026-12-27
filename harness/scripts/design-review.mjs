#!/usr/bin/env node
import { once } from 'node:events';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const DEFAULT_WORK_EXEC_ENV_FILE = join(homedir(), '.config/baynex/work-exec.env');
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 2_500_000;
export const MAX_TOTAL_IMAGE_BYTES = 5_000_000;
export const MAX_CODE_CHARS = 60_000;
export const MAX_DIFF_CHARS = 60_000;
export const MAX_CONTEXT_CHARS = 4_000;
export const MAX_NOTES_CHARS = 4_000;
export const MAX_RULES = 20;
export const MAX_RULE_CHARS = 300;
export const MAX_REQUEST_TEXT_CHARS = 4_000;
export const MAX_OWNER_FEEDBACK = 4;
export const MAX_OWNER_FEEDBACK_CHARS = 1_000;
export const REFERENCE_EXCEPTION_REASONS = Object.freeze(['first_screen_of_new_product']);
export const VALID_STAGES = Object.freeze(['mockup', 'screenshot', 'ui_diff', 'wireframe']);
export const VALID_DESIGN_TIERS = Object.freeze(['flagship', 'standard']);
export const VALID_IMAGE_ROLES = Object.freeze([
  'mockup',
  'screenshot',
  'loading',
  'empty',
  'error',
  'before',
  'after',
  'reference',
]);
export const DESIGN_REVIEW_MCP_SERVER_INFO = Object.freeze({
  name: 'baynex-design-review',
  version: '1.0.0',
});
const ALLOWED_STDIO_TOOLS = Object.freeze(new Set(['review_design', 'list_design_reviews']));
const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
]);

const SAFE_ID_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 128,
  pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$',
});
const MEDIA_ID_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 40,
  maxLength: 40,
  pattern: '^rma-[0-9a-f-]{36}$',
});
const REVIEW_ID_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 40,
  maxLength: 40,
  pattern: '^drv-[0-9a-f-]{36}$',
});

export const DESIGN_REVIEW_STDIO_MCP_TOOLS = Object.freeze([
  {
    name: 'review_design',
    description: 'Run an independent pure Gemini Decisions API (gemini-decision-2, zero generative model calls) multimodal design review outside CI for any project before showing mockups, wireframes, screenshots, or UI code to the owner. Accepts local image file paths via imagePaths (or imageFiles with metadata), Base64-encodes them locally before calling Baynex MCP, and returns NO rule IDs, probabilities, target image attribution, cache/cost metrics, and remediation guidance for the calling agent to inspect, fix, and re-review. Required evidence, fail-closed: an image of the current app with role="reference" or "before" (referenceException only for the first screen of a product with no app), the original request (workItemId, or requestText in the owner\'s own words), and projectId or workItemId so recent owner feedback is judged.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: SAFE_ID_SCHEMA,
        projectName: { type: 'string', minLength: 1, maxLength: 120 },
        workItemId: SAFE_ID_SCHEMA,
        screenName: { type: 'string', minLength: 1, maxLength: 160 },
        stage: { type: 'string', enum: [...VALID_STAGES] },
        designTier: { type: 'string', enum: [...VALID_DESIGN_TIERS] },
        hasAsyncState: { type: 'boolean' },
        staticScreenReason: { type: 'string', minLength: 1, maxLength: 500 },
        targetAudience: { type: 'string', minLength: 1, maxLength: 1000 },
        screenPurpose: { type: 'string', minLength: 1, maxLength: 1500 },
        designContext: { type: 'string', minLength: 1, maxLength: MAX_CONTEXT_CHARS },
        requestText: { type: 'string', minLength: 1, maxLength: MAX_REQUEST_TEXT_CHARS },
        ownerFeedback: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_OWNER_FEEDBACK,
          items: { type: 'string', minLength: 1, maxLength: MAX_OWNER_FEEDBACK_CHARS },
        },
        referenceException: {
          type: 'object',
          additionalProperties: false,
          required: ['reason', 'detail'],
          properties: {
            reason: { type: 'string', enum: [...REFERENCE_EXCEPTION_REASONS] },
            detail: { type: 'string', minLength: 20, maxLength: 500 },
          },
        },
        projectRules: {
          type: 'array',
          maxItems: MAX_RULES,
          items: { type: 'string', minLength: 1, maxLength: MAX_RULE_CHARS },
        },
        notes: { type: 'string', minLength: 1, maxLength: MAX_NOTES_CHARS },
        imagePaths: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          description: 'Local PNG/JPEG/WebP file paths (read and Base64-encoded locally by this stdio MCP server before forwarding).',
          items: { type: 'string', minLength: 1, maxLength: 1000 },
        },
        imageFiles: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          description: 'Local PNG/JPEG/WebP file specifications with optional screenName, viewport, caption, label, and role metadata.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
              path: { type: 'string', minLength: 1, maxLength: 1000 },
              screenName: { type: 'string', minLength: 1, maxLength: 160 },
              viewport: { type: 'string', minLength: 1, maxLength: 80 },
              caption: { type: 'string', minLength: 1, maxLength: 400 },
              label: { type: 'string', minLength: 1, maxLength: 160 },
              role: { type: 'string', enum: [...VALID_IMAGE_ROLES] },
            },
          },
        },
        images: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              dataUrl: { type: 'string', minLength: 32, maxLength: 3_600_000 },
              dataBase64: { type: 'string', minLength: 16, maxLength: 3_500_000 },
              contentType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] },
              label: { type: 'string', minLength: 1, maxLength: 160 },
              filename: { type: 'string', minLength: 1, maxLength: 160 },
              viewport: { type: 'string', minLength: 1, maxLength: 80 },
              role: { type: 'string', enum: [...VALID_IMAGE_ROLES] },
            },
          },
        },
        mediaIds: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          items: MEDIA_ID_SCHEMA,
        },
        includeWorkItemMedia: { type: 'boolean' },
        code: { type: 'string', minLength: 1, maxLength: MAX_CODE_CHARS },
        diff: { type: 'string', minLength: 1, maxLength: MAX_DIFF_CHARS },
      },
    },
  },
  {
    name: 'list_design_reviews',
    description: 'List recent judgment-AI design review audit records by reviewId, workItemId, or projectId to verify pass status and review findings.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reviewId: REVIEW_ID_SCHEMA,
        projectId: SAFE_ID_SCHEMA,
        workItemId: SAFE_ID_SCHEMA,
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
    },
  },
]);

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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function estimateBase64Bytes(value) {
  if (typeof value !== 'string' || !value) return 0;
  const comma = value.indexOf(',');
  const raw = comma >= 0 ? value.slice(comma + 1) : value;
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned) return 0;
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
}

function normalizeImagePathSpec(spec, index) {
  if (typeof spec === 'string') {
    const trimmed = spec.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new Error(`Invalid image path at index ${index}`);
    }
    return { path: trimmed };
  }
  if (!isPlainObject(spec) || typeof spec.path !== 'string') {
    throw new Error(`Invalid image file specification at index ${index} (expected file path string or { path })`);
  }
  const trimmed = spec.path.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid image path at index ${index}`);
  }
  const normalized = { path: trimmed };
  if (typeof spec.label === 'string' && spec.label.trim()) normalized.label = spec.label.trim().slice(0, 160);
  if (typeof spec.screenName === 'string' && spec.screenName.trim()) normalized.screenName = spec.screenName.trim().slice(0, 160);
  if (typeof spec.viewport === 'string' && spec.viewport.trim()) normalized.viewport = spec.viewport.trim().slice(0, 80);
  if (typeof spec.caption === 'string' && spec.caption.trim()) normalized.caption = spec.caption.trim().slice(0, 400);
  if (typeof spec.role === 'string' && spec.role.trim()) {
    const role = spec.role.trim();
    if (!VALID_IMAGE_ROLES.includes(role)) {
      throw new Error(`Invalid image role "${role}" at index ${index} (expected ${VALID_IMAGE_ROLES.join('|')})`);
    }
    normalized.role = role;
  }
  return normalized;
}

export async function loadLocalImages(imageSpecs, { existingCount = 0, existingBytes = 0 } = {}) {
  if (!Array.isArray(imageSpecs) || imageSpecs.length === 0) return [];
  if (existingCount + imageSpecs.length > MAX_IMAGES) {
    throw new Error(`Too many images (${existingCount + imageSpecs.length}); maximum is ${MAX_IMAGES}`);
  }
  const images = [];
  let totalBytes = existingBytes;
  for (let i = 0; i < imageSpecs.length; i += 1) {
    const spec = normalizeImagePathSpec(imageSpecs[i], i);
    const abs = resolve(spec.path);
    let info;
    try {
      info = await stat(abs);
    } catch (error) {
      throw new Error(`Cannot read image file "${spec.path}": ${error.code || error.message}`);
    }
    if (!info.isFile()) {
      throw new Error(`Image path is not a regular file: ${spec.path}`);
    }
    if (info.size <= 0) {
      throw new Error(`Image file is empty: ${spec.path}`);
    }
    if (info.size > MAX_IMAGE_BYTES) {
      throw new Error(`Image too large (${info.size} bytes > ${MAX_IMAGE_BYTES}): ${spec.path}`);
    }
    totalBytes += info.size;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      throw new Error(`Total image size exceeds ${MAX_TOTAL_IMAGE_BYTES} bytes`);
    }
    const buffer = await readFile(abs);
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Image too large (${bytes.byteLength} bytes > ${MAX_IMAGE_BYTES}): ${spec.path}`);
    }
    const contentType = detectImageContentType(bytes, abs);
    if (!contentType) {
      throw new Error(`Unsupported or invalid image file (expected PNG/JPEG/WebP): ${spec.path}`);
    }
    const label = (spec.label || spec.screenName || basename(abs)).slice(0, 160);
    images.push({
      contentType,
      dataBase64: buffer.toString('base64'),
      label,
      filename: basename(abs).slice(0, 160),
      ...(spec.viewport ? { viewport: spec.viewport } : {}),
      ...(spec.role ? { role: spec.role } : {}),
    });
  }
  return images;
}

export async function prepareDesignReviewToolArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    throw new Error('review_design arguments must be a JSON object');
  }
  const { imagePaths, imageFiles, ...rest } = rawArgs;
  const forwarded = { ...rest };

  const localSpecs = [];
  if (imagePaths !== undefined) {
    if (!Array.isArray(imagePaths) || imagePaths.length === 0) {
      throw new Error('imagePaths must be a non-empty array of local image file paths');
    }
    for (let i = 0; i < imagePaths.length; i += 1) {
      localSpecs.push(normalizeImagePathSpec(imagePaths[i], i));
    }
  }
  if (imageFiles !== undefined) {
    if (!Array.isArray(imageFiles) || imageFiles.length === 0) {
      throw new Error('imageFiles must be a non-empty array of { path, ... } objects');
    }
    for (let i = 0; i < imageFiles.length; i += 1) {
      if (!isPlainObject(imageFiles[i])) {
        throw new Error(`imageFiles[${i}] must be an object with a path property`);
      }
      localSpecs.push(normalizeImagePathSpec(imageFiles[i], i));
    }
  }

  const inlineImages = Array.isArray(forwarded.images) ? forwarded.images : [];
  if (forwarded.images !== undefined && !Array.isArray(forwarded.images)) {
    throw new Error('images must be an array');
  }
  const existingBytes = inlineImages.reduce((sum, item) => {
    if (!isPlainObject(item)) return sum;
    return sum + estimateBase64Bytes(item.dataBase64 || item.dataUrl || '');
  }, 0);

  if (localSpecs.length > 0) {
    const loaded = await loadLocalImages(localSpecs, {
      existingCount: inlineImages.length,
      existingBytes,
    });
    forwarded.images = [...inlineImages, ...loaded];

    const screenNames = localSpecs.map((spec) => spec.screenName).filter(Boolean);
    if (!forwarded.screenName && screenNames.length === 1) {
      forwarded.screenName = screenNames[0];
    }
    const metaLines = localSpecs
      .map((spec, idx) => {
        const parts = [];
        if (spec.screenName) parts.push(`screenName=${spec.screenName}`);
        if (spec.viewport) parts.push(`viewport=${spec.viewport}`);
        if (spec.caption) parts.push(`caption=${spec.caption}`);
        if (!parts.length) return null;
        return `- image#${inlineImages.length + idx + 1} (${basename(resolve(spec.path))}): ${parts.join(' | ')}`;
      })
      .filter(Boolean);
    if (metaLines.length > 0) {
      const prefix = typeof forwarded.notes === 'string' && forwarded.notes.trim()
        ? `${forwarded.notes.trim()}\n\n`
        : '';
      const combined = `${prefix}[Local image metadata]\n${metaLines.join('\n')}`;
      forwarded.notes = combined.slice(0, MAX_NOTES_CHARS);
    }
  }

  const hasDesignInput = Boolean(
    (Array.isArray(forwarded.images) && forwarded.images.length > 0)
    || (Array.isArray(forwarded.mediaIds) && forwarded.mediaIds.length > 0)
    || (typeof forwarded.code === 'string' && forwarded.code.trim())
    || (typeof forwarded.diff === 'string' && forwarded.diff.trim())
    || (forwarded.workItemId && forwarded.projectId),
  );
  if (!hasDesignInput) {
    throw new Error('Provide at least one of imagePaths, imageFiles, images, mediaIds, code, diff, or (projectId + workItemId)');
  }
  return forwarded;
}

export async function buildDesignReviewArguments(options) {
  const args = {};
  if (options.projectId) args.projectId = options.projectId;
  if (options.projectName) args.projectName = options.projectName;
  if (options.workItemId) args.workItemId = options.workItemId;
  if (options.screenName) args.screenName = options.screenName;
  if (options.screenKey) args.screenKey = options.screenKey;
  if (options.routePath) args.routePath = options.routePath;
  if (options.freshEyesReviewer || options.freshEyesFindings || options.structuralChange) {
    args.freshEyes = {
      reviewer: options.freshEyesReviewer || '',
      findings: options.freshEyesFindings || '',
      structuralChange: options.structuralChange || '',
    };
  }
  if (options.stage) {
    if (!VALID_STAGES.includes(options.stage)) {
      throw new Error(`Invalid --stage: ${options.stage} (expected ${VALID_STAGES.join('|')})`);
    }
    args.stage = options.stage;
  }
  if (options.designTier) {
    if (!VALID_DESIGN_TIERS.includes(options.designTier)) {
      throw new Error(`Invalid --design-tier: ${options.designTier} (expected ${VALID_DESIGN_TIERS.join('|')})`);
    }
    args.designTier = options.designTier;
  }
  if (options.hasAsyncState !== undefined) {
    args.hasAsyncState = options.hasAsyncState;
  }
  if (options.staticScreenReason) {
    args.staticScreenReason = options.staticScreenReason;
  }
  if (options.targetAudience) args.targetAudience = options.targetAudience;
  if (options.screenPurpose) args.screenPurpose = options.screenPurpose;
  if (options.designContext) args.designContext = options.designContext;
  if (options.designContextFile) {
    args.designContext = (await readFile(resolve(options.designContextFile), 'utf8')).trim();
  }
  if (options.requestText) args.requestText = options.requestText;
  if (options.requestTextFile) args.requestText = (await readFile(resolve(options.requestTextFile), 'utf8')).trim();
  if (args.requestText?.length > MAX_REQUEST_TEXT_CHARS) {
    throw new Error(`Request text exceeds ${MAX_REQUEST_TEXT_CHARS} characters`);
  }
  if (Array.isArray(options.ownerFeedback) && options.ownerFeedback.length > 0) args.ownerFeedback = options.ownerFeedback;
  if (options.noReferenceReason) {
    args.referenceException = { reason: REFERENCE_EXCEPTION_REASONS[0], detail: options.noReferenceReason };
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

/** Cloudflare Access service-token headers; without them the endpoint's origin answers with a login redirect. */
export const accessHeaders = ({ accessClientId, accessClientSecret }) => (accessClientId && accessClientSecret
  ? { 'CF-Access-Client-Id': accessClientId, 'CF-Access-Client-Secret': accessClientSecret } : {});

export async function callMcpTool({
  endpoint,
  token,
  accessClientId = '',
  accessClientSecret = '',
  name,
  args = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = 70_000,
  allowedTools = ALLOWED_STDIO_TOOLS,
}) {
  if (!allowedTools.has(name)) {
    throw new Error(`Unsupported MCP tool: ${name}`);
  }
  if (!endpoint || !/^https?:\/\//i.test(endpoint)) {
    throw new Error('BAYNEX_MCP_ENDPOINT is required (pass --endpoint or configure BAYNEX_MCP_ENDPOINT in env / ~/.config/baynex/work-exec.env)');
  }
  if (!token) {
    throw new Error('BAYNEX_WORK_EXEC_TOKEN (or BAYNEX_MCP_TOKEN) is required in env or ~/.config/baynex/work-exec.env (chmod 600)');
  }
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json',
  };
  Object.assign(headers, accessHeaders({ accessClientId, accessClientSecret }));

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
          name,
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
  if (!isPlainObject(result) || !Array.isArray(result.content)) {
    throw new Error(`Invalid MCP response for ${name}`);
  }
  return result;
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
  const result = await callMcpTool({
    endpoint,
    token,
    accessClientId,
    accessClientSecret,
    name: 'review_design',
    args,
    fetchImpl,
    timeoutMs,
  });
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

export function createDesignReviewMcpServer({
  env = process.env,
  endpoint = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 70_000,
  callTool = null,
} = {}) {
  const invokeRemote = callTool || (async (name, args) => {
    const cfg = loadDesignReviewConfig(env);
    return callMcpTool({
      endpoint: (endpoint || cfg.endpoint || '').trim(),
      token: cfg.token,
      accessClientId: cfg.accessClientId,
      accessClientSecret: cfg.accessClientSecret,
      name,
      args,
      fetchImpl,
      timeoutMs,
    });
  });

  return {
    tools: DESIGN_REVIEW_STDIO_MCP_TOOLS,
    async handle(message) {
      const id = isPlainObject(message) && Object.hasOwn(message, 'id') ? message.id : null;
      const rpcError = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
      if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        return rpcError(-32600, 'Invalid Request');
      }
      if (!Object.hasOwn(message, 'id')) {
        return null;
      }

      try {
        if (message.method === 'initialize') {
          const requestedVersion = message.params?.protocolVersion;
          const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : '2025-03-26';
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: DESIGN_REVIEW_MCP_SERVER_INFO,
            },
          };
        }
        if (message.method === 'ping') {
          return { jsonrpc: '2.0', id, result: {} };
        }
        if (message.method === 'tools/list') {
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: DESIGN_REVIEW_STDIO_MCP_TOOLS },
          };
        }
        if (message.method === 'tools/call') {
          const name = message.params?.name;
          const rawArgs = message.params?.arguments ?? {};
          if (typeof name !== 'string' || !ALLOWED_STDIO_TOOLS.has(name)) {
            return rpcError(-32602, `Unknown MCP tool "${String(name)}"; available tools: review_design, list_design_reviews`);
          }
          if (!isPlainObject(rawArgs)) {
            return rpcError(-32602, `Tool arguments for ${name} must be a JSON object`);
          }
          const preparedArgs = name === 'review_design'
            ? await prepareDesignReviewToolArgs(rawArgs)
            : rawArgs;
          const result = await invokeRemote(name, preparedArgs);
          if (!isPlainObject(result) || !Array.isArray(result.content)) {
            throw new Error(`Invalid MCP tool result from ${name}`);
          }
          return { jsonrpc: '2.0', id, result };
        }
        return rpcError(-32601, `Method not found: ${message.method}`);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (message.method === 'tools/call') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text }],
              isError: true,
            },
          };
        }
        return rpcError(-32603, text);
      }
    },
  };
}

export async function serveDesignReviewMcp(
  server,
  input = process.stdin,
  output = process.stdout,
  { maxConcurrentCalls = 4 } = {},
) {
  const pending = new Set();
  let writes = Promise.resolve();
  let outputError;
  function send(response) {
    if (!response) return writes;
    writes = writes.then(async () => {
      if (outputError) return;
      if (!output.write(`${JSON.stringify(response)}\n`)) {
        await once(output, 'drain');
      }
    }).catch((error) => {
      outputError = error;
    });
    return writes;
  }

  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity, terminal: false })) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        await send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      if (message?.method !== 'tools/call') {
        await send(await server.handle(message));
        continue;
      }
      if (pending.size >= maxConcurrentCalls) {
        if (Object.hasOwn(message, 'id')) {
          await send({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: 'design-review MCP server is busy; retry after an in-flight call finishes.' }],
              isError: true,
            },
          });
        }
        continue;
      }
      const task = Promise.resolve().then(() => server.handle(message)).then(send);
      pending.add(task);
      task.then(() => pending.delete(task), () => pending.delete(task));
    }
  } finally {
    await Promise.allSettled([...pending]);
    await writes;
  }
  if (outputError) throw outputError;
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
  if (review.overallEvaluation) {
    const oe = review.overallEvaluation;
    lines.push(`- 総合点 (overallEvaluation): ${oe.score}/100 (Grade ${oe.grade}, 必須ルール=${oe.gateScore ?? '-'}, 造形=${oe.craftScore ?? '-'}${oe.cappedByBlockingIssue ? ', 不合格のため上限59' : ''})`);
    if (oe.weakestRule) {
      lines.push(`- 最も弱いルール: [${oe.weakestRule.ruleId}] ${oe.weakestRule.ruleName} (違反確率 ${Math.round(oe.weakestRule.violationProbability * 100)}%)`);
    }
  }
  if (review.attemptHistory?.attemptNumber) {
    const ah = review.attemptHistory;
    lines.push(`- 提出回数: ${ah.attemptNumber}回目 (この画面の途中不合格 ${ah.failedCount}件${ah.workItemAttemptCount ? ` / 依頼全体 ${ah.workItemAttemptCount}回` : ''})`);
    for (const item of ah.previousAttempts || []) {
      lines.push(`  - ${item.checkedAt} ${item.verdict} ${item.score ?? '-'}点 ${item.failedRuleIds?.join(', ') || ''}`.trimEnd());
    }
  }
  for (const item of review.attention || []) lines.push(`- 注意 [${item.code}]: ${item.message}`);
  if (review.craftEvaluation) {
    const ce = review.craftEvaluation;
    lines.push(`- プロクラフト評価 (craftEvaluation): ${ce.score}/100 (Grade ${ce.grade}, tier=${ce.designTier}, 基準=${ce.minRequiredScore}, meetsBar=${ce.meetsBar ? 'true' : 'false'})`);
  }
  if (typeof review.cacheHit === 'boolean' || review.usage) {
    const usageParts = [];
    if (typeof review.cacheHit === 'boolean') usageParts.push(`cacheHit=${review.cacheHit}`);
    if (review.usage?.evaluatedRuleCount !== undefined) usageParts.push(`rules=${review.usage.evaluatedRuleCount}`);
    if (review.usage?.inputTokens !== undefined) usageParts.push(`inputTokens=${review.usage.inputTokens}`);
    if (review.usage?.estimatedCostUsd !== undefined) usageParts.push(`costUsd=$${review.usage.estimatedCostUsd}`);
    if (usageParts.length) lines.push(`- 計測: ${usageParts.join(' | ')}`);
  }
  if (review.aiSlopRisk?.detectedRuleIds?.length) {
    lines.push(`  - 検出ルール: ${review.aiSlopRisk.detectedRuleIds.join(', ')}`);
  }
  if (review.aiSlopRisk?.signals?.length) {
    lines.push(`  - AI感シグナル: ${review.aiSlopRisk.signals.join(' / ')}`);
  }
  lines.push('', '## 総評', review.summary || '(なし)');
  if (review.nextAction) {
    lines.push('', '## 次のアクション', review.nextAction);
  }
  if (review.remediationGuidance && review.remediationGuidance !== review.nextAction) {
    lines.push('', '## 呼び出し側エージェント向け調査・修正指針', review.remediationGuidance);
  }

  if (review.heldRules?.length) {
    lines.push('', `## 保留 (${review.heldRules.length}件・合否の境目なので合格ではない)`);
    review.heldRules.forEach((rule) => lines.push(`- [${rule.ruleId}] ${rule.ruleName} @ ${rule.location}: ${rule.reason} / 直し方: ${rule.fix}`));
  }
  lines.push('', `## Blocking Issues (${review.blockingIssues?.length || 0}件・提示前に修正必須)`);
  if (!review.blockingIssues?.length) {
    lines.push('- なし');
  } else {
    review.blockingIssues.forEach((issue, idx) => {
      const scoreMeta = typeof issue.violationProbability === 'number'
        ? ` | violation=${Math.round(issue.violationProbability * 100)}% conf=${Math.round((issue.confidence ?? 0) * 100)}%`
        : '';
      lines.push(`${idx + 1}. [${issue.severity.toUpperCase()} / ${issue.ruleId}] ${issue.title} (${issue.location}${scoreMeta})`);
      if (issue.criterion) lines.push(`   - 判定基準: ${issue.criterion}`);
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
    ownerFeedback: [],
    json: false,
    failOnIssues: true,
    includeWorkItemMedia: false,
    serveMcp: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${token}`);
      return argv[++i];
    };
    if (token === '--help' || token === '-h') opts.help = true;
    else if (token === '--serve-mcp') opts.serveMcp = true;
    else if (token === '--json') opts.json = true;
    else if (token === '--no-fail-on-issues') opts.failOnIssues = false;
    else if (token === '--include-work-item-media') opts.includeWorkItemMedia = true;
    else if (token === '--endpoint') opts.endpoint = next();
    else if (token.startsWith('--endpoint=')) opts.endpoint = token.slice('--endpoint='.length);
    else if (token === '--project-id') opts.projectId = next();
    else if (token === '--project-name') opts.projectName = next();
    else if (token === '--work-item-id') opts.workItemId = next();
    else if (token === '--screen' || token === '--screen-name') opts.screenName = next();
    else if (token === '--screen-key') opts.screenKey = next();
    else if (token === '--route-path') opts.routePath = next();
    else if (token === '--fresh-eyes-reviewer') opts.freshEyesReviewer = next();
    else if (token === '--fresh-eyes-findings') opts.freshEyesFindings = next();
    else if (token === '--structural-change') opts.structuralChange = next();
    else if (token === '--stage') opts.stage = next();
    else if (token === '--design-tier') opts.designTier = next();
    else if (token === '--has-async-state') opts.hasAsyncState = true;
    else if (token === '--no-async-state') opts.hasAsyncState = false;
    else if (token === '--static-screen-reason') opts.staticScreenReason = next();
    else if (token === '--audience' || token === '--target-audience') opts.targetAudience = next();
    else if (token === '--purpose' || token === '--screen-purpose') opts.screenPurpose = next();
    else if (token === '--design-context') opts.designContext = next();
    else if (token === '--design-context-file') opts.designContextFile = next();
    else if (token === '--rule' || token === '--project-rule') opts.projectRules.push(next());
    else if (token === '--request-text') opts.requestText = next();
    else if (token === '--request-text-file') opts.requestTextFile = next();
    else if (token === '--owner-feedback') opts.ownerFeedback.push(next());
    else if (token === '--no-reference-reason') opts.noReferenceReason = next();
    else if (token === '--notes') opts.notes = next();
    else if (token === '--image') opts.images.push({ path: next() });
    else if (token === '--viewport') {
      const vp = next();
      if (opts.images.length > 0) opts.images[opts.images.length - 1].viewport = vp;
    }
    else if (token === '--role') {
      const role = next();
      if (!VALID_IMAGE_ROLES.includes(role)) {
        throw new Error(`Invalid --role: ${role} (expected ${VALID_IMAGE_ROLES.join('|')})`);
      }
      if (opts.images.length > 0) opts.images[opts.images.length - 1].role = role;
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
  '       design-review.mjs --serve-mcp [--endpoint <url>]',
  '',
  'Run Baynex judgment-AI design review via MCP without CI, or start a',
  'standalone zero-dependency stdio MCP server exposing review_design and list_design_reviews.',
  '',
  'Options:',
  '  --serve-mcp                 Run as a standalone stdio MCP server (review_design, list_design_reviews)',
  '  --image <path>              Local PNG/JPEG/WebP file (repeatable, max 4; one must be the current app: --role reference)',
  '  --viewport <WxH>            Viewport metadata for the preceding --image (e.g. 390x844)',
  '  --media-id <rma-...>        Existing Baynex review media attachment ID (repeatable)',
  '  --code-file <path>          UI code file (HTML/CSS/React/Flutter/etc.)',
  '  --diff-file <path>          UI diff file',
  '  --stage <stage>             mockup (default) | screenshot | ui_diff | wireframe',
  '  --design-tier <tier>        flagship (default) | standard',
  '  --role <role>               Role metadata for preceding --image (mockup|screenshot|loading|empty|error|before|after|reference)',
  '  --has-async-state           Require loading-state evidence (role=loading or code/diff) for screenshot/ui_diff',
  '  --no-async-state            Explicitly mark screen as purely static',
  '  --static-screen-reason <t>  Reason why the screen has no async loading state',
  '  --project-id <id>           Baynex projectId (this or --work-item-id is needed to load owner feedback)',
  '  --project-name <name>       Human-readable project name',
  '  --work-item-id <id>         Baynex workItemId to link audit record / media',
  '  --include-work-item-media   Include attached media from --work-item-id',
  '  --screen <name>             Screen or mockup name',
  '  --audience <text>           Target audience description',
  '  --purpose <text>            Screen purpose / primary task',
  '  --design-context <text>     Project design policy and constraints',
  '  --design-context-file <p>   Read design context from file',
  '  --rule <text>               Project-specific rule or prohibition (repeatable)',
  '  --request-text <text>       Original request in the owner\'s own words (required without a work item request)',
  '  --request-text-file <path>  Read the original request from file',
  '  --owner-feedback <text>     Owner feedback Baynex cannot see yet, verbatim (repeatable, max 4)',
  '  --screen-key <key>          Stable key of the screen (same key = same screen, whatever its name)',
  '  --route-path <path>         Route of the screen, e.g. /coaches/:coachId',
  '  --fresh-eyes-reviewer <n>   From the 5th submission: who else looked at the screen',
  '  --fresh-eyes-findings <t>   From the 5th submission: what that person found',
  '  --structural-change <text>  From the 5th submission: what was rebuilt, not just adjusted',
  '  --no-reference-reason <t>   Only for the first screen of a product that has no app: why nothing can be compared',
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
    } else if (opts.serveMcp) {
      const server = createDesignReviewMcpServer({
        env: process.env,
        endpoint: opts.endpoint || '',
      });
      await serveDesignReviewMcp(server, process.stdin, process.stdout);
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
