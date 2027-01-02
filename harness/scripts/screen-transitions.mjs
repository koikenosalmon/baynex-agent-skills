#!/usr/bin/env node
/**
 * Static Dart screen-transition extractor (zero external dependencies, zero AI).
 *
 * Maps `go_router` route declarations -> target screen widget class names,
 * resolves source files to `screenId` via `.baynex/storybook-screens.json`,
 * and parses navigation calls (`context.go/push/replace`, `Navigator.push`,
 * `showModalBottomSheet`, `showDialog`) to produce `{from, to, kind, sourceFile}`
 * edges without dropping cycles.
 *
 * Optional manifest overrides in `.baynex/spec-manifest.json`:
 *   "screenTransitions": {
 *     "add": [{ "from": "a", "to": "b", "kind": "push", "sourceFile": "..." }],
 *     "ignore": [{ "from": "a", "to": "b" }]
 *   }
 *
 * Validation fails closed ONLY when an `add` override references an unknown screenId.
 * Unresolved navigation calls are reported in `unresolvedCount` / summary only.
 */
import { appendFile, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const VALID_KINDS = new Set(['push', 'replace', 'sheet']);
const ROUTE_CALL_RE = /\bGoRoute\s*\(/g;
const CONST_STRING_RE = /(?:static\s+)?const\s+(?:String\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['"]([^'"]+)['"]/g;
const FUNC_PATH_RE = /String\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*(?:=>|\{\s*return)\s*['"]([^'"]+)['"]/g;
const WIDGET_CLASS_RE = /class\s+([A-Za-z_][A-Za-z0-9_]*)\s+extends\s+(?:StatelessWidget|StatefulWidget|ConsumerWidget|ConsumerStatefulWidget|HookWidget|HookConsumerWidget)\b/g;

// Navigation calls we can inspect statically.
const GO_NAV_START_RE = /\b(?:context|GoRouter\.of\([^)]*\)|router)\s*\.\s*(go|push|replace|pushReplacement)\s*\(/g;
const NAVIGATOR_PUSH_RE = /\bNavigator\s*\.\s*(?:of\([^)]*\)\s*\.\s*)?(push|pushReplacement)\s*\([\s\S]{0,220}?\b(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/g;
const SHEET_CALL_RE = /\b(showModalBottomSheet|showDialog)\s*(?:<[^>]*>)?\s*\([\s\S]{0,260}?\b(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/g;

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeRoutePath(raw) {
  let path = String(raw || '').trim();
  if (!path) return null;
  const q = path.indexOf('?');
  if (q !== -1) path = path.slice(0, q);
  const h = path.indexOf('#');
  if (h !== -1) path = path.slice(0, h);
  // Replace Dart interpolation ($var or ${expr}) with a placeholder segment.
  path = path.replace(/\$\{[^}]+\}/g, ':param').replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, ':param');
  if (!path.startsWith('/')) path = `/${path}`;
  path = path.replace(/\/+/g, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

function joinRoutePath(parent, child) {
  const c = String(child || '').trim();
  if (!c) return normalizeRoutePath(parent);
  if (c.startsWith('/')) return normalizeRoutePath(c);
  const p = normalizeRoutePath(parent) || '';
  return normalizeRoutePath(`${p === '/' ? '' : p}/${c}`);
}

function routePathToRegex(pattern) {
  const norm = normalizeRoutePath(pattern);
  if (!norm) return null;
  if (norm === '/') return /^\/$/;
  const parts = norm.split('/').filter(Boolean).map((seg) => {
    if (seg.startsWith(':')) return '[^/]+';
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^/${parts.join('/')}$`);
}

function findMatchingParen(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) return src.length - 1;
      i = nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return src.length - 1;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingBracket(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

function extractStringConstants(files) {
  const consts = new Map();
  const funcs = new Map();
  for (const { content } of files) {
    const clean = stripComments(content);
    for (const m of clean.matchAll(CONST_STRING_RE)) {
      if (!consts.has(m[1])) consts.set(m[1], m[2]);
    }
    for (const m of clean.matchAll(FUNC_PATH_RE)) {
      if (!funcs.has(m[1])) funcs.set(m[1], m[2]);
    }
  }
  return { consts, funcs };
}

function resolvePathExpression(expr, { consts, funcs }, { keepRelative = false } = {}) {
  const trimmed = String(expr || '').trim().replace(/[,;]+$/, '');
  if (!trimmed) return null;
  const cleanOut = (val) => (keepRelative && !val.startsWith('/'))
    ? val.trim().replace(/\/+$/, '')
    : normalizeRoutePath(val);
  const lit = /^['"]([^'"]+)['"]$/.exec(trimmed);
  if (lit) return cleanOut(lit[1]);
  const callMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
  if (callMatch && funcs.has(callMatch[1])) {
    return cleanOut(funcs.get(callMatch[1]));
  }
  const bareIdent = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (bareIdent && consts.has(bareIdent[1])) {
    return cleanOut(consts.get(bareIdent[1]));
  }
  const uriBuild = /Uri\s*\(\s*path\s*:\s*['"]([^'"]+)['"]/.exec(trimmed);
  if (uriBuild) return cleanOut(uriBuild[1]);
  // Handle simple string interpolation starting with a literal slash.
  const prefixLit = /^['"](\/[^'"]*)['"]/.exec(trimmed);
  if (prefixLit) return cleanOut(prefixLit[1]);
  return null;
}

function extractRoutesFromBlock(src, parentPath, symbols, outRoutes, sourceFile) {
  const routeCallRe = /\bGoRoute\s*\(/g;
  let match;
  let cursor = 0;
  while ((match = routeCallRe.exec(src)) !== null) {
    if (match.index < cursor) continue;
    const openIdx = src.indexOf('(', match.index);
    if (openIdx === -1) break;
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) break;
    const body = src.slice(openIdx + 1, closeIdx);
    cursor = closeIdx + 1;

    // Only parse top-level `path:` of this GoRoute (ignore nested GoRoute bodies).
    const routesIdx = findTopLevelProperty(body, 'routes');
    let ownBody = body;
    let nestedSlice = '';
    if (routesIdx !== -1) {
      const bracketOpen = body.indexOf('[', routesIdx);
      if (bracketOpen !== -1) {
        const bracketClose = findMatchingBracket(body, bracketOpen);
        if (bracketClose !== -1) {
          nestedSlice = body.slice(bracketOpen + 1, bracketClose);
          ownBody = body.slice(0, routesIdx) + ' '.repeat(bracketClose - routesIdx + 1) + body.slice(bracketClose + 1);
        }
      }
    }

    const pathMatch = /\bpath\s*:\s*([^,\n)]+)/.exec(ownBody);
    const rawPath = pathMatch ? resolvePathExpression(pathMatch[1], symbols, { keepRelative: true }) : null;
    const fullPath = rawPath ? joinRoutePath(parentPath, rawPath) : null;

    if (fullPath) {
      // Capture target widget class from `builder:` or `pageBuilder:`.
      const targetClass = findBuilderWidgetClass(ownBody);
      if (targetClass) {
        outRoutes.push({ path: fullPath, widgetClass: targetClass, sourceFile });
      }
    }

    if (nestedSlice) {
      extractRoutesFromBlock(nestedSlice, fullPath || parentPath, symbols, outRoutes, sourceFile);
    }
  }
}

function findTopLevelProperty(body, propName) {
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote = null;
  const re = new RegExp(`${propName}\\s*:`, 'y');
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket -= 1;
    else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      if (i === 0 || !/[A-Za-z0-9_]/.test(body[i - 1])) {
        re.lastIndex = i;
        if (re.test(body)) return i;
      }
    }
  }
  return -1;
}

const IGNORED_WRAPPER_CLASSES = new Set([
  'MaterialPage', 'NoTransitionPage', 'CustomTransitionPage', 'FadeTransition',
  'SlideTransition', 'Scaffold', 'SafeArea', 'Center', 'SizedBox', 'Container',
  'Builder', 'ValueKey', 'Key', 'Text', 'Widget', 'State', 'BuildContext',
  'EdgeInsets', 'Padding', 'Column', 'Row', 'Expanded', 'ColoredBox',
  'MaterialPageRoute', 'PageRouteBuilder', 'Theme', 'Directionality',
]);

function findBuilderWidgetClass(body) {
  const bIdx = findTopLevelProperty(body, 'builder');
  const pIdx = findTopLevelProperty(body, 'pageBuilder');
  const start = bIdx !== -1 ? bIdx : pIdx;
  if (start === -1) return null;
  const snippet = body.slice(start, start + 360);
  const classRe = /\b(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/g;
  for (const m of snippet.matchAll(classRe)) {
    const name = m[1];
    if (!IGNORED_WRAPPER_CLASSES.has(name)) return name;
  }
  return null;
}

/**
 * Pure core analyzer usable directly in unit tests without filesystem access.
 *
 * @param {Object} params
 * @param {Array<{path: string, content: string}>} params.dartFiles
 * @param {Array<{screenId: string, stateId?: string, sources?: string[]}>} params.screens
 * @param {{add?: Array<{from: string, to: string, kind?: string, sourceFile?: string}>, ignore?: Array<{from: string, to: string}>}} [params.overrides]
 */
export function extractScreenTransitions({ dartFiles = [], screens = [], overrides = null } = {}) {
  // Collapse multi-state screens to their base/normal screenId while remembering all known IDs.
  const allScreenIds = new Set();
  const baseScreenById = new Map();
  const sourcesByBaseScreen = new Map();
  const screensBySourceFile = new Map();

  for (const s of screens) {
    if (!s || typeof s.screenId !== 'string' || !s.screenId.trim()) continue;
    const screenId = s.screenId.trim();
    allScreenIds.add(screenId);
    const baseId = screenId.replace(/--[A-Za-z0-9._-]+$/, '');
    baseScreenById.set(screenId, allScreenIds.has(baseId) ? baseId : screenId);
  }
  for (const s of screens) {
    if (!s || typeof s.screenId !== 'string' || !s.screenId.trim()) continue;
    const screenId = s.screenId.trim();
    const baseId = screenId.replace(/--[A-Za-z0-9._-]+$/, '');
    const canonical = allScreenIds.has(baseId) ? baseId : screenId;
    baseScreenById.set(screenId, canonical);
    for (const src of Array.isArray(s.sources) ? s.sources : []) {
      const rel = normalizeRelPath(src);
      if (!rel) continue;
      if (!sourcesByBaseScreen.has(canonical)) sourcesByBaseScreen.set(canonical, new Set());
      sourcesByBaseScreen.get(canonical).add(rel);
      if (!screensBySourceFile.has(rel)) screensBySourceFile.set(rel, new Set());
      screensBySourceFile.get(rel).add(canonical);
    }
  }

  const normalizedFiles = dartFiles.map((f) => ({
    path: normalizeRelPath(f.path),
    content: String(f.content || ''),
  }));

  // 1. Collect string constants, path-returning helpers, and widget class -> source file.
  const symbols = extractStringConstants(normalizedFiles);
  const classToFile = new Map();
  for (const f of normalizedFiles) {
    const clean = stripComments(f.content);
    for (const m of clean.matchAll(WIDGET_CLASS_RE)) {
      if (!classToFile.has(m[1])) classToFile.set(m[1], f.path);
    }
  }

  // 2. Collect GoRoute definitions.
  const routes = [];
  for (const f of normalizedFiles) {
    if (!f.content.includes('GoRoute')) continue;
    const clean = stripComments(f.content);
    extractRoutesFromBlock(clean, '', symbols, routes, f.path);
  }

  const compiledRoutes = routes.map((r) => ({
    ...r,
    regex: routePathToRegex(r.path),
    targetFile: classToFile.get(r.widgetClass) || null,
  }));

  function resolveRouteTargetScreens(routePath) {
    const norm = normalizeRoutePath(routePath);
    if (!norm) return [];
    const matched = compiledRoutes.filter((r) => r.path === norm)
      .concat(compiledRoutes.filter((r) => r.path !== norm && r.regex && r.regex.test(norm)));
    if (!matched.length) return [];
    const best = matched[0];
    return resolveClassTargetScreens(best.widgetClass);
  }

  function resolveClassTargetScreens(widgetClass) {
    const file = classToFile.get(widgetClass);
    if (!file) return [];
    const direct = screensBySourceFile.get(file);
    if (!direct || direct.size === 0) return [];
    return [...direct];
  }

  // 3. Parse navigation calls per file.
  // Skip files shared across many (>= 3) screens to avoid noisy fan-out unless explicitly added.
  const edgeMap = new Map();
  const unresolved = [];
  let resolvedCalls = 0;

  function addEdge(from, to, kind, sourceFile) {
    if (!from || !to || from === to) return;
    const safeKind = VALID_KINDS.has(kind) ? kind : 'push';
    const key = `${from}\0${to}`;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, { from, to, kind: safeKind, sourceFile: sourceFile || '' });
    }
  }

  for (const f of normalizedFiles) {
    const ownerSet = screensBySourceFile.get(f.path);
    if (!ownerSet || ownerSet.size === 0) continue;
    if (ownerSet.size >= 3) continue; // shared component guard
    const owners = [...ownerSet];
    const clean = stripComments(f.content);

    GO_NAV_START_RE.lastIndex = 0;
    let goMatch;
    while ((goMatch = GO_NAV_START_RE.exec(clean)) !== null) {
      const verb = goMatch[1];
      const openIdx = clean.indexOf('(', goMatch.index + goMatch[0].length - 1);
      const closeIdx = openIdx !== -1 ? findMatchingParen(clean, openIdx) : -1;
      const argSlice = closeIdx !== -1 ? clean.slice(openIdx + 1, closeIdx) : '';
      // Take the first top-level argument (before any comma outside nested parens).
      let depth = 0;
      let commaIdx = -1;
      for (let i = 0; i < argSlice.length; i += 1) {
        const ch = argSlice[i];
        if (ch === '(' || ch === '[' || ch === '{') depth += 1;
        else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) { commaIdx = i; break; }
      }
      const expr = (commaIdx === -1 ? argSlice : argSlice.slice(0, commaIdx)).trim();
      const targetPath = resolvePathExpression(expr, symbols);
      const targets = targetPath ? resolveRouteTargetScreens(targetPath) : [];
      if (!targets.length) {
        unresolved.push({ sourceFile: f.path, call: `${verb}(${expr.slice(0, 60)})` });
        continue;
      }
      resolvedCalls += 1;
      const kind = verb === 'replace' || verb === 'pushReplacement' || verb === 'go' ? 'replace' : 'push';
      for (const from of owners) {
        for (const to of targets) addEdge(from, to, verb === 'push' ? 'push' : kind, f.path);
      }
    }

    for (const m of clean.matchAll(NAVIGATOR_PUSH_RE)) {
      const verb = m[1];
      const cls = m[2];
      if (IGNORED_WRAPPER_CLASSES.has(cls)) continue;
      const targets = resolveClassTargetScreens(cls);
      if (!targets.length) {
        unresolved.push({ sourceFile: f.path, call: `${verb}(${cls})` });
        continue;
      }
      resolvedCalls += 1;
      const kind = verb === 'pushReplacement' ? 'replace' : 'push';
      for (const from of owners) {
        for (const to of targets) addEdge(from, to, kind, f.path);
      }
    }

    for (const m of clean.matchAll(SHEET_CALL_RE)) {
      const fn = m[1];
      const cls = m[2];
      if (IGNORED_WRAPPER_CLASSES.has(cls)) continue;
      const targets = resolveClassTargetScreens(cls);
      if (!targets.length) {
        unresolved.push({ sourceFile: f.path, call: `${fn}(${cls})` });
        continue;
      }
      resolvedCalls += 1;
      for (const from of owners) {
        for (const to of targets) addEdge(from, to, 'sheet', f.path);
      }
    }
  }

  // 4. Apply manifest overrides (`add` / `ignore`). Fail closed on unknown screenId in `add`.
  const errors = [];
  const ignoreKeys = new Set();
  for (const item of Array.isArray(overrides?.ignore) ? overrides.ignore : []) {
    if (item?.from && item?.to) ignoreKeys.add(`${item.from}\0${item.to}`);
  }
  for (const key of ignoreKeys) edgeMap.delete(key);

  for (const item of Array.isArray(overrides?.add) ? overrides.add : []) {
    const from = String(item?.from || '').trim();
    const to = String(item?.to || '').trim();
    const kind = VALID_KINDS.has(item?.kind) ? item.kind : 'push';
    if (!allScreenIds.has(from) || !allScreenIds.has(to)) {
      errors.push(`unknown_screen_in_override:${from}->${to}`);
      continue;
    }
    const canonFrom = baseScreenById.get(from) || from;
    const canonTo = baseScreenById.get(to) || to;
    addEdge(canonFrom, canonTo, kind, normalizeRelPath(item?.sourceFile || 'manifest'));
  }

  const transitions = [...edgeMap.values()].sort((a, b) =>
    a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );

  // Detect cycles just for reporting stats (never discard cycles!).
  const adj = new Map();
  for (const e of transitions) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  const color = new Map();
  let cycleCount = 0;
  function dfs(u) {
    color.set(u, 1);
    for (const v of adj.get(u) || []) {
      const c = color.get(v) || 0;
      if (c === 1) cycleCount += 1;
      else if (c === 0) dfs(v);
    }
    color.set(u, 2);
  }
  for (const u of adj.keys()) {
    if ((color.get(u) || 0) === 0) dfs(u);
  }

  return {
    ok: errors.length === 0,
    errors,
    transitions,
    unresolvedCount: unresolved.length,
    unresolved: unresolved.slice(0, 50),
    stats: {
      screenCount: sourcesByBaseScreen.size,
      routeCount: routes.length,
      edgeCount: transitions.length,
      resolvedCalls,
      unresolvedCount: unresolved.length,
      cycleCount,
    },
  };
}

function listTrackedDartFiles(cwd, packageRoot) {
  const relRoot = normalizeRelPath(join(packageRoot || '', 'lib'));
  try {
    const out = execFileSync('git', ['ls-files', '--', `${relRoot}/*.dart`, `${relRoot}/**/*.dart`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return out.split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

export async function extractProjectScreenTransitions({
  cwd = process.cwd(),
  screensFile = '.baynex/storybook-screens.json',
  manifestPath = '.baynex/spec-manifest.json',
} = {}) {
  const absScreens = resolve(cwd, screensFile);
  if (!existsSync(absScreens)) {
    return { ok: true, skipped: true, reason: 'no_storybook_screens_file', transitions: [], unresolvedCount: 0, errors: [], stats: {} };
  }
  const screensDoc = JSON.parse(await readFile(absScreens, 'utf8'));
  const screens = Array.isArray(screensDoc.screens) ? screensDoc.screens : [];
  const packageRoot = screensDoc.gate?.packageRoot || '';
  const dartPaths = listTrackedDartFiles(cwd, packageRoot);
  const dartFiles = (await Promise.all(
    dartPaths.map(async (rel) => {
      try {
        return { path: rel, content: await readFile(join(cwd, rel), 'utf8') };
      } catch {
        return null;
      }
    }),
  )).filter(Boolean);
  let overrides = null;
  const absManifest = resolve(cwd, manifestPath);
  if (existsSync(absManifest)) {
    try {
      const manifestDoc = JSON.parse(await readFile(absManifest, 'utf8'));
      if (manifestDoc?.screenTransitions && typeof manifestDoc.screenTransitions === 'object') {
        overrides = manifestDoc.screenTransitions;
      }
    } catch {
      // Ignore malformed manifest here (manifest validator handles it).
    }
  }
  return extractScreenTransitions({ dartFiles, screens, overrides });
}

async function main() {
  const args = process.argv.slice(2);
  let cwd = process.cwd();
  let screensFile = '.baynex/storybook-screens.json';
  let manifestPath = '.baynex/spec-manifest.json';
  let summaryPath = '';
  let jsonOut = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--cwd' && args[i + 1]) cwd = args[++i];
    else if (a === '--screens-file' && args[i + 1]) screensFile = args[++i];
    else if (a === '--manifest' && args[i + 1]) manifestPath = args[++i];
    else if (a === '--summary' && args[i + 1]) summaryPath = args[++i];
    else if (a === '--json') jsonOut = true;
  }

  const res = await extractProjectScreenTransitions({ cwd, screensFile, manifestPath });
  if (summaryPath) {
    const lines = [
      '### 画面遷移の抽出結果',
      `- 画面数: ${res.stats?.screenCount ?? 0} / 経路数: ${res.stats?.routeCount ?? 0} / 遷移数: ${res.stats?.edgeCount ?? 0} / 循環: ${res.stats?.cycleCount ?? 0}`,
      `- 解決できなかった遷移呼び出し: ${res.unresolvedCount ?? 0}件（CIは継続）`,
    ];
    if (res.errors?.length) lines.push(`- 補完エラー: ${res.errors.join(', ')}`);
    await appendFile(summaryPath, `${lines.join('\n')}\n`, 'utf8');
  }
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `screen-transitions: edges=${res.transitions.length} routes=${res.stats?.routeCount ?? 0} unresolved=${res.unresolvedCount} cycles=${res.stats?.cycleCount ?? 0}\n`,
    );
  }
  if (!res.ok) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    process.stderr.write(`screen-transitions failed: ${err?.message || err}\n`);
    process.exit(1);
  });
}
