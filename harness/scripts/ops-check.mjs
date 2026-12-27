#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadObservabilityGuard } from './observability-gate.mjs';
import { stashOutput } from './stash-run.mjs';

export const OPS_MANIFEST_PATH = '.baynex/ops-automation.json';
export const VALID_STACKS = Object.freeze([
  'cloudflare-d1',
  'firebase-firestore',
  'sql-backend',
  'frontend-static',
  'mobile-only',
  'custom',
]);
export const VALID_STATUSES = Object.freeze(['enabled', 'partial', 'planned', 'not_applicable']);

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'vendor',
  '.dart_tool',
  '.next',
  '.gradle',
  '.venv',
  'venv',
  'build',
  'dist',
  'coverage',
  'target',
  'Pods',
  'DerivedData',
  '.review-lint',
  '.wrangler',
]);

const SKIP_SCAN_PREFIX = /^(?:\.baynex\/harness\/|harness\/templates\/|docs\/)/;
const TEST_FIXTURE_SEGMENT = /(?:^|\/)(?:test|tests|__tests__|fixtures|e2e)\//i;

const ALLOW_DESTRUCTIVE = /ops-check:allow-destructive\s+reason=\S+/i;
const ALLOW_OPEN_RULE = /ops-check:allow-open-rule\s+reason=\S+/i;
const ALLOW_SEED_FIXTURE = /ops-check:allow-seed-fixture/i;
const ALLOW_FULL_SAMPLING = /ops-check:allow-full-sampling\s+reason=\S+/i;

const WRANGLER_PRIMARY_RE = /^wrangler\.(?:toml|jsonc?)$/i;
const WRANGLER_ANY_RE = /^wrangler(?:\.[^/]+)?\.(?:toml|jsonc?)$/i;

const SAFE_EMAIL_DOMAIN = /@(?:example\.(?:com|org|net|invalid)|(?:[a-z0-9-]+\.)*(?:invalid|test|example|local|localhost))$/i;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function isIgnoredPath(relPath) {
  return relPath.split('/').some((part) => IGNORED_DIRS.has(part));
}

function walkFiles(root, current = '') {
  const found = [];
  const dir = current ? join(root, current) : root;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const rel = current ? `${current}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      found.push(...walkFiles(root, rel));
    } else if (entry.isFile()) {
      found.push(rel);
    }
  }
  return found.sort();
}

function collectFiles(repoRoot, { staged = false, base = null } = {}) {
  const gitDir = join(repoRoot, '.git');
  if (existsSync(gitDir)) {
    let args;
    if (staged) {
      args = ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'];
    } else if (base) {
      args = ['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...HEAD`];
    } else {
      args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
    }
    const raw = execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return raw
      .split('\0')
      .filter(Boolean)
      .filter((rel) => !isIgnoredPath(rel))
      .filter((rel) => {
        const abs = resolve(repoRoot, rel);
        return existsSync(abs) && lstatSync(abs).isFile();
      })
      .sort();
  }
  if (staged || base) throw new Error('diff_mode_requires_git_repository');
  return walkFiles(repoRoot);
}

function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length));
}

function stripSlashComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function validateOpsManifest(raw) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'manifest_must_be_json_object' });
    return { ok: false, errors, warnings };
  }
  if (raw.schemaVersion !== 1) {
    errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'schemaVersion_must_be_1' });
  }
  if (!VALID_STACKS.includes(raw.stack)) {
    errors.push({
      kind: 'invalid_ops_manifest',
      file: OPS_MANIFEST_PATH,
      detail: `invalid_stack:${String(raw.stack)}`,
    });
  }
  if (typeof raw.service !== 'string' || !raw.service.trim()) {
    errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'service_name_required' });
  }
  const domains = ['migrations', 'seeding', 'observability', 'security', 'release'];
  for (const domain of domains) {
    const section = raw[domain];
    if (section === undefined) {
      warnings.push({ kind: 'ops_manifest_missing_domain', file: OPS_MANIFEST_PATH, detail: `missing_section:${domain}` });
      continue;
    }
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: `invalid_section:${domain}` });
      continue;
    }
    if (!VALID_STATUSES.includes(section.status)) {
      errors.push({
        kind: 'invalid_ops_manifest',
        file: OPS_MANIFEST_PATH,
        detail: `invalid_status:${domain}:${String(section.status)}`,
      });
    }
  }
  if (raw.migrations?.directories !== undefined && !Array.isArray(raw.migrations.directories)) {
    errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'migrations_directories_must_be_array' });
  }
  if (raw.seeding?.directories !== undefined && !Array.isArray(raw.seeding.directories)) {
    errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'seeding_directories_must_be_array' });
  }
  if (raw.seeding && raw.seeding.status !== 'not_applicable' && raw.seeding.syntheticOnly !== true) {
    warnings.push({ kind: 'seeding_not_synthetic_only', file: OPS_MANIFEST_PATH, detail: 'set_seeding_syntheticOnly_true' });
  }
  if (raw.observability && raw.observability.status !== 'not_applicable' && raw.observability.structuredLogging !== true) {
    warnings.push({ kind: 'structured_logging_disabled', file: OPS_MANIFEST_PATH, detail: 'enable_structured_json_logging' });
  }
  if (raw.observability?.allowFullSampling !== undefined) {
    const validAllow =
      Array.isArray(raw.observability.allowFullSampling) &&
      raw.observability.allowFullSampling.every((entry) => {
        if (typeof entry === 'string') return Boolean(entry.trim());
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        return (
          typeof entry.file === 'string' &&
          Boolean(entry.file.trim()) &&
          typeof entry.reason === 'string' &&
          Boolean(entry.reason.trim())
        );
      });
    if (!validAllow) {
      errors.push({
        kind: 'invalid_ops_manifest',
        file: OPS_MANIFEST_PATH,
        detail: 'observability_allowFullSampling_invalid',
      });
    }
  }
  if (raw.security && raw.security.status !== 'not_applicable' && raw.security.rateLimiting !== true) {
    warnings.push({ kind: 'rate_limiting_unconfigured', file: OPS_MANIFEST_PATH, detail: 'configure_rate_limiting' });
  }
  if (raw.security?.safeOutputsWorkflows !== undefined) {
    const validWorkflows =
      Array.isArray(raw.security.safeOutputsWorkflows) &&
      raw.security.safeOutputsWorkflows.every(
        (p) => typeof p === 'string' && /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/.test(p.trim()),
      );
    if (!validWorkflows) {
      errors.push({
        kind: 'invalid_ops_manifest',
        file: OPS_MANIFEST_PATH,
        detail: 'security_safeOutputsWorkflows_must_be_workflow_path_array',
      });
    }
  }
  if (raw.qualityGate !== undefined) {
    if (!raw.qualityGate || typeof raw.qualityGate !== 'object' || Array.isArray(raw.qualityGate)) {
      errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'invalid_section:qualityGate' });
    } else {
      if (
        raw.qualityGate.ignorePaths !== undefined &&
        (!Array.isArray(raw.qualityGate.ignorePaths) ||
          !raw.qualityGate.ignorePaths.every((p) => typeof p === 'string' && Boolean(p.trim())))
      ) {
        errors.push({
          kind: 'invalid_ops_manifest',
          file: OPS_MANIFEST_PATH,
          detail: 'qualityGate_ignorePaths_must_be_string_array',
        });
      }
      if (raw.qualityGate.ignoreRules !== undefined) {
        const validRules =
          Array.isArray(raw.qualityGate.ignoreRules) &&
          raw.qualityGate.ignoreRules.every((entry) => {
            if (typeof entry === 'string') return Boolean(entry.trim());
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
            const hasPath = entry.path === undefined || (typeof entry.path === 'string' && Boolean(entry.path.trim()));
            const hasRule = typeof entry.rule === 'string' && Boolean(entry.rule.trim());
            const hasRules =
              Array.isArray(entry.rules) &&
              entry.rules.length > 0 &&
              entry.rules.every((r) => typeof r === 'string' && Boolean(r.trim()));
            return hasPath && (hasRule || hasRules);
          });
        if (!validRules) {
          errors.push({
            kind: 'invalid_ops_manifest',
            file: OPS_MANIFEST_PATH,
            detail: 'qualityGate_ignoreRules_invalid',
          });
        }
      }
    }
  }
  if (raw.uiDesignGuard !== undefined) {
    const ug = raw.uiDesignGuard;
    if (!ug || typeof ug !== 'object' || Array.isArray(ug)) {
      errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'invalid_section:uiDesignGuard' });
    } else {
      if (ug.enabled !== undefined && typeof ug.enabled !== 'boolean') {
        errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail: 'uiDesignGuard_enabled_must_be_boolean' });
      }
      for (const field of ['includePaths', 'ignorePaths', 'allowedColors', 'legacyWidgets', 'rawSpinners']) {
        if (
          ug[field] !== undefined &&
          (!Array.isArray(ug[field]) || !ug[field].every((v) => typeof v === 'string' && Boolean(v.trim())))
        ) {
          errors.push({
            kind: 'invalid_ops_manifest',
            file: OPS_MANIFEST_PATH,
            detail: `uiDesignGuard_${field}_must_be_string_array`,
          });
        }
      }
      if (
        ug.allowedSpacing !== undefined &&
        (!Array.isArray(ug.allowedSpacing) || !ug.allowedSpacing.every((n) => typeof n === 'number' && Number.isFinite(n)))
      ) {
        errors.push({
          kind: 'invalid_ops_manifest',
          file: OPS_MANIFEST_PATH,
          detail: 'uiDesignGuard_allowedSpacing_must_be_number_array',
        });
      }
      if (ug.minFontSize !== undefined && (typeof ug.minFontSize !== 'number' || !Number.isFinite(ug.minFontSize) || ug.minFontSize <= 0)) {
        errors.push({
          kind: 'invalid_ops_manifest',
          file: OPS_MANIFEST_PATH,
          detail: 'uiDesignGuard_minFontSize_must_be_positive_number',
        });
      }
    }
  }
  for (const detail of loadObservabilityGuard(raw).errors) {
    errors.push({ kind: 'invalid_ops_manifest', file: OPS_MANIFEST_PATH, detail });
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function scanMigrationSql(relPath, text) {
  const errors = [];
  const warnings = [];
  if (/\.down\.sql$/i.test(relPath)) {
    return { errors, warnings };
  }

  const allowDestructive = ALLOW_DESTRUCTIVE.test(text);
  const cleaned = stripSqlComments(text);

  const destructiveRules = [
    { kind: 'destructive_ddl_drop_table', regex: /\bDROP\s+TABLE\b/gi, detail: 'unannotated_drop_table' },
    { kind: 'destructive_ddl_drop_column', regex: /\bDROP\s+COLUMN\b/gi, detail: 'unannotated_drop_column' },
    { kind: 'destructive_ddl_truncate', regex: /\bTRUNCATE\s+TABLE\b/gi, detail: 'unannotated_truncate_table' },
    { kind: 'destructive_ddl_rename', regex: /\bALTER\s+TABLE\b[^;]*\bRENAME\s+(?:TO|COLUMN)\b/gi, detail: 'unannotated_alter_rename' },
  ];

  for (const rule of destructiveRules) {
    rule.regex.lastIndex = 0;
    for (const match of cleaned.matchAll(rule.regex)) {
      const line = lineNumberAt(cleaned, match.index);
      if (allowDestructive) {
        warnings.push({ kind: `${rule.kind}_acknowledged`, file: relPath, line, detail: 'acknowledged_destructive_ddl' });
      } else {
        errors.push({
          kind: rule.kind,
          file: relPath,
          line,
          detail: `${rule.detail} (use expand-contract or annotate '-- ops-check:allow-destructive reason=...')`,
        });
      }
    }
  }

  // Statement-level unbounded DELETE check (DELETE FROM tbl; without WHERE)
  const statements = cleaned.split(';');
  let offset = 0;
  for (const stmt of statements) {
    const delMatch = /\bDELETE\s+FROM\s+[A-Za-z0-9_"`.\[\]]+/i.exec(stmt);
    if (delMatch && !/\bWHERE\b/i.test(stmt)) {
      const line = lineNumberAt(cleaned, offset + delMatch.index);
      if (allowDestructive) {
        warnings.push({ kind: 'destructive_ddl_unbounded_delete_acknowledged', file: relPath, line, detail: 'acknowledged_unbounded_delete' });
      } else {
        errors.push({
          kind: 'destructive_ddl_unbounded_delete',
          file: relPath,
          line,
          detail: 'unbounded_delete_without_where (add WHERE or annotate -- ops-check:allow-destructive reason=...)',
        });
      }
    }
    offset += stmt.length + 1;
  }

  // Expand-Contract advisory: ADD COLUMN ... NOT NULL without DEFAULT
  const addNotNull = /\bALTER\s+TABLE\b[^;]*\bADD\s+(?:COLUMN\s+)?[^;]*\bNOT\s+NULL\b/gi;
  for (const match of cleaned.matchAll(addNotNull)) {
    if (!/\bDEFAULT\b/i.test(match[0])) {
      warnings.push({
        kind: 'non_expand_not_null_column',
        file: relPath,
        line: lineNumberAt(cleaned, match.index),
        detail: 'add_not_null_column_without_default',
      });
    }
  }

  // Idempotency advisory: CREATE TABLE / CREATE INDEX without IF NOT EXISTS
  const createWithoutIfNotExists = /\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+(?!IF\s+NOT\s+EXISTS\b)/gi;
  for (const match of cleaned.matchAll(createWithoutIfNotExists)) {
    const prefix = cleaned.slice(Math.max(0, match.index - 12), match.index + 24);
    if (/\bCREATE\s+TEMP(?:ORARY)?\s+TABLE\b/i.test(prefix)) continue;
    warnings.push({
      kind: 'non_idempotent_create_ddl',
      file: relPath,
      line: lineNumberAt(cleaned, match.index),
      detail: 'consider_if_not_exists_for_idempotency',
    });
  }

  return { errors, warnings };
}

export function scanSeedContent(relPath, text) {
  const errors = [];
  const warnings = [];
  const lines = text.split(/\r?\n/);

  if (/^(?:--\s*)?(?:PostgreSQL database dump|MySQL dump|mysqldump)/im.test(text) && !ALLOW_SEED_FIXTURE.test(text)) {
    warnings.push({
      kind: 'seed_possible_prod_dump',
      file: relPath,
      line: 1,
      detail: 'seed_looks_like_database_dump_use_synthetic_data_only',
    });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ALLOW_SEED_FIXTURE.test(line)) continue;
    EMAIL_REGEX.lastIndex = 0;
    for (const match of line.matchAll(EMAIL_REGEX)) {
      const email = match[0];
      if (!SAFE_EMAIL_DOMAIN.test(email)) {
        warnings.push({
          kind: 'seed_potential_real_pii',
          file: relPath,
          line: i + 1,
          detail: 'non_synthetic_email_domain_in_seed (prefer @example.invalid or @synthetic.test)',
        });
      }
    }
  }
  return { errors, warnings };
}

function stripJsonCommentsAndTrailingCommas(text) {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') out += '\n';
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseTomlScalar(raw) {
  const val = raw.trim();
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(val)) return Number(val);
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  return undefined;
}

function stripTomlInlineComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function assignNestedObsField(scopes, scopeName, pathParts, value, line) {
  let entry = scopes.get(scopeName);
  if (!entry) {
    entry = { scope: scopeName, line, obs: {} };
    scopes.set(scopeName, entry);
  }
  if (pathParts.length === 1) {
    entry.obs[pathParts[0]] = value;
  } else if (pathParts.length === 2 && (pathParts[0] === 'logs' || pathParts[0] === 'traces')) {
    if (!entry.obs[pathParts[0]] || typeof entry.obs[pathParts[0]] !== 'object') {
      entry.obs[pathParts[0]] = {};
    }
    entry.obs[pathParts[0]][pathParts[1]] = value;
  }
}

function parseTomlObservabilityScopes(text) {
  const scopes = new Map();
  let currentSection = '';
  const lines = text.split(/\r?\n/);

  const applyInlineTable = (scopeName, prefixParts, body, lineNo) => {
    for (const pair of body.split(',')) {
      const eq = pair.indexOf('=');
      if (eq === -1) continue;
      const k = pair.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      const v = parseTomlScalar(pair.slice(eq + 1));
      if (k && v !== undefined) {
        assignNestedObsField(scopes, scopeName, [...prefixParts, ...k.split('.')], v, lineNo);
      }
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const cleaned = stripTomlInlineComment(lines[i]).trim();
    if (!cleaned) continue;

    const secMatch = /^\[([^\[\]]+)\]$/.exec(cleaned);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      const obsSec = /^(?:env\.([A-Za-z0-9_-]+)\.)?observability(?:\.(logs|traces))?$/.exec(currentSection);
      if (obsSec) {
        const scopeName = obsSec[1] ? `env.${obsSec[1]}` : 'root';
        if (!scopes.has(scopeName)) scopes.set(scopeName, { scope: scopeName, line: lineNo, obs: {} });
        if (obsSec[2]) {
          const target = scopes.get(scopeName);
          if (!target.obs[obsSec[2]]) target.obs[obsSec[2]] = {};
        }
      }
      continue;
    }

    const eq = cleaned.indexOf('=');
    if (eq === -1) continue;
    const rawKey = cleaned.slice(0, eq).trim();
    const rawVal = cleaned.slice(eq + 1).trim();
    const fullKey = currentSection ? `${currentSection}.${rawKey}` : rawKey;
    const keyMatch = /^(?:env\.([A-Za-z0-9_-]+)\.)?observability(?:\.(.+))?$/.exec(fullKey);
    if (!keyMatch) continue;

    const scopeName = keyMatch[1] ? `env.${keyMatch[1]}` : 'root';
    const subPath = keyMatch[2] ? keyMatch[2].split('.').map((s) => s.trim()).filter(Boolean) : [];
    const inlineMatch = /^\{([\s\S]*)\}$/.exec(rawVal);
    if (inlineMatch) {
      applyInlineTable(scopeName, subPath, inlineMatch[1], lineNo);
    } else if (subPath.length > 0) {
      const parsedVal = parseTomlScalar(rawVal);
      if (parsedVal !== undefined) {
        assignNestedObsField(scopes, scopeName, subPath, parsedVal, lineNo);
      }
    }
  }
  return [...scopes.values()];
}

function parseJsonObservabilityScopes(text) {
  let parsed;
  try {
    parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(text));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const scopes = [];
  const obsLineMatch = /"observability"\s*:/.exec(text);
  const rootLine = obsLineMatch ? lineNumberAt(text, obsLineMatch.index) : undefined;
  if (parsed.observability && typeof parsed.observability === 'object' && !Array.isArray(parsed.observability)) {
    scopes.push({ scope: 'root', line: rootLine, obs: parsed.observability });
  }
  if (parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) {
    for (const [envName, envCfg] of Object.entries(parsed.env)) {
      if (envCfg?.observability && typeof envCfg.observability === 'object' && !Array.isArray(envCfg.observability)) {
        scopes.push({ scope: `env.${envName}`, line: rootLine, obs: envCfg.observability });
      }
    }
  }
  return scopes;
}

export function scanWranglerObservability(relPath, text, { allowFullSamplingFiles = null } = {}) {
  const warnings = [];
  const base = basename(relPath).toLowerCase();
  if (!WRANGLER_ANY_RE.test(base)) return { warnings };

  const allowAnnotated =
    ALLOW_FULL_SAMPLING.test(text) ||
    Boolean(allowFullSamplingFiles && allowFullSamplingFiles.has(relPath));

  const isToml = base.endsWith('.toml');
  const scopes = isToml ? parseTomlObservabilityScopes(text) : parseJsonObservabilityScopes(text);
  if (!Array.isArray(scopes)) return { warnings };

  for (const { scope, line, obs } of scopes) {
    if (!obs || typeof obs !== 'object') continue;
    if (allowAnnotated) continue;

    const scopeLabel = scope === 'root' ? '' : `[${scope}] `;
    const logs = obs.logs && typeof obs.logs === 'object' ? obs.logs : null;
    const traces = obs.traces && typeof obs.traces === 'object' ? obs.traces : null;

    const logsActive =
      (obs.enabled === true && logs?.enabled !== false) ||
      (logs?.enabled === true && obs.enabled !== false);
    const logsPersisted = logs?.persist !== false;

    if (logsActive && logsPersisted) {
      const effectiveRate =
        typeof logs?.head_sampling_rate === 'number'
          ? logs.head_sampling_rate
          : typeof obs.head_sampling_rate === 'number'
            ? obs.head_sampling_rate
            : null;

      if (effectiveRate === null) {
        warnings.push({
          kind: 'worker_observability_full_sampling',
          file: relPath,
          ...(line ? { line } : {}),
          detail: `${scopeLabel}observability_enabled_without_head_sampling_rate_defaults_to_1.0 (set head_sampling_rate <= 0.1 or annotate ops-check:allow-full-sampling reason=...)`,
        });
      } else if (effectiveRate >= 1) {
        warnings.push({
          kind: 'worker_observability_full_sampling',
          file: relPath,
          ...(line ? { line } : {}),
          detail: `${scopeLabel}observability_head_sampling_rate_is_full_${effectiveRate} (set head_sampling_rate <= 0.1 or annotate ops-check:allow-full-sampling reason=...)`,
        });
      }
    }

    const tracesActive = traces?.enabled === true && obs.enabled !== false;
    const tracesPersisted = traces?.persist !== false;
    if (tracesActive && tracesPersisted) {
      const traceRate =
        typeof traces.head_sampling_rate === 'number'
          ? traces.head_sampling_rate
          : typeof obs.head_sampling_rate === 'number'
            ? obs.head_sampling_rate
            : null;
      if (traceRate === null || traceRate >= 1) {
        warnings.push({
          kind: 'worker_observability_full_sampling',
          file: relPath,
          ...(line ? { line } : {}),
          detail: `${scopeLabel}observability_traces_full_sampling_${traceRate ?? 'default_1.0'} (set traces.head_sampling_rate <= 0.1 or annotate ops-check:allow-full-sampling reason=...)`,
        });
      }
    }
  }

  return { warnings };
}

export function scanSecurityConfig(relPath, text, { allowFullSamplingFiles = null } = {}) {
  const errors = [];
  const warnings = [];
  const base = basename(relPath).toLowerCase();

  if (base === 'firestore.rules' || (relPath.endsWith('.rules') && /service\s+cloud\.firestore/.test(text))) {
    const cleaned = stripSlashComments(text);
    const allowOpen = ALLOW_OPEN_RULE.test(text);
    const openRegex = /\ballow\s+(?:read\s*,\s*write|write\s*,\s*read|write)\s*:\s*if\s+true\b/gi;
    for (const match of cleaned.matchAll(openRegex)) {
      const line = lineNumberAt(cleaned, match.index);
      if (allowOpen) {
        warnings.push({ kind: 'open_firestore_rules_acknowledged', file: relPath, line, detail: 'acknowledged_open_firestore_rule' });
      } else {
        errors.push({
          kind: 'open_firestore_rules',
          file: relPath,
          line,
          detail: 'unrestricted_firestore_write_rule (scope access or annotate // ops-check:allow-open-rule reason=...)',
        });
      }
    }
  }

  if (WRANGLER_PRIMARY_RE.test(base)) {
    if (!/\bobservability\b/i.test(text)) {
      warnings.push({ kind: 'worker_observability_not_configured', file: relPath, detail: 'configure_worker_observability' });
    }
    if (!/\bratelimits\b/i.test(text)) {
      warnings.push({ kind: 'worker_ratelimits_not_configured', file: relPath, detail: 'consider_worker_ratelimits' });
    }
  }

  if (WRANGLER_ANY_RE.test(base)) {
    const obsRes = scanWranglerObservability(relPath, text, { allowFullSamplingFiles });
    warnings.push(...obsRes.warnings);
  }

  if (/\.(?:[cm]?[jt]sx?|py|go|dart)$/i.test(base) && !TEST_FIXTURE_SEGMENT.test(relPath)) {
    const hasWildcardOrigin = /Access-Control-Allow-Origin["']?\s*[:,]\s*["']\*["']/i.test(text);
    const hasCredentialsTrue = /Access-Control-Allow-Credentials["']?\s*[:,]\s*["']?true["']?/i.test(text);
    if (hasWildcardOrigin && hasCredentialsTrue) {
      warnings.push({
        kind: 'permissive_cors_with_credentials',
        file: relPath,
        detail: 'wildcard_cors_origin_paired_with_credentials',
      });
    }
  }

  return { errors, warnings };
}

const SAFE_OUTPUTS_MARKER_RE = /^\s*#\s*baynex-safe-outputs\s*:\s*true\b/im;
const SAFE_OUTPUTS_VALIDATOR_REF_RE = /safe-outputs-validator\.mjs\b/;
const SAFE_OUTPUTS_ROLE_RE = /^\s*#\s*baynex-safe-outputs-role\s*:\s*(analyze|apply|context)\b/i;
const ANALYZE_JOB_NAME_RE = /^(?:agent-analyze|analyze|ai-analyze|infer|agent-infer)(?:-|$)/i;
const APPLY_JOB_NAME_RE = /^(?:safe-outputs-apply|apply-safe-outputs|safe-outputs)(?:-|$)/i;
const AI_INFERENCE_SECRET_RE = /^(?:BAYNEX_)?(?:GEMINI|OPENAI|ANTHROPIC)_API_KEY$/;
const FORBIDDEN_ANALYZE_WRITE_SECRET_RE = /(?:CLOUDFLARE_API_TOKEN|GITHUB_APP_PRIVATE_KEY|CREDENTIALS_KEY|DATA_KEY|NPM_TOKEN|NODE_AUTH_TOKEN|AWS_SECRET_ACCESS_KEY|DEPLOY_KEY|GH_PAT|GITHUB_PAT|SLACK_WEBHOOK|RECOVERY_AUTHORITY_SECRET|SIGNING_KEY)/i;

function parsePermissionsBlock(lines, startIndex, baseIndent) {
  const header = lines[startIndex];
  const inlineMatch = header.match(/^\s*permissions\s*:\s*(\S+.*?)\s*(?:#.*)?$/);
  if (inlineMatch) {
    const rawVal = inlineMatch[1].trim();
    if (rawVal === '{}') return { scalar: null, map: {}, endIndex: startIndex };
    return { scalar: rawVal, map: null, endIndex: startIndex };
  }
  const map = {};
  let idx = startIndex + 1;
  while (idx < lines.length) {
    const line = lines[idx];
    if (!line.trim() || /^\s*#/.test(line)) {
      idx += 1;
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    const entry = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*([A-Za-z0-9_-]+)/);
    if (entry) {
      map[entry[1]] = entry[2];
    }
    idx += 1;
  }
  return { scalar: null, map, endIndex: idx - 1 };
}

function parseNeedsList(lines, startIndex, baseIndent) {
  const header = lines[startIndex];
  const inlineMatch = header.match(/^\s*needs\s*:\s*(.+?)\s*(?:#.*)?$/);
  if (inlineMatch) {
    const raw = inlineMatch[1].trim();
    if (raw.startsWith('[') && raw.endsWith(']')) {
      return raw
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    }
    return [raw.replace(/^['"]|['"]$/g, '')].filter(Boolean);
  }
  const needs = [];
  let idx = startIndex + 1;
  while (idx < lines.length) {
    const line = lines[idx];
    if (!line.trim() || /^\s*#/.test(line)) {
      idx += 1;
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    const item = line.match(/^\s*-\s*([A-Za-z0-9_-]+)/);
    if (item) needs.push(item[1]);
    idx += 1;
  }
  return needs;
}

function parseWorkflowStructure(yamlText) {
  const lines = String(yamlText || '').split(/\r?\n/);
  let topPermissions = null;
  let jobsStart = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^permissions\s*:/.test(line)) {
      const parsed = parsePermissionsBlock(lines, i, 0);
      topPermissions = parsed.scalar !== null ? { scalar: parsed.scalar } : { map: parsed.map };
      i = parsed.endIndex;
      continue;
    }
    if (/^jobs\s*:\s*(?:#.*)?$/.test(line)) {
      jobsStart = i + 1;
      break;
    }
  }

  const jobs = [];
  if (jobsStart !== -1) {
    let jobIndent = null;
    let pendingRole = null;
    let current = null;

    const flush = () => {
      if (current) jobs.push(current);
      current = null;
    };

    for (let i = jobsStart; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      const roleComment = line.match(SAFE_OUTPUTS_ROLE_RE);
      if (roleComment) {
        const indent = line.match(/^(\s*)/)[1].length;
        if (current && jobIndent !== null && indent > jobIndent) {
          current.role = roleComment[1].toLowerCase();
        } else {
          pendingRole = roleComment[1].toLowerCase();
        }
        continue;
      }
      if (/^\s*#/.test(line)) continue;

      const indent = line.match(/^(\s*)/)[1].length;
      if (indent === 0) {
        flush();
        break;
      }
      if (jobIndent === null) {
        jobIndent = indent;
      }
      if (indent === jobIndent) {
        const jobMatch = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/);
        if (jobMatch) {
          flush();
          current = {
            id: jobMatch[1],
            line: i + 1,
            role: pendingRole,
            permissions: null,
            needs: [],
            secrets: new Set(),
            rawLines: [],
          };
          pendingRole = null;
          continue;
        }
      }

      if (current) {
        current.rawLines.push(line);
        for (const secMatch of line.matchAll(/\bsecrets\.([A-Za-z0-9_]+)\b/g)) {
          current.secrets.add(secMatch[1]);
        }
        const propIndent = line.match(/^(\s*)/)[1].length;
        if (propIndent === jobIndent + 2) {
          if (/^\s*permissions\s*:/.test(line)) {
            const parsed = parsePermissionsBlock(lines, i, propIndent);
            current.permissions = parsed.scalar !== null ? { scalar: parsed.scalar } : { map: parsed.map };
            i = parsed.endIndex;
          } else if (/^\s*needs\s*:/.test(line)) {
            current.needs.push(...parseNeedsList(lines, i, propIndent));
          }
        }
      }
    }
    flush();
  }

  return { topPermissions, jobs };
}

function isStrictContentsReadOnly(perm) {
  if (!perm || (perm.scalar !== undefined && perm.scalar !== null)) return false;
  const map = perm.map;
  if (!map || typeof map !== 'object') return false;
  const keys = Object.keys(map);
  return keys.length === 1 && keys[0] === 'contents' && map.contents === 'read';
}

function hasWritePermission(perm) {
  if (!perm) return false;
  if (perm.scalar === 'write-all') return true;
  if (!perm.map) return false;
  return Object.values(perm.map).some((level) => level === 'write');
}

export function isSafeOutputsWorkflow(relPath, yamlText, declaredWorkflows = []) {
  const norm = String(relPath || '').replace(/^\.\/+/, '');
  if (!/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(norm)) return false;
  if (Array.isArray(declaredWorkflows) && declaredWorkflows.includes(norm)) return true;
  return SAFE_OUTPUTS_MARKER_RE.test(yamlText) || SAFE_OUTPUTS_VALIDATOR_REF_RE.test(yamlText);
}

/**
 * Static permission & role separation check for GitHub Agentic Workflows style Safe Outputs workflows.
 * Only scans workflows opted into Safe Outputs (via marker, validator reference, or ops manifest);
 * non-target workflows are intentionally left untouched.
 */
export function scanSafeOutputsWorkflow(relPath, yamlText) {
  const errors = [];
  const warnings = [];
  const { topPermissions, jobs } = parseWorkflowStructure(yamlText);

  if (!topPermissions) {
    errors.push({
      kind: 'safe_outputs_missing_top_level_permissions',
      file: relPath,
      line: 1,
      detail: 'declare top-level permissions: { contents: read } on Safe Outputs workflows',
    });
  } else if (hasWritePermission(topPermissions)) {
    errors.push({
      kind: 'safe_outputs_top_level_write_permission',
      file: relPath,
      line: 1,
      detail: 'top-level permissions must not grant write access; scope write permissions strictly to the apply job',
    });
  }

  const analyzeJobs = jobs.filter(
    (job) =>
      job.role === 'analyze' ||
      (!job.role && ANALYZE_JOB_NAME_RE.test(job.id)),
  );
  const applyJobs = jobs.filter(
    (job) =>
      job.role === 'apply' ||
      (!job.role && APPLY_JOB_NAME_RE.test(job.id)),
  );

  if (analyzeJobs.length === 0) {
    errors.push({
      kind: 'safe_outputs_missing_analyze_job',
      file: relPath,
      detail: 'Safe Outputs workflow must define a read-only analyze job (e.g. agent-analyze)',
    });
  }
  if (applyJobs.length === 0) {
    errors.push({
      kind: 'safe_outputs_missing_apply_job',
      file: relPath,
      detail: 'Safe Outputs workflow must define a separate safe-outputs-apply job',
    });
  }

  const analyzeIds = new Set(analyzeJobs.map((j) => j.id));

  for (const job of analyzeJobs) {
    const effective = job.permissions || topPermissions;
    if (!isStrictContentsReadOnly(effective)) {
      errors.push({
        kind: 'safe_outputs_analyze_excessive_permissions',
        file: relPath,
        line: job.line,
        detail: `analyze job '${job.id}' must restrict permissions strictly to { contents: read }`,
      });
    }
    for (const secretName of job.secrets) {
      if (FORBIDDEN_ANALYZE_WRITE_SECRET_RE.test(secretName)) {
        errors.push({
          kind: 'safe_outputs_analyze_write_secret',
          file: relPath,
          line: job.line,
          detail: `analyze job '${job.id}' must not receive write/deploy secret '${secretName}'`,
        });
      }
    }
  }

  for (const job of applyJobs) {
    const hasAnalyzeDep = job.needs.some((dep) => analyzeIds.has(dep));
    if (analyzeJobs.length > 0 && !hasAnalyzeDep) {
      errors.push({
        kind: 'safe_outputs_apply_missing_needs',
        file: relPath,
        line: job.line,
        detail: `apply job '${job.id}' must declare needs referencing an analyze job`,
      });
    }
    const rawBody = job.rawLines.join('\n');
    if (!SAFE_OUTPUTS_VALIDATOR_REF_RE.test(rawBody)) {
      errors.push({
        kind: 'safe_outputs_apply_missing_validator',
        file: relPath,
        line: job.line,
        detail: `apply job '${job.id}' must invoke safe-outputs-validator.mjs before external writes`,
      });
    }
    for (const secretName of job.secrets) {
      if (AI_INFERENCE_SECRET_RE.test(secretName)) {
        errors.push({
          kind: 'safe_outputs_apply_ai_secret',
          file: relPath,
          line: job.line,
          detail: `apply job '${job.id}' must not receive AI inference secret '${secretName}'`,
        });
      }
    }
  }

  return { errors, warnings };
}

function normalizeDirPrefix(dir) {
  return String(dir || '').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function isUnderDirs(relPath, dirs) {
  return dirs.some((dir) => {
    const norm = normalizeDirPrefix(dir);
    return norm && (relPath === norm || relPath.startsWith(`${norm}/`));
  });
}

export async function runOpsCheck({ target = process.cwd(), staged = false, base = null, withApg = false } = {}) {
  const repoRoot = resolve(target);
  const errors = [];
  const warnings = [];

  const manifestAbs = resolve(repoRoot, OPS_MANIFEST_PATH);
  let manifest = null;
  let manifestPresent = false;
  let manifestValid = false;

  if (existsSync(manifestAbs) && lstatSync(manifestAbs).isFile()) {
    manifestPresent = true;
    try {
      manifest = JSON.parse(readFileSync(manifestAbs, 'utf8'));
      const validated = validateOpsManifest(manifest);
      manifestValid = validated.ok;
      errors.push(...validated.errors);
      warnings.push(...validated.warnings);
    } catch (error) {
      errors.push({ kind: 'invalid_ops_manifest_json', file: OPS_MANIFEST_PATH, detail: error.message });
    }
  } else {
    warnings.push({
      kind: 'missing_ops_manifest',
      file: OPS_MANIFEST_PATH,
      detail: 'run baynex-harness ops-init --stack <stack> to declare ops automation contract',
    });
  }

  if (manifest && manifestValid && !staged && !base) {
    if (manifest.observability?.runbookPath && !existsSync(resolve(repoRoot, manifest.observability.runbookPath))) {
      warnings.push({
        kind: 'missing_runbook_file',
        file: manifest.observability.runbookPath,
        detail: 'declared_observability_runbook_not_found',
      });
    }
    if (manifest.migrations?.status === 'enabled' && Array.isArray(manifest.migrations.directories)) {
      for (const dir of manifest.migrations.directories) {
        if (!existsSync(resolve(repoRoot, dir))) {
          warnings.push({ kind: 'missing_migration_directory', file: dir, detail: 'declared_migration_dir_not_found' });
        }
      }
    }
  }

  const files = collectFiles(repoRoot, { staged, base });
  const migrationDirs = Array.isArray(manifest?.migrations?.directories) ? manifest.migrations.directories : null;
  const seedDirs = Array.isArray(manifest?.seeding?.directories) ? manifest.seeding.directories : null;
  const allowFullSamplingFiles = new Set(
    (Array.isArray(manifest?.observability?.allowFullSampling) ? manifest.observability.allowFullSampling : [])
      .map((entry) => (typeof entry === 'string' ? entry.trim() : typeof entry?.file === 'string' ? entry.file.trim() : ''))
      .map((p) => p.replace(/^\.\/+/, ''))
      .filter(Boolean),
  );
  const legacyBaselineUntil = !staged && !base && typeof manifest?.migrations?.legacyBaselineUntil === 'string'
    ? manifest.migrations.legacyBaselineUntil
    : null;

  let checkedMigrations = 0;
  let baselineSkipped = 0;
  let checkedSeeds = 0;
  let checkedSecurityFiles = 0;
  let checkedSafeOutputsWorkflows = 0;
  const declaredSafeOutputsWorkflows = Array.isArray(manifest?.security?.safeOutputsWorkflows)
    ? manifest.security.safeOutputsWorkflows
    : [];

  const diffOrSmallRepo = staged || Boolean(base) || files.length <= 250;
  const CORS_ENTRYPOINT_FILE = /(?:^|\/)(?:worker|cloudflare-worker|server|index|main|app|http|cors|middleware|gateway|routes|api)[^/]*\.(?:[cm]?[jt]sx?|py|go|dart)$/i;

  for (const rel of files) {
    if (SKIP_SCAN_PREFIX.test(rel)) continue;
    const ext = extname(rel).toLowerCase();
    const abs = resolve(repoRoot, rel);

    const isMigration = migrationDirs
      ? isUnderDirs(rel, migrationDirs) && ext === '.sql'
      : !TEST_FIXTURE_SEGMENT.test(rel) && /(?:^|\/)migrations\/[^/]+\.sql$/i.test(rel);

    if (isMigration) {
      if (legacyBaselineUntil && basename(rel) <= legacyBaselineUntil) {
        baselineSkipped++;
        continue;
      }
      checkedMigrations++;
      const text = readFileSync(abs, 'utf8');
      const res = scanMigrationSql(rel, text);
      errors.push(...res.errors);
      warnings.push(...res.warnings);
      continue;
    }

    const isSeed = seedDirs
      ? isUnderDirs(rel, seedDirs) && /\.(?:sql|[cm]?[jt]s|json|py|dart)$/i.test(rel)
      : !TEST_FIXTURE_SEGMENT.test(rel) && /(?:^|\/)seeds\/[^/]+\.(?:sql|[cm]?[jt]s|json|py|dart)$/i.test(rel);

    if (isSeed) {
      checkedSeeds++;
      const text = readFileSync(abs, 'utf8');
      const res = scanSeedContent(rel, text);
      errors.push(...res.errors);
      warnings.push(...res.warnings);
    }

    const baseName = basename(rel).toLowerCase();
    const isConfigSecurityTarget =
      !TEST_FIXTURE_SEGMENT.test(rel) &&
      (baseName === 'firestore.rules' || rel.endsWith('.rules') || WRANGLER_ANY_RE.test(baseName));
    const isCorsTarget =
      !TEST_FIXTURE_SEGMENT.test(rel) &&
      (diffOrSmallRepo
        ? /\.(?:[cm]?[jt]sx?|py|go|dart)$/i.test(baseName)
        : CORS_ENTRYPOINT_FILE.test(rel));

    if (isConfigSecurityTarget || isCorsTarget) {
      const text = readFileSync(abs, 'utf8');
      const res = scanSecurityConfig(rel, text, { allowFullSamplingFiles });
      if (isConfigSecurityTarget) {
        checkedSecurityFiles++;
      }
      errors.push(...res.errors);
      warnings.push(...res.warnings);
    }

    if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(rel)) {
      const text = readFileSync(abs, 'utf8');
      if (isSafeOutputsWorkflow(rel, text, declaredSafeOutputsWorkflows)) {
        checkedSafeOutputsWorkflows++;
        const res = scanSafeOutputsWorkflow(rel, text);
        errors.push(...res.errors);
        warnings.push(...res.warnings);
      }
    }
  }

  if (!staged && !base) {
    for (const wfPath of declaredSafeOutputsWorkflows) {
      if (!existsSync(resolve(repoRoot, wfPath))) {
        errors.push({
          kind: 'safe_outputs_declared_workflow_missing',
          file: wfPath,
          detail: 'workflow declared in .baynex/ops-automation.json security.safeOutputsWorkflows does not exist',
        });
      }
    }
  }

  const sortIssues = (list) =>
    list.sort((a, b) => `${a.file}:${a.line ?? 0}:${a.kind}`.localeCompare(`${b.file}:${b.line ?? 0}:${b.kind}`));
  sortIssues(errors);
  sortIssues(warnings);

  const apgEnabled = Boolean(
    withApg
    || (manifest?.antiPromptPatchGate?.enabled === true),
  );
  let antiPromptPatchGate = null;
  if (apgEnabled && base && existsSync(join(repoRoot, '.git'))) {
    const { runAntiPromptPatchGate } = await import('../../scripts/quality/anti-prompt-patch-gate.mjs');
    antiPromptPatchGate = runAntiPromptPatchGate({
      repo: repoRoot,
      base,
      head: 'HEAD',
      branch: process.env.PR_BRANCH || process.env.GITHUB_HEAD_REF || '',
    });
    for (const v of antiPromptPatchGate.violations) {
      errors.push({
        kind: `anti_prompt_${v.rule.toLowerCase().replace(/-/g, '_')}`,
        file: v.files?.[0] || OPS_MANIFEST_PATH,
        detail: v.message,
      });
    }
    sortIssues(errors);
  }

  return {
    ok: errors.length === 0,
    mode: staged ? 'staged' : base ? `diff:${base}` : 'repository',
    manifestPresent,
    manifestValid,
    ...(antiPromptPatchGate ? { antiPromptPatchGate } : {}),
    summary: {
      errors: errors.length,
      warnings: warnings.length,
      checkedFiles: files.length,
      checkedMigrations,
      baselineSkipped,
      checkedSeeds,
      checkedSecurityFiles,
      checkedSafeOutputsWorkflows,
    },
    errors,
    warnings,
  };
}

function parseCliArgs(args) {
  const options = { target: process.cwd(), staged: false, base: null, withApg: false, json: false, stash: false, stashDir: null, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--staged') options.staged = true;
    else if (arg === '--with-apg') options.withApg = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--stash') options.stash = true;
    else if (arg === '--stash-dir' && args[i + 1]) options.stashDir = args[++i];
    else if (arg.startsWith('--stash-dir=')) options.stashDir = arg.slice('--stash-dir='.length);
    else if (arg === '--target' && args[i + 1]) options.target = args[++i];
    else if (arg.startsWith('--target=')) options.target = arg.slice('--target='.length);
    else if (arg === '--base' && args[i + 1]) options.base = args[++i];
    else if (arg.startsWith('--base=')) options.base = arg.slice('--base='.length);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown_option:${arg}`);
  }
  return options;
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
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: ops-check.mjs [--target <dir>] [--staged] [--base <git-ref>] [--json] [--stash] [--stash-dir <dir>]');
    } else {
      const startedAt = Date.now();
      const result = await runOpsCheck(options);
      const exitCode = result.ok ? 0 : 1;
      if (options.stash) {
        let rendered;
        if (options.json) {
          rendered = `${JSON.stringify(result, null, 2)}\n`;
        } else {
          const lines = [];
          if (result.ok) {
            lines.push(
              `ops-check ok (mode=${result.mode}, migrations=${result.summary.checkedMigrations}, baselineSkipped=${result.summary.baselineSkipped}, seeds=${result.summary.checkedSeeds}, warnings=${result.summary.warnings})`,
            );
          } else {
            lines.push(`ops-check failed (${result.errors.length} error(s), ${result.warnings.length} warning(s)):`);
            for (const item of result.errors) {
              const loc = item.line ? `${item.file}:${item.line}` : item.file;
              lines.push(`  [ERROR:${item.kind}] ${loc} - ${item.detail}`);
            }
          }
          for (const item of result.warnings) {
            const loc = item.line ? `${item.file}:${item.line}` : item.file;
            lines.push(`  [WARN:${item.kind}] ${loc} - ${item.detail}`);
          }
          rendered = `${lines.join('\n')}\n`;
        }
        const stashed = await stashOutput({
          output: rendered,
          label: options.json ? 'ops-check-json' : 'ops-check',
          command: `ops-check.mjs ${process.argv.slice(2).join(' ')}`.trim(),
          exitCode,
          durationMs: Date.now() - startedAt,
          cwd: resolve(options.target),
          ...(options.stashDir ? { stashDir: options.stashDir } : {}),
          ext: options.json ? 'json' : 'log',
        });
        process.stdout.write(stashed.stdout);
      } else if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.ok) {
          console.log(
            `ops-check ok (mode=${result.mode}, migrations=${result.summary.checkedMigrations}, baselineSkipped=${result.summary.baselineSkipped}, seeds=${result.summary.checkedSeeds}, warnings=${result.summary.warnings})`,
          );
        } else {
          console.error(`ops-check failed (${result.errors.length} error(s), ${result.warnings.length} warning(s)):`);
          for (const item of result.errors) {
            const loc = item.line ? `${item.file}:${item.line}` : item.file;
            console.error(`  [ERROR:${item.kind}] ${loc} - ${item.detail}`);
          }
        }
        for (const item of result.warnings) {
          const loc = item.line ? `${item.file}:${item.line}` : item.file;
          console.warn(`  [WARN:${item.kind}] ${loc} - ${item.detail}`);
        }
      }
      process.exitCode = exitCode;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 2;
  }
}
