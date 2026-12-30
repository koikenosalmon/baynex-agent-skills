import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Lang, parse } from '@ast-grep/napi';
import picomatch from 'picomatch';
import { generatedPath, secretPath } from './safety.mjs';
import { bytes } from './util.mjs';

const EXTENSION_TO_LANG = Object.freeze({
  '.js': Lang.JavaScript,
  '.mjs': Lang.JavaScript,
  '.cjs': Lang.JavaScript,
  '.jsx': Lang.JavaScript,
  '.ts': Lang.TypeScript,
  '.mts': Lang.TypeScript,
  '.cts': Lang.TypeScript,
  '.tsx': Lang.Tsx,
});

export const SECURITY_LAYER_ORDER = Object.freeze([
  'router',
  'auth',
  'handler',
  'service',
  'repository',
  'external',
]);

/**
 * Size limit of one bundle as it is sent. The largest Baynex case needs 73KB, and a change to any shared file makes it grow; cutting
 * a function hides it from the security review. Half of DEFAULT_GEMINI_MAX_INPUT_BYTES, so a full bundle still fits one request
 * together with the rubric and the reference anchors.
 */
export const MAX_BUNDLE_BYTES = 128_000;
/** Room kept in a bundle for its title, requests, file chain and metrics. */
const BUNDLE_HEADER_BYTES = 3_000;

const EXCLUDED_PATH_PATTERNS = [
  /(^|\/)(node_modules|vendor|\.git|dist|build|\.next|coverage|\.turbo)(\/|$)/i,
  /(^|\/)(test|tests|__tests__|fixtures|mocks|__mocks__|stories)(\/|$)/i,
  /[._](test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)[\w-]*e2e(?:-security)?-cases\.[cm]?[jt]sx?$/i,
  /(^|\/)(?:e2e-v8-coverage|e2e-ast-extractor|e2e-security-rules|e2e-security-review|pr-e2e-security-review)\.[cm]?[jt]sx?$/i,
  /^e2e\//i,
  /(^|\/)(styles|public|assets|static|icons|fonts)(\/|$)/i,
  /(^|\/)components\/ui\//i,
  /\.(css|scss|less|sass|svg|png|jpg|jpeg|webp|gif|html|md|json|yml|yaml|sql|txt)$/i,
];

const LAYER_PATH_HINTS = Object.freeze({
  router: /(^|\/)(router|routes|routing|dispatcher|worker|entry|server|app|gateway)\b/i,
  auth: /(^|\/)(auth|middleware|access|oauth|acl|guard|permission|session|rbac|mcp-service-auth|security)/i,
  handler: /(^|\/)(handler|handlers|controller|controllers|api|endpoint|endpoints|mcp|http)\b/i,
  service: /(^|\/)(service|services|domain|usecase|use-case|workflow|orchestrator|manager)/i,
  repository: /(^|\/)(repo|repository|repositories|store|stores|db|database|d1|sql|query|queries|persistence|model)/i,
  external: /(^|\/)(external|client|clients|webhook|bridge|outbound|http-client|fetcher|proxy)/i,
});

