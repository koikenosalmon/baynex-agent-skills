#!/usr/bin/env node
// Shared portable transport, ReDoS-safe glob matcher, and inline tag extractor
// for Baynex Feature Graph 5-pillar sync scripts (zero external dependencies).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_API_ORIGIN = 'https://api.baynex.jp';
export const DEFAULT_MANIFEST_PATH = '.baynex/spec-manifest.json';

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function normalizePosixPath(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * ReDoS-safe glob matcher supporting `*`, `**`, and `?` over normalized POSIX paths.
 * Runs in deterministic O(N * M) time without regex compilation.
 */
export function matchGlob(pattern, candidate) {
  const pat = normalizePosixPath(pattern);
  const str = normalizePosixPath(candidate);
  if (!pat || !str) return false;
  if (pat === '**' || pat === str) return true;

  const pSegs = pat.split('/').filter(Boolean);
  const sSegs = str.split('/').filter(Boolean);
  const m = pSegs.length;
  const n = sSegs.length;

  const matchSegment = (pSeg, sSeg) => {
    if (pSeg === '*') return true;
    const pm = pSeg.length;
    const sm = sSeg.length;
    let prev = new Uint8Array(sm + 1);
    prev[0] = 1;
    for (let i = 1; i <= pm; i += 1) {
      const curr = new Uint8Array(sm + 1);
      const pc = pSeg[i - 1];
      if (pc === '*') {
        curr[0] = prev[0];
        for (let j = 1; j <= sm; j += 1) {
          curr[j] = prev[j] || curr[j - 1] ? 1 : 0;
        }
      } else {
        for (let j = 1; j <= sm; j += 1) {
          if (pc === '?' || pc === sSeg[j - 1]) curr[j] = prev[j - 1];
        }
      }
      prev = curr;
    }
    return prev[sm] === 1;
  };

  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  for (let i = 1; i <= m; i += 1) {
    const next = new Uint8Array(n + 1);
    const seg = pSegs[i - 1];
    if (seg === '**') {
      next[0] = dp[0];
      for (let j = 1; j <= n; j += 1) {
        next[j] = dp[j] || next[j - 1] ? 1 : 0;
      }
    } else {
      for (let j = 1; j <= n; j += 1) {
        if (dp[j - 1] && matchSegment(seg, sSegs[j - 1])) {
          next[j] = 1;
        }
      }
    }
    dp = next;
  }
  return dp[n] === 1;
}

export function matchAnyGlob(patterns, candidate) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  for (const pat of patterns) {
    if (typeof pat === 'string' && matchGlob(pat, candidate)) return true;
  }
  return false;
}

/**
 * Extracts explicit 1-line feature tags from test or source files:
 *   @baynex-feature:swing-ai.discovery-1a
 *   @baynex-feature(swing-ai.discovery-1a, onboarding-auth.login-entry)
 *   baynex-feature: swing-ai.discovery-1a
 */
export function extractInlineFeatureTags(text) {
  if (!text || typeof text !== 'string') return [];
  const found = new Set();
  const re = /(?:@baynex-feature\s*[:(]\s*([A-Za-z0-9._:,\s-]+?)(?:\)|$|\s*\*\/|\s*$)|baynex-feature\s*:\s*([A-Za-z0-9._:,\s-]+))/gim;
  for (const match of text.matchAll(re)) {
    const raw = (match[1] || match[2] || '').trim();
    for (const token of raw.split(/[\s,]+/)) {
      const key = token.trim().replace(/[)'"`.;]+$/g, '');
      if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key)) {
        found.add(key);
      }
    }
  }
  return [...found];
}

/**
 * Extracts explicit 1-line spec rule tags from test files or test titles:
 *   @baynex-rule:rule-1a2b3c4d5e6f
 *   @baynex-rule(rule-1a2b3c4d5e6f, bnd-9f8e7d6c5b4a)
 *   baynex-rule: rule-1a2b3c4d5e6f
 */
export function extractInlineRuleTags(text) {
  if (!text || typeof text !== 'string') return [];
  const found = new Set();
  const re = /(?:@baynex-rule\s*[:(]\s*([A-Za-z0-9._:,\s-]+?)(?:\)|$|\s*\*\/|\s*$)|baynex-rule\s*:\s*([A-Za-z0-9._:,\s-]+))/gim;
  for (const match of text.matchAll(re)) {
    const raw = (match[1] || match[2] || '').trim();
    for (const token of raw.split(/[\s,]+/)) {
      const id = token.trim().replace(/[)'"`.;]+$/g, '');
      if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
        found.add(id);
      }
    }
  }
  return [...found];
}

