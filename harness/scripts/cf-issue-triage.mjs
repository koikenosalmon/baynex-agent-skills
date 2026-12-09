#!/usr/bin/env node
/**
 * Portable Cloudflare Workers Issues & Unified Logs Custom Alerts AI Triage CLI.
 *
 * Accepts Cloudflare MCP Events (`cloudflare.alert.workers_observability_real_time_issue`),
 * Custom Alerts / Webhook JSON payloads (401/403 auth spikes, WAF spikes, 5xx bursts),
 * scrubs secrets & raw PII fail-closed, correlates recent git deploys, and generates a
 * structured primary triage summary (Markdown or JSON) within seconds.
 *
 * Zero external dependencies — safe to sync into any repository via baynex-harness.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WORKERS_REALTIME_ISSUE_EVENT = 'cloudflare.alert.workers_observability_real_time_issue';

const SENSITIVE_KEY_RE = /(?:^|[_-])(?:authorization|cookie|set[-_]?cookie|token|access[-_]?token|refresh[-_]?token|api[-_]?key|apikey|secret|password|passwd|private[-_]?key|credential|session[-_]?id|cf[-_]?access[-_]?jwt[-_]?assertion|jwt|x[-_]?api[-_]?key)$/i;

const SECRET_STRING_PATTERNS = [
  { name: 'pem_private_key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { name: 'bearer_token', regex: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1 [REDACTED]' },
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: '[REDACTED_JWT]' },
  { name: 'provider_key', regex: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})\b/g, replacement: '[REDACTED_SECRET]' },
  { name: 'query_secret', regex: /([?&](?:token|key|api_key|apikey|secret|password|sig|signature|code|auth)=)[^&#\s]+/gi, replacement: '$1[REDACTED]' },
  { name: 'kv_secret', regex: /\b(api[_-]?key|oauth[_-]?token|access[_-]?token|secret|password|cookie)\s*[:=]\s*["']?([^\s"',;]{6,})["']?/gi, replacement: '$1=[REDACTED]' },
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SAFE_SYNTHETIC_EMAIL_RE = /@(?:example\.(?:com|org|net|invalid)|(?:[a-z0-9-]+\.)*(?:invalid|test|example|local|localhost))$/i;

export function redactSensitiveString(input, stats = null) {
  if (typeof input !== 'string' || !input) return input;
  let text = input;
  for (const { regex, replacement } of SECRET_STRING_PATTERNS) {
    regex.lastIndex = 0;
    text = text.replace(regex, (...args) => {
      if (stats) stats.redactedPatterns += 1;
      if (typeof replacement === 'string' && replacement.includes('$1')) {
        return replacement.replace('$1', args[1]);
      }
      return replacement;
    });
  }
  EMAIL_RE.lastIndex = 0;
  text = text.replace(EMAIL_RE, (email) => {
    if (SAFE_SYNTHETIC_EMAIL_RE.test(email)) return email;
    if (stats) stats.redactedPatterns += 1;
    return '[REDACTED_EMAIL]';
  });
  return text;
}

export function redactSensitiveValue(value, stats = { redactedFields: 0, redactedPatterns: 0 }, depth = 0) {
  if (depth > 10) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveString(value, stats);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactSensitiveValue(item, stats, depth + 1));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      stats.redactedFields += 1;
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactSensitiveValue(val, stats, depth + 1);
    }
  }
  return out;
}

function firstString(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

function firstNumber(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string' && /^\d+(?:\.\d+)?$/.test(c.trim())) return Number(c.trim());
  }
  return null;
}

function toStringList(value) {
  if (!value) return [];
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return [...new Set(value.map((v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '')).filter(Boolean))];
  }
  return [];
}

function toNumberList(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : [value];
  const nums = [];
  for (const item of raw) {
    const n = firstNumber(item);
    if (n !== null) nums.push(n);
  }
  return [...new Set(nums)].sort((a, b) => a - b);
}

function sanitizePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const u = new URL(trimmed);
      return u.pathname || '/';
    }
  } catch {
    // Fall back to stripping query string.
  }
  return trimmed.split('?')[0].split('#')[0];
}

function normalizeIsoTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function classifyEventKind({ eventType, alertName, title, message, statusCodes, wafRules }) {
  const haystack = [eventType, alertName, title, message].filter(Boolean).join(' ').toLowerCase();
  if (
    eventType === WORKERS_REALTIME_ISSUE_EVENT ||
    /workers_observability_real_time_issue|workers[\s_-]?issue|unhandled[\s_-]?exception|runtime[\s_-]?exception/i.test(haystack)
  ) {
    return 'workers_issue';
  }
  if (
    wafRules.length > 0 ||
    /\bwaf\b|firewall|managed_challenge|jschallenge|ddos|bot_fight|security_event/i.test(haystack)
  ) {
    return 'waf_spike';
  }
  if (
    statusCodes.some((c) => c === 401 || c === 403) ||
    /\b401\b|\b403\b|auth_denied|auth[\s_-]?spike|unauthorized|forbidden|access_denied/i.test(haystack)
  ) {
    return 'auth_401_403_spike';
  }
  return 'generic_alert';
}

export function normalizeCloudflareEvent(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new Error('event_payload_must_be_json_object');
  }
  const redaction = { redactedFields: 0, redactedPatterns: 0 };
  const payload = redactSensitiveValue(rawPayload, redaction);

  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const issue =
    (payload.issue && typeof payload.issue === 'object' ? payload.issue : null) ||
    (data.issue && typeof data.issue === 'object' ? data.issue : null) ||
    (payload.event && typeof payload.event === 'object' ? payload.event : null) ||
    {};
  const worker =
    (payload.worker && typeof payload.worker === 'object' ? payload.worker : null) ||
    (data.worker && typeof data.worker === 'object' ? data.worker : null) ||
    (issue.worker && typeof issue.worker === 'object' ? issue.worker : null) ||
    {};

  const eventType = firstString(
    payload.type,
    payload.eventType,
    payload.event_type,
    payload.alert_type,
    data.alert_type,
    data.type,
    'cloudflare.alert.unknown',
  );
  const alertName = firstString(payload.policy_name, payload.name, data.policy_name, data.alert_name, issue.name);
  const service = firstString(
    payload.service,
    data.service,
    issue.service,
    issue.scriptName,
    issue.script_name,
    worker.name,
    worker.script_name,
    data.script_name,
    data.scriptName,
    data.host,
    payload.host,
    'unknown-service',
  );
  const env = firstString(payload.env, payload.environment, data.env, data.environment, issue.env, 'production');
  const title = firstString(
    issue.title,
    issue.summary,
    payload.title,
    payload.subject,
    alertName,
    eventType,
  );
  const message = firstString(
    issue.message,
    issue.errorMessage,
    issue.error_message,
    payload.message,
    payload.text,
    data.message,
    data.text,
    '',
  );
  const errorCode = firstString(
    issue.errorCode,
    issue.error_code,
    issue.exceptionType,
    issue.exception_type,
    data.errorCode,
    data.error_code,
    payload.errorCode,
  );
  const release = firstString(
    issue.release,
    issue.scriptVersionId,
    issue.script_version_id,
    issue.version_id,
    issue.commitSha,
    worker.version_id,
    worker.release,
    data.release,
    data.version_id,
    data.commit_sha,
    payload.release,
  );
  const firstSeenAt = normalizeIsoTimestamp(
    issue.firstSeenAt ?? issue.first_seen_at ?? data.first_seen_at ?? payload.firstSeenAt ?? payload.ts ?? payload.timestamp,
  );
  const lastSeenAt = normalizeIsoTimestamp(
    issue.lastSeenAt ?? issue.last_seen_at ?? data.last_seen_at ?? payload.lastSeenAt ?? payload.ts ?? payload.timestamp ?? firstSeenAt,
  );
  const occurrences = firstNumber(
    issue.occurrences,
    issue.count,
    issue.eventCount,
    issue.event_count,
    data.occurrences,
    data.count,
    data.matches,
    payload.occurrences,
    payload.count,
    1,
  );

  const rawEndpoints = [
    ...toStringList(issue.endpoints),
    ...toStringList(issue.endpoint),
    ...toStringList(issue.path),
    ...toStringList(issue.operation),
    ...toStringList(issue.url),
    ...toStringList(data.endpoints),
    ...toStringList(data.paths),
    ...toStringList(data.path),
    ...toStringList(data.operation),
    ...toStringList(payload.endpoints),
    ...toStringList(payload.path),
  ];
  const endpoints = [...new Set(rawEndpoints.map(sanitizePath).filter(Boolean))];

  const statusCodes = toNumberList([
    ...(Array.isArray(issue.statusCodes) ? issue.statusCodes : [issue.statusCode, issue.status]),
    ...(Array.isArray(data.status_codes) ? data.status_codes : [data.status_code, data.status]),
    ...(Array.isArray(payload.statusCodes) ? payload.statusCodes : [payload.statusCode, payload.status]),
  ]);

  const wafRules = [
    ...new Set([
      ...toStringList(data.rule_ids),
      ...toStringList(data.rule_id),
      ...toStringList(data.waf_rules),
      ...toStringList(issue.rule_ids),
      ...toStringList(issue.rule_id),
      ...toStringList(payload.rule_ids),
      ...toStringList(payload.rule_id),
    ]),
  ];

  const clientAsns = [
    ...new Set([
      ...toStringList(data.client_asns),
      ...toStringList(data.client_asn),
      ...toStringList(data.asns),
      ...toStringList(issue.client_asns),
      ...toStringList(payload.client_asns),
    ]),
  ];

  const sampleStack = firstString(issue.stack, issue.stackTrace, data.stack, payload.stack);
  const eventKind = classifyEventKind({ eventType, alertName, title, message, statusCodes, wafRules });

  const fingerprintSeed = [service, env, eventKind, errorCode || title, endpoints[0] || '*'].join('|');
  const fingerprint = firstString(issue.fingerprint, data.fingerprint, payload.fingerprint) ||
    createHash('sha256').update(fingerprintSeed).digest('hex').slice(0, 16);

  return {
    eventType,
    eventKind,
    alertName,
    service,
    env,
    title,
    message,
    errorCode,
    release,
    firstSeenAt,
    lastSeenAt,
    occurrences,
    endpoints,
    statusCodes,
    wafRules,
    clientAsns,
    sampleStack: sampleStack ? sampleStack.split(/\r?\n/).slice(0, 6).join('\n') : null,
    fingerprint,
    redaction,
  };
}

export function readRecentGitDeploys(repoDir, { limit = 5 } = {}) {
  if (!repoDir) return [];
  const abs = resolve(repoDir);
  if (!existsSync(abs)) return [];
  try {
    const raw = execFileSync(
      'git',
      ['log', `-n`, String(Math.max(1, Math.min(20, limit))), '--format=%H%x1f%cI%x1f%s'],
      { cwd: abs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
    );
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [sha, committedAt, ...subjectParts] = line.split('\x1f');
        return {
          sha: (sha || '').trim(),
          committedAt: normalizeIsoTimestamp(committedAt),
          subject: redactSensitiveString(subjectParts.join(' ').trim()),
        };
      })
      .filter((c) => c.sha);
  } catch {
    return [];
  }
}

export function correlateRecentDeploys({ release, firstSeenAt, recentDeploys = [], windowMinutes = 60 } = {}) {
  const commits = Array.isArray(recentDeploys)
    ? recentDeploys
        .filter((d) => d && typeof d === 'object' && typeof d.sha === 'string' && d.sha.trim())
        .map((d) => ({
          sha: d.sha.trim(),
          committedAt: normalizeIsoTimestamp(d.committedAt || d.deployedAt || d.timestamp),
          subject: redactSensitiveString(String(d.subject || d.message || '')),
        }))
    : [];

  if (commits.length === 0) {
    return {
      status: 'unavailable',
      matchedCommit: null,
      recentCommits: [],
      windowMinutes,
      assessment: '直近デプロイ履歴が未提供のため、GitHub Actions Deploy ログまたはリリース SHA と手動照合してください。',
    };
  }

  const normalizedRelease = typeof release === 'string' ? release.trim().toLowerCase() : '';
  const shaMatch = normalizedRelease && /^[a-f0-9]{7,40}$/i.test(normalizedRelease)
    ? commits.find((c) => c.sha.toLowerCase().startsWith(normalizedRelease) || normalizedRelease.startsWith(c.sha.toLowerCase().slice(0, 7)))
    : null;

  if (shaMatch) {
    return {
      status: 'matched_release_sha',
      matchedCommit: shaMatch,
      recentCommits: commits.slice(0, 5),
      windowMinutes,
      assessment: `イベントのリリース識別子 (${release}) が直近コミット ${shaMatch.sha.slice(0, 12)} (${shaMatch.subject || 'no subject'}) と一致しました。新リリース回帰を第一仮説として確認してください。`,
    };
  }

  const eventMs = firstSeenAt ? Date.parse(firstSeenAt) : NaN;
  if (Number.isFinite(eventMs)) {
    const windowMs = windowMinutes * 60_000;
    const withinWindow = commits.find((c) => {
      if (!c.committedAt) return false;
      const commitMs = Date.parse(c.committedAt);
      if (!Number.isFinite(commitMs)) return false;
      const deltaMs = eventMs - commitMs;
      return deltaMs >= -10 * 60_000 && deltaMs <= windowMs;
    });
    if (withinWindow) {
      return {
        status: 'recent_deploy_within_window',
        matchedCommit: withinWindow,
        recentCommits: commits.slice(0, 5),
        windowMinutes,
        assessment: `障害発生 (${firstSeenAt}) の直前 ${windowMinutes} 分以内にコミット ${withinWindow.sha.slice(0, 12)} (${withinWindow.subject || 'no subject'}) があります。デプロイ起因の回帰有無を優先確認してください。`,
      };
    }
  }

  return {
    status: 'no_recent_deploy',
    matchedCommit: null,
    recentCommits: commits.slice(0, 5),
    windowMinutes,
    assessment: `発生時刻の前後 ${windowMinutes} 分以内に一致する直近コミットは見つかりませんでした。外部トラフィック変化・上流依存・設定変更・データ起因を優先調査してください。`,
  };
}

function determineSeverity(ev) {
  if (ev.eventKind === 'workers_issue') {
    if (ev.occurrences >= 50 || ev.statusCodes.some((c) => c >= 500) || /d1_error|out_of_memory|cpu_limit|uncaught/i.test(`${ev.errorCode || ''} ${ev.message || ''}`)) {
      return 'P0';
    }
    return 'P1';
  }
  if (ev.eventKind === 'auth_401_403_spike') {
    return ev.occurrences >= 100 ? 'P0' : 'P1';
  }
  if (ev.eventKind === 'waf_spike') {
    return ev.occurrences >= 200 ? 'P0' : 'P1';
  }
  return ev.occurrences >= 50 ? 'P1' : 'P2';
}

function buildUnifiedLogsQueries(ev) {
  const svc = ev.service.replace(/"/g, '');
  const queries = [];
  if (ev.eventKind === 'workers_issue') {
    const endpointClause = ev.endpoints.length ? ` AND $workers.event.request.path IN (${ev.endpoints.map((e) => `"${e}"`).join(', ')})` : '';
    queries.push({
      label: 'Workers Observability 例外抽出',
      query: `$metadata.service = "${svc}" AND ($workers.outcome = "exception" OR level = "error")${endpointClause} GROUP BY $workers.scriptVersion.id, operation, errorCode`,
    });
  } else if (ev.eventKind === 'auth_401_403_spike') {
    queries.push({
      label: 'Unified Logs 401/403 認証異常集計',
      query: `$metadata.service = "${svc}" AND ($workers.event.response.status IN (401, 403) OR event = "auth_denied") GROUP BY $workers.event.response.status, operation, $workers.scriptVersion.id`,
    });
  } else if (ev.eventKind === 'waf_spike') {
    const ruleClause = ev.wafRules.length ? ` AND rule_id IN (${ev.wafRules.map((r) => `"${r}"`).join(', ')})` : '';
    queries.push({
      label: 'Cloudflare Security Events / WAF 異常集計',
      query: `action IN ("block", "managed_challenge", "jschallenge", "ratelimit")${ruleClause} GROUP BY action, rule_id, client_asn, client_request_path`,
    });
  } else {
    queries.push({
      label: 'Workers Observability 汎用エラー抽出',
      query: `$metadata.service = "${svc}" AND level IN ("warn", "error") GROUP BY event, operation, errorCode`,
    });
  }
  return queries;
}

function buildHypotheses(ev, deployCorr) {
  const hypotheses = [];
  const deployLikely = deployCorr.status === 'matched_release_sha' || deployCorr.status === 'recent_deploy_within_window';

  if (ev.eventKind === 'workers_issue') {
    if (deployLikely) {
      hypotheses.push({
        rank: 1,
        confidence: 'high',
        title: '直近リリースのコード/バインディング回帰',
        rationale: `デプロイ照合が ${deployCorr.status} であり、新バージョン投入直後から例外が発生している可能性が高い。`,
        verificationQuery: `$metadata.service = "${ev.service}" AND $workers.outcome = "exception" GROUP BY $workers.scriptVersion.id`,
      });
    }
    if (/d1|sqlite|sql|no such column|no such table|busy|locked/i.test(`${ev.title || ''} ${ev.message || ''} ${ev.errorCode || ''}`)) {
      hypotheses.push({
        rank: hypotheses.length + 1,
        confidence: 'high',
        title: 'D1 スキーマ不整合・クエリタイムアウト/ロック競合',
        rationale: 'エラーメッセージに D1/SQL 関連シグナルが含まれる。未適用マイグレーションまたは高コストクエリによるタイムアウトを確認。',
        verificationQuery: `$metadata.service = "${ev.service}" AND level = "error" AND message CONTAINS "D1"`,
      });
    }
    hypotheses.push({
      rank: hypotheses.length + 1,
      confidence: deployLikely ? 'medium' : 'high',
      title: '外部依存 API / バインディング（R2 / DO / OAuth / 上流サービス）の一時障害または入力異常',
      rationale: '特定のエンドポイント・入力パターンまたは外部 API の 5xx/タイムアウトが未捕捉例外になっている可能性。',
      verificationQuery: `$metadata.service = "${ev.service}" AND ($workers.outcome = "exception" OR $workers.event.response.status >= 500) GROUP BY operation, $workers.event.response.status`,
    });
  } else if (ev.eventKind === 'auth_401_403_spike') {
    hypotheses.push({
      rank: 1,
      confidence: deployLikely ? 'high' : 'medium',
      title: '認証/認可設定の回帰（Cloudflare Access AUD・JWT 検証・OAuth クライアント設定・ロール判定）',
      rationale: deployLikely
        ? '直近デプロイと同時期に 401/403 が急増しており、トークン検証・ルートマッピング変更の回帰を最優先で切り分ける必要がある。'
        : '複数パス・複数ユーザーにまたがる場合は、トークン失効・シークレットローテーション・Access ポリシー変更を確認する。',
      verificationQuery: `$metadata.service = "${ev.service}" AND $workers.event.response.status IN (401, 403) GROUP BY operation, $workers.scriptVersion.id`,
    });
    hypotheses.push({
      rank: 2,
      confidence: deployLikely ? 'medium' : 'high',
      title: '外部からの不正アクセス・クレデンシャル試行・期限切れクライアントのリトライループ',
      rationale: '特定エンドポイント（認証・API）または少数 ASN / 特定クライアントバージョンへ集中している場合は攻撃またはクライアント不具合。',
      verificationQuery: `$metadata.service = "${ev.service}" AND event IN ("auth_denied", "rate_limited") GROUP BY operation, actorHash`,
    });
  } else if (ev.eventKind === 'waf_spike') {
    hypotheses.push({
      rank: 1,
      confidence: ev.clientAsns.length === 1 ? 'high' : 'medium',
      title: '外部スキャン・ボット攻撃・特定 ASN からのバーストトラフィック',
      rationale: ev.clientAsns.length
        ? `対象 ASN (${ev.clientAsns.join(', ')}) に WAF 遮断が集中している。攻撃トラフィックであれば遮断継続が正常動作。`
        : 'WAF / レート制限イベントが急増している。ASN・パス・User-Agent の偏りを確認する。',
      verificationQuery: `action IN ("block", "managed_challenge", "ratelimit") GROUP BY client_asn, rule_id, client_request_path`,
    });
    hypotheses.push({
      rank: 2,
      confidence: deployLikely ? 'high' : 'medium',
      title: '正規 API / Webhook に対する WAF マネージドルール誤検知',
      rationale: '正規エンドポイント（JSON ペイロード・Webhook・新機能パス）で特定 rule_id が連続発火している場合は誤検知の可能性がある。',
      verificationQuery: `action IN ("block", "managed_challenge") AND rule_id IN (${ev.wafRules.length ? ev.wafRules.map((r) => `"${r}"`).join(', ') : '"*"'}) GROUP BY client_request_path, rule_id`,
    });
  } else {
    hypotheses.push({
      rank: 1,
      confidence: 'medium',
      title: 'アラート対象メトリクスの異常変動（直近デプロイまたはトラフィック急変）',
      rationale: '汎用アラートのため、直近デプロイ履歴とエラーログの両面から一次切り分けを実施する。',
      verificationQuery: `$metadata.service = "${ev.service}" AND level = "error"`,
    });
  }

  const confRank = { high: 0, medium: 1, low: 2 };
  hypotheses.sort((a, b) => (confRank[a.confidence] ?? 9) - (confRank[b.confidence] ?? 9) || (a.rank - b.rank));
  return hypotheses.map((h, idx) => ({ ...h, rank: idx + 1 }));
}

function buildNextActions(ev, deployCorr) {
  const actions = [
    {
      phase: 'Immediate',
      action: `Cloudflare Unified Logs / Workers Observability で提示クエリを実行し、対象 Worker (${ev.service}) の影響エンドポイントとエラー継続有無を確定する（生 PII / シークレット転記禁止）。`,
    },
  ];
  if (deployCorr.status === 'matched_release_sha' || deployCorr.status === 'recent_deploy_within_window') {
    actions.push({
      phase: 'Verify',
      action: `直近コミット ${deployCorr.matchedCommit.sha.slice(0, 12)} の差分を確認し、新リリース回帰であればアプリのみ直前の正常バージョンへロールバックする（DB リストアは人の明示承認なしに行わない）。`,
    });
  }
  if (ev.eventKind === 'auth_401_403_spike') {
    actions.push({
      phase: 'Mitigate',
      action: '正規ユーザー影響ありなら Access AUD / OAuth / 認可ミドルウェアを即時修正・ロールバック。外部攻撃なら ratelimits / WAF ルール発動とログサンプリング率（head_sampling_rate <= 0.1）を確認する。',
    });
  } else if (ev.eventKind === 'waf_spike') {
    actions.push({
      phase: 'Mitigate',
      action: '誤検知なら対象パス/ルール ID のスコープ限定例外を人の承認後に検討。攻撃なら遮断継続しつつオリジン到達率と Workers ログ容量（50 GB/月無料枠）を監視する。',
    });
  } else {
    actions.push({
      phase: 'Mitigate',
      action: '継続発生中かつユーザー影響がある場合はロールバックまたは該当 Cron/トリガの一時停止を実施し、/healthz と主要スモークを確認する。',
    });
  }
  actions.push({
    phase: 'Prevent',
    action: '復旧後、再現回帰テストと ops-check / .review-lint.json / ランブック更新を PR として構造へ反映する（Encode Lessons in Structure）。',
  });
  return actions;
}

export function triageCloudflareEvent(
  rawPayload,
  { repoDir = null, recentDeploys = null, deployWindowMinutes = 60, now = Date.now() } = {},
) {
  const startedAt = Date.now();
  const ev = normalizeCloudflareEvent(rawPayload);
  const deploys = Array.isArray(recentDeploys)
    ? recentDeploys
    : repoDir
      ? readRecentGitDeploys(repoDir)
      : [];
  const deployCorrelation = correlateRecentDeploys({
    release: ev.release,
    firstSeenAt: ev.firstSeenAt,
    recentDeploys: deploys,
    windowMinutes: deployWindowMinutes,
  });
  const severity = determineSeverity(ev);
  const unifiedLogsQueries = buildUnifiedLogsQueries(ev);
  const hypotheses = buildHypotheses(ev, deployCorrelation);
  const nextActions = buildNextActions(ev, deployCorrelation);

  const scopeParts = [
    `サービス: ${ev.service} (${ev.env})`,
    `発生件数: ${ev.occurrences}`,
    ev.endpoints.length ? `対象パス: ${ev.endpoints.slice(0, 5).join(', ')}` : null,
    ev.statusCodes.length ? `ステータス: ${ev.statusCodes.join(', ')}` : null,
    ev.wafRules.length ? `WAF ルール: ${ev.wafRules.join(', ')}` : null,
    ev.clientAsns.length ? `ASN: ${ev.clientAsns.join(', ')}` : null,
  ].filter(Boolean);

  return {
    schemaVersion: 1,
    triagedAt: new Date(now).toISOString(),
    triageDurationMs: Math.max(0, Date.now() - startedAt),
    eventKind: ev.eventKind,
    eventType: ev.eventType,
    severity,
    service: ev.service,
    env: ev.env,
    release: ev.release,
    firstSeenAt: ev.firstSeenAt,
    lastSeenAt: ev.lastSeenAt,
    occurrences: ev.occurrences,
    fingerprint: ev.fingerprint,
    title: ev.title,
    errorCode: ev.errorCode,
    errorSummary: ev.message || ev.title,
    sampleStack: ev.sampleStack,
    impactScope: {
      summary: scopeParts.join(' / '),
      endpoints: ev.endpoints,
      statusCodes: ev.statusCodes,
      wafRules: ev.wafRules,
      clientAsns: ev.clientAsns,
      occurrences: ev.occurrences,
    },
    deployCorrelation,
    hypotheses,
    unifiedLogsQueries,
    nextActions,
    redaction: ev.redaction,
  };
}

export function formatTriageMarkdown(report) {
  const lines = [];
  lines.push(`# AI 一次調査サマリー [${report.severity}] ${report.title}`);
  lines.push('');
  lines.push(`- **種別**: \`${report.eventKind}\` (\`${report.eventType}\`)`);
  lines.push(`- **対象サービス / 環境**: \`${report.service}\` / \`${report.env}\``);
  lines.push(`- **Fingerprint**: \`${report.fingerprint}\``);
  lines.push(`- **リリース識別子**: ${report.release ? `\`${report.release}\`` : '未指定'}`);
  lines.push(`- **発生時刻**: ${report.firstSeenAt || '不明'}${report.lastSeenAt && report.lastSeenAt !== report.firstSeenAt ? ` 〜 ${report.lastSeenAt}` : ''}`);
  lines.push(`- **一次調査生成所要時間**: ${report.triageDurationMs} ms (目標: 5 分以内)`);
  lines.push(`- **秘密情報・PII 自動マスキング**: フィールド ${report.redaction.redactedFields} 件 / パターン ${report.redaction.redactedPatterns} 件をマスク済み`);
  lines.push('');

  lines.push('## 1. 影響範囲');
  lines.push('');
  lines.push(`- ${report.impactScope.summary}`);
  if (report.errorSummary) lines.push(`- **エラー概要**: ${report.errorSummary}`);
  if (report.sampleStack) {
    lines.push('');
    lines.push('```text');
    lines.push(report.sampleStack);
    lines.push('```');
  }
  lines.push('');

  lines.push('## 2. 直近デプロイ照合');
  lines.push('');
  lines.push(`- **判定**: \`${report.deployCorrelation.status}\` (照合窓: ${report.deployCorrelation.windowMinutes} 分)`);
  lines.push(`- **所見**: ${report.deployCorrelation.assessment}`);
  if (report.deployCorrelation.matchedCommit) {
    const c = report.deployCorrelation.matchedCommit;
    lines.push(`- **一致コミット**: \`${c.sha.slice(0, 12)}\` (${c.committedAt || 'unknown'}) ${c.subject}`);
  }
  lines.push('');

  lines.push('## 3. 切り分け仮説（優先度順）');
  lines.push('');
  for (const h of report.hypotheses) {
    lines.push(`${h.rank}. **[確度: ${h.confidence}] ${h.title}**`);
    lines.push(`   - 根拠: ${h.rationale}`);
    lines.push(`   - 確認クエリ: \`${h.verificationQuery}\``);
  }
  lines.push('');

  lines.push('## 4. Unified Logs / Workers Observability 確認クエリ');
  lines.push('');
  for (const q of report.unifiedLogsQueries) {
    lines.push(`- **${q.label}**:`);
    lines.push('  ```text');
    lines.push(`  ${q.query}`);
    lines.push('  ```');
  }
  lines.push('');

  lines.push('## 5. 次アクション');
  lines.push('');
  for (const a of report.nextActions) {
    lines.push(`- **[${a.phase}]** ${a.action}`);
  }
  lines.push('');

  return lines.join('\n');
}

export function parseCliArgs(argv) {
  const opts = {
    input: '-',
    repo: process.cwd(),
    noGit: false,
    deploys: '',
    format: 'markdown',
    output: '',
    windowMinutes: 60,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--no-git') opts.noGit = true;
    else if (arg === '--input' && argv[i + 1]) opts.input = argv[++i];
    else if (arg.startsWith('--input=')) opts.input = arg.slice('--input='.length);
    else if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length);
    else if (arg === '--deploys' && argv[i + 1]) opts.deploys = argv[++i];
    else if (arg.startsWith('--deploys=')) opts.deploys = arg.slice('--deploys='.length);
    else if (arg === '--format' && argv[i + 1]) opts.format = argv[++i];
    else if (arg.startsWith('--format=')) opts.format = arg.slice('--format='.length);
    else if (arg === '--output' && argv[i + 1]) opts.output = argv[++i];
    else if (arg.startsWith('--output=')) opts.output = arg.slice('--output='.length);
    else if (arg === '--window-minutes' && argv[i + 1]) opts.windowMinutes = Number(argv[++i]);
    else if (arg.startsWith('--window-minutes=')) opts.windowMinutes = Number(arg.slice('--window-minutes='.length));
    else throw new Error(`unknown_option:${arg}`);
  }
  if (!['markdown', 'json'].includes(opts.format)) {
    throw new Error(`unsupported_format:${opts.format}`);
  }
  if (!Number.isFinite(opts.windowMinutes) || opts.windowMinutes <= 0) {
    throw new Error('invalid_window_minutes');
  }
  return opts;
}

const HELP_TEXT = `Usage: node cf-issue-triage.mjs [options]

Generate a secret-redacted AI primary triage summary from Cloudflare Workers Issues
MCP Events (cloudflare.alert.workers_observability_real_time_issue) or Unified Logs /
Custom Alerts (401/403 & WAF spikes) webhook JSON payloads.

Options:
  --input <path|->         Input event JSON file or '-' for stdin (default: -)
  --repo <dir>             Git repository for recent deploy correlation (default: cwd)
  --no-git                 Disable automatic git log correlation
  --deploys <json-file>    Explicit recent deploys JSON array [{ sha, committedAt, subject }]
  --window-minutes <min>   Deploy correlation time window in minutes (default: 60)
  --format <markdown|json> Output format (default: markdown)
  --output <path>          Write output to file in addition to stdout
  -h, --help               Show this help message
`;

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  const rawText = opts.input === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(resolve(opts.input), 'utf8');
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`invalid_json_input:${err.message}`);
  }
  let recentDeploys = null;
  if (opts.deploys) {
    recentDeploys = JSON.parse(readFileSync(resolve(opts.deploys), 'utf8'));
  }
  const report = triageCloudflareEvent(payload, {
    repoDir: opts.noGit ? null : opts.repo,
    recentDeploys,
    deployWindowMinutes: opts.windowMinutes,
  });
  const rendered = opts.format === 'json'
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatTriageMarkdown(report)}\n`;
  if (opts.output) {
    writeFileSync(resolve(opts.output), rendered, 'utf8');
  }
  process.stdout.write(rendered);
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
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`cf-issue-triage failed: ${redactSensitiveString(err?.message || String(err))}\n`);
    process.exitCode = 1;
  }
}
