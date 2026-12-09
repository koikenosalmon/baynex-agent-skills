#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OPS_MANIFEST_PATH, runOpsCheck } from './ops-check.mjs';

const execFileAsync = promisify(execFile);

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
  '.harness-stash',
]);

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.dart', '.py', '.go', '.rs', '.swift', '.kt', '.kts', '.java',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php',
  '.vue', '.svelte', '.sh', '.bash', '.zsh', '.ex', '.exs', '.scala',
  '.sql', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.md', '.mdx',
  '.html', '.css', '.scss', '.xml', '.plist', '.gradle', '.properties', '.txt', '.rst',
]);

const JS_SYNTAX_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

const SECRET_FILE_ALLOW = /^\.env\.(?:example|sample|template|dist)$/i;
const SECRET_FILE_DENY = /(^|\/)(?:\.env(?:\.[^/]+)?|\.pypirc|\.netrc|id_(?:rsa|ed25519|dsa)|[^/]*\.(?:pem|p12|pfx|key|keystore|jks))$/i;
const NPMRC_FILE = /(?:^|\/)\.npmrc$/i;
const GENERATED_FILE = /(?:\.min\.[cm]?js|\.g\.(?:dart|cs)|\.freezed\.dart|\.generated\.[^.]+|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$/i;

const IS_TEST_OR_FIXTURE_PATH =
  /(?:^|\/)(?:test|tests|__tests__|integration_test|fixtures|__fixtures__|e2e|mocks|__mocks__|stories|storybook|examples?)\/|(?:^|\/)[^/]*(?:\.(?:test|spec)|_test|_spec)\.[^/]+$/i;
const IS_DOC_PATH = /(?:^|\/)docs\/|\.(?:md|mdx|txt|rst)$/i;

const FIREBASE_CLIENT_CONFIG_FILE =
  /^(?:google-services(?:\.[^/]+)?\.json|GoogleService-Info(?:\.[^/]+)?\.plist|firebase[-_]?options[^/]*\.(?:dart|[cm]?[jt]s))$/i;

const PRIVATE_KEY_HEADER = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/;
const PRIVATE_KEY_INLINE_BODY = /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----(?:\\r?\\n|\s+)[A-Za-z0-9+/=]{24,}/;
const PRIVATE_KEY_NEXT_LINE = /^(?:Proc-Type:|DEK-Info:|[A-Za-z0-9+/=]{24,})/;

const SECRET_PATTERNS = [
  { rule: 'openai_api_key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { rule: 'stripe_live_key', regex: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { rule: 'aws_access_key', regex: /\bAKIA[A-Z0-9]{16}\b/ },
  { rule: 'github_token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { rule: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { rule: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

const ASSIGNMENT_PAIR = /(?:["'])?([A-Za-z_][A-Za-z0-9_.-]*)(?:["'])?\s*[=:]\s*["']([^"'\s]{12,})["']/g;
const CREDENTIAL_KEY_SUFFIX =
  /(?:^|[_.-]|(?<=[a-z]))(?:password|passwd|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key|secret[_-]?key|auth[_-]?token)$/i;

const UI_OR_MESSAGE_KEY_TOKENS = new Set([
  'wrong', 'invalid', 'missing', 'empty', 'weak', 'short', 'mismatch',
  'forgot', 'reset', 'change', 'confirm', 'enter', 'input', 'hint',
  'label', 'title', 'text', 'msg', 'message', 'error', 'err', 'warn',
  'warning', 'prompt', 'placeholder', 'description', 'desc', 'help',
  'tooltip', 'button', 'btn', 'link', 'route', 'path', 'page', 'screen',
  'dialog', 'modal', 'field', 'form', 'copy', 'l10n', 'i18n', 'locale',
  'translation', 'login', 'signup', 'signin', 'register', 'heading',
  'caption', 'subtitle', 'toast', 'banner', 'alert', 'status',
]);

const SAFE_PLACEHOLDER_PREFIX =
  /^(?:op:\/\/|\$\{?|<|YOUR_|REPLACE_|REDACTED|CHANGEME|PLACEHOLDER|NOT[-_]A[-_]REAL)/i;

const SAFE_FIXTURE_VALUE_TOKENS = new Set([
  'test', 'tests', 'testing', 'fixture', 'fixtures', 'dummy', 'fake',
  'mock', 'stub', 'example', 'sample', 'synthetic', 'placeholder',
  'redacted', 'emulator', 'wrong', 'invalid', 'changeme', 'unset',
  'unconfigured', 'expired', 'revoked', 'e2e', 'local', 'localhost',
  'dev', 'development', 'staging', 'sandbox', 'demo', 'notareal', 'your',
]);

const NPMRC_AUTH_DIRECTIVE = /^\s*(?:\/\/[^=\s]+:)?(_authToken|_auth|_password|password)\s*=\s*(.+?)\s*$/i;
const ENV_VAR_REFERENCE = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*(?::?[-+?][^}]*)?\}|\$[A-Za-z_][A-Za-z0-9_]*)$/;

function isIgnoredDirPath(relPath) {
  const parts = relPath.split('/');
  return parts.some((part) => IGNORED_DIRS.has(part));
}

function splitIdentifierTokens(str) {
  return String(str || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

export function matchPathPattern(relPath, rawPattern) {
  const normRel = String(relPath || '').replace(/^\.\/+/, '').replace(/\\/g, '/');
  const normPat = String(rawPattern || '').trim().replace(/^\.\/+/, '').replace(/\\/g, '/');
  if (!normPat) return false;
  if (normPat.endsWith('/')) {
    return normRel.startsWith(normPat);
  }
  if (!/[*?]/.test(normPat)) {
    return normRel === normPat || normRel.startsWith(`${normPat}/`);
  }
  let regexStr = '^';
  for (let i = 0; i < normPat.length; i++) {
    const ch = normPat[i];
    if (ch === '*') {
      if (normPat[i + 1] === '*') {
        if (normPat[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr).test(normRel);
}

export function loadQualityGateAllowlist(repoRoot) {
  const empty = { ignorePaths: [], ignoreRules: [] };
  const manifestAbs = resolve(repoRoot, OPS_MANIFEST_PATH);
  if (!existsSync(manifestAbs) || !lstatSync(manifestAbs).isFile()) return empty;
  try {
    const manifest = JSON.parse(readFileSync(manifestAbs, 'utf8'));
    const qg = manifest?.qualityGate;
    if (!qg || typeof qg !== 'object' || Array.isArray(qg)) return empty;
    const ignorePaths = Array.isArray(qg.ignorePaths)
      ? qg.ignorePaths.filter((p) => typeof p === 'string' && p.trim())
      : [];
    const ignoreRules = [];
    if (Array.isArray(qg.ignoreRules)) {
      for (const entry of qg.ignoreRules) {
        if (typeof entry === 'string' && entry.trim()) {
          ignoreRules.push({ path: null, rules: [entry.trim()] });
        } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const path = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : null;
          const rules = [];
          if (typeof entry.rule === 'string' && entry.rule.trim()) rules.push(entry.rule.trim());
          if (Array.isArray(entry.rules)) {
            for (const r of entry.rules) {
              if (typeof r === 'string' && r.trim()) rules.push(r.trim());
            }
          }
          if (rules.length > 0) ignoreRules.push({ path, rules });
        }
      }
    }
    return { ignorePaths, ignoreRules };
  } catch {
    return empty;
  }
}

function isAllowlistedPath(relPath, allowlist) {
  return allowlist.ignorePaths.some((pattern) => matchPathPattern(relPath, pattern));
}

function isAllowlistedFinding(finding, allowlist) {
  return allowlist.ignoreRules.some((entry) => {
    if (entry.path && !matchPathPattern(finding.file, entry.path)) return false;
    return entry.rules.some((rule) => rule === '*' || rule === finding.kind || rule === finding.detail);
  });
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
      .filter((rel) => !isIgnoredDirPath(rel))
      .filter((rel) => {
        const abs = resolve(repoRoot, rel);
        return existsSync(abs) && lstatSync(abs).isFile();
      })
      .sort();
  }
  if (staged) throw new Error('staged_requires_git_repository');
  if (base) throw new Error('diff_mode_requires_git_repository');
  return walkFiles(repoRoot);
}

function isSecretFile(relPath) {
  const base = basename(relPath);
  if (SECRET_FILE_ALLOW.test(base)) return false;
  return SECRET_FILE_DENY.test(relPath);
}

function isTextFile(relPath) {
  if (NPMRC_FILE.test(relPath)) return true;
  const ext = extname(relPath).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return true;
  const base = basename(relPath);
  return ['Dockerfile', 'Makefile', 'Gemfile', 'Podfile'].includes(base);
}

export function isFirebaseClientConfig(relPath, text) {
  const base = basename(relPath);
  if (FIREBASE_CLIENT_CONFIG_FILE.test(base)) return true;
  if (text.includes('FirebaseOptions(')) return true;
  if (text.includes('"project_info"') && text.includes('"current_key"')) return true;
  if (/\bapiKey\b/.test(text) && /\bmessagingSenderId\b/.test(text) && /\bappId\b/.test(text)) return true;
  return false;
}

function isPlaceholderToken(token) {
  if (/X{6,}|x{6,}|0{8,}|a{10,}|\*{4,}/.test(token)) return true;
  if (/(?:EXAMPLE|DUMMY|PLACEHOLDER|YOUR_|REPLACE_|REDACTED|FAKE_|SAMPLE_)/i.test(token)) return true;
  return false;
}

function isCredentialKeyName(key) {
  if (!CREDENTIAL_KEY_SUFFIX.test(key)) return false;
  const tokens = splitIdentifierTokens(key);
  if (tokens.some((t) => UI_OR_MESSAGE_KEY_TOKENS.has(t))) return false;
  return true;
}

function isNonSecretLiteral(value) {
  if (/[^\x20-\x7E]/.test(value)) return true;
  if (/^(?:https?:\/\/|mailto:|\/|\.\.?\/)/i.test(value)) return true;
  if (/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*){2,}$/i.test(value)) return true;
  if (SAFE_PLACEHOLDER_PREFIX.test(value)) return true;
  const tokens = splitIdentifierTokens(value);
  if (tokens.some((t) => SAFE_FIXTURE_VALUE_TOKENS.has(t))) return true;
  return false;
}

export function scanNpmrcContent(relPath, text) {
  const failures = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    if (line.includes('quality-gate:allow-secret-fixture')) continue;

    const authMatch = NPMRC_AUTH_DIRECTIVE.exec(line);
    if (authMatch) {
      let value = authMatch[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1).trim();
      }
      if (!value || ENV_VAR_REFERENCE.test(value) || SAFE_PLACEHOLDER_PREFIX.test(value)) {
        continue;
      }
      failures.push({ kind: 'secret_file', file: relPath, line: i + 1, detail: 'npmrc_hardcoded_auth_credential' });
      continue;
    }

    for (const { rule, regex } of SECRET_PATTERNS) {
      const m = regex.exec(line);
      if (m && !isPlaceholderToken(m[0])) {
        failures.push({ kind: 'secret_pattern', file: relPath, line: i + 1, detail: rule });
      }
    }
  }
  return { failures, warnings: [] };
}

export function scanSecretsInText(relPath, text) {
  const failures = [];
  const warnings = [];
  const firebaseClient = isFirebaseClientConfig(relPath, text);
  const testOrFixture = IS_TEST_OR_FIXTURE_PATH.test(relPath);
  const docFile = IS_DOC_PATH.test(relPath);
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('quality-gate:allow-secret-fixture')) continue;

    if (PRIVATE_KEY_HEADER.test(line)) {
      let hasKeyBody = PRIVATE_KEY_INLINE_BODY.test(line);
      if (!hasKeyBody) {
        for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
          const next = lines[j].trim();
          if (!next) continue;
          hasKeyBody = PRIVATE_KEY_NEXT_LINE.test(next);
          break;
        }
      }
      if (hasKeyBody) {
        failures.push({ kind: 'secret_pattern', file: relPath, line: i + 1, detail: 'private_key_block' });
      }
    }

    for (const { rule, regex } of SECRET_PATTERNS) {
      const match = regex.exec(line);
      if (!match) continue;
      if (isPlaceholderToken(match[0])) continue;
      if (rule === 'google_api_key') {
        if (firebaseClient) continue;
        if (docFile) {
          warnings.push({ kind: 'secret_pattern_advisory', file: relPath, line: i + 1, detail: 'google_api_key_in_doc' });
          continue;
        }
      }
      failures.push({ kind: 'secret_pattern', file: relPath, line: i + 1, detail: rule });
    }

    ASSIGNMENT_PAIR.lastIndex = 0;
    for (const match of line.matchAll(ASSIGNMENT_PAIR)) {
      const key = match[1];
      const value = match[2];
      if (!isCredentialKeyName(key)) continue;
      if (firebaseClient && /(?:^|[_.-]|(?<=[a-z]))(?:api[_-]?key|current_key)$/i.test(key)) continue;
      if (isNonSecretLiteral(value)) continue;
      if (testOrFixture || docFile) {
        warnings.push({
          kind: 'secret_assignment_advisory',
          file: relPath,
          line: i + 1,
          detail: 'possible_credential_in_test_or_doc',
        });
      } else {
        failures.push({
          kind: 'secret_assignment',
          file: relPath,
          line: i + 1,
          detail: 'hardcoded_credential_assignment',
        });
      }
    }
  }
  return { failures, warnings };
}

export async function runQualityGate({ target = process.cwd(), staged = false, base = null } = {}) {
  const repoRoot = resolve(target);
  const allowlist = loadQualityGateAllowlist(repoRoot);
  const files = collectFiles(repoRoot, { staged, base });
  const failures = [];
  const warnings = [];
  const jsFiles = [];

  for (const rel of files) {
    if (isAllowlistedPath(rel, allowlist)) continue;

    if (isSecretFile(rel)) {
      const finding = { kind: 'secret_file', file: rel, detail: 'forbidden_secret_file_path' };
      if (!isAllowlistedFinding(finding, allowlist)) failures.push(finding);
      continue;
    }
    if (GENERATED_FILE.test(rel)) continue;
    if (!isTextFile(rel)) continue;

    const abs = resolve(repoRoot, rel);
    const bytes = readFileSync(abs);
    if (bytes.includes(0)) {
      failures.push({ kind: 'nul_byte', file: rel, detail: 'source_contains_nul_byte' });
      continue;
    }

    const text = bytes.toString('utf8');
    const scanned = NPMRC_FILE.test(rel) ? scanNpmrcContent(rel, text) : scanSecretsInText(rel, text);
    for (const item of scanned.failures) {
      if (!isAllowlistedFinding(item, allowlist)) failures.push(item);
    }
    for (const item of scanned.warnings) {
      if (!isAllowlistedFinding(item, allowlist)) warnings.push(item);
    }

    const ext = extname(rel).toLowerCase();
    if (JS_SYNTAX_EXTENSIONS.has(ext)) {
      jsFiles.push(rel);
    }
    if ((rel === '.review-lint.json' || rel.startsWith('.baynex/')) && ext === '.json') {
      try {
        JSON.parse(text);
      } catch (error) {
        failures.push({ kind: 'json_syntax', file: rel, detail: error.message });
      }
    }
  }

  let next = 0;
  const worker = async () => {
    while (next < jsFiles.length) {
      const rel = jsFiles[next++];
      const abs = resolve(repoRoot, rel);
      try {
        await execFileAsync(process.execPath, ['--check', abs], { cwd: repoRoot });
      } catch (error) {
        const message = (error.stderr?.toString() || error.message || 'syntax_error').trim().split('\n')[0];
        failures.push({ kind: 'js_syntax', file: relative(repoRoot, abs).split('\\').join('/'), detail: message });
      }
    }
  };
  if (jsFiles.length > 0) {
    const concurrency = Math.min(jsFiles.length, Math.max(2, availableParallelism()));
    await Promise.all(Array.from({ length: concurrency }, worker));
  }

  const opsCheck = await runOpsCheck({ target: repoRoot, staged, base });
  for (const err of opsCheck.errors) {
    failures.push({
      kind: `ops:${err.kind}`,
      file: err.file,
      ...(err.line ? { line: err.line } : {}),
      detail: err.detail,
    });
  }
  warnings.push(...opsCheck.warnings);

  const sortIssues = (list) =>
    list.sort((a, b) => `${a.file}:${a.line ?? 0}:${a.kind}`.localeCompare(`${b.file}:${b.line ?? 0}:${b.kind}`));
  sortIssues(failures);
  sortIssues(warnings);

  return {
    ok: failures.length === 0,
    mode: staged ? 'staged' : base ? `diff:${base}` : 'repository',
    checkedFiles: files.length,
    jsFilesChecked: jsFiles.length,
    failures,
    warnings,
    opsSummary: opsCheck.summary,
  };
}

function parseCliArgs(args) {
  const options = { target: process.cwd(), staged: false, base: null, json: false };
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
      console.log('Usage: quality-gate.mjs [--target <dir>] [--staged] [--base <git-ref>] [--json]');
    } else {
      const result = await runQualityGate(options);
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        const warnCount = result.warnings?.length ?? 0;
        console.log(`quality-gate ok (mode=${result.mode}, checked=${result.checkedFiles}, js=${result.jsFilesChecked}, warnings=${warnCount})`);
      } else {
        console.error(`quality-gate failed (${result.failures.length} issue(s)):`);
        for (const item of result.failures) {
          const loc = item.line ? `${item.file}:${item.line}` : item.file;
          console.error(`  [${item.kind}] ${loc} - ${item.detail}`);
        }
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 2;
  }
}
