#!/usr/bin/env node
// Deterministic Code-SSOT architecture & tech stack scanner for Baynex.
// Portable: Node.js 20+ standard library only (zero external npm deps, zero LLM calls).
//
// Usage:
//   node harness/scripts/architecture-scan.mjs --scan [--root .] [--out path] [--pretty]
//   node harness/scripts/architecture-scan.mjs --sync [--root .] [--project-id ID] [--api-origin URL] [--mcp-url URL] [--auth auto|oidc|mcp] [--dry-run]

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  getGitHeadSha,
  matchAnyGlob,
  normalizePosixPath,
  resolveAuthContext,
  sha256Hex,
} from './feature-sync-client.mjs';

export const ARCHITECTURE_SCHEMA_VERSION = 1;
export const MAX_TOPOLOGY_SUMMARY_BYTES = 32 * 1024;
export const ARCHITECTURE_CATEGORIES = Object.freeze([
  'client_framework',
  'routing',
  'state_arch',
  'local_device',
  'backend_orm',
  'datastore_infra',
  'auth_security',
  'ai_media_cicd',
]);

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.dart_tool', 'build', '.next', '.open-next',
  '.wrangler', '.harness-stash', 'dist', 'coverage', '.turbo', 'Pods',
  '.gradle', '__pycache__', '.venv', 'venv', 'DerivedData',
]);

function readTextSafe(filePath, maxBytes = 1024 * 1024) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  const text = readTextSafe(filePath);
  if (text == null) return null;
  try {
    return JSON.parse(stripJsoncComments(text));
  } catch {
    return null;
  }
}

function stripJsoncComments(input) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function findLineNumber(text, pattern) {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (typeof pattern === 'string' ? lines[i].includes(pattern) : pattern.test(lines[i])) {
      return i + 1;
    }
  }
  return null;
}

