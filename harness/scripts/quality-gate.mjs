#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runOpsCheck } from './ops-check.mjs';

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
]);

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.dart', '.py', '.go', '.rs', '.swift', '.kt', '.kts', '.java',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php',
  '.vue', '.svelte', '.sh', '.bash', '.zsh', '.ex', '.exs', '.scala',
  '.sql', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.md',
  '.html', '.css', '.scss', '.xml', '.gradle', '.properties', '.txt',
]);

const JS_SYNTAX_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

const SECRET_FILE_ALLOW = /^\.env\.(?:example|sample|template|dist)$/i;
const SECRET_FILE_DENY = /(^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|ed25519|dsa)|[^/]*\.(?:pem|p12|pfx|key|keystore|jks))$/i;
const GENERATED_FILE = /(?:\.min\.[cm]?js|\.g\.(?:dart|cs)|\.freezed\.dart|\.generated\.[^.]+|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json)$/i;

const SECRET_PATTERNS = [
  { rule: 'private_key_block', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { rule: 'openai_api_key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { rule: 'stripe_live_key', regex: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { rule: 'aws_access_key', regex: /\bAKIA[A-Z0-9]{16}\b/ },
  { rule: 'github_token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { rule: 'slack_token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { rule: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

const ASSIGNMENT_SECRET = /(?:password|api[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key|secret[_-]?key)["']?\s*[=:]\s*["']([^"'\s]{12,})["']/gi;
const SAFE_PLACEHOLDER = /^(?:op:\/\/|\$\{|<|YOUR_|REPLACE_|REDACTED|synthetic(?:-|_|$)|example(?:-|_|$)|dummy(?:-|_|$)|fixture(?:-|_|$)|test(?:-|_|$)|changeme|placeholder|not-a-real)/i;

function isIgnoredPath(relPath) {
  const parts = relPath.split('/');
  return parts.some((part) => IGNORED_DIRS.has(part));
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

function collectFiles(repoRoot, staged) {
  const gitDir = join(repoRoot, '.git');
  if (existsSync(gitDir)) {
    const args = staged
      ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
      : ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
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
  if (staged) throw new Error('staged_requires_git_repository');
  return walkFiles(repoRoot);
}

function isSecretFile(relPath) {
  const base = basename(relPath);
  if (SECRET_FILE_ALLOW.test(base)) return false;
  return SECRET_FILE_DENY.test(relPath);
}

function isTextFile(relPath) {
  const ext = extname(relPath).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return true;
  const base = basename(relPath);
  return ['Dockerfile', 'Makefile', 'Gemfile', 'Podfile'].includes(base);
}

function scanSecretsInText(relPath, text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('quality-gate:allow-secret-fixture')) continue;
    for (const { rule, regex } of SECRET_PATTERNS) {
      if (regex.test(line)) {
        findings.push({ kind: 'secret_pattern', file: relPath, line: i + 1, detail: rule });
      }
    }
    ASSIGNMENT_SECRET.lastIndex = 0;
    for (const match of line.matchAll(ASSIGNMENT_SECRET)) {
      const value = match[1];
      if (!SAFE_PLACEHOLDER.test(value)) {
        findings.push({ kind: 'secret_assignment', file: relPath, line: i + 1, detail: 'hardcoded_credential_assignment' });
      }
    }
  }
  return findings;
}

export async function runQualityGate({ target = process.cwd(), staged = false } = {}) {
  const repoRoot = resolve(target);
  const files = collectFiles(repoRoot, staged);
  const failures = [];
  const jsFiles = [];

  for (const rel of files) {
    if (isSecretFile(rel)) {
      failures.push({ kind: 'secret_file', file: rel, detail: 'forbidden_secret_file_path' });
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
    failures.push(...scanSecretsInText(rel, text));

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

  const opsCheck = await runOpsCheck({ target: repoRoot, staged });
  for (const err of opsCheck.errors) {
    failures.push({
      kind: `ops:${err.kind}`,
      file: err.file,
      ...(err.line ? { line: err.line } : {}),
      detail: err.detail,
    });
  }

  failures.sort((a, b) => `${a.file}:${a.line ?? 0}:${a.kind}`.localeCompare(`${b.file}:${b.line ?? 0}:${b.kind}`));
  return {
    ok: failures.length === 0,
    mode: staged ? 'staged' : 'repository',
    checkedFiles: files.length,
    jsFilesChecked: jsFiles.length,
    failures,
    warnings: opsCheck.warnings,
    opsSummary: opsCheck.summary,
  };
}

function parseCliArgs(args) {
  const options = { target: process.cwd(), staged: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--staged') options.staged = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--target' && args[i + 1]) options.target = args[++i];
    else if (arg.startsWith('--target=')) options.target = arg.slice('--target='.length);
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
      console.log('Usage: quality-gate.mjs [--target <dir>] [--staged] [--json]');
    } else {
      const result = await runQualityGate(options);
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        const warnCount = result.warnings?.length ?? 0;
        console.log(`quality-gate ok (mode=${result.mode}, checked=${result.checkedFiles}, js=${result.jsFilesChecked}, opsWarnings=${warnCount})`);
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
