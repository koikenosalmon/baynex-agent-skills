#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const JS_EXTENSIONS = new Set(['.mjs', '.js', '.cjs']);
const RESOLVE_EXTENSIONS = ['.mjs', '.js', '.cjs'];
const IGNORED_DIRS = new Set(['.git', 'node_modules']);
const VALIDATE_DISTRIBUTION_SCRIPT = 'scripts/validate-distribution.mjs';

const REUSABLE_WORKFLOWS = new Set([
  '.github/workflows/app-distribution.yml',
  '.github/workflows/app-distribution-check.yml',
  '.github/workflows/decisions-pr-review.yml',
]);

const FULL_FALLBACK_EXACT_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  '.gitignore',
  '.nvmrc',
  '.node-version',
  '.github/actionlint.yaml',
  '.github/workflows/ci.yml',
]);

const REASON_DESCRIPTIONS = {
  forced_full: 'Full run explicitly requested via --full.',
  workflow_dispatch_full: 'Manual workflow_dispatch requested full validation (full=true).',
  push_event: 'Push event runs full validation.',
  missing_base_ref: 'No base ref was provided for diff computation; falling back to full validation.',
  unresolvable_base_ref: 'Could not resolve git base ref; falling back to full validation.',
  git_diff_failed: 'git diff failed; falling back to full validation.',
  empty_diff: 'No changed files detected in diff; falling back to full validation.',
  deleted_files: 'Deleted or renamed files detected; falling back to full validation.',
  shared_config_or_ci_change: 'Shared config, CI workflow, or diff selector changed; falling back to full validation.',
  unmapped_changed_files: 'One or more changed files could not be mapped to affected tests; falling back to full validation.',
  no_tests_selected: 'No tests were selected; falling back to full validation for safety.',
  selective_affected_targets: 'Running only affected checks and tests based on git diff and static reverse dependency lookup.',
};

export function normalizeRelPath(inputPath) {
  if (!inputPath) return '';
  let normalized = String(inputPath).replace(/\\/g, '/').trim();
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.endsWith('/') && normalized.length > 1) {
    normalized = normalized.slice(0, -1);
  }
  normalized = posix.normalize(normalized);
  if (normalized === '.') return '';
  return normalized;
}

export function isNodeTestFile(relPath) {
  const normalized = normalizeRelPath(relPath);
  if (!normalized || !/\.(?:m|c)?js$/.test(normalized)) return false;
  const segments = normalized.split('/');
  const base = segments[segments.length - 1];
  if (segments.includes('test')) return true;
  if (/^(?:test|test-.+|.+[-_.]test)\.(?:m|c)?js$/.test(base)) return true;
  return false;
}

export function isFullFallbackPath(relPath) {
  const normalized = normalizeRelPath(relPath);
  if (!normalized) return false;
  if (FULL_FALLBACK_EXACT_FILES.has(normalized)) return true;
  if (normalized.startsWith('scripts/ci/') && !isNodeTestFile(normalized)) {
    return true;
  }
  if (normalized.startsWith('.github/workflows/') && !REUSABLE_WORKFLOWS.has(normalized)) {
    return true;
  }
  return false;
}

export function parseGitDiffNameStatusZ(raw) {
  if (!raw) return [];
  const tokens = raw.split('\0');
  if (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  const changes = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0];
    if (code === 'R' || code === 'C') {
      const oldPath = normalizeRelPath(tokens[i++] || '');
      const newPath = normalizeRelPath(tokens[i++] || '');
      if (oldPath) changes.push({ status: code === 'R' ? 'D' : status, path: oldPath, originalStatus: status });
      if (newPath) changes.push({ status: 'A', path: newPath, originalStatus: status });
    } else {
      const filePath = normalizeRelPath(tokens[i++] || '');
      if (filePath) changes.push({ status: code, path: filePath, originalStatus: status });
    }
  }
  return changes;
}

