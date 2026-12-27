// Observability and privacy rules for changed code. Runs inside quality-gate.mjs; it is not a separate CI job.
//
//   OBS-PII-LOG          a log call receives personal data, a secret or a whole request/user object
//   OBS-RAW-ERROR-LOG    a log call receives an exception or its message, which can hold user input
//   OBS-RAW-LOG          console.log / print / debugPrint instead of the structured logger
//   OBS-UNMASKED-SEND    an exception message or stack leaves the process without the monitoring SDK
//   OBS-EMPTY-CATCH      a failure is swallowed without a stated reason
//   OBS-MISSING-HOOK     a required monitoring or correlation hook is missing from an entry point
//   OBS-GUARD-WEAKENED   the change turns this guard off or removes a required hook
//
// A deliberate exception is written next to the code: `observability-gate:allow <reason of 10+ characters>`.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';

const MANIFEST = '.baynex/ops-automation.json';
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.dart', '.swift', '.kt']);
const NON_RUNTIME_PATH = /(?:^|\/)(?:test|tests|__tests__|integration_test|fixtures|e2e|mocks|stories|storybook|examples?|node_modules|vendor|generated|gen)\/|(?:\.(?:test|spec)|_test|_spec|\.g|\.freezed|\.min|\.d)\.[^/]+$/i;
const ALLOW_RE = /observability-gate:allow\s+\S.{9,}/;

const LOG_CALL_RE = /(?<![\w$.])(?:(?:globalThis\.)?console\.(?:log|info|debug|warn|error|trace)|print|debugPrint|developer\.log|NSLog|os_log|Log\.[deivw]|Timber\.[deivw]|(?:[\w$]*[lL]ogger|log)(?:\.(?:trace|debug|info|warn|warning|error|fatal|severe|fine))?)\s*\(/g;
const RAW_LOG_RE = /^(?:globalThis\.)?(?:console\.(?:log|info|debug|trace)|print|debugPrint|NSLog)\s*\($/;
const CONSOLE_RE = /^(?:globalThis\.)?(?:console\.|print|debugPrint|developer\.log|NSLog|os_log|Log\.|Timber\.)/;

const PERSONAL_WORD = 'password|passwd|passcode|secret|token|api_?key|authorization|cookie|credential|e_?mail|phone|tel|postal_?code|birth_?(?:day|date)|(?:first|last|full|family|given|user|display|nick|real|student|coach|parent|customer|member)_?name|card_?number|transcript|user_?input|comment_?text|message_?text|prompt|home_?address|address';
const PERSONAL_IDENTIFIER_RE = new RegExp(`(?<![A-Za-z])(?:[a-z][A-Za-z0-9]*?)?(?:${PERSONAL_WORD})(?:_?(?:number|no|address|value|text|string|header|raw))?(?![a-z])`, 'i');
/** `hasToken` says whether a value exists, not what it is; `TOKEN_LIMIT` is a constant. */
const PRESENCE_OR_CONSTANT_RE = /\b(?:(?:has|is|needs|missing)[A-Z]\w*|[A-Z][A-Z0-9_]+)\b/g;
const WHOLE_OBJECT_RE = /(?<![\w$])(?:(?:req|request|ctx\.request|context\.request)\.(?:body|headers|cookies|query)|(?:req|request|user|customer|student|profile|session|payload|body|formData|headers)\s*(?=[,)}]|$))/;
const ERROR_VALUE_RE = /(?<![\w$.])(?:e|err|error|ex|exception|cause|reason|caught\w*|\w+(?:Error|Exception))(?:\?|!)?(?:\.(?:message|stack|toString\(\)|cause)|\s*(?=[,)}]|$))|String\(\s*(?:e|err|error|ex|exception)\s*\)|\$(?:e|err|error|exception)\b|\$\{\s*(?:e|err|error|ex|exception)\b/;
const SAFE_ERROR_FIELD_RE = /(?<![\w$.])(?:e|err|error|ex|exception)\??\.(?:name|code|status|statusCode|runtimeType)\b/g;
const MASKED_RE = /\b(?:sanitize\w*|mask\w*|redact\w*|scrub\w*|describeError|BaynexPrivacy\.\w+)\s*\(/;
const SEND_CALL_RE = /(?<![\w$])(?:fetch|fetcher|axios(?:\.\w+)?|sendBeacon|http\.(?:post|put)|dio\.(?:post|put)|captureException|captureMessage|recordError|postMessage)\s*\(/g;
const ERROR_TEXT_RE = /(?<![\w$])(?:e|err|error|ex|exception)\??\.(?:message|stack)\b|(?<![\w$.])(?:e|err|error|ex|exception)\.toString\(\)|String\(\s*(?:e|err|error|ex|exception)\s*\)|\$(?:e|err|error|exception)\b(?![.\w])/;

export function loadObservabilityGuard(manifest) {
  const config = manifest?.observabilityGuard;
  if (config === undefined) return { guard: null, errors: [] };
  const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim());
  const errors = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) errors.push('observabilityGuard_must_be_object');
  else {
    if (typeof config.enabled !== 'boolean') errors.push('observabilityGuard_enabled_must_be_boolean');
    if (!strings(config.includePaths) || !config.includePaths.length) errors.push('observabilityGuard_includePaths_must_be_string_array');
    if (config.ignorePaths !== undefined && !strings(config.ignorePaths)) errors.push('observabilityGuard_ignorePaths_must_be_string_array');
    const hooks = config.requiredHooks ?? [];
    if (!Array.isArray(hooks) || !hooks.every((hook) => hook && typeof hook.path === 'string' && hook.path && strings(hook.contains) && hook.contains.length)) {
      errors.push('observabilityGuard_requiredHooks_must_have_path_and_contains');
    }
  }
  return { guard: errors.length || !config.enabled ? null : { ignorePaths: [], requiredHooks: [], ...config }, errors };
}

/** Text of a call's arguments, following brackets and strings across lines. */
function callArguments(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < Math.min(text.length, openIndex + 4000); i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, i);
    }
  }
  return text.slice(openIndex + 1, openIndex + 4000);
}

