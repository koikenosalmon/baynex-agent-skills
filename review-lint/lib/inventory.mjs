import path from 'node:path';
import { inventoryPaths } from './git.mjs';
import { safeRead, matches, generatedPath, secretPath, sensitiveText } from './safety.mjs';
import { parseUnits, sourceExtension } from './parser.mjs';
import { bytes, hash } from './util.mjs';

export async function inventory(repo, policy) {
  const paths = inventoryPaths(repo); const files = []; const excluded = []; const issues = [];
  const allowedUntracked = paths.untracked.filter(file => matches(file, policy.includeUntracked));
  const names = [...new Set([...paths.tracked, ...allowedUntracked])].sort();
  for (const file of names) {
    let reason;
    if (secretPath(file)) reason = 'credential_path';
    else if (generatedPath(file)) reason = 'generated_or_vendor';
    else if (!matches(file, policy.include) || matches(file, policy.exclude)) reason = 'policy_excluded';
    else if (!sourceExtension.test(file)) reason = 'non_source';
    if (reason) { excluded.push({ file, reason }); continue; }
    let text;
    try { text = await safeRead(repo, file, policy.limits.maxFileBytes); }
    catch (e) {
      if (e.code === 'ENOENT') { excluded.push({ file, reason: 'deleted' }); continue; }
      (['file_too_large'].includes(e.code) ? issues : excluded).push({ file, reason: e.code ?? 'read_failed' });
      if (!['symlink_excluded', 'binary_excluded', 'not_regular_file', 'file_too_large'].includes(e.code)) issues.push({ file, reason: 'read_failed' });
      continue;
    }
    if (/^.{0,200}(@generated|generated file|do not edit)/im.test(text.slice(0, 1000))) { excluded.push({ file, reason: 'generated_marker' }); continue; }
    if (sensitiveText(text)) { excluded.push({ file, reason: 'credential_content' }); continue; }
    const parsed = parseUnits(file, text, policy.limits.maxUnitBytes);
    issues.push(...parsed.issues);
    files.push({ file, contentHash: hash(text), bytes: bytes(text), ...parsed });
  }
  const scopedDocs = [];
  const agentPaths = new Set();
  for (const file of files) {
    let dir = path.posix.dirname(file.file);
    while (dir !== '.') { agentPaths.add(`${dir}/AGENTS.md`); dir = path.posix.dirname(dir); }
  }
  for (const name of [...agentPaths].sort()) {
    try {
      const text = await safeRead(repo, name, policy.limits.maxContextBytes);
      if (sensitiveText(text)) { issues.push({ file: name, reason: 'sensitive_scoped_document' }); continue; }
      scopedDocs.push({ file: name, text });
    } catch (e) { if (e.code !== 'ENOENT') issues.push({ file: name, reason: e.code ?? 'scoped_document_read_failed' }); }
  }
  return { files, excluded, issues, scopedDocs, untrackedNotAllowed: paths.untracked.length - allowedUntracked.length };
}

export function resolveImport(file, specifier, files) {
  const available = new Set(files.map(f => f.file));
  if (!specifier.startsWith('.')) return null; // Aliases/package imports are never guessed.
  const relative = file.endsWith('.py') ? `${'../'.repeat(Math.max(0, (specifier.match(/^\.+/)?.[0].length ?? 1) - 1))}${specifier.replace(/^\.+/, '').replaceAll('.', '/')}` : specifier;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), relative));
  return [base, ...['.ts', '.tsx', '.js', '.mjs', '.py', '.dart', '/index.ts', '/index.js', '/__init__.py'].map(ext => `${base}${ext}`)].find(name => available.has(name)) ?? null;
}

export function contextFor(unit, inv, policy) {
  const own = inv.files.find(f => f.file === unit.file); const selected = []; const missing = [];
  const add = item => { if (!selected.some(x => x.file === item.file && x.kind === item.kind)) selected.push(item); };
  if (unit.symbol !== '<module>' && own.outline.trim()) add({ file: own.file, kind: 'module-outline', text: own.outline });
  for (const doc of inv.scopedDocs ?? []) if (unit.file.startsWith(`${path.posix.dirname(doc.file)}/`)) add({ ...doc, kind: 'scoped-architecture-document' });
  for (const imp of own.imports) {
    const resolved = resolveImport(unit.file, imp.specifier, inv.files);
    if (resolved) {
      const target = inv.files.find(f => f.file === resolved);
      // Declarations plus stable symbol headers; full bodies are not silently truncated.
      add({ file: resolved, kind: 'import-interface-outline', text: `${target.outline}\n${target.units.filter(u => u.symbol !== '<module>').map(u => ['interface_declaration', 'type_alias_declaration'].includes(u.kind) ? u.text : u.signature ?? u.text.split('\n')[0]).join('\n')}` });
    } else missing.push({ import: imp.specifier, reason: 'external_or_unresolved_import' });
  }
  if (/^[\w$]+$/.test(unit.symbol)) {
    const name = new RegExp(`\\b${unit.symbol.replace(/[$]/g, '\\$&')}\\s*\\(`);
    for (const file of inv.files) for (const caller of file.units) {
      if (caller.id !== unit.id && caller.symbol !== '<module>' && name.test(caller.text)) add({ file: caller.file, kind: `caller:${caller.id}`, text: caller.text });
    }
  }
  for (const name of policy.contextFiles) {
    const file = inv.files.find(f => f.file === name);
    if (file) add({ file: name, kind: 'explicit-context', text: file.units.map(u => u.text).join('\n') });
    else missing.push({ file: name, reason: 'explicit_context_unavailable' });
  }
  selected.sort((a, b) => `${a.file}:${a.kind}`.localeCompare(`${b.file}:${b.kind}`));
  let used = 0; const included = [];
  for (const item of selected) {
    if (used + bytes(item.text) > policy.limits.maxContextBytes) missing.push({ file: item.file, kind: item.kind, reason: 'context_budget_exceeded' });
    else { included.push(item); used += bytes(item.text); }
  }
  return { selected: included, missing, method: 'relative-import outlines + lexical caller candidates + explicit context; not a type-resolved call graph' };
}

export function structuralFindings(inv, policy) {
  const findings = [];
  for (const file of inv.files) for (const layer of policy.layers.filter(layer => matches(file.file, layer.files))) {
    for (const imp of file.imports) {
      const resolved = resolveImport(file.file, imp.specifier, inv.files);
      const target = resolved ?? imp.specifier;
      const excepted = policy.exceptions.some(e => matches(file.file, e.files) && (e.rules.includes('layer-import') || e.rules.includes('*')));
      if (!excepted && !matches(target, layer.allowImports)) findings.push({ id: hash({ file: file.file, layer: layer.name, import: target }), file: file.file, startLine: imp.line, endLine: imp.line, rule: 'layer-import', title: `依存規約 ${layer.name} に違反するimport`, direction: 'allowImportsの許可先へ依存を合わせる。', snippet: imp.specifier, confidence: 1, source: 'local-static', evidence: { layer: layer.name, target, allowImports: layer.allowImports } });
    }
  }
  return findings;
}