export function stripJsComments(source) {
  let out = '';
  let state = 'code';
  let inRegexClass = false;
  let lastSignificant = '';
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line_comment';
        i++;
      } else if (ch === '/' && next === '*') {
        state = 'block_comment';
        i++;
      } else if (ch === '/' && (!lastSignificant || '(=,:[!&|?{};\n'.includes(lastSignificant))) {
        state = 'regex';
        inRegexClass = false;
        out += ch;
      } else if (ch === "'") {
        state = 'single_quote';
        out += ch;
      } else if (ch === '"') {
        state = 'double_quote';
        out += ch;
      } else if (ch === '`') {
        state = 'template';
        out += ch;
      } else {
        out += ch;
        if (ch === '\n' || !/\s/.test(ch)) {
          lastSignificant = ch;
        }
      }
    } else if (state === 'regex') {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '[' && !inRegexClass) {
        inRegexClass = true;
      } else if (ch === ']' && inRegexClass) {
        inRegexClass = false;
      } else if (ch === '/' && !inRegexClass) {
        state = 'code';
        lastSignificant = '/';
      } else if (ch === '\n') {
        state = 'code';
        inRegexClass = false;
        lastSignificant = '\n';
      }
    } else if (state === 'line_comment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
        lastSignificant = '\n';
      }
    } else if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += ' ';
        i++;
      } else if (ch === '\n') {
        out += '\n';
      }
    } else if (state === 'single_quote') {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === "'" || ch === '\n') {
        state = 'code';
        lastSignificant = ch;
      }
    } else if (state === 'double_quote') {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '"' || ch === '\n') {
        state = 'code';
        lastSignificant = ch;
      }
    } else if (state === 'template') {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === '`') {
        state = 'code';
        lastSignificant = '`';
      }
    }
  }
  return out;
}

export async function discoverRepoFiles(repoRoot) {
  const files = [];
  const dirs = new Set();

  async function walk(relDir) {
    const absDir = relDir ? resolve(repoRoot, relDir) : repoRoot;
    const entries = await readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        dirs.add(nextRel);
        await walk(nextRel);
      } else if (entry.isFile()) {
        const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
        files.push(nextRel);
      }
    }
  }

  await walk('');
  files.sort();
  return {
    files,
    fileSet: new Set(files),
    dirSet: dirs,
    testFiles: files.filter((f) => isNodeTestFile(f)),
  };
}

