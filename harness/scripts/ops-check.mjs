#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  if (raw.security && raw.security.status !== 'not_applicable' && raw.security.rateLimiting !== true) {
    warnings.push({ kind: 'rate_limiting_unconfigured', file: OPS_MANIFEST_PATH, detail: 'configure_rate_limiting' });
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

export function scanSecurityConfig(relPath, text) {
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

  if (/^wrangler\.(?:toml|jsonc?)$/i.test(base)) {
    if (!/\bobservability\b/i.test(text)) {
      warnings.push({ kind: 'worker_observability_not_configured', file: relPath, detail: 'configure_worker_observability' });
    }
    if (!/\bratelimits\b/i.test(text)) {
      warnings.push({ kind: 'worker_ratelimits_not_configured', file: relPath, detail: 'consider_worker_ratelimits' });
    }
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

function normalizeDirPrefix(dir) {
  return String(dir || '').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function isUnderDirs(relPath, dirs) {
  return dirs.some((dir) => {
    const norm = normalizeDirPrefix(dir);
    return norm && (relPath === norm || relPath.startsWith(`${norm}/`));
  });
}

export async function runOpsCheck({ target = process.cwd(), staged = false, base = null } = {}) {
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
  const legacyBaselineUntil = !staged && !base && typeof manifest?.migrations?.legacyBaselineUntil === 'string'
    ? manifest.migrations.legacyBaselineUntil
    : null;

  let checkedMigrations = 0;
  let baselineSkipped = 0;
  let checkedSeeds = 0;
  let checkedSecurityFiles = 0;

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
      (baseName === 'firestore.rules' || rel.endsWith('.rules') || /^wrangler\.(?:toml|jsonc?)$/i.test(baseName));
    const isCorsTarget =
      !TEST_FIXTURE_SEGMENT.test(rel) &&
      (diffOrSmallRepo
        ? /\.(?:[cm]?[jt]sx?|py|go|dart)$/i.test(baseName)
        : CORS_ENTRYPOINT_FILE.test(rel));

    if (isConfigSecurityTarget || isCorsTarget) {
      const text = readFileSync(abs, 'utf8');
      const res = scanSecurityConfig(rel, text);
      if (isConfigSecurityTarget) {
        checkedSecurityFiles++;
      }
      errors.push(...res.errors);
      warnings.push(...res.warnings);
    }
  }

  const sortIssues = (list) =>
    list.sort((a, b) => `${a.file}:${a.line ?? 0}:${a.kind}`.localeCompare(`${b.file}:${b.line ?? 0}:${b.kind}`));
  sortIssues(errors);
  sortIssues(warnings);

  return {
    ok: errors.length === 0,
    mode: staged ? 'staged' : base ? `diff:${base}` : 'repository',
    manifestPresent,
    manifestValid,
    summary: {
      errors: errors.length,
      warnings: warnings.length,
      checkedFiles: files.length,
      checkedMigrations,
      baselineSkipped,
      checkedSeeds,
      checkedSecurityFiles,
    },
    errors,
    warnings,
  };
}

function parseCliArgs(args) {
  const options = { target: process.cwd(), staged: false, base: null, json: false, help: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--staged') options.staged = true;
    else if (arg === '--json') options.json = true;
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
      console.log('Usage: ops-check.mjs [--target <dir>] [--staged] [--base <git-ref>] [--json]');
    } else {
      const result = await runOpsCheck(options);
      if (options.json) {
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
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 2;
  }
}