const LAYER_SOURCE_SIGNALS = Object.freeze({
  router: /\b(?:ROUTES|routeTable|registerRoute|dispatchRequest|createRouter)\b|\b(?:router|app)\.(?:get|post|put|patch|delete|all|use)\s*\(|\burl\.pathname\b/,
  auth: /\b(?:requireAuth|requireRole|requireProjectMember|requireAccess|isAuthorized|isMcpAuthorized|resolveIdentityAccess|verifySession|cf-access-jwt-assertion|authorization)\b/i,
  handler: /\bhandle[A-Z]\w*\s*\(|new\s+Response\s*\(|\bstatus\s*:\s*(?:200|201|400|401|403|404)\b/,
  service: /\b(?:execute|process|orchestrate|sync|validate)[A-Z]\w*\s*\(/,
  repository: /\.prepare\s*\(|\.bind\s*\(|\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+.+\s+SET|DELETE\s+FROM)\b/i,
  external: /\b(?:fetch|fetchImpl)\s*\(|\b(?:verifyHmac|createHmac|webhook|outbound)\b/i,
});

export function classifySecurityLayer(relativePath, sourceText = '') {
  const normalized = String(relativePath || '').replaceAll('\\', '/');
  const ext = path.extname(normalized).toLowerCase();
  if (!EXTENSION_TO_LANG[ext]) {
    return { included: false, reason: 'unsupported_extension', layer: null, matchedLayers: [] };
  }
  if (secretPath(normalized) || generatedPath(normalized)) {
    return { included: false, reason: 'protected_or_generated_path', layer: null, matchedLayers: [] };
  }
  if (EXCLUDED_PATH_PATTERNS.some((re) => re.test(normalized))) {
    return { included: false, reason: 'excluded_non_boundary_path', layer: null, matchedLayers: [] };
  }

  const pathLayers = [];
  for (const layer of SECURITY_LAYER_ORDER) {
    if (LAYER_PATH_HINTS[layer].test(normalized)) {
      pathLayers.push(layer);
    }
  }

  const sourceLayers = [];
  for (const layer of SECURITY_LAYER_ORDER) {
    if (LAYER_SOURCE_SIGNALS[layer].test(sourceText)) {
      sourceLayers.push(layer);
    }
  }

  const matchedLayers = [...new Set([...pathLayers, ...sourceLayers])];
  if (matchedLayers.length === 0) {
    return { included: false, reason: 'no_security_boundary_signal', layer: null, matchedLayers: [] };
  }

  const primaryLayer = pathLayers[0] || sourceLayers[0];
  return {
    included: true,
    reason: pathLayers.length > 0 ? 'path_boundary' : 'source_signal_boundary',
    layer: primaryLayer,
    matchedLayers,
  };
}

function walkAst(node, visitor) {
  visitor(node);
  for (const child of node.children()) {
    walkAst(child, visitor);
  }
}

function findEnclosingDeclaration(node) {
  let current = node;
  while (current) {
    const parent = current.parent();
    if (!parent) break;
    const pk = parent.kind();
    if (pk === 'export_statement') {
      current = parent;
      break;
    }
    if (pk === 'variable_declarator' || pk === 'lexical_declaration' || pk === 'variable_declaration') {
      current = parent;
      continue;
    }
    if (pk === 'pair' && node.kind() === 'arrow_function') {
      current = parent;
      break;
    }
    break;
  }
  return current;
}

function extractSymbolName(node, container) {
  const direct = node.field?.('name')?.text?.();
  if (direct) return direct;
  if (container && container !== node) {
    const declName = container.field?.('name')?.text?.();
    if (declName) return declName;
    const match = container
      .text()
      .match(/(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/);
    if (match) return match[1];
    const propMatch = container.text().match(/^(['"]?[\w$-]+['"]?)\s*:/);
    if (propMatch) return propMatch[1].replace(/^['"]|['"]$/g, '');
  }
  const firstLine = node.text().split('\n')[0] || '';
  const fallback = firstLine.match(/(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/)?.[1];
  return fallback || '<anonymous>';
}

function includeLeadingComments(container) {
  let start = container.range().start.index;
  let prev = container.prev();
  while (prev && /comment/.test(prev.kind())) {
    start = prev.range().start.index;
    prev = prev.prev();
  }
  return start;
}

function formatLineNumberedCode(sourceText, startIndex, endIndex) {
  const startLine = sourceText.slice(0, startIndex).split('\n').length;
  // Snap to full line start so indentation and line numbers align cleanly
  const lineStartIdx = sourceText.lastIndexOf('\n', Math.max(0, startIndex - 1)) + 1;
  const nextNewline = sourceText.indexOf('\n', endIndex);
  const lineEndIdx = nextNewline === -1 ? sourceText.length : nextNewline;
  const snippet = sourceText.slice(lineStartIdx, lineEndIdx);
  const lines = snippet.split('\n');
  const endLine = startLine + lines.length - 1;
  const formatted = lines.map((line, idx) => `L${startLine + idx}: ${line}`).join('\n');
  return { startLine, endLine, formatted };
}

function extractStaticImports(root) {
  const imports = [];
  walkAst(root, (node) => {
    const kind = node.kind();
    if (kind === 'import_statement' || kind === 'export_statement') {
      const source = node.field('source');
      if (source) {
        const specifier = source.text().slice(1, -1);
        if (specifier.startsWith('.')) {
          imports.push(specifier);
        }
      }
    }
  });
  return [...new Set(imports)];
}

function collectAstUnits(relativePath, sourceText, layer) {
  const ext = path.extname(relativePath).toLowerCase();
  const lang = EXTENSION_TO_LANG[ext];
  if (!lang) return { units: [], imports: [], parseError: true };
  let root;
  try {
    root = parse(lang, sourceText).root();
  } catch {
    return { units: [], imports: [], parseError: true };
  }

  const imports = extractStaticImports(root);
  const candidateNodes = [];
  const seenSpans = new Set();

  const registerUnit = (node, container, kindTag, isRouterDefinition = false) => {
    const startWithComments = includeLeadingComments(container);
    const range = container.range();
    const spanKey = `${startWithComments}:${range.end.index}`;
    if (seenSpans.has(spanKey)) return;
    seenSpans.add(spanKey);
    const { startLine, endLine, formatted } = formatLineNumberedCode(
      sourceText,
      startWithComments,
      range.end.index,
    );
    candidateNodes.push({
      file: relativePath,
      symbol: extractSymbolName(node, container),
      kind: kindTag,
      layer,
      startOffset: range.start.index,
      endOffset: range.end.index,
      startWithComments,
      startLine,
      endLine,
      code: formatted,
      isRouterDefinition,
    });
  };

  walkAst(root, (node) => {
    const kind = node.kind();
    if (kind === 'function_declaration' || kind === 'method_definition') {
      const container = findEnclosingDeclaration(node);
      registerUnit(node, container, kind, false);
      return;
    }
    if (kind === 'arrow_function' || kind === 'function_expression') {
      const parent = node.parent();
      const pk = parent?.kind();
      // Only capture named top-level / assigned functions or object-property handlers,
      // avoiding tiny inline callbacks like `.map(x => x.id)` unless directly inside a route call.
      if (pk === 'variable_declarator' || pk === 'pair' || pk === 'export_statement') {
        const container = findEnclosingDeclaration(node);
        registerUnit(node, container, kind, false);
      } else if (
        layer === 'router' &&
        pk === 'arguments' &&
        parent.parent()?.kind() === 'call_expression'
      ) {
        const callExpr = parent.parent();
        const fnText = callExpr.field('function')?.text() || '';
        if (/\b(?:get|post|put|patch|delete|all|use|route|registerRoute)\b/i.test(fnText)) {
          registerUnit(callExpr, callExpr, 'route_registration', true);
        }
      }
      return;
    }
    if (kind === 'lexical_declaration' || kind === 'variable_declaration') {
      const parentKind = node.parent()?.kind();
      if (parentKind === 'program' || parentKind === 'export_statement') {
        const text = node.text();
        if (
          /\b(?:ROUTES|ROUTE_|PUBLIC_ROUTES|MIDDLEWARE|AUTH_|POLICY|GUARDS|ACL|ALLOWED_|TRUSTED_|BLOCKED_|DENIED_)\w*\b/i.test(
            text,
          )
        ) {
          const container = parentKind === 'export_statement' ? node.parent() : node;
          registerUnit(node, container, 'security_policy_declaration', true);
        }
      }
    }
  });

  return { units: candidateNodes, imports, parseError: false };
}

function getExecutedAndUncoveredRanges(v8Functions, sourceLength) {
  const executed = [];
  const uncovered = [];
  for (const fn of Array.isArray(v8Functions) ? v8Functions : []) {
    for (const range of Array.isArray(fn.ranges) ? fn.ranges : []) {
      const isWholeModuleTopLevel =
        fn.functionName === '' && range.startOffset === 0 && range.endOffset >= Math.max(0, sourceLength - 2);
      if (range.count > 0) {
        if (!isWholeModuleTopLevel) {
          executed.push({
            functionName: fn.functionName || '',
            startOffset: range.startOffset,
            endOffset: range.endOffset,
            count: range.count,
          });
        }
      } else if (range.count === 0) {
        uncovered.push({
          startOffset: range.startOffset,
          endOffset: range.endOffset,
        });
      }
    }
  }
  return { executed, uncovered };
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Extracts complete AST function bodies (including unexecuted if/else guard branches)
 * and router/middleware definitions for a single file covered during an E2E case.
 */
export function extractCoveredFunctionsFromSource(
  relativePath,
  sourceText,
  v8Functions,
  { forceLayer = null, includeAllExportedDefinitions = false } = {},
) {
  const classification = forceLayer
    ? { included: true, reason: 'forced', layer: forceLayer, matchedLayers: [forceLayer] }
    : classifySecurityLayer(relativePath, sourceText);
  if (!classification.included) {
    return {
      included: false,
      reason: classification.reason,
      layer: null,
      imports: [],
      functions: [],
    };
  }

  const { units, imports, parseError } = collectAstUnits(relativePath, sourceText, classification.layer);
  if (parseError) {
    return {
      included: false,
      reason: 'parse_error',
      layer: classification.layer,
      imports: [],
      functions: [],
    };
  }

  const { executed, uncovered } = getExecutedAndUncoveredRanges(v8Functions, sourceText.length);
  const selected = [];
  const seenUnitKeys = new Set();

  const pickUnit = (unit, executedFlag, includedReason) => {
    const key = `${unit.startLine}:${unit.endLine}:${unit.symbol}`;
    if (seenUnitKeys.has(key)) return;
    seenUnitKeys.add(key);
    const hasUnexecutedBranch = uncovered.some(
      (u) => u.startOffset >= unit.startOffset && u.endOffset <= unit.endOffset && u.endOffset - u.startOffset >= 4,
    );
    selected.push({
      file: unit.file,
      symbol: unit.symbol,
      layer: unit.layer,
      startLine: unit.startLine,
      endLine: unit.endLine,
      executed: executedFlag,
      includedReason,
      unexecutedBranchesPreserved: Boolean(executedFlag && hasUnexecutedBranch),
      code: unit.code,
    });
  };

  if (includeAllExportedDefinitions) {
    for (const unit of units) {
      const wasExecuted = executed.some((r) => overlaps(r.startOffset, r.endOffset, unit.startOffset, unit.endOffset));
      pickUnit(unit, wasExecuted, wasExecuted ? 'v8_executed' : 'router_linked_auth_definition');
    }
  } else {
    // 1. Match every V8 executed range to its tightest enclosing AST unit (whole function body)
    let fileHadExecutedFunction = false;
    for (const execRange of executed) {
      const matching = units
        .filter((u) => overlaps(execRange.startOffset, execRange.endOffset, u.startOffset, u.endOffset))
        .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset));
      if (matching.length > 0) {
        fileHadExecutedFunction = true;
        // Pick tightest enclosing function AND if it's nested inside an exported outer function, include outer too
        pickUnit(matching[0], true, 'v8_executed');
        if (matching.length > 1) {
          const outer = matching.at(-1);
          if (outer !== matching[0] && outer.endOffset - outer.startOffset <= 12_000) {
            pickUnit(outer, true, 'v8_enclosing_function');
          }
        }
      }
    }

    // 2. For any executed security-boundary file, include route tables, middleware wiring,
    //    and security allowlist/policy declarations so the AI has complete boundary definitions.
    if (fileHadExecutedFunction) {
      for (const unit of units) {
        if (unit.isRouterDefinition) {
          pickUnit(
            unit,
            true,
            classification.layer === 'router' ? 'router_definition' : 'security_policy_definition',
          );
        }
      }
    }
  }

  selected.sort((a, b) => a.startLine - b.startLine);

  return {
    included: selected.length > 0,
    reason: selected.length > 0 ? classification.reason : 'no_executed_functions',
    layer: classification.layer,
    matchedLayers: classification.matchedLayers,
    imports,
    functions: selected,
  };
}

async function resolveRelativeImport(repoRoot, fromRelativePath, specifier) {
  const fromDir = path.dirname(path.resolve(repoRoot, fromRelativePath));
  const candidates = [
    path.resolve(fromDir, specifier),
    path.resolve(fromDir, `${specifier}.mjs`),
    path.resolve(fromDir, `${specifier}.js`),
    path.resolve(fromDir, `${specifier}.ts`),
    path.resolve(fromDir, specifier, 'index.mjs'),
    path.resolve(fromDir, specifier, 'index.js'),
  ];
  const rootResolved = path.resolve(repoRoot);
  for (const abs of candidates) {
    const rel = path.relative(rootResolved, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      const text = await readFile(abs, 'utf8');
      return { relativePath: rel.split(path.sep).join('/'), text };
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * Builds a compact, security-boundary-focused E2E Security Trace Bundle from V8 coverage.
 */
export async function buildE2ESecurityTraceBundle({
  caseId,
  title = caseId,
  description = '',
  repoRoot,
  coverageResult,
  changedFiles = [],
  maxBundleBytes = MAX_BUNDLE_BYTES,
  maxFunctionBytes = 12_000,
}) {
  const startedAt = Date.now();
  const scripts = Array.isArray(coverageResult?.scripts) ? coverageResult.scripts : [];
  const extractedEntries = [];
  const excludedFiles = [];
  const routerImports = [];

  for (const script of scripts) {
    let sourceText;
    try {
      sourceText = await readFile(path.resolve(repoRoot, script.relativePath), 'utf8');
    } catch {
      excludedFiles.push({ file: script.relativePath, reason: 'unreadable' });
      continue;
    }
    const result = extractCoveredFunctionsFromSource(script.relativePath, sourceText, script.functions);
    if (!result.included) {
      excludedFiles.push({ file: script.relativePath, reason: result.reason });
      continue;
    }
    extractedEntries.push({
      file: script.relativePath,
      layer: result.layer,
      matchedLayers: result.matchedLayers,
      functions: result.functions,
    });
    if (result.layer === 'router') {
      for (const spec of result.imports) {
        routerImports.push({ from: script.relativePath, specifier: spec });
      }
    }
  }

  // Include auth/middleware modules directly imported by an executed router when NO auth
  // middleware executed during the trace, explicitly marking `executed: false` so detached
  // auth middleware is unmistakable to the AI without pulling unrelated routes from mega-routers.
  const extractedFilesSet = new Set(extractedEntries.map((e) => e.file));
  const hasExecutedAuth = extractedEntries.some(
    (entry) => entry.layer === 'auth' && entry.functions.some((fn) => fn.executed),
  );
  if (!hasExecutedAuth) {
    for (const imp of routerImports) {
      const resolved = await resolveRelativeImport(repoRoot, imp.from, imp.specifier);
      if (!resolved || extractedFilesSet.has(resolved.relativePath)) continue;
      if (!LAYER_PATH_HINTS.auth.test(resolved.relativePath)) continue;
      const cls = classifySecurityLayer(resolved.relativePath, resolved.text);
      if (!cls.included || cls.layer !== 'auth') continue;
      const authRes = extractCoveredFunctionsFromSource(resolved.relativePath, resolved.text, [], {
        forceLayer: 'auth',
        includeAllExportedDefinitions: true,
      });
      if (authRes.functions.length > 0) {
        extractedFilesSet.add(resolved.relativePath);
        extractedEntries.push({
          file: resolved.relativePath,
          layer: 'auth',
          matchedLayers: ['auth'],
          functions: authRes.functions.map((fn) => ({
            ...fn,
            executed: false,
            includedReason: 'router_imported_unexecuted_auth_middleware',
          })),
        });
      }
    }
  }

  // Sort executed entries before unexecuted companions, then by security boundary layer order:
  // router -> auth -> handler -> service -> repository -> external
  const layerRank = (layer) => {
    const idx = SECURITY_LAYER_ORDER.indexOf(layer);
    return idx === -1 ? 99 : idx;
  };
  extractedEntries.sort((a, b) => {
    const aExec = a.functions.some((fn) => fn.executed) ? 0 : 1;
    const bExec = b.functions.some((fn) => fn.executed) ? 0 : 1;
    if (aExec !== bExec) return aExec - bExec;
    const diff = layerRank(a.layer) - layerRank(b.layer);
    return diff !== 0 ? diff : a.file.localeCompare(b.file);
  });

  // Enforce compact byte budgets to avoid token bloat while preserving critical security layers
  const functions = [];
  const omittedFunctions = [];
  let runningBytes = 0;
  let truncated = false;
  for (const entry of extractedEntries) {
    for (const fn of entry.functions) {
      let code = fn.code;
      if (bytes(code) > maxFunctionBytes) {
        const lines = code.split('\n');
        const head = lines.slice(0, 80).join('\n');
        const tail = lines.slice(-30).join('\n');
        code = `${head}\n/* ... truncated middle of oversized function (${lines.length} lines total) ... */\n${tail}`;
        truncated = true;
      }
      const next = { id: `fn_${functions.length}`, ...fn, code };
      // What it takes in the JSON that is sent: escaped line breaks and quotes, and its line in executionPath.
      const nextCost = bytes(JSON.stringify(next)) + bytes(`${fn.file}:${fn.symbol} [${fn.layer}]`) + 4;
      if (runningBytes + nextCost > maxBundleBytes - BUNDLE_HEADER_BYTES && functions.length > 0) {
        truncated = true;
        omittedFunctions.push(`${fn.file}:${fn.symbol}`);
        continue;
      }
      runningBytes += nextCost;
      functions.push(next);
    }
  }

  const executedFunctions = functions.filter((f) => f.executed);
  const fileChain = [...new Set(executedFunctions.map((f) => f.file))];
  const executionPath = executedFunctions.map((f) => `${f.file}:${f.symbol} [${f.layer}]`);
  const authMiddlewareExecuted = executedFunctions.some((f) => f.layer === 'auth');
  const unexecutedBranchesPreservedCount = functions.filter((f) => f.unexecutedBranchesPreserved).length;

  const bundle = {
    schemaVersion: 1,
    caseId,
    title,
    description,
    durationMs: coverageResult?.durationMs ?? 0,
    changedFiles: [...new Set((changedFiles || []).map((f) => String(f).replaceAll('\\', '/')))].sort(),
    requests: Array.isArray(coverageResult?.requests) ? coverageResult.requests : [],
    fileChain,
    executionPath,
    authMiddlewareExecuted,
    truncated,
    omittedFunctions,
    functions,
    metrics: {
      coveredRepoFiles: scripts.length,
      extractedFiles: new Set(functions.map((f) => f.file)).size,
      excludedFiles: excludedFiles.length,
      extractedFunctions: functions.length,
      executedFunctions: executedFunctions.length,
      unexecutedBranchesPreservedCount,
      bundleBytes: 0,
      extractionMs: Date.now() - startedAt,
    },
  };
  bundle.metrics.bundleBytes = bytes(JSON.stringify(bundle));
  return bundle;
}

/**
 * Selects E2E security cases impacted by changed files (PR diff) or returns all cases in full-run mode.
 * Optionally leverages Feature Graph v2 (.baynex/spec-manifest.json) feature globs when a case declares featureKeys.
 */
export function selectCasesForChangedFiles(cases, changedFiles = [], { runAll = false, specManifest = null } = {}) {
  const allCases = Array.isArray(cases) ? cases : [];
  if (runAll) return allCases;
  const normalizedChanged = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => String(f).replaceAll('\\', '/').trim())
    .filter(Boolean);
  if (normalizedChanged.length === 0) return [];

  const featureGlobsByKey = new Map();
  for (const feat of Array.isArray(specManifest?.features) ? specManifest.features : []) {
    const globs = [
      ...(Array.isArray(feat?.match?.sourceGlobs) ? feat.match.sourceGlobs : []),
      ...(Array.isArray(feat?.match?.testGlobs) ? feat.match.testGlobs : []),
    ];
    if (feat?.featureKey) featureGlobsByKey.set(feat.featureKey, globs);
    if (feat?.id) featureGlobsByKey.set(feat.id, globs);
  }

  return allCases.filter((item) => {
    const patterns = [...(Array.isArray(item.watchPaths) ? item.watchPaths : [])];
    for (const key of Array.isArray(item.featureKeys) ? item.featureKeys : []) {
      const globs = featureGlobsByKey.get(key);
      if (globs) patterns.push(...globs);
    }
    if (patterns.length === 0) return false;
    return normalizedChanged.some((changed) =>
      patterns.some((pattern) => picomatch.isMatch(changed, pattern, { dot: true })),
    );
  });
}
