import { parse, registerDynamicLanguage, Lang } from '@ast-grep/napi';
import python from '@ast-grep/lang-python';
import dart from '@ast-grep/lang-dart';
import { bytes, hash } from './util.mjs';

registerDynamicLanguage({ python, dart });
const languages = { '.js': Lang.JavaScript, '.mjs': Lang.JavaScript, '.cjs': Lang.JavaScript, '.jsx': Lang.JavaScript, '.ts': Lang.TypeScript, '.mts': Lang.TypeScript, '.cts': Lang.TypeScript, '.tsx': Lang.Tsx, '.py': 'python', '.dart': 'dart' };
export const sourceExtension = /\.(?:[cm]?[jt]sx?|py|dart|go|rs|swift|java|kt|kts|c|cc|cpp|h|hpp|cs|rb|php|vue|svelte|sh|ex|exs|scala|sql)$/;
const functionKinds = new Set(['function_declaration', 'function_definition', 'method_definition', 'method_declaration', 'constructor_declaration', 'function_signature', 'method_signature', 'interface_declaration', 'type_alias_declaration']);
const walk = (node, action) => { action(node); for (const child of node.children()) walk(child, action); };

export function parseUnits(file, text, maxBytes) {
  const extension = file.slice(file.lastIndexOf('.'));
  const lang = languages[extension];
  if (!lang) return fallback(file, text, maxBytes, 'unsupported_language');
  let root;
  try { root = parse(lang, text).root(); } catch { return fallback(file, text, maxBytes, 'parser_failed'); }
  let errors = false;
  walk(root, node => { if (node.kind() === 'ERROR') errors = true; });
  if (errors) return fallback(file, text, maxBytes, 'parse_error');
  const imports = [];
  walk(root, node => {
    const kind = node.kind(); let specifiers = [];
    if (kind === 'import_statement' && extension === '.py') specifiers = node.text().replace(/^import\s+/, '').split(',').map(part => part.trim().split(/\s+as\s+/)[0]);
    else if (kind === 'import_from_statement') specifiers = [node.text().match(/^from\s+([\w.]+)\s+import\b/)?.[1]].filter(Boolean);
    else if (['import_statement', 'export_statement'].includes(kind)) {
      const source = node.field('source'); if (source) specifiers = [source.text().slice(1, -1)];
    } else if (kind === 'import_or_export') specifiers = [node.text().match(/^(?:import|export)\s+['"]([^'"]+)['"]/)?.[1]].filter(Boolean);
    else if (kind === 'call_expression' && ['require', 'import'].includes(node.field('function')?.text())) {
      const arg = node.field('arguments')?.children().find(child => child.kind() === 'string');
      if (arg) specifiers = [arg.text().slice(1, -1)];
    }
    for (const specifier of specifiers) imports.push({ file, specifier, line: node.range().start.line + 1 });
  });
  const picked = [];
  function visit(node, insideFunction = false) {
    const kind = node.kind();
    const eligible = functionKinds.has(kind) || (kind === 'lexical_declaration' && /(?:=>|\bfunction\b)/.test(node.text()));
    if (eligible && !insideFunction) { picked.push(node); return; }
    for (const child of node.children()) visit(child, insideFunction || eligible);
  }
  visit(root);
  const seen = new Map();
  const units = [];
  const ranges = [];
  for (const node of picked) {
    const exported = node.parent()?.kind() === 'export_statement' ? node.parent() : node;
    const range = { ...exported.range() };
    if (extension === '.dart' && node.next()?.kind() === 'function_body') range.end = node.next().range().end;
    const first = node.text().split('\n')[0];
    const named = node.field('name')?.text() ?? first.match(/(?:function|class|interface|type|const|let|def|async|void|Future(?:<[^>]+>)?)\s+([\w$]+)/)?.[1] ?? first.match(/([\w$]+)\s*\(/)?.[1] ?? first.slice(0, 100);
    const key = `${node.kind()}:${named}`; const occurrence = seen.get(key) ?? 0; seen.set(key, occurrence + 1);
    // Include preceding comments/docstrings without swallowing another symbol.
    let start = range.start.index;
    let prev = exported.prev();
    while (prev && /comment/.test(prev.kind())) { start = prev.range().start.index; prev = prev.prev(); }
    const unitText = text.slice(start, range.end.index);
    const body = node.field('body');
    const signature = body ? text.slice(range.start.index, body.range().start.index) : ['function_signature', 'method_signature'].includes(node.kind()) ? node.text() : unitText.split('\n')[0];
    const startLine = text.slice(0, start).split('\n').length;
    const unit = { id: `${file}#${hash(`${key}:${occurrence}`).slice(0, 16)}`, file, symbol: named, kind: node.kind(), startLine, endLine: range.end.line + 1, text: unitText, signature, coverage: 'ast-symbol' };
    units.push({ ...unit, oversized: bytes(unitText) > maxBytes });
    ranges.push([start, range.end.index]);
  }
  // Replace bodies by stable markers. Changes in a function do not invalidate every other function.
  let cursor = 0; let residual = ''; const segments = [];
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    segments.push({ start: cursor, text: text.slice(cursor, start) });
    residual += text.slice(cursor, start) + `\n/* symbol ${units.find(u => u.startLine === text.slice(0, start).split('\n').length)?.symbol ?? ''} reviewed separately */\n`;
    cursor = end;
  }
  residual += text.slice(cursor);
  segments.push({ start: cursor, text: text.slice(cursor) });
  const actual = segments.find(segment => segment.text.trim());
  if (actual) units.push({ id: `${file}#module`, file, symbol: '<module>', kind: 'module-residual', startLine: text.slice(0, actual.start + actual.text.search(/\S/)).split('\n').length, endLine: text.split('\n').length, text: residual, evidenceSnippet: actual.text.trim().split('\n').slice(0, 6).join('\n'), coverage: 'ast-module-residual', oversized: bytes(residual) > maxBytes });
  return { units, imports, outline: residual, coverage: 'ast', issues: [] };
}

function fallback(file, text, maxBytes, reason) {
  const lines = text.split('\n'); const units = []; let chunk = []; let size = 0; let start = 1;
  for (let i = 0; i < lines.length; i++) {
    const line = `${lines[i]}\n`;
    if (size + bytes(line) > maxBytes && chunk.length) {
      units.push(fallbackUnit(file, chunk.join(''), start, i, units.length)); chunk = []; size = 0; start = i + 1;
    }
    chunk.push(line); size += bytes(line);
  }
  if (chunk.length) units.push(fallbackUnit(file, chunk.join(''), start, lines.length, units.length));
  return { units, imports: [], outline: '', coverage: 'line-chunks-unverified', issues: [{ file, reason, detail: 'Line chunks lack AST and whole-symbol guarantees; review cannot establish complete language coverage.' }] };
}
function fallbackUnit(file, text, startLine, endLine, index) {
  return { id: `${file}#fallback-${index}`, file, symbol: `<lines ${startLine}-${endLine}>`, kind: 'fallback', startLine, endLine, text, coverage: 'line-chunks-unverified', oversized: true };
}