export function getGitHeadSha(cwd = process.cwd()) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : '';
  } catch {
    return '';
  }
}

export async function parseEnvFile(filePath) {
  const out = {};
  if (!filePath) return out;
  const text = await readFile(filePath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

export async function fetchGitHubOidcToken({
  requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
  requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  audience = process.env.BAYNEX_OIDC_AUDIENCE || DEFAULT_API_ORIGIN,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!requestUrl || !requestToken) {
    throw new Error('github_oidc_unavailable: ACTIONS_ID_TOKEN_REQUEST_URL/TOKEN not set');
  }
  const url = new URL(requestUrl);
  if (audience) url.searchParams.set('audience', audience);
  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${requestToken}` },
  });
  if (!res.ok) {
    throw new Error(`github_oidc_fetch_failed:${res.status}`);
  }
  const data = await res.json();
  if (!data?.value) throw new Error('github_oidc_empty_token');
  return String(data.value);
}

export async function resolveAuthContext({
  mode = 'auto',
  apiOrigin = process.env.BAYNEX_API_ORIGIN || DEFAULT_API_ORIGIN,
  mcpUrl = process.env.BAYNEX_MCP_URL || '',
  envFile = process.env.BAYNEX_WORK_EXEC_ENV_FILE || '',
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const fileEnv = envFile ? await parseEnvFile(envFile).catch(() => ({})) : {};
  const merged = { ...fileEnv, ...env };
  const resolvedOrigin = (apiOrigin || merged.BAYNEX_API_ORIGIN || DEFAULT_API_ORIGIN).replace(/\/+$/, '');
  const resolvedMcpUrl = (mcpUrl || merged.BAYNEX_MCP_URL || '').replace(/\/+$/, '');
  const workExecToken = merged.BAYNEX_WORK_EXEC_TOKEN || merged.BAYNEX_MCP_WRITE_TOKEN || '';
  const cfClientId = merged.CLOUDFLARE_ACCESS_CLIENT_ID || merged.BAYNEX_MCP_WRITE_ACCESS_CLIENT_ID || '';
  const cfClientSecret = merged.CLOUDFLARE_ACCESS_CLIENT_SECRET || merged.BAYNEX_MCP_WRITE_ACCESS_CLIENT_SECRET || '';

  const hasOidcEnv = Boolean(merged.BAYNEX_OIDC_TOKEN || (merged.ACTIONS_ID_TOKEN_REQUEST_URL && merged.ACTIONS_ID_TOKEN_REQUEST_TOKEN));
  const hasMcpEnv = Boolean(workExecToken);

  let effectiveMode = mode;
  if (effectiveMode === 'auto') {
    if (hasOidcEnv) effectiveMode = 'oidc';
    else if (hasMcpEnv) effectiveMode = 'mcp';
    else throw new Error('auth_not_configured: provide GitHub OIDC (ACTIONS_ID_TOKEN_REQUEST_URL / BAYNEX_OIDC_TOKEN) or BAYNEX_WORK_EXEC_TOKEN / BAYNEX_MCP_WRITE_TOKEN');
  }

  if (effectiveMode === 'oidc') {
    const getTokenForEndpoint = async (endpointPath = '') => {
      if (merged.BAYNEX_OIDC_TOKEN) return merged.BAYNEX_OIDC_TOKEN;
      const cleanEp = String(endpointPath || '').replace(/^\/(?:api\/)?ci\/v1\//, '').replace(/^\/+/, '');
      const audience = merged.BAYNEX_OIDC_AUDIENCE
        || (cleanEp ? `${resolvedOrigin}/ci/v1/${cleanEp}` : resolvedOrigin);
      // Always mint a fresh single-use GitHub OIDC JWT per HTTP request because Baynex /api/ci/v1/*
      // enforces single-use JTI replay protection (distribution_ci_jti). Caching tokens by audience
      // causes 401 ci_denied (jti_reused) on multi-shard test-assurance/ingest, multi-screen
      // ui-catalog/upload, multi-scenario e2e-videos, and multi-major feature-explainers calls.
      return fetchGitHubOidcToken({
        requestUrl: merged.ACTIONS_ID_TOKEN_REQUEST_URL,
        requestToken: merged.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
        audience,
        fetchImpl,
      });
    };
    return {
      mode: 'oidc',
      apiOrigin: resolvedOrigin,
      token: merged.BAYNEX_OIDC_TOKEN || '',
      getTokenForEndpoint,
      cfClientId,
      cfClientSecret,
    };
  }

  if (effectiveMode === 'mcp') {
    if (!workExecToken) {
      throw new Error('work_exec_token_missing: set BAYNEX_WORK_EXEC_TOKEN or BAYNEX_MCP_WRITE_TOKEN');
    }
    if (!resolvedMcpUrl) {
      throw new Error('mcp_url_missing: set --mcp-url or BAYNEX_MCP_URL');
    }
    return {
      mode: 'mcp',
      apiOrigin: resolvedOrigin,
      mcpUrl: resolvedMcpUrl,
      token: workExecToken,
      cfClientId,
      cfClientSecret,
    };
  }

  throw new Error(`unsupported_auth_mode:${mode}`);
}

const RETRYABLE_CI_STATUSES = new Set([500, 502, 503, 504]);

export async function postCiJson(
  endpointPath,
  body,
  auth,
  { idempotencyKey = null, fetchImpl = globalThis.fetch, maxRetries = 2, retryBaseMs = 500 } = {},
) {
  const url = `${auth.apiOrigin.replace(/\/+$/, '')}${endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`}`;
  const canMintFreshToken = typeof auth.getTokenForEndpoint === 'function';
  const attempts = canMintFreshToken ? Math.max(1, Number(maxRetries) + 1) : 1;
  const serializedBody = JSON.stringify(body);
  let lastError = null;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const bearer = canMintFreshToken
      ? await auth.getTokenForEndpoint(endpointPath)
      : auth.token;
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${bearer}`,
    };
    if (idempotencyKey) headers['idempotency-key'] = String(idempotencyKey);
    if (auth.cfClientId && auth.cfClientSecret) {
      headers['cf-access-client-id'] = auth.cfClientId;
      headers['cf-access-client-secret'] = auth.cfClientSecret;
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: serializedBody,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    if (res.ok) return json;
    const err = new Error(`ci_api_error:${res.status}:${endpointPath}:${JSON.stringify(json).slice(0, 300)}`);
    err.status = res.status;
    err.body = json;
    lastError = err;
    if (!RETRYABLE_CI_STATUSES.has(res.status) || attempt >= attempts - 1) {
      throw err;
    }
    const delayMs = Math.max(0, Number(retryBaseMs) || 0) * (2 ** attempt);
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw lastError;
}

export async function callWorkExecMcp(toolName, args, auth, { fetchImpl = globalThis.fetch } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${auth.token}`,
  };
  if (auth.cfClientId && auth.cfClientSecret) {
    headers['cf-access-client-id'] = auth.cfClientId;
    headers['cf-access-client-secret'] = auth.cfClientSecret;
  }
  const res = await fetchImpl(auth.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`mcp_http_error:${res.status}:${text.slice(0, 300)}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
    if (!dataLine) throw new Error(`mcp_invalid_sse_response:${text.slice(0, 200)}`);
    payload = JSON.parse(dataLine.slice(5).trim());
  }
  if (payload?.error) {
    throw new Error(`mcp_rpc_error:${JSON.stringify(payload.error)}`);
  }
  if (payload?.result?.structuredContent) {
    if (payload.result.isError) {
      throw new Error(`mcp_tool_error:${JSON.stringify(payload.result.structuredContent)}`);
    }
    return payload.result.structuredContent;
  }
  const rawText = payload?.result?.content?.[0]?.text || '{}';
  const parsed = JSON.parse(rawText);
  if (payload?.result?.isError || parsed?.error) {
    throw new Error(`mcp_tool_error:${JSON.stringify(parsed)}`);
  }
  return parsed;
}

export async function putSignedBinary(uploadUrl, bytes, {
  contentType = 'application/octet-stream',
  auth = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const headers = { 'content-type': contentType };
  if (auth?.cfClientId && auth?.cfClientSecret) {
    headers['cf-access-client-id'] = auth.cfClientId;
    headers['cf-access-client-secret'] = auth.cfClientSecret;
  }
  // Signed URLs carry ?exp=...&sig=...; pass bearer token only when URL is unsigned.
  if (auth?.token && !/[?&]sig=/.test(uploadUrl)) {
    headers.authorization = `Bearer ${auth.token}`;
  }
  const res = await fetchImpl(uploadUrl, {
    method: 'PUT',
    headers,
    body: bytes,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`binary_upload_failed:${res.status}:${body.slice(0, 300)}`);
  }
  return { ok: true, status: res.status };
}

export function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