/** Drops quoted wording but keeps `${...}` and Dart `$name`, so only values are judged. */
function valuesOnly(source, isDart) {
  return source.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, (literal) => {
    if (!isDart && literal[0] !== '`') return "''";
    const parts = literal.match(isDart ? /\$\{[^}]*\}|\$[A-Za-z_]\w*/g : /\$\{[^}]*\}/g) || [];
    return parts.map((part) => ` ${part.replace(/^\$\{|\}$|^\$/g, '')} `).join(',') || "''";
  });
}

/** Blanks comments while keeping offsets and line breaks. */
function withoutComments(text) {
  return text.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (token) => (
    token.startsWith('/*') || token.startsWith('//') ? token.replace(/[^\n]/g, ' ') : token));
}

/** Blanks the inside of quotes, so code that is only quoted (a fixture, an embedded script) is not taken for a call. */
function withoutStrings(code) {
  return code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, (literal) => (
    literal[0] + literal.slice(1, -1).replace(/[^\n]/g, ' ') + literal[0]));
}

function isStructuredConsole(args) {
  return /^\s*JSON\.stringify\(\s*\{\s*(?:event|level|ts)\b/.test(args) || /^\s*(['"])[a-z][a-z0-9_.:-]*\1\s*$/.test(args);
}

export function scanObservability(relPath, text) {
  const ext = extname(relPath).toLowerCase();
  if (!CODE_EXTENSIONS.has(ext) || NON_RUNTIME_PATH.test(relPath)) return [];
  const isDart = ext === '.dart';
  const code = withoutComments(text);
  const outline = withoutStrings(code);
  const lines = text.split('\n');
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  const lineAt = (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid; else high = mid - 1;
    }
    return low + 1;
  };
  const findings = [];
  const add = (kind, from, to, detail) => {
    const first = lineAt(from);
    const last = lineAt(to);
    for (let n = Math.max(1, first - 1); n <= last; n += 1) if (ALLOW_RE.test(lines[n - 1])) return;
    findings.push({ kind, file: relPath, line: first, endLine: last, detail });
  };

  for (const match of outline.matchAll(LOG_CALL_RE)) {
    const open = match.index + match[0].length - 1;
    // `print(` and `log(` in a declaration are not calls.
    if (/(?:function|void|def|func|fun|get)\s+$/.test(code.slice(Math.max(0, match.index - 12), match.index))) continue;
    const args = callArguments(code, open);
    const end = open + args.length;
    const values = valuesOnly(args, isDart);
    const masked = MASKED_RE.test(values);
    if (!masked && (PERSONAL_IDENTIFIER_RE.test(values.replace(PRESENCE_OR_CONSTANT_RE, '')) || WHOLE_OBJECT_RE.test(values))) {
      add('OBS-PII-LOG', match.index, end, 'ログに個人情報・機密情報・要求全体を渡しています。許可された項目だけを構造化ロガーへ渡してください');
    } else if (CONSOLE_RE.test(match[0]) && !masked && ERROR_VALUE_RE.test(values.replace(SAFE_ERROR_FIELD_RE, ''))) {
      add('OBS-RAW-ERROR-LOG', match.index, end, '例外の本文は利用者の入力を含むことがあります。logger.error(event, { error }) を使ってください');
    } else if (RAW_LOG_RE.test(match[0]) && !isStructuredConsole(args)) {
      add('OBS-RAW-LOG', match.index, end, '生のログ出力です。構造化ロガーを使ってください');
    }
  }

  for (const match of outline.matchAll(SEND_CALL_RE)) {
    const open = match.index + match[0].length - 1;
    const args = callArguments(code, open);
    const values = valuesOnly(args, isDart);
    if (!MASKED_RE.test(values) && (ERROR_TEXT_RE.test(values) || /^capture(?:Exception|Message)|^recordError/.test(match[0]))) {
      add('OBS-UNMASKED-SEND', match.index, open + args.length, 'マスクしていない例外を外部へ送っています。監視SDKの reportError を使ってください');
    }
  }

  const swallowed = [
    /\bcatch\s*(?:\([^()]*\))?\s*\{\s*\}/g,
    /\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)/g,
    /\.catchError\(\s*\([^()]*\)\s*\{\s*\}\s*\)/g,
  ];
  for (const re of swallowed) {
    for (const match of outline.matchAll(re)) {
      const original = text.slice(match.index, match.index + match[0].length);
      const reason = (original.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g) || []).join(' ').replace(/[/*\s]/g, '');
      if (reason.length < 10) add('OBS-EMPTY-CATCH', match.index, match.index + match[0].length, '失敗を握りつぶしています。記録・再送出するか、無視してよい理由を中に書いてください');
    }
  }
  return findings;
}

function readManifestAt(repoRoot, ref) {
  try {
    return JSON.parse(execFileSync('git', ['show', `${ref}:${MANIFEST}`], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    // The base has no manifest yet, so there is nothing that this change could weaken.
    return null;
  }
}

/** Checks that do not depend on which lines changed: guard configuration and required hooks. */
export function checkObservabilityGuard(repoRoot, { base = null } = {}) {
  const failures = [];
  const fail = (kind, file, detail) => failures.push({ kind, file, detail });
  const manifestPath = resolve(repoRoot, MANIFEST);
  let manifest = null;
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      fail('OBS-GUARD-WEAKENED', MANIFEST, 'manifest_unreadable');
    }
  }
  const { guard, errors } = loadObservabilityGuard(manifest);
  for (const detail of errors) fail('OBS-GUARD-WEAKENED', MANIFEST, detail);

  const before = base ? loadObservabilityGuard(readManifestAt(repoRoot, base)).guard : null;
  if (before) {
    if (!guard) fail('OBS-GUARD-WEAKENED', MANIFEST, 'observabilityGuard_disabled');
    else {
      for (const hook of before.requiredHooks) {
        const now = guard.requiredHooks.filter((item) => item.path === hook.path).flatMap((item) => item.contains);
        const missing = hook.contains.filter((text) => !now.includes(text));
        if (missing.length && existsSync(resolve(repoRoot, hook.path))) fail('OBS-GUARD-WEAKENED', MANIFEST, `required_hook_removed:${hook.path}:${missing.join('|')}`);
      }
      for (const path of before.includePaths) if (!guard.includePaths.includes(path)) fail('OBS-GUARD-WEAKENED', MANIFEST, `include_path_removed:${path}`);
      for (const path of guard.ignorePaths) if (!before.ignorePaths.includes(path)) fail('OBS-GUARD-WEAKENED', MANIFEST, `ignore_path_added:${path}`);
    }
  }
  for (const hook of guard?.requiredHooks || []) {
    const abs = resolve(repoRoot, hook.path);
    if (!existsSync(abs)) {
      fail('OBS-MISSING-HOOK', hook.path, 'entry_point_missing');
      continue;
    }
    const code = withoutComments(readFileSync(abs, 'utf8'));
    for (const text of hook.contains) if (!code.includes(text)) fail('OBS-MISSING-HOOK', hook.path, `監視または相関IDの組み込みがありません: ${text}`);
  }
  return { guard, failures };
}
