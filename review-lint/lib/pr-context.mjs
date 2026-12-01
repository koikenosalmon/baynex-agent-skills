import { git } from './git.mjs';
import { resolveImport } from './inventory.mjs';
import { parseUnits, sourceExtension } from './parser.mjs';
import { generatedPath, matches, secretPath, sensitiveText } from './safety.mjs';
import { LintError } from './util.mjs';

function approvedContext(file, document, paths = []) {
  return paths.some(path => path.endsWith('/') ? document && file.startsWith(path) : file === path);
}

// Optional context can be omitted with a reason. A requested contract must be
// allowlisted by the trusted checkout and loaded from a regular blob in head,
// or the caller stops before sending any review request.
export function prContext(repo, head, policy, evidence = [], requested = []) {
  const selected = [], missing = [];
  let remaining = Math.min(policy.limits.maxContextBytes, 16384);
  const optional = (policy.prReferencedContracts ?? []).map(file => ({ file }));
  const direct = evidence.flatMap(item => referencedContracts(item, optional));
  for (const file of new Set([...requested, ...direct, ...policy.contextFiles])) {
    const required = requested.includes(file);
    const unavailable = reason => {
      if (required) throw new LintError('review_' + reason, 'A requested contract could not be included');
      missing.push({ file, reason });
    };
    const document = /\.(?:md|json)$/i.test(file);
    if (required && !approvedContext(file, document, policy.prContextPaths)) {
      unavailable('context_not_approved');
    }
    const allowedType = sourceExtension.test(file) || (required && document);
    if (!allowedType || secretPath(file) || sensitiveText(file) || generatedPath(file) ||
        !matches(file, policy.include) || matches(file, policy.exclude) || /(^\/|\\|[\x00-\x1f]|(?:^|\/)\.\.?(?:\/|$))/.test(file)) {
      if (required) unavailable('context_path_excluded');
      else missing.push({ reason: 'context_path_excluded' });
      continue;
    }
    const row = git(repo, ['--literal-pathspecs', 'ls-tree', '-z', head, '--', file]);
    const entry = /^(?:100644|100755) blob ([a-f0-9]{40})\t/.exec(row);
    if (!entry) { unavailable('context_not_regular_or_missing'); continue; }
    const size = Number(git(repo, ['cat-file', '-s', entry[1]]));
    if (size > Math.min(8192, remaining, policy.limits.maxFileBytes)) {
      unavailable('context_budget_exceeded'); continue;
    }
    const text = git(repo, ['cat-file', 'blob', entry[1]]);
    if (text.includes('\0') || text.includes('\uFFFD') || sensitiveText(text) ||
        /^.{0,200}(@generated|generated file|do not edit)/im.test(text.slice(0, 1000))) {
      unavailable('context_content_excluded'); continue;
    }
    selected.push({ file, text });
    remaining -= size;
  }
  return { selected, missing };
}

// Pair small hunks without diff markers so a removed guard cannot be mistaken
// for a check still present in the candidate. Never join disjoint hunks.
export function smallHunkVersions(patch) {
  if (Buffer.byteLength(patch) > 4096) return undefined;
  const hunks = [];
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@ ')) {
      hunks.push({ range: line.split('@@')[1].trim(), base: [], head: [] });
      continue;
    }
    const hunk = hunks.at(-1);
    if (!hunk) continue;
    if (line.startsWith(' ') || line.startsWith('-')) hunk.base.push(line.slice(1));
    if (line.startsWith(' ') || line.startsWith('+')) hunk.head.push(line.slice(1));
  }
  return hunks;
}

// Resolve only imports actually visible in a candidate hunk. Partial snippets,
// aliases and absent declarations cannot establish a dependency.
export function referencedContracts(item, selected) {
  if (!selected.length) return [];
  const hunks = item.hunkVersions ?? smallHunkVersions(item.patch ?? '') ?? [];
  const paths = new Set();
  for (const { head } of hunks) {
    const { imports } = parseUnits(item.file, head.join('\n'), 8192);
    for (const { specifier } of imports) {
      const file = resolveImport(item.file, specifier, selected);
      if (file) paths.add(file);
    }
  }
  return [...paths];
}