export async function discoverCheckScripts(repoRoot, fileSet) {
  const pkgPath = resolve(repoRoot, 'package.json');
  const scripts = new Set();
  try {
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    const checkCmd = pkg?.scripts?.check;
    if (typeof checkCmd === 'string') {
      for (const match of checkCmd.matchAll(/node\s+--check\s+([^\s&|;]+)/g)) {
        const target = normalizeRelPath(match[1].replace(/^['"]|['"]$/g, ''));
        if (target && (!fileSet || fileSet.has(target))) {
          scripts.add(target);
        }
      }
    }
  } catch {
    // Ignore missing or unreadable package.json.
  }
  return [...scripts].sort();
}

function resolveRelativeTarget(fromFile, specifier, fileSet, dirSet, { allowDir = false } = {}) {
  const fromDir = posix.dirname(fromFile);
  const rawJoined = fromDir === '.' ? specifier : posix.join(fromDir, specifier);
  const candidate = normalizeRelPath(rawJoined);
  if (!candidate || candidate.startsWith('..')) return null;

  if (fileSet.has(candidate)) {
    return { kind: 'file', path: candidate };
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    if (fileSet.has(`${candidate}${ext}`)) {
      return { kind: 'file', path: `${candidate}${ext}` };
    }
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const idx = `${candidate}/index${ext}`;
    if (fileSet.has(idx)) {
      return { kind: 'file', path: idx };
    }
  }
  if (allowDir && dirSet.has(candidate)) {
    return { kind: 'dir', path: candidate };
  }
  return null;
}

export function extractFileReferences(filePath, source, fileSet, dirSet) {
  const fileRefs = new Set();
  const dirRefs = new Set();
  const cleaned = stripJsComments(source);
  const fromDir = posix.dirname(filePath);

  const recordTarget = (target) => {
    if (!target || target.path === filePath) return;
    if (target.kind === 'file') fileRefs.add(target.path);
    else if (target.kind === 'dir') dirRefs.add(target.path);
  };

  // 1. Static import / export from (single-line and multi-line) and dynamic import() / require()
  const importPatterns = [
    /(?:^|[^\w$])(?:import|export)\s+[^'"`;]*?\bfrom\s*(['"])(\.\.?\/[^'"\n]+)\1/gm,
    /(?:^|[^\w$])import\s*(['"])(\.\.?\/[^'"\n]+)\1/gm,
    /(?:^|[^\w$])(?:import|require)\s*\(\s*(['"])(\.\.?\/[^'"\n]+)\1\s*\)/gm,
  ];
  for (const regex of importPatterns) {
    for (const match of cleaned.matchAll(regex)) {
      recordTarget(resolveRelativeTarget(filePath, match[2], fileSet, dirSet, { allowDir: false }));
    }
  }

  // 2. new URL('<rel>', import.meta.url)
  for (const match of cleaned.matchAll(/new\s+URL\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)/g)) {
    const spec = match[2].trim();
    if (!spec || spec === '.' || spec === './') continue;
    recordTarget(resolveRelativeTarget(filePath, spec, fileSet, dirSet, { allowDir: true }));
  }

  // 3. new URL(`<prefix>${...}`, import.meta.url)
  for (const match of cleaned.matchAll(/new\s+URL\s*\(\s*`([^`$\n]+)\$\{[^`\n]*`\s*,\s*import\.meta\.url\s*\)/g)) {
    const prefix = match[1];
    const slashIdx = prefix.lastIndexOf('/');
    if (slashIdx <= 0) continue;
    const dirSpec = prefix.slice(0, slashIdx);
    recordTarget(resolveRelativeTarget(filePath, dirSpec, fileSet, dirSet, { allowDir: true }));
  }

  // 4. Root-anchored join/resolve/new URL calls (e.g. join(REPO_ROOT, 'harness'), new URL('.mcp.json', root))
  const rootAnchoredPatterns = [
    /(?:join|resolve)\s*\(\s*(?:root|repoRoot|REPO_ROOT|baseDir|kitRoot|workflowRoot|skillsRoot)\s*,\s*(['"])([^'"\n]+)\1/g,
    /new\s+URL\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*(?:root|repoRoot|REPO_ROOT|baseDir|kitRoot|workflowRoot|skillsRoot)\s*\)/g,
  ];
  for (const regex of rootAnchoredPatterns) {
    for (const match of cleaned.matchAll(regex)) {
      const candidate = normalizeRelPath(match[2]);
      if (!candidate || candidate.startsWith('..')) continue;
      if (fileSet.has(candidate)) recordTarget({ kind: 'file', path: candidate });
      else if (dirSet.has(candidate)) recordTarget({ kind: 'dir', path: candidate });
    }
  }

  // 5. Path/filesystem/process call expressions referencing repo-relative files or sibling scripts
  //    e.g. resolve('app-distribution/scripts/baynex-release-notes.sh'), run(dir, 'app-store-connect.mjs', ...)
  const pathCallPatterns = [
    /(?:^|[^\w$.])(?:resolve|readFile|readFileSync|stat|cp|execFileSync|spawnSync)\s*\(\s*(['"])([^'"\n\\]{2,200})\1/gm,
    /(?:^|[^\w$.])(?:join|resolve|run)\s*\(\s*[^,\n()]+,\s*(['"])([^'"\n\\]{2,200})\1/gm,
  ];
  for (const regex of pathCallPatterns) {
    for (const match of cleaned.matchAll(regex)) {
      const literal = match[2].trim();
      if (!literal || /^(?:https?:|mailto:|file:|node:|data:|\/)/i.test(literal)) continue;
      if (literal.includes('*') || literal.includes(' ')) continue;

      if (literal.includes('/')) {
        if (literal.startsWith('./') || literal.startsWith('../')) {
          recordTarget(resolveRelativeTarget(filePath, literal, fileSet, dirSet, { allowDir: false }));
        } else {
          const normalized = normalizeRelPath(literal);
          if (normalized && !normalized.startsWith('..')) {
            if (fileSet.has(normalized)) {
              recordTarget({ kind: 'file', path: normalized });
            } else if (dirSet.has(normalized)) {
              recordTarget({ kind: 'dir', path: normalized });
            }
          }
        }
      } else if (/^[A-Za-z0-9._-]+\.(?:mjs|cjs|js|sh|rb|json|ya?ml)$/.test(literal)) {
        const sibling = normalizeRelPath(fromDir === '.' ? literal : posix.join(fromDir, literal));
        if (sibling && fileSet.has(sibling)) {
          recordTarget({ kind: 'file', path: sibling });
        }
      }
    }
  }

  return { fileRefs, dirRefs };
}

export async function buildDependencyGraph(repoRoot, discovery = null) {
  const repo = discovery || (await discoverRepoFiles(repoRoot));
  const reverseFileDeps = new Map();
  const reverseDirDeps = new Map();
  const forwardFileDeps = new Map();
  const forwardDirDeps = new Map();

  const addReverse = (map, target, depender) => {
    let set = map.get(target);
    if (!set) {
      set = new Set();
      map.set(target, set);
    }
    set.add(depender);
  };

  for (const filePath of repo.files) {
    const ext = posix.extname(filePath);
    if (!JS_EXTENSIONS.has(ext)) continue;
    const source = await readFile(resolve(repoRoot, filePath), 'utf8');
    const { fileRefs, dirRefs } = extractFileReferences(filePath, source, repo.fileSet, repo.dirSet);
    forwardFileDeps.set(filePath, fileRefs);
    forwardDirDeps.set(filePath, dirRefs);
    for (const target of fileRefs) {
      addReverse(reverseFileDeps, target, filePath);
    }
    for (const targetDir of dirRefs) {
      addReverse(reverseDirDeps, targetDir, filePath);
    }
  }

  return {
    ...repo,
    forwardFileDeps,
    forwardDirDeps,
    reverseFileDeps,
    reverseDirDeps,
  };
}

function ancestorDirs(relPath) {
  const dirs = [];
  let cur = posix.dirname(relPath);
  while (cur && cur !== '.' && cur !== '/') {
    dirs.push(cur);
    const parent = posix.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

function reverseTraverse(startFile, graph) {
  const visited = new Set([startFile]);
  const queue = [startFile];
  while (queue.length > 0) {
    const current = queue.shift();
    const directDependers = graph.reverseFileDeps.get(current);
    if (directDependers) {
      for (const dep of directDependers) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    for (const dir of ancestorDirs(current)) {
      const dirDependers = graph.reverseDirDeps.get(dir);
      if (dirDependers) {
        for (const dep of dirDependers) {
          if (!visited.has(dep)) {
            visited.add(dep);
            queue.push(dep);
          }
        }
      }
    }
  }
  return visited;
}

function runGit(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function resolveGitCommit(repoRoot, candidate) {
  if (!candidate) return null;
  try {
    return runGit(repoRoot, ['rev-parse', '--verify', `${candidate}^{commit}`]).trim();
  } catch {
    return null;
  }
}

function resolveBaseRef(repoRoot, base, baseRef) {
  const candidates = [];
  if (base) candidates.push(base);
  if (baseRef) {
    if (!baseRef.startsWith('origin/')) candidates.push(`origin/${baseRef}`);
    candidates.push(baseRef);
  }
  for (const candidate of candidates) {
    const sha = resolveGitCommit(repoRoot, candidate);
    if (sha) return { ref: candidate, sha };
  }
  return null;
}

export async function planAffectedCi({
  repoRoot = process.cwd(),
  event = '',
  base = '',
  baseRef = '',
  head = 'HEAD',
  full = false,
  changedEntries = null,
} = {}) {
  const resolvedRoot = resolve(repoRoot);
  const discovery = await discoverRepoFiles(resolvedRoot);
  const checkScriptList = await discoverCheckScripts(resolvedRoot, discovery.fileSet);
  const checkScriptSet = new Set(checkScriptList);
  const testFileSet = new Set(discovery.testFiles);

  const makeFullPlan = (reason, extra = {}) => ({
    mode: 'full',
    reason,
    reasonDescription: REASON_DESCRIPTIONS[reason] || reason,
    event: event || 'unknown',
    base: extra.base || '',
    head: extra.head || head,
    changedFiles: extra.changedFiles || [],
    deletedFiles: extra.deletedFiles || [],
    fallbackTriggerFiles: extra.fallbackTriggerFiles || [],
    unmappedFiles: extra.unmappedFiles || [],
    checkFiles: checkScriptList,
    runValidateDistribution: discovery.fileSet.has(VALIDATE_DISTRIBUTION_SCRIPT),
    testFiles: discovery.testFiles,
    totalTestCount: discovery.testFiles.length,
    impactByFile: extra.impactByFile || {},
  });

  if (full) {
    const reason = event === 'workflow_dispatch' ? 'workflow_dispatch_full' : 'forced_full';
    return makeFullPlan(reason);
  }

  if (event === 'push') {
    return makeFullPlan('push_event');
  }

  let changes = changedEntries;
  let resolvedBaseLabel = base || baseRef || '';
  if (!changes) {
    if (!base && !baseRef) {
      return makeFullPlan('missing_base_ref');
    }
    const resolvedBase = resolveBaseRef(resolvedRoot, base, baseRef);
    if (!resolvedBase) {
      return makeFullPlan('unresolvable_base_ref', { base: resolvedBaseLabel });
    }
    resolvedBaseLabel = resolvedBase.ref;
    try {
      const rawDiff = runGit(resolvedRoot, [
        'diff',
        '--name-status',
        '--no-renames',
        '-z',
        `${resolvedBase.sha}...${head}`,
      ]);
      changes = parseGitDiffNameStatusZ(rawDiff);
    } catch {
      return makeFullPlan('git_diff_failed', { base: resolvedBaseLabel });
    }
  } else {
    changes = changes.map((entry) => ({
      status: entry.status || 'M',
      path: normalizeRelPath(entry.path),
      originalStatus: entry.originalStatus || entry.status || 'M',
    })).filter((entry) => entry.path);
  }

  const changedFiles = [...new Set(changes.map((c) => c.path))].sort();
  if (changedFiles.length === 0) {
    return makeFullPlan('empty_diff', { base: resolvedBaseLabel });
  }

  const deletedFiles = [...new Set(changes.filter((c) => c.status === 'D').map((c) => c.path))].sort();
  if (deletedFiles.length > 0) {
    return makeFullPlan('deleted_files', {
      base: resolvedBaseLabel,
      changedFiles,
      deletedFiles,
      fallbackTriggerFiles: deletedFiles,
    });
  }

  const sharedTriggers = changedFiles.filter((filePath) => isFullFallbackPath(filePath));
  if (sharedTriggers.length > 0) {
    return makeFullPlan('shared_config_or_ci_change', {
      base: resolvedBaseLabel,
      changedFiles,
      fallbackTriggerFiles: sharedTriggers,
    });
  }

  const graph = await buildDependencyGraph(resolvedRoot, discovery);
  const selectedTests = new Set();
  const selectedChecks = new Set();
  const unmappedFiles = [];
  const impactByFile = {};
  let runValidateDistribution = false;

  for (const changedFile of changedFiles) {
    if (JS_EXTENSIONS.has(posix.extname(changedFile)) && discovery.fileSet.has(changedFile)) {
      selectedChecks.add(changedFile);
    }

    const impacted = reverseTraverse(changedFile, graph);
    const testsForFile = [...impacted].filter((f) => testFileSet.has(f)).sort();
    const checksForFile = [...impacted].filter((f) => checkScriptSet.has(f)).sort();
    const needsValidateDist = impacted.has(VALIDATE_DISTRIBUTION_SCRIPT);

    impactByFile[changedFile] = {
      tests: testsForFile,
      checks: checksForFile,
      validateDistribution: needsValidateDist,
    };

    if (testsForFile.length === 0) {
      unmappedFiles.push(changedFile);
    } else {
      for (const t of testsForFile) selectedTests.add(t);
    }
    for (const c of checksForFile) selectedChecks.add(c);
    if (needsValidateDist) runValidateDistribution = true;
  }

  if (unmappedFiles.length > 0) {
    return makeFullPlan('unmapped_changed_files', {
      base: resolvedBaseLabel,
      changedFiles,
      unmappedFiles: unmappedFiles.sort(),
      fallbackTriggerFiles: unmappedFiles.sort(),
      impactByFile,
    });
  }

  if (selectedTests.size === 0) {
    return makeFullPlan('no_tests_selected', {
      base: resolvedBaseLabel,
      changedFiles,
      impactByFile,
    });
  }

  return {
    mode: 'selective',
    reason: 'selective_affected_targets',
    reasonDescription: REASON_DESCRIPTIONS.selective_affected_targets,
    event: event || 'pull_request',
    base: resolvedBaseLabel,
    head,
    changedFiles,
    deletedFiles: [],
    fallbackTriggerFiles: [],
    unmappedFiles: [],
    checkFiles: [...selectedChecks].sort(),
    runValidateDistribution,
    testFiles: [...selectedTests].sort(),
    totalTestCount: discovery.testFiles.length,
    impactByFile,
  };
}

function formatBulletList(items, maxItems = 40) {
  if (!items || items.length === 0) return '- (none)';
  const shown = items.slice(0, maxItems).map((item) => `- \`${item}\``);
  if (items.length > maxItems) {
    shown.push(`- ... and ${items.length - maxItems} more`);
  }
  return shown.join('\n');
}

export function formatStepSummary(plan) {
  const lines = [
    '## CI Diff Selection Plan',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| Mode | \`${plan.mode}\` |`,
    `| Reason | \`${plan.reason}\` — ${plan.reasonDescription} |`,
    `| Event | \`${plan.event}\` |`,
    `| Diff range | ${plan.base ? `\`${plan.base}...${plan.head}\`` : '_n/a_'} |`,
    `| Changed files | ${plan.changedFiles.length} |`,
    `| Syntax check files | ${plan.mode === 'full' ? 'all (`npm run check`)' : plan.checkFiles.length} |`,
    `| Distribution validation | ${plan.runValidateDistribution ? 'yes' : 'no'} |`,
    `| Tests | ${plan.mode === 'full' ? `all (${plan.totalTestCount} files via \`npm test\`)` : `${plan.testFiles.length} / ${plan.totalTestCount} selected`} |`,
    '',
  ];

  if (plan.fallbackTriggerFiles.length > 0) {
    lines.push('### Fallback Trigger Files', '', formatBulletList(plan.fallbackTriggerFiles), '');
  }

  if (plan.changedFiles.length > 0) {
    lines.push('### Changed Files', '', formatBulletList(plan.changedFiles), '');
  }

  if (plan.mode === 'selective') {
    lines.push('### Selected Checks', '');
    if (plan.checkFiles.length > 0) {
      lines.push(formatBulletList(plan.checkFiles));
    } else {
      lines.push('- (no `node --check` targets)');
    }
    lines.push(`- \`scripts/validate-distribution.mjs\`: **${plan.runValidateDistribution ? 'run' : 'skip'}**`, '');

    lines.push('### Selected Tests', '', formatBulletList(plan.testFiles), '');
  }

  return `${lines.join('\n')}\n`;
}

export function runSelectedChecks(plan, { repoRoot = process.cwd() } = {}) {
  const resolvedRoot = resolve(repoRoot);
  if (plan.mode === 'full') {
    console.log('[ci-diff] Running full checks via npm run check');
    const result = spawnSync('npm', ['run', 'check'], { cwd: resolvedRoot, stdio: 'inherit' });
    return result.status ?? 1;
  }

  for (const filePath of plan.checkFiles || []) {
    console.log(`[ci-diff] node --check ${filePath}`);
    const result = spawnSync(process.execPath, ['--check', filePath], {
      cwd: resolvedRoot,
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      return result.status ?? 1;
    }
  }

  if (plan.runValidateDistribution) {
    console.log(`[ci-diff] node ${VALIDATE_DISTRIBUTION_SCRIPT}`);
    const result = spawnSync(process.execPath, [VALIDATE_DISTRIBUTION_SCRIPT], {
      cwd: resolvedRoot,
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      return result.status ?? 1;
    }
  } else {
    console.log('[ci-diff] Skipping scripts/validate-distribution.mjs (not affected by diff)');
  }

  return 0;
}

export function runSelectedTests(plan, { repoRoot = process.cwd() } = {}) {
  const resolvedRoot = resolve(repoRoot);
  if (plan.mode === 'full' || !Array.isArray(plan.testFiles) || plan.testFiles.length === 0) {
    console.log('[ci-diff] Running full test suite via node --test');
    const result = spawnSync(process.execPath, ['--test'], { cwd: resolvedRoot, stdio: 'inherit' });
    return result.status ?? 1;
  }

  console.log(`[ci-diff] Running ${plan.testFiles.length} / ${plan.totalTestCount} affected test file(s):`);
  for (const testFile of plan.testFiles) {
    console.log(`  - ${testFile}`);
  }
  const result = spawnSync(process.execPath, ['--test', ...plan.testFiles], {
    cwd: resolvedRoot,
    stdio: 'inherit',
  });
  return result.status ?? 1;
}

function parseBooleanArg(value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value || '').trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

function parseCliArgs(argv) {
  let command = 'plan';
  let startIndex = 0;
  if (argv[0] && !argv[0].startsWith('-')) {
    command = argv[0];
    startIndex = 1;
  }

  const valueOptions = new Set([
    '--event',
    '--base',
    '--base-ref',
    '--head',
    '--repo-root',
    '--plan-file',
    '--github-output',
    '--summary-file',
  ]);
  const options = {
    event: process.env.GITHUB_EVENT_NAME || '',
    base: '',
    baseRef: '',
    head: 'HEAD',
    full: false,
    repoRoot: process.cwd(),
    planFile: '',
    githubOutput: '',
    summaryFile: '',
    json: false,
  };

  for (let i = startIndex; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--full') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options.full = parseBooleanArg(next);
        i++;
      } else {
        options.full = true;
      }
      continue;
    }
    if (arg.startsWith('--full=')) {
      options.full = parseBooleanArg(arg.slice('--full='.length));
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
    if (valueOptions.has(flag)) {
      const value = eqIdx >= 0 ? arg.slice(eqIdx + 1) : (argv[++i] ?? '');
      switch (flag) {
        case '--event': options.event = value; break;
        case '--base': options.base = value; break;
        case '--base-ref': options.baseRef = value; break;
        case '--head': options.head = value || 'HEAD'; break;
        case '--repo-root': options.repoRoot = value || process.cwd(); break;
        case '--plan-file': options.planFile = value; break;
        case '--github-output': options.githubOutput = value; break;
        case '--summary-file': options.summaryFile = value; break;
        default: break;
      }
      continue;
    }
    throw new Error(`Unknown CLI argument: ${arg}`);
  }

  return { command, options };
}

function writeGithubOutput(outputPath, plan) {
  if (!outputPath) return;
  const lines = [
    `mode=${plan.mode}`,
    `reason=${plan.reason}`,
    `run_full=${plan.mode === 'full' ? 'true' : 'false'}`,
    `run_validate_distribution=${plan.runValidateDistribution ? 'true' : 'false'}`,
    `changed_file_count=${plan.changedFiles.length}`,
    `selected_test_count=${plan.testFiles.length}`,
    `total_test_count=${plan.totalTestCount}`,
  ];
  appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

export async function main(argv = process.argv.slice(2)) {
  const { command, options } = parseCliArgs(argv);

  if (command === 'plan') {
    const plan = await planAffectedCi({
      repoRoot: options.repoRoot,
      event: options.event,
      base: options.base,
      baseRef: options.baseRef,
      head: options.head,
      full: options.full,
    });

    if (options.planFile) {
      await mkdir(dirname(resolve(options.planFile)), { recursive: true });
      await writeFile(resolve(options.planFile), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
    }
    if (options.githubOutput) {
      writeGithubOutput(options.githubOutput, plan);
    }
    const summary = formatStepSummary(plan);
    if (options.summaryFile) {
      appendFileSync(options.summaryFile, summary, 'utf8');
    }

    if (options.json) {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    } else {
      process.stdout.write(summary);
    }
    return 0;
  }

  if (command === 'run-checks' || command === 'run-tests') {
    if (!options.planFile || !existsSync(resolve(options.planFile))) {
      throw new Error(`${command} requires an existing --plan-file`);
    }
    const plan = JSON.parse(await readFile(resolve(options.planFile), 'utf8'));
    if (command === 'run-checks') {
      return runSelectedChecks(plan, { repoRoot: options.repoRoot });
    }
    return runSelectedTests(plan, { repoRoot: options.repoRoot });
  }

  throw new Error(`Unknown command: ${command}`);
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
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`[ci-diff] ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}