function listFiles(dir, { maxDepth = 4, extFilter = null, _depth = 0, _root = dir } = {}) {
  if (_depth > maxDepth) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(full, { maxDepth, extFilter, _depth: _depth + 1, _root }));
    } else if (entry.isFile()) {
      if (!extFilter || extFilter.some((ext) => entry.name.endsWith(ext))) {
        results.push(normalizePosixPath(relative(_root, full)));
      }
    }
  }
  return results;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function cleanVersion(raw) {
  const v = String(raw || '').trim().replace(/^["']|["']$/g, '');
  return v.slice(0, 48);
}

function formatShortVersion(raw) {
  return cleanVersion(raw).replace(/^[\^~>=<=\s]+/, '');
}

function parsePubspecDeps(text) {
  const deps = new Map();
  let section = null;
  let dartSdk = '';
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const topMatch = /^([a-z_][a-z0-9_]*)\s*:\s*(.*)$/i.exec(line);
    if (topMatch) {
      section = topMatch[1];
      continue;
    }
    if (section === 'environment') {
      const sdkMatch = /^\s+sdk\s*:\s*["']?([^"'\n#]+)/.exec(line);
      if (sdkMatch) dartSdk = cleanVersion(sdkMatch[1]);
      continue;
    }
    if (section === 'dependencies' || section === 'dev_dependencies') {
      const depMatch = /^\s{2}([a-z_][a-z0-9_]*)\s*:\s*(.*)$/i.exec(line);
      if (depMatch) {
        const name = depMatch[1];
        const rawVer = depMatch[2].replace(/#.*$/, '').trim();
        deps.set(name, {
          name,
          declared: cleanVersion(rawVer) || 'sdk/path',
          line: i + 1,
          dev: section === 'dev_dependencies',
        });
      }
    }
  }
  return { deps, dartSdk };
}

function parsePubspecLock(text) {
  const locked = new Map();
  if (!text) return locked;
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const pkgMatch = /^  ([a-z_][a-z0-9_]*)\s*:\s*$/i.exec(line);
    if (pkgMatch) {
      current = pkgMatch[1];
      continue;
    }
    if (current) {
      const verMatch = /^    version:\s*["']?([^"'\n]+)/.exec(line);
      if (verMatch) {
        locked.set(current, cleanVersion(verMatch[1]));
        current = null;
      }
    }
  }
  return locked;
}

function findWranglerFiles(rootDir) {
  const dirs = ['', 'server', 'worker', 'api', 'backend'];
  for (const container of ['apps', 'packages']) {
    const cDir = join(rootDir, container);
    if (!existsSync(cDir)) continue;
    try {
      for (const entry of readdirSync(cDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.push(`${container}/${entry.name}`);
      }
    } catch { /* ignore */ }
  }
  const found = [];
  for (const relDir of dirs) {
    const fullDir = relDir ? join(rootDir, relDir) : rootDir;
    let names = [];
    try { names = readdirSync(fullDir); } catch { continue; }
    for (const name of names.filter((n) => /^wrangler\.(?:jsonc|json|toml)$/.test(n)).sort((a, b) => a.localeCompare(b))) {
      found.push({ dir: relDir, rel: normalizePosixPath(relDir ? `${relDir}/${name}` : name), name });
    }
  }
  return found;
}

function parseSingleWrangler(rootDir, entry) {
  const full = join(rootDir, entry.rel);
  const text = readTextSafe(full);
  if (!text) return null;
  if (entry.name.endsWith('.toml')) {
    const d1Count = (text.match(/\[\[d1_databases\]\]/g) || []).length;
    const r2Count = (text.match(/\[\[r2_buckets\]\]/g) || []).length;
    const doCount = (text.match(/\[\[durable_objects\.bindings\]\]/g) || []).length;
    const queueCount = (text.match(/\[\[queues\./g) || []).length;
    const cronMatch = text.match(/crons\s*=\s*\[([^\]]*)\]/);
    const cronCount = cronMatch ? (cronMatch[1].match(/["']/g) || []).length / 2 : 0;
    const nameMatch = text.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    const compatMatch = text.match(/^\s*compatibility_date\s*=\s*["']([^"']+)["']/m);
    return {
      dir: entry.dir,
      file: entry.rel,
      text,
      workerName: nameMatch ? nameMatch[1] : '',
      compatibilityDate: compatMatch ? compatMatch[1] : '',
      d1Bindings: d1Count > 0 ? [{ binding: 'd1', line: findLineNumber(text, 'd1_databases') }] : [],
      r2Bindings: r2Count > 0 ? Array.from({ length: r2Count }, (_, i) => ({ binding: `r2_${i + 1}`, line: findLineNumber(text, 'r2_buckets') })) : [],
      doBindings: doCount > 0 ? Array.from({ length: doCount }, (_, i) => ({ name: `do_${i + 1}`, line: findLineNumber(text, 'durable_objects') })) : [],
      queueCount,
      rateLimitCount: 0,
      cronCount: Math.floor(cronCount),
    };
  }
  const parsed = readJsonSafe(full);
  if (!parsed) return null;
  const d1Bindings = (Array.isArray(parsed.d1_databases) ? parsed.d1_databases : []).map((b) => ({
    binding: String(b?.binding || 'd1'),
    databaseName: String(b?.database_name || ''),
    line: findLineNumber(text, b?.binding || 'd1_databases'),
  }));
  const r2Bindings = (Array.isArray(parsed.r2_buckets) ? parsed.r2_buckets : []).map((b) => ({
    binding: String(b?.binding || 'r2'),
    bucketName: String(b?.bucket_name || ''),
    line: findLineNumber(text, b?.binding || 'r2_buckets'),
  }));
  const doRaw = parsed.durable_objects?.bindings;
  const doBindings = (Array.isArray(doRaw) ? doRaw : []).map((b) => ({
    name: String(b?.name || b?.class_name || 'do'),
    className: String(b?.class_name || ''),
    line: findLineNumber(text, b?.name || 'durable_objects'),
  }));
  const queuesProd = Array.isArray(parsed.queues?.producers) ? parsed.queues.producers.length : 0;
  const queuesCons = Array.isArray(parsed.queues?.consumers) ? parsed.queues.consumers.length : 0;
  const rateLimitCount = Array.isArray(parsed.unsafe?.bindings)
    ? parsed.unsafe.bindings.filter((b) => b?.type === 'ratelimit').length
    : (Array.isArray(parsed.ratelimits) ? parsed.ratelimits.length : 0);
  const cronCount = Array.isArray(parsed.triggers?.crons) ? parsed.triggers.crons.length : 0;
  return {
    dir: entry.dir,
    file: entry.rel,
    text,
    workerName: String(parsed.name || ''),
    d1Bindings,
    r2Bindings,
    doBindings,
    queueCount: queuesProd + queuesCons,
    rateLimitCount,
    cronCount,
    compatibilityDate: String(parsed.compatibility_date || ''),
  };
}

function parseWranglerConfig(rootDir) {
  const candidates = findWranglerFiles(rootDir).map((e) => parseSingleWrangler(rootDir, e)).filter(Boolean);
  if (!candidates.length) return null;
  // Prefer the primary API worker (with D1 bindings, then api/server/worker/root)
  candidates.sort((a, b) => {
    const score = (w) => (w.d1Bindings.length > 0 ? 100 : 0)
      + (w.dir === '' ? 20 : 0)
      + (/(?:^|\/)(?:api|server|worker|backend)$/.test(w.dir) ? 15 : 0)
      + (w.file.endsWith('.jsonc') ? 5 : 0);
    return score(b) - score(a);
  });
  return candidates[0];
}

function detectGitMetadata(rootDir) {
  let repository = '';
  let branchName = 'main';
  let commitSha = '';
  try {
    commitSha = getGitHeadSha(rootDir);
  } catch { /* ignore */ }
  try {
    const remote = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = remote.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
    if (m) repository = m[1];
  } catch { /* ignore */ }
  try {
    const b = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (b && b !== 'HEAD') branchName = b;
  } catch { /* ignore */ }
  return { repository, branchName, commitSha };
}

function countSqlMigrations(rootDir, wranglerDir = '') {
  const dirs = [
    'migrations',
    'db/migrations',
    'supabase/migrations',
    ...(wranglerDir ? [`${wranglerDir}/migrations`] : []),
    'server/migrations',
    'worker/migrations',
    'apps/api/migrations',
    'backend/migrations',
    'backend/src/migrations',
  ];
  for (const rel of [...new Set(dirs)]) {
    const full = join(rootDir, rel);
    if (!existsSync(full)) continue;
    try {
      const files = readdirSync(full).filter((f) => f.endsWith('.sql')).sort();
      if (files.length > 0) {
        return { dir: rel, count: files.length, first: files[0], last: files[files.length - 1], ext: 'sql' };
      }
      const tsFiles = readdirSync(full).filter((f) => f.endsWith('.ts') || f.endsWith('.js')).sort();
      if (tsFiles.length > 0) {
        return { dir: rel, count: tsFiles.length, first: tsFiles[0], last: tsFiles[tsFiles.length - 1], ext: 'ts' };
      }
    } catch { /* ignore */ }
  }
  return { dir: '', count: 0, first: '', last: '', ext: '' };
}

function parseSpecManifestFeatures(rootDir, manifestPath = DEFAULT_MANIFEST_PATH) {
  const manifest = readJsonSafe(join(rootDir, manifestPath));
  if (!manifest || !Array.isArray(manifest.features)) return [];
  return manifest.features
    .filter((f) => f && typeof f.key === 'string')
    .map((f) => ({
      key: f.key,
      sourceGlobs: Array.isArray(f.match?.sourceGlobs) ? f.match.sourceGlobs : [],
      apiPrefixes: Array.isArray(f.match?.apiPrefixes) ? f.match.apiPrefixes : [],
      tablePrefixes: Array.isArray(f.match?.tablePrefixes) ? f.match.tablePrefixes : [],
      mobileFeatures: Array.isArray(f.match?.mobileFeatures) ? f.match.mobileFeatures : [],
    }));
}

function findMatchingFeatures(features, evidencePaths = []) {
  if (!features.length || !evidencePaths.length) return [];
  const matched = new Set();
  for (const evPath of evidencePaths) {
    const normalized = normalizePosixPath(String(evPath).split(':')[0]);
    if (!normalized) continue;
    for (const feat of features) {
      if (feat.sourceGlobs.length > 0 && matchAnyGlob(feat.sourceGlobs, normalized)) {
        matched.add(feat.key);
      } else if (feat.mobileFeatures.some((mf) => normalized.includes(`/features/${mf}/`))) {
        matched.add(feat.key);
      }
      if (matched.size >= 8) break;
    }
    if (matched.size >= 8) break;
  }
  return [...matched].sort();
}

function extractLayerRules(rootDir, flutterDirs) {
  const rules = [];
  for (const fDir of flutterDirs) {
    const archTestRel = normalizePosixPath(join(fDir, 'test/architecture_test.dart'));
    const text = readTextSafe(join(rootDir, archTestRel));
    if (!text) continue;
    const arrowLine = findLineNumber(text, /features\s*(?:->|→)\s*data/i) || findLineNumber(text, '_coreImports');
    const maxLineMatch = /const\s+_maxLines\s*=\s*(\d+)/.exec(text);
    rules.push({
      id: `flutter_layer:${fDir || 'root'}`,
      rule: 'features → data → core',
      source: arrowLine ? `${archTestRel}:${arrowLine}` : archTestRel,
      detail: maxLineMatch ? `最大${maxLineMatch[1]}行/ファイル・層境界自動検査` : '層境界自動検査',
      status: 'enforced',
    });
  }
  if (existsSync(join(rootDir, '.review-lint.json'))) {
    rules.push({
      id: 'review_lint',
      rule: 'PR 判断AIレビュー',
      source: '.review-lint.json',
      detail: '設計・セキュリティ・契約・コスト検査',
      status: 'enforced',
    });
  }
  return rules;
}

function discoverWorkspaces(rootDir) {
  const workspaces = [];
  const seen = new Set();
  const addWs = (relPath, kind, label, surface) => {
    const norm = normalizePosixPath(relPath || '.');
    if (seen.has(norm)) return;
    seen.add(norm);
    workspaces.push({ path: norm, kind, label, surface });
  };

  if (existsSync(join(rootDir, 'src')) && findWranglerFiles(rootDir).some((w) => w.dir === '')) {
    addWs('src', 'api', 'Workers API', 'api');
  }
  if (existsSync(join(rootDir, 'migrations'))) {
    addWs('migrations', 'database', 'D1 Migrations', 'api');
  }
  if (existsSync(join(rootDir, 'harness'))) {
    addWs('harness', 'harness', '共通ハーネス', 'pipeline');
  }
  for (const [sub, kind, label, surface] of [
    ['native', 'flutter', 'Flutter App', 'mobile'],
    ['app', 'flutter', 'Flutter App', 'mobile'],
    ['server', 'api', 'Workers / API', 'api'],
    ['worker', 'api', 'Workers API', 'api'],
    ['backend', 'api', 'Backend API', 'api'],
    ['frontend', 'web', 'Web Frontend', 'web'],
    ['web-admin', 'web', 'Web Admin', 'web'],
    ['web-org', 'web', 'Web Org', 'web'],
    ['ope', 'web', 'Operations Web', 'web'],
    ['ml', 'python', 'Python ML', 'pipeline'],
    ['infra', 'infra', 'Infra / IaC', 'api'],
  ]) {
    if (existsSync(join(rootDir, sub)) && statSync(join(rootDir, sub)).isDirectory()) {
      addWs(sub, kind, label, surface);
    }
  }
  for (const container of ['apps', 'packages']) {
    const containerDir = join(rootDir, container);
    if (!existsSync(containerDir)) continue;
    let entries = [];
    try { entries = readdirSync(containerDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const rel = `${container}/${entry.name}`;
      const full = join(rootDir, rel);
      const hasPubspec = existsSync(join(full, 'pubspec.yaml'));
      const hasPkg = existsSync(join(full, 'package.json'));
      const hasGo = existsSync(join(full, 'go.mod'));
      const hasPy = existsSync(join(full, 'pyproject.toml'));
      if (hasPubspec) {
        addWs(rel, 'flutter', entry.name, 'mobile');
      } else if (hasPkg) {
        const pkg = readJsonSafe(join(full, 'package.json'));
        const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
        const isWeb = Boolean(deps?.next || deps?.react || deps?.vite);
        addWs(rel, isWeb ? 'web' : 'package', entry.name, isWeb ? 'web' : 'api');
      } else if (hasGo) {
        addWs(rel, 'go', entry.name, 'api');
      } else if (hasPy) {
        addWs(rel, 'python', entry.name, 'pipeline');
      }
    }
  }
  return workspaces;
}

function findFlutterRoots(rootDir) {
  const roots = [];
  if (existsSync(join(rootDir, 'pubspec.yaml'))) roots.push('');
  for (const candidate of ['native', 'mobile', 'app']) {
    if (existsSync(join(rootDir, candidate, 'pubspec.yaml'))) roots.push(candidate);
  }
  const appsDir = join(rootDir, 'apps');
  if (existsSync(appsDir)) {
    try {
      for (const entry of readdirSync(appsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory() && existsSync(join(appsDir, entry.name, 'pubspec.yaml'))) {
          roots.push(`apps/${entry.name}`);
        }
      }
    } catch { /* ignore */ }
  }
  return [...new Set(roots)];
}

function findPackageJsons(rootDir) {
  const results = [];
  if (existsSync(join(rootDir, 'package.json'))) results.push({ rel: '', surface: 'api' });
  for (const sub of ['frontend', 'web', 'web-admin', 'web-org', 'ope', 'backend', 'api', 'server', 'worker', 'functions', 'ai-build-router']) {
    if (existsSync(join(rootDir, sub, 'package.json'))) {
      const surface = /web|frontend|ope/.test(sub) ? 'web' : 'api';
      results.push({ rel: sub, surface });
    }
  }
  for (const container of ['apps', 'packages']) {
    const dir = join(rootDir, container);
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const rel = `${container}/${entry.name}`;
        if (existsSync(join(rootDir, rel, 'package.json'))) {
          const pkg = readJsonSafe(join(rootDir, rel, 'package.json'));
          const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
          const isWeb = Boolean(deps?.next || deps?.react || deps?.vite);
          results.push({ rel, surface: isWeb ? 'web' : 'api' });
        }
      }
    } catch { /* ignore */ }
  }
  return results;
}

function detectDartStateManagement(flutterDir, deps, locked) {
  const pubspecPath = normalizePosixPath(join(flutterDir, 'pubspec.yaml'));
  const verOf = (name) => locked.get(name) || formatShortVersion(deps.get(name)?.declared || '');
  const lineOf = (name) => deps.get(name)?.line;
  if (deps.has('hooks_riverpod')) {
    return {
      key: 'hooks_riverpod',
      displayName: 'Riverpod',
      versionLabel: verOf('hooks_riverpod'),
      roleSummary: 'hooks_riverpod による状態管理・DI',
      detectionKind: 'manifest_exact',
      evidence: [{ path: `${pubspecPath}:${lineOf('hooks_riverpod')}`, label: '依存宣言', snippet: `hooks_riverpod: ${deps.get('hooks_riverpod').declared}` }],
    };
  }
  if (deps.has('flutter_riverpod')) {
    return {
      key: 'flutter_riverpod',
      displayName: 'Riverpod',
      versionLabel: verOf('flutter_riverpod'),
      roleSummary: 'flutter_riverpod による状態管理・DI',
      detectionKind: 'manifest_exact',
      evidence: [{ path: `${pubspecPath}:${lineOf('flutter_riverpod')}`, label: '依存宣言', snippet: `flutter_riverpod: ${deps.get('flutter_riverpod').declared}` }],
    };
  }
  if (deps.has('flutter_bloc')) {
    return {
      key: 'flutter_bloc',
      displayName: 'Bloc',
      versionLabel: verOf('flutter_bloc'),
      roleSummary: 'flutter_bloc による状態管理',
      detectionKind: 'manifest_exact',
      evidence: [{ path: `${pubspecPath}:${lineOf('flutter_bloc')}`, label: '依存宣言', snippet: `flutter_bloc: ${deps.get('flutter_bloc').declared}` }],
    };
  }
  if (deps.has('provider')) {
    return {
      key: 'provider',
      displayName: 'Provider',
      versionLabel: verOf('provider'),
      roleSummary: 'provider による状態共有',
      detectionKind: 'manifest_exact',
      evidence: [{ path: `${pubspecPath}:${lineOf('provider')}`, label: '依存宣言', snippet: `provider: ${deps.get('provider').declared}` }],
    };
  }

  // Fallback AST/pattern scan for standard ChangeNotifier / AppScope / InheritedNotifier
  const libDir = join(flutterDir, 'lib');
  if (existsSync(libDir)) {
    const appScopeFile = join(libDir, 'app_scope.dart');
    const appScopeText = readTextSafe(appScopeFile);
    if (appScopeText && /InheritedWidget|InheritedNotifier|ChangeNotifier/.test(appScopeText)) {
      const line = findLineNumber(appScopeText, /class\s+AppScope|InheritedNotifier|InheritedWidget/) || 1;
      const evPath = normalizePosixPath(join(flutterDir, 'lib/app_scope.dart'));
      return {
        key: 'appscope_changenotifier',
        displayName: 'AppScope + ChangeNotifier',
        versionLabel: '標準',
        roleSummary: 'Flutter 標準 InheritedWidget / ChangeNotifier 構成（外部状態管理ライブラリ不使用）',
        detectionKind: 'ast_pattern',
        evidence: [{ path: `${evPath}:${line}`, label: '実装検出', snippet: 'AppScope + ChangeNotifier（Riverpod/Bloc不使用）' }],
      };
    }
    const dartFiles = listFiles(libDir, { maxDepth: 3, extFilter: ['.dart'] }).slice(0, 40);
    for (const rel of dartFiles) {
      const text = readTextSafe(join(libDir, rel), 128 * 1024);
      if (text && /extends\s+ChangeNotifier/.test(text)) {
        const line = findLineNumber(text, /extends\s+ChangeNotifier/) || 1;
        const fullRel = normalizePosixPath(join(flutterDir, 'lib', rel));
        return {
          key: 'changenotifier_standard',
          displayName: 'ChangeNotifier (標準)',
          versionLabel: '標準',
          roleSummary: 'Flutter 標準 ChangeNotifier 構成',
          detectionKind: 'ast_pattern',
          evidence: [{ path: `${fullRel}:${line}`, label: '実装検出', snippet: 'extends ChangeNotifier' }],
        };
      }
    }
  }
  return null;
}

function detectDartRouting(flutterDir, deps, locked) {
  const pubspecPath = normalizePosixPath(join(flutterDir, 'pubspec.yaml'));
  const verOf = (name) => locked.get(name) || formatShortVersion(deps.get(name)?.declared || '');
  const lineOf = (name) => deps.get(name)?.line;
  if (deps.has('go_router')) {
    const evidence = [
      {
        path: `${pubspecPath}:${lineOf('go_router')}`,
        label: '依存宣言',
        snippet: `go_router: ${deps.get('go_router').declared}${locked.get('go_router') ? ` (lock: ${locked.get('go_router')})` : ''}`,
      },
    ];
    const routerRel = normalizePosixPath(join(flutterDir, 'lib/routes/router.dart'));
    const routerText = readTextSafe(join(flutterDir, 'lib/routes/router.dart'));
    if (routerText) {
      const createLine = findLineNumber(routerText, /createRouter|GoRouter\(/);
      const branchCount = (routerText.match(/StatefulShellBranch\(/g) || []).length;
      if (createLine) {
        evidence.push({
          path: `${routerRel}:${createLine}`,
          label: 'ルート正本',
          snippet: branchCount > 0 ? `GoRouter · StatefulShellBranch × ${branchCount}` : 'GoRouter 構成定義',
        });
      }
    }
    return {
      key: 'go_router',
      displayName: 'go_router',
      versionLabel: verOf('go_router'),
      roleSummary: '宣言的ルーティング・ディープリンク・シェルタブ状態保持',
      detectionKind: 'manifest_exact',
      evidence,
    };
  }
  if (deps.has('auto_route')) {
    return {
      key: 'auto_route',
      displayName: 'auto_route',
      versionLabel: verOf('auto_route'),
      roleSummary: '型安全コード生成ルーティング',
      detectionKind: 'manifest_exact',
      evidence: [{ path: `${pubspecPath}:${lineOf('auto_route')}`, label: '依存宣言', snippet: `auto_route: ${deps.get('auto_route').declared}` }],
    };
  }
  const libDir = join(flutterDir, 'lib');
  if (existsSync(libDir)) {
    const dartFiles = listFiles(libDir, { maxDepth: 4, extFilter: ['.dart'] }).slice(0, 60);
    for (const rel of dartFiles) {
      const text = readTextSafe(join(libDir, rel), 128 * 1024);
      if (text && /Navigator\.(?:of|push|pushNamed)\(/.test(text)) {
        const line = findLineNumber(text, /Navigator\.(?:of|push|pushNamed)\(/) || 1;
        const fullRel = normalizePosixPath(join(flutterDir, 'lib', rel));
        return {
          key: 'flutter_navigator',
          displayName: 'Navigator (標準)',
          versionLabel: '標準',
          roleSummary: 'Flutter 標準 Navigator 遷移（go_router 不使用）',
          detectionKind: 'absence_inferred',
          evidence: [{ path: `${fullRel}:${line}`, label: '実装検出', snippet: 'Navigator API 使用（go_router/auto_route 未導入）' }],
        };
      }
    }
  }
  return null;
}

function buildCompactTopology(items, wrangler, sqlMigrations, hasFirestore, hasPostgres, hasSqflite, workspaces, layerRules) {
  const clientNodes = [];
  const edgeNodes = [];
  const dataNodes = [];
  const aiNodes = [];

  const hasFlutter = items.some((i) => i.itemKey === 'flutter');
  const hasNext = items.some((i) => i.itemKey === 'next');
  const hasWorkers = items.some((i) => i.itemKey === 'cloudflare_workers');
  const hasHono = items.some((i) => i.itemKey === 'hono');
  const hasNest = items.some((i) => i.itemKey === 'nestjs');
  const hasGoApi = items.some((i) => i.itemKey === 'go_api');
  const hasFunctions = items.some((i) => i.itemKey === 'firebase_functions');

  if (hasFlutter) {
    const routing = items.find((i) => i.slotKey === 'routing');
    const state = items.find((i) => i.slotKey === 'state_management');
    const hasMac = workspaces.some((w) => w.kind === 'flutter');
    clientNodes.push({
      id: 'client_flutter',
      label: hasMac ? 'Flutter Mobile / Mac' : 'Flutter App',
      sublabel: [routing?.displayName, state?.displayName].filter(Boolean).join(' · ') || 'Dart / Flutter',
      itemKey: 'flutter',
    });
  }
  if (hasNext) {
    const nextItem = items.find((i) => i.itemKey === 'next');
    clientNodes.push({
      id: 'client_next',
      label: `Next.js ${nextItem?.versionLabel ? nextItem.versionLabel.split('.')[0] : ''}`.trim(),
      sublabel: items.some((i) => i.itemKey === 'opennext') ? 'OpenNext · Web' : 'Web App',
      itemKey: 'next',
    });
  }
  if (items.some((i) => i.itemKey === 'react') && !hasNext) {
    clientNodes.push({ id: 'client_react', label: 'React Web', sublabel: 'SPA / Admin', itemKey: 'react' });
  }

  if (hasWorkers) {
    const sub = [
      hasHono ? 'Hono' : '独自ルータ',
      wrangler?.rateLimitCount ? `${wrangler.rateLimitCount}種 RateLimit` : '',
      items.some((i) => i.itemKey === 'zod') ? 'Zod' : (items.some((i) => i.itemKey === 'json_schema_contracts') ? 'JSON Schema' : ''),
    ].filter(Boolean).join(' · ');
    edgeNodes.push({ id: 'edge_workers', label: 'Workers API', sublabel: sub || 'Cloudflare Workers', itemKey: 'cloudflare_workers' });
  } else if (hasNest) {
    edgeNodes.push({ id: 'edge_nest', label: 'NestJS API', sublabel: 'Node / TypeScript', itemKey: 'nestjs' });
  } else if (hasGoApi) {
    edgeNodes.push({ id: 'edge_go', label: 'Go API', sublabel: 'HTTP Server', itemKey: 'go_api' });
  } else if (hasFunctions) {
    edgeNodes.push({ id: 'edge_functions', label: 'Cloud Functions', sublabel: 'Firebase Backend', itemKey: 'firebase_functions' });
  } else if (hasFlutter && hasSqflite) {
    edgeNodes.push({ id: 'edge_local', label: 'オンデバイス処理', sublabel: 'クラウド API なし', itemKey: 'sqflite' });
  }

  const hasAuth = items.some((i) => i.category === 'auth_security');
  if (hasAuth && edgeNodes.length > 0 && edgeNodes[0].id !== 'edge_local') {
    const authNames = items.filter((i) => i.category === 'auth_security').slice(0, 2).map((i) => i.displayName);
    edgeNodes.push({ id: 'edge_auth', label: '認証・契約境界', sublabel: authNames.join(' · '), itemKey: items.find((i) => i.category === 'auth_security')?.itemKey || '' });
  }

  if (wrangler?.d1Bindings?.length) {
    const ormItem = items.find((i) => i.slotKey === 'orm_query');
    dataNodes.push({
      id: 'data_d1',
      label: 'Cloudflare D1',
      sublabel: ormItem?.itemKey === 'd1_raw_sql'
        ? `生SQL (ORM不使用)${sqlMigrations.count ? ` · ${sqlMigrations.count}移行` : ''}`
        : (ormItem?.displayName || 'SQLite'),
      itemKey: ormItem?.itemKey || 'cloudflare_d1',
    });
  }
  if (wrangler?.r2Bindings?.length) {
    dataNodes.push({
      id: 'data_r2',
      label: `R2 (${wrangler.r2Bindings.length})`,
      sublabel: wrangler.doBindings?.length ? `DO (${wrangler.doBindings.length})` : 'オブジェクト保存',
      itemKey: 'cloudflare_r2',
    });
  } else if (wrangler?.doBindings?.length) {
    dataNodes.push({
      id: 'data_do',
      label: `DO (${wrangler.doBindings.length})`,
      sublabel: 'Durable Objects',
      itemKey: 'cloudflare_do',
    });
  }
  if (hasFirestore) {
    dataNodes.push({ id: 'data_firestore', label: 'Cloud Firestore', sublabel: 'firestore.rules', itemKey: 'firestore_sdk' });
  }
  if (hasPostgres) {
    const orm = items.find((i) => i.slotKey === 'orm_query');
    dataNodes.push({ id: 'data_pg', label: 'PostgreSQL', sublabel: orm?.displayName || 'SQL', itemKey: orm?.itemKey || 'postgresql' });
  }
  if (hasSqflite) {
    dataNodes.push({ id: 'data_sqflite', label: 'sqflite (SQLite)', sublabel: '端末内ローカルDB', itemKey: 'sqflite' });
  }

  for (const aiItem of items.filter((i) => i.category === 'ai_media_cicd').slice(0, 3)) {
    aiNodes.push({
      id: `ext_${aiItem.itemKey}`,
      label: aiItem.displayName,
      sublabel: aiItem.versionLabel || aiItem.roleSummary.slice(0, 28),
      itemKey: aiItem.itemKey,
    });
  }

  const layers = [
    { key: 'client', label: 'Client', nodes: clientNodes.slice(0, 3) },
    { key: 'edge_api', label: 'Edge / API', nodes: edgeNodes.slice(0, 3) },
    { key: 'data_state', label: 'Data', nodes: dataNodes.slice(0, 3) },
    { key: 'external_ai', label: 'AI・連携', nodes: aiNodes.slice(0, 3) },
  ];

  const edges = [];
  if (clientNodes.length && edgeNodes.length) {
    edges.push({
      from: 'client',
      to: 'edge_api',
      label: edgeNodes[0].id === 'edge_local' ? 'ローカル呼出' : 'HTTPS · Access JWT / OAuth 2.1',
    });
  }
  if (edgeNodes.length && dataNodes.length) {
    edges.push({
      from: 'edge_api',
      to: 'data_state',
      label: wrangler?.d1Bindings?.length ? 'D1 batch · R2署名URL · DO' : (hasFirestore ? 'Firestore SDK' : 'SQL / ORM'),
    });
  }
  if (dataNodes.length && aiNodes.length) {
    edges.push({
      from: 'data_state',
      to: 'external_ai',
      label: 'OIDC · 音声 / AI / CI',
    });
  }

  const summary = {
    layers,
    edges,
    ruleBadge: layerRules[0]?.rule || '',
  };
  const serialized = JSON.stringify(summary);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOPOLOGY_SUMMARY_BYTES) {
    return {
      layers: layers.map((l) => ({ ...l, nodes: l.nodes.slice(0, 2) })),
      edges: edges.slice(0, 3),
      ruleBadge: layerRules[0]?.rule || '',
    };
  }
  return summary;
}

export function scanRepositoryArchitecture(rootDir = process.cwd(), { manifestPath = DEFAULT_MANIFEST_PATH } = {}) {
  const absRoot = resolve(rootDir);
  const git = detectGitMetadata(absRoot);
  const features = parseSpecManifestFeatures(absRoot, manifestPath);
  const workspaces = discoverWorkspaces(absRoot);
  const flutterRoots = findFlutterRoots(absRoot);
  const pkgRoots = findPackageJsons(absRoot);
  const wrangler = parseWranglerConfig(absRoot);
  const sqlMigrations = countSqlMigrations(absRoot, wrangler?.dir || '');
  const layerRules = extractLayerRules(absRoot, flutterRoots);

  const itemsMap = new Map();
  const addItem = (item) => {
    const appSurface = item.appSurface || 'all';
    const key = `${appSurface}::${item.itemKey}`;
    const evidence = Array.isArray(item.evidence) ? item.evidence.slice(0, 8) : [];
    const evPaths = evidence.map((e) => e.path);
    const featureKeys = findMatchingFeatures(features, evPaths);
    const existing = itemsMap.get(key);
    if (existing) {
      // Keep higher-priority detection (manifest_exact > ast_pattern > config_binding > absence_inferred)
      const rank = { manifest_exact: 4, config_binding: 3, ast_pattern: 2, absence_inferred: 1 };
      if ((rank[item.detectionKind] || 0) <= (rank[existing.detectionKind] || 0)) {
        return;
      }
    }
    itemsMap.set(key, {
      appSurface,
      itemKey: item.itemKey,
      category: item.category,
      slotKey: item.slotKey || null,
      displayName: item.displayName,
      versionLabel: cleanVersion(item.versionLabel || ''),
      roleSummary: String(item.roleSummary || '').slice(0, 200),
      rationaleNote: String(item.rationaleNote || '').slice(0, 400),
      detectionKind: item.detectionKind || 'manifest_exact',
      evidence,
      featureKeys,
      sortOrder: Number.isInteger(item.sortOrder) ? item.sortOrder : 100,
    });
  };

  let primaryRouting = null;
  let primaryState = null;
  let hasSqflite = false;
  let hasDrift = false;

  // --- 1. Dart / Flutter ---
  for (const relDir of flutterRoots) {
    const fullDir = relDir ? join(absRoot, relDir) : absRoot;
    const pubspecRel = normalizePosixPath(join(relDir, 'pubspec.yaml'));
    const pubspecText = readTextSafe(join(fullDir, 'pubspec.yaml'));
    if (!pubspecText) continue;
    const lockText = readTextSafe(join(fullDir, 'pubspec.lock'));
    const { deps, dartSdk } = parsePubspecDeps(pubspecText);
    const locked = parsePubspecLock(lockText);
    const verOf = (n) => locked.get(n) || formatShortVersion(deps.get(n)?.declared || '');

    if (deps.has('flutter')) {
      addItem({
        appSurface: 'mobile',
        itemKey: 'flutter',
        category: 'client_framework',
        displayName: 'Flutter',
        versionLabel: dartSdk ? `Dart ${dartSdk}` : 'Flutter SDK',
        roleSummary: 'iOS / Android / macOS クロスプラットフォーム UI',
        detectionKind: 'manifest_exact',
        evidence: [{ path: `${pubspecRel}:${deps.get('flutter').line}`, label: 'SDK宣言', snippet: `flutter SDK (${dartSdk || 'dart'})` }],
        sortOrder: 10,
      });
    }

    const routing = detectDartRouting(fullDir, deps, locked);
    if (routing) {
      if (!primaryRouting) primaryRouting = routing;
      addItem({
        appSurface: 'mobile',
        itemKey: routing.key,
        category: 'routing',
        slotKey: 'routing',
        displayName: routing.displayName,
        versionLabel: routing.versionLabel,
        roleSummary: routing.roleSummary,
        detectionKind: routing.detectionKind,
        evidence: routing.evidence.map((e) => ({
          ...e,
          path: relDir && !e.path.startsWith(relDir) ? normalizePosixPath(join(relDir, e.path)) : e.path,
        })),
        sortOrder: 20,
      });
    }

    const stateMgmt = detectDartStateManagement(fullDir, deps, locked);
    if (stateMgmt) {
      if (!primaryState) primaryState = stateMgmt;
      addItem({
        appSurface: 'mobile',
        itemKey: stateMgmt.key,
        category: 'state_arch',
        slotKey: 'state_management',
        displayName: stateMgmt.displayName,
        versionLabel: stateMgmt.versionLabel,
        roleSummary: stateMgmt.roleSummary,
        detectionKind: stateMgmt.detectionKind,
        evidence: stateMgmt.evidence.map((e) => ({
          ...e,
          path: relDir && !e.path.startsWith(relDir) ? normalizePosixPath(join(relDir, e.path)) : e.path,
        })),
        sortOrder: 30,
      });
    }

    const knownDartPackages = [
      ['app_links', 'routing', 'ディープリンク / Universal Links 処理', 25],
      ['sqflite', 'local_device', '端末内 SQLite ローカル永続化', 40],
      ['drift', 'local_device', '型安全 SQLite ORM (Dart)', 41],
      ['shared_preferences', 'local_device', '軽量キーバリュー端末設定保存', 42],
      ['flutter_secure_storage', 'local_device', 'Keychain / Keystore 秘密情報保存', 43],
      ['cloud_firestore', 'backend_orm', 'Cloud Firestore NoSQL SDK', 52],
      ['sherpa_onnx', 'ai_media_cicd', 'オンデバイス音声認識・推論 (ONNX)', 80],
      ['flutter_webrtc', 'ai_media_cicd', '双方向リアルタイム音声/映像通信', 81],
      ['google_sign_in', 'auth_security', 'Google アカウント OAuth サインイン', 70],
    ];
    for (const [pkg, cat, role, order] of knownDartPackages) {
      if (!deps.has(pkg)) continue;
      if (pkg === 'sqflite') hasSqflite = true;
      if (pkg === 'drift') hasDrift = true;
      const d = deps.get(pkg);
      addItem({
        appSurface: pkg === 'cloud_firestore' ? 'api' : 'mobile',
        itemKey: pkg === 'cloud_firestore' ? 'firestore_sdk' : pkg,
        category: cat,
        slotKey: pkg === 'cloud_firestore' ? 'orm_query' : null,
        displayName: pkg === 'cloud_firestore' ? 'Cloud Firestore SDK' : pkg,
        versionLabel: verOf(pkg),
        roleSummary: role,
        detectionKind: 'manifest_exact',
        evidence: [{ path: `${pubspecRel}:${d.line}`, label: '依存宣言', snippet: `${pkg}: ${d.declared}${locked.get(pkg) ? ` (lock: ${locked.get(pkg)})` : ''}` }],
        sortOrder: order,
      });
    }
  }

  // --- 2. JS / TS / Node / Web / Workers ---
  let detectedOrm = null;
  let hasPostgres = false;
  let hasFirestore = false;
  const ormCandidates = [
    ['drizzle-orm', 'drizzle_orm', 'Drizzle ORM', 'TypeScript 型安全 SQL ORM'],
    ['@prisma/client', 'prisma', 'Prisma', 'スキーマ駆動 ORM / クエリビルダー'],
    ['prisma', 'prisma', 'Prisma', 'スキーマ駆動 ORM / クエリビルダー'],
    ['typeorm', 'typeorm', 'TypeORM', 'Decorator ベース ORM'],
    ['kysely', 'kysely', 'Kysely', '型安全 SQL クエリビルダー'],
  ];

  for (const { rel, surface } of pkgRoots) {
    const pkgRel = normalizePosixPath(join(rel, 'package.json'));
    const fullPkg = join(absRoot, pkgRel);
    const pkgText = readTextSafe(fullPkg);
    const pkg = readJsonSafe(fullPkg);
    if (!pkg || !pkgText) continue;
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const lineOf = (dep) => findLineNumber(pkgText, `"${dep}"`);
    const ev = (dep) => [{ path: lineOf(dep) ? `${pkgRel}:${lineOf(dep)}` : pkgRel, label: 'package.json', snippet: `"${dep}": "${allDeps[dep]}"` }];

    const pkgRules = [
      ['next', 'next', 'client_framework', 'Next.js', 'React SSR / App Router フレームワーク', 12, surface === 'api' ? 'web' : surface],
      ['@opennextjs/cloudflare', 'opennext', 'datastore_infra', 'OpenNext', 'Cloudflare Workers 上での Next.js 実行アダプタ', 65, 'web'],
      ['react', 'react', 'client_framework', 'React', 'Web UI コンポーネントライブラリ', 13, 'web'],
      ['hono', 'hono', 'backend_orm', 'Hono', 'エッジ対応軽量 HTTP ルータ / API フレームワーク', 50, 'api'],
      ['@nestjs/core', 'nestjs', 'backend_orm', 'NestJS', 'TypeScript DI ベース API フレームワーク', 50, 'api'],
      ['zod', 'zod', 'backend_orm', 'Zod', 'ランタイム型バリデーション / スキーマ検証', 54, 'api'],
      ['pg', 'postgresql', 'datastore_infra', 'PostgreSQL', 'リレーショナル DB ドライバ (pg)', 62, 'api'],
      ['firebase-admin', 'firebase_functions', 'backend_orm', 'Firebase Functions', 'Cloud Functions / Admin SDK バックエンド', 52, 'api'],
      ['firebase-functions', 'firebase_functions', 'backend_orm', 'Firebase Functions', 'Cloud Functions トリガー / HTTPS エンドポイント', 51, 'api'],
      ['@1password/sdk', 'onepassword_sdk', 'auth_security', '1Password SDK', '秘密情報・認証情報マネージメント連携', 73, 'api'],
    ];
    for (const [dep, itemKey, cat, name, role, order, itemSurface] of pkgRules) {
      if (!allDeps[dep]) continue;
      if (dep === 'pg') hasPostgres = true;
      if (dep === 'react' && allDeps.next) continue;
      addItem({
        appSurface: itemSurface,
        itemKey,
        category: cat,
        displayName: name,
        versionLabel: formatShortVersion(allDeps[dep]),
        roleSummary: role,
        detectionKind: 'manifest_exact',
        evidence: ev(dep),
        sortOrder: order,
      });
    }

    for (const [dep, key, name, role] of ormCandidates) {
      if (!allDeps[dep]) continue;
      if (dep === 'typeorm') hasPostgres = true;
      detectedOrm = { key, displayName: name, versionLabel: formatShortVersion(allDeps[dep]), roleSummary: role, evidence: ev(dep), detectionKind: 'manifest_exact' };
      addItem({
        appSurface: 'api',
        itemKey: key,
        category: 'backend_orm',
        slotKey: 'orm_query',
        displayName: name,
        versionLabel: formatShortVersion(allDeps[dep]),
        roleSummary: role,
        detectionKind: 'manifest_exact',
        evidence: ev(dep),
        sortOrder: 52,
      });
      break;
    }
  }

  // Also detect prisma/schema.prisma even if not in root package.json
  if (!detectedOrm && existsSync(join(absRoot, 'prisma/schema.prisma'))) {
    detectedOrm = {
      key: 'prisma',
      displayName: 'Prisma',
      versionLabel: '',
      roleSummary: 'スキーマ駆動 ORM（prisma/schema.prisma 検出）',
      detectionKind: 'config_binding',
      evidence: [{ path: 'prisma/schema.prisma:1', label: 'スキーマ', snippet: 'Prisma schema file' }],
    };
    addItem({
      appSurface: 'api',
      itemKey: 'prisma',
      category: 'backend_orm',
      slotKey: 'orm_query',
      displayName: 'Prisma',
      versionLabel: '',
      roleSummary: detectedOrm.roleSummary,
      detectionKind: 'config_binding',
      evidence: detectedOrm.evidence,
      sortOrder: 52,
    });
  }

  // Firebase Firestore detection
  if (existsSync(join(absRoot, 'firebase.json')) && existsSync(join(absRoot, 'firestore.rules'))) {
    hasFirestore = true;
    addItem({
      appSurface: 'api',
      itemKey: 'firestore_sdk',
      category: 'backend_orm',
      slotKey: detectedOrm ? null : 'orm_query',
      displayName: 'Cloud Firestore SDK',
      versionLabel: 'rules',
      roleSummary: 'NoSQL ドキュメント DB + セキュリティルール',
      detectionKind: 'config_binding',
      evidence: [
        { path: 'firebase.json', label: '設定', snippet: 'Firebase project config' },
        { path: 'firestore.rules', label: 'ルール', snippet: 'Firestore security rules' },
      ],
      sortOrder: 52,
    });
    if (!detectedOrm) {
      detectedOrm = { key: 'firestore_sdk', displayName: 'Firestore SDK', versionLabel: 'NoSQL', roleSummary: 'Cloud Firestore SDK' };
    }
  }

  // JSON Schema API contracts
  if (existsSync(join(absRoot, 'contracts/api'))) {
    let schemaCount = 0;
    try { schemaCount = readdirSync(join(absRoot, 'contracts/api')).filter((f) => f.endsWith('.schema.json')).length; } catch { /* ignore */ }
    if (schemaCount > 0) {
      addItem({
        appSurface: 'api',
        itemKey: 'json_schema_contracts',
        category: 'backend_orm',
        displayName: 'JSON Schema 契約',
        versionLabel: `${schemaCount}本`,
        roleSummary: 'contracts/api/ による API 入出力スキーマ検証',
        detectionKind: 'config_binding',
        evidence: [{ path: 'contracts/api', label: '契約定義', snippet: `${schemaCount} *.schema.json` }],
        sortOrder: 55,
      });
    }
  }

  // --- 3. Cloudflare Wrangler / D1 / R2 / DO / ORM absence inference ---
  if (wrangler) {
    addItem({
      appSurface: 'api',
      itemKey: 'cloudflare_workers',
      category: 'datastore_infra',
      displayName: 'Cloudflare Workers',
      versionLabel: wrangler.compatibilityDate || 'Edge',
      roleSummary: `エッジ API ランタイム${wrangler.rateLimitCount ? ` · RateLimit ${wrangler.rateLimitCount}種` : ''}${wrangler.cronCount ? ` · Cron ${wrangler.cronCount}本` : ''}`,
      detectionKind: 'config_binding',
      evidence: [{ path: wrangler.file, label: 'Worker設定', snippet: wrangler.workerName ? `name: ${wrangler.workerName}` : 'wrangler config' }],
      sortOrder: 60,
    });

    if (wrangler.d1Bindings.length > 0) {
      const firstD1 = wrangler.d1Bindings[0];
      const d1Evidence = [
        { path: firstD1.line ? `${wrangler.file}:${firstD1.line}` : wrangler.file, label: 'D1 binding', snippet: `binding: "${firstD1.binding}"` },
      ];
      if (sqlMigrations.count > 0) {
        d1Evidence.push({
          path: `${sqlMigrations.dir}/${sqlMigrations.first}..${sqlMigrations.last}`,
          label: 'マイグレーション',
          snippet: `全${sqlMigrations.count}本の ${sqlMigrations.ext.toUpperCase()} マイグレーション`,
        });
      }
      if (!detectedOrm) {
        detectedOrm = {
          key: 'd1_raw_sql',
          displayName: 'D1 raw SQL (ORM不使用)',
          versionLabel: sqlMigrations.count ? `${sqlMigrations.count} SQL` : 'SQLite',
          roleSummary: 'ORM を介さず D1 SQLite へ直接パラメータ化クエリを実行',
          detectionKind: 'absence_inferred',
          evidence: d1Evidence,
        };
        addItem({
          appSurface: 'api',
          itemKey: 'd1_raw_sql',
          category: 'backend_orm',
          slotKey: 'orm_query',
          displayName: 'D1 raw SQL (ORM不使用)',
          versionLabel: sqlMigrations.count ? `${sqlMigrations.count} SQL` : 'SQLite',
          roleSummary: 'Drizzle / Prisma 等の ORM を挟まず db.batch() で原子的にクエリ実行',
          rationaleNote: '依存関係に ORM パッケージが存在せず、wrangler 設定の d1_databases と SQL マイグレーションを確認したため「ORM不使用」と確定。',
          detectionKind: 'absence_inferred',
          evidence: d1Evidence,
          sortOrder: 51,
        });
      } else {
        addItem({
          appSurface: 'api',
          itemKey: 'cloudflare_d1',
          category: 'datastore_infra',
          displayName: 'Cloudflare D1',
          versionLabel: sqlMigrations.count ? `${sqlMigrations.count} SQL` : `${wrangler.d1Bindings.length} DB`,
          roleSummary: 'サーバーレス SQLite データベース',
          detectionKind: 'config_binding',
          evidence: d1Evidence,
          sortOrder: 61,
        });
      }
    }

    if (wrangler.r2Bindings.length > 0) {
      const b = wrangler.r2Bindings[0];
      addItem({
        appSurface: 'api',
        itemKey: 'cloudflare_r2',
        category: 'datastore_infra',
        displayName: 'Cloudflare R2',
        versionLabel: `${wrangler.r2Bindings.length} buckets`,
        roleSummary: 'オブジェクトストレージ（署名URL・スナップショット保存）',
        detectionKind: 'config_binding',
        evidence: wrangler.r2Bindings.slice(0, 4).map((r) => ({
          path: r.line ? `${wrangler.file}:${r.line}` : wrangler.file,
          label: 'R2 binding',
          snippet: `binding: "${r.binding}"${r.bucketName ? ` (${r.bucketName})` : ''}`,
        })),
        sortOrder: 62,
      });
    }

    if (wrangler.doBindings.length > 0) {
      addItem({
        appSurface: 'api',
        itemKey: 'cloudflare_do',
        category: 'datastore_infra',
        displayName: 'Durable Objects',
        versionLabel: `${wrangler.doBindings.length} DO`,
        roleSummary: '強整合ステート・WebSocket 協調ランタイム',
        detectionKind: 'config_binding',
        evidence: wrangler.doBindings.slice(0, 4).map((d) => ({
          path: d.line ? `${wrangler.file}:${d.line}` : wrangler.file,
          label: 'DO binding',
          snippet: `${d.name}${d.className ? ` (${d.className})` : ''}`,
        })),
        sortOrder: 63,
      });
    }
  }

  // Fallback ORM slot for pure on-device SQLite (sqflite / Drift)
  if (!detectedOrm && (hasSqflite || hasDrift)) {
    const localKey = hasDrift ? 'drift' : 'sqflite';
    const localName = hasDrift ? 'Drift (端末内SQLite)' : 'sqflite (端末内SQLite)';
    addItem({
      appSurface: 'mobile',
      itemKey: `${localKey}_orm_slot`,
      category: 'backend_orm',
      slotKey: 'orm_query',
      displayName: localName,
      versionLabel: 'On-Device',
      roleSummary: 'クラウド API なし・端末内 SQLite 永続化',
      detectionKind: 'absence_inferred',
      evidence: itemsMap.get(`mobile::${localKey}`)?.evidence || [],
      sortOrder: 52,
    });
  }

  // --- 4. Go / Python / Terraform / Native / CI / Auth ---
  if (existsSync(join(absRoot, 'go.mod')) || existsSync(join(absRoot, 'apps/api/go.mod'))) {
    const goPath = existsSync(join(absRoot, 'go.mod')) ? 'go.mod' : 'apps/api/go.mod';
    addItem({
      appSurface: 'api',
      itemKey: 'go_api',
      category: 'backend_orm',
      displayName: 'Go API',
      versionLabel: 'Go',
      roleSummary: 'Go HTTP API サーバー',
      detectionKind: 'manifest_exact',
      evidence: [{ path: goPath, label: 'go.mod', snippet: 'Go module definition' }],
      sortOrder: 50,
    });
  }
  // Python ML / Pipeline discovery (root, ml/, ml/*/, pipeline/, tools/)
  let foundPy = '';
  for (const pyCandidate of ['pyproject.toml', 'ml/pyproject.toml', 'pipeline/pyproject.toml', 'tools/pyproject.toml']) {
    if (existsSync(join(absRoot, pyCandidate))) { foundPy = pyCandidate; break; }
  }
  if (!foundPy && existsSync(join(absRoot, 'ml'))) {
    try {
      for (const entry of readdirSync(join(absRoot, 'ml'), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory() && existsSync(join(absRoot, 'ml', entry.name, 'pyproject.toml'))) {
          foundPy = `ml/${entry.name}/pyproject.toml`;
          break;
        }
      }
    } catch { /* ignore */ }
  }
  if (foundPy) {
    addItem({
      appSurface: 'pipeline',
      itemKey: 'python_pipeline',
      category: 'ai_media_cicd',
      displayName: 'Python Pipeline',
      versionLabel: 'Python',
      roleSummary: 'ML / 動画生成・バッチ処理パイプライン',
      detectionKind: 'manifest_exact',
      evidence: [{ path: foundPy, label: 'pyproject', snippet: 'Python project definition' }],
      sortOrder: 82,
    });
  }
  // Terraform IaC discovery
  for (const tfDir of ['infra', 'infra/terraform', 'terraform']) {
    const fullTf = join(absRoot, tfDir);
    if (!existsSync(fullTf)) continue;
    try {
      const tfFiles = readdirSync(fullTf).filter((f) => f.endsWith('.tf')).sort();
      if (tfFiles.length > 0) {
        addItem({
          appSurface: 'api',
          itemKey: 'terraform',
          category: 'datastore_infra',
          displayName: 'Terraform',
          versionLabel: `${tfFiles.length} .tf`,
          roleSummary: 'Infrastructure as Code クラウド構成管理',
          detectionKind: 'config_binding',
          evidence: [{ path: `${tfDir}/${tfFiles[0]}`, label: 'IaC', snippet: `${tfFiles.length} Terraform files` }],
          sortOrder: 68,
        });
        break;
      }
    } catch { /* ignore */ }
  }
  // Native iOS ReplayKit / Android AccessibilityService discovery
  for (const fDir of flutterRoots) {
    const iosDir = join(absRoot, fDir, 'ios');
    if (existsSync(iosDir)) {
      try {
        const ext = readdirSync(iosDir).find((n) => /BroadcastUpload|ReplayKit/i.test(n));
        if (ext) {
          addItem({
            appSurface: 'mobile',
            itemKey: 'swift_replaykit',
            category: 'local_device',
            displayName: 'Swift ReplayKit',
            versionLabel: 'iOS Ext',
            roleSummary: 'iOS 画面キャプチャ / Broadcast Upload Extension',
            detectionKind: 'config_binding',
            evidence: [{ path: normalizePosixPath(join(fDir, 'ios', ext)), label: 'iOS Extension', snippet: ext }],
            sortOrder: 45,
          });
        }
      } catch { /* ignore */ }
    }
    const manifestRel = normalizePosixPath(join(fDir, 'android/app/src/main/AndroidManifest.xml'));
    const manifestText = readTextSafe(join(absRoot, manifestRel));
    if (manifestText && /BIND_ACCESSIBILITY_SERVICE|AccessibilityService/i.test(manifestText)) {
      const line = findLineNumber(manifestText, /ACCESSIBILITY_SERVICE|AccessibilityService/i) || 1;
      addItem({
        appSurface: 'mobile',
        itemKey: 'kotlin_accessibility',
        category: 'local_device',
        displayName: 'Kotlin Accessibility',
        versionLabel: 'Android',
        roleSummary: 'Android AccessibilityService ネイティブ連携',
        detectionKind: 'config_binding',
        evidence: [{ path: `${manifestRel}:${line}`, label: 'AndroidManifest', snippet: 'AccessibilityService binding' }],
        sortOrder: 46,
      });
    }
  }
  if (existsSync(join(absRoot, 'src/github-oidc.js'))) {
    addItem({
      appSurface: 'api',
      itemKey: 'github_oidc',
      category: 'auth_security',
      displayName: 'GitHub OIDC',
      versionLabel: 'Keyless',
      roleSummary: 'Actions OIDC トークン検証による鍵なし CI 同期',
      detectionKind: 'ast_pattern',
      evidence: [{ path: 'src/github-oidc.js:1', label: '実装', snippet: 'verifyGithubOidc()' }],
      sortOrder: 71,
    });
  }
  if (existsSync(join(absRoot, 'src/oauth-server.js'))) {
    addItem({
      appSurface: 'api',
      itemKey: 'oauth_mcp',
      category: 'auth_security',
      displayName: 'OAuth 2.1 MCP',
      versionLabel: 'Auth',
      roleSummary: 'MCP クライアント向け OAuth 2.1 認可サーバー',
      detectionKind: 'ast_pattern',
      evidence: [{ path: 'src/oauth-server.js:1', label: '実装', snippet: 'OAuth 2.1 authorization server' }],
      sortOrder: 72,
    });
  }
  if (existsSync(join(absRoot, 'src/access-control.js'))) {
    addItem({
      appSurface: 'api',
      itemKey: 'cf_access_jwt',
      category: 'auth_security',
      displayName: 'Access JWT',
      versionLabel: 'Auth',
      roleSummary: 'Cloudflare Access ベースのメンバー・プロダクト認可',
      detectionKind: 'ast_pattern',
      evidence: [{ path: 'src/access-control.js:1', label: '実装', snippet: 'accessAllowsProduct()' }],
      sortOrder: 70,
    });
  }

  // GitHub Actions workflows
  const wfDir = join(absRoot, '.github/workflows');
  if (existsSync(wfDir)) {
    let wfs = [];
    try { wfs = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort(); } catch { /* ignore */ }
    if (wfs.length > 0) {
      const hasDecisions = wfs.some((f) => f.includes('decision'));
      const hasFastCi = wfs.some((f) => f.includes('fast-ci'));
      if (hasDecisions) {
        addItem({
          appSurface: 'all',
          itemKey: 'decisions_pr_review',
          category: 'ai_media_cicd',
          displayName: 'Decisions AI Review',
          versionLabel: 'PR CI',
          roleSummary: 'PR 差分に対する判断AI自動レビュー（設計・セキュリティ・コスト）',
          detectionKind: 'config_binding',
          evidence: [{ path: `.github/workflows/${wfs.find((f) => f.includes('decision'))}`, label: 'Workflow', snippet: 'Decisions API review' }],
          sortOrder: 85,
        });
      }
      addItem({
        appSurface: 'all',
        itemKey: 'github_actions_ci',
        category: 'ai_media_cicd',
        displayName: hasFastCi ? 'Fast CI + Actions' : 'GitHub Actions',
        versionLabel: `${wfs.length}本`,
        roleSummary: hasFastCi ? '120秒予算の PR Fast CI および自動配備ワークフロー' : 'CI / 自動検証・デプロイパイプライン',
        detectionKind: 'config_binding',
        evidence: [{ path: '.github/workflows', label: 'Workflows', snippet: `${wfs.length} workflow YAML files` }],
        sortOrder: 88,
      });
    }
  }

  const items = [...itemsMap.values()].sort((a, b) => a.sortOrder - b.sortOrder || a.itemKey.localeCompare(b.itemKey));
  const surfaces = [...new Set(items.map((i) => i.appSurface))].sort();

  const ormSlot = items.find((i) => i.slotKey === 'orm_query');
  const runtimeItem = items.find((i) => i.itemKey === 'cloudflare_workers')
    || items.find((i) => i.itemKey === 'nestjs')
    || items.find((i) => i.itemKey === 'go_api')
    || items.find((i) => i.itemKey === 'firebase_functions')
    || (hasSqflite ? { itemKey: 'on_device', displayName: '端末内完結', versionLabel: 'APIなし' } : null);

  const keyStack = {
    routing: primaryRouting ? {
      itemKey: primaryRouting.key,
      label: primaryRouting.displayName,
      version: primaryRouting.versionLabel,
      detectionKind: primaryRouting.detectionKind,
    } : null,
    stateManagement: primaryState ? {
      itemKey: primaryState.key,
      label: primaryState.displayName,
      version: primaryState.versionLabel,
      detectionKind: primaryState.detectionKind,
    } : null,
    ormQuery: ormSlot ? {
      itemKey: ormSlot.itemKey,
      label: ormSlot.displayName,
      version: ormSlot.versionLabel,
      detectionKind: ormSlot.detectionKind,
    } : null,
    runtime: runtimeItem ? {
      itemKey: runtimeItem.itemKey,
      label: runtimeItem.displayName,
      version: runtimeItem.versionLabel || '',
      detectionKind: runtimeItem.detectionKind || 'config_binding',
    } : null,
  };

  const topologySummary = buildCompactTopology(
    items, wrangler, sqlMigrations, hasFirestore, hasPostgres, hasSqflite, workspaces, layerRules,
  );

  const canonicalPayload = canonicalize({
    schemaVersion: ARCHITECTURE_SCHEMA_VERSION,
    keyStack,
    surfaces,
    workspaces,
    layerRules,
    topologySummary,
    items,
  });
  const archIrDigest = sha256Hex(JSON.stringify(canonicalPayload));

  return {
    schemaVersion: ARCHITECTURE_SCHEMA_VERSION,
    repository: git.repository,
    branchName: git.branchName,
    commitSha: git.commitSha,
    archIrDigest,
    keyStack,
    surfaces,
    workspaces,
    layerRules,
    topologySummary,
    itemCount: items.length,
    items,
  };
}

function parseCliArgs(argv) {
  const args = {
    mode: 'scan',
    root: process.cwd(),
    out: '',
    pretty: false,
    dryRun: false,
    projectId: process.env.BAYNEX_PROJECT_ID || '',
    apiOrigin: process.env.BAYNEX_API_ORIGIN || DEFAULT_API_ORIGIN,
    mcpUrl: process.env.BAYNEX_MCP_URL || '',
    auth: 'auto',
    manifestPath: DEFAULT_MANIFEST_PATH,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--scan') args.mode = 'scan';
    else if (a === '--sync') args.mode = 'sync';
    else if (a === '--pretty') args.pretty = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--root' && argv[i + 1]) args.root = argv[++i];
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a === '--project-id' && argv[i + 1]) args.projectId = argv[++i];
    else if (a === '--api-origin' && argv[i + 1]) args.apiOrigin = argv[++i];
    else if (a === '--mcp-url' && argv[i + 1]) args.mcpUrl = argv[++i];
    else if (a === '--auth' && argv[i + 1]) args.auth = argv[++i];
    else if (a === '--manifest' && argv[i + 1]) args.manifestPath = argv[++i];
  }
  return args;
}

/** CI annotation for a snapshot the server accepted but did not store. */
export function notStoredWarning(result) {
  if (result?.reason !== 'ref_not_default_branch') return '';
  return `::warning title=architecture_snapshot_not_stored::${result.branch} is not the default branch registered in Baynex (${result.defaultBranch}), so the snapshot was not stored\n`;
}

export async function syncSnapshot(snapshot, opts, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const auth = await resolveAuthContext({
    mode: opts.auth,
    apiOrigin: opts.apiOrigin,
    mcpUrl: opts.mcpUrl,
    env,
    fetchImpl,
  });
  if (auth.mode === 'oidc') {
    const token = await auth.getTokenForEndpoint('architecture-snapshot');
    const url = `${auth.apiOrigin}/api/ci/v1/architecture-snapshot`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        commitSha: snapshot.commitSha,
        branchName: snapshot.branchName,
        snapshot,
      }),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* ignore */ }
    if (!res.ok) throw new Error(`architecture_sync_failed:${res.status}:${text.slice(0, 300)}`);
    return parsed || { ok: true };
  }
  if (!opts.projectId) throw new Error('project_id_required_for_mcp_sync');
  const headers = {
    'content-type': 'application/json',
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
      params: {
        name: 'sync_project_architecture',
        arguments: {
          projectId: opts.projectId,
          repository: snapshot.repository,
          commitSha: snapshot.commitSha,
          branchName: snapshot.branchName,
          snapshot,
        },
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`architecture_mcp_sync_failed:${res.status}:${text.slice(0, 300)}`);
  const rpc = JSON.parse(text);
  if (rpc.error || rpc.result?.isError) {
    throw new Error(`architecture_mcp_error:${JSON.stringify(rpc.error || rpc.result?.content || rpc).slice(0, 400)}`);
  }
  return rpc.result?.structuredContent || { ok: true };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const snapshot = scanRepositoryArchitecture(opts.root, { manifestPath: opts.manifestPath });
  if (opts.out) {
    mkdirSync(dirname(resolve(opts.out)), { recursive: true });
    writeFileSync(resolve(opts.out), JSON.stringify(snapshot, null, opts.pretty ? 2 : 0) + '\n', 'utf8');
  }
  if (opts.mode === 'sync') {
    if (opts.dryRun) {
      process.stdout.write(JSON.stringify({ dryRun: true, archIrDigest: snapshot.archIrDigest, itemCount: snapshot.itemCount, keyStack: snapshot.keyStack }, null, 2) + '\n');
      return;
    }
    const result = await syncSnapshot(snapshot, opts);
    process.stderr.write(notStoredWarning(result));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (!opts.out) {
    process.stdout.write(JSON.stringify(snapshot, null, opts.pretty ? 2 : 0) + '\n');
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
