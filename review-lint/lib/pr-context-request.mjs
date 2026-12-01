import { LintError } from './util.mjs';

export function validateContextPaths(paths) {
  if (!Array.isArray(paths) || paths.length > 8 || paths.some(file => typeof file !== 'string' ||
      file.length > 200 || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/.test(file))) {
    throw new LintError('review_context_invalid', 'Expected up to eight literal repository-relative contract paths');
  }
  return [...new Set(paths)];
}

export function contextPathsFromPrBody(body) {
  const sections = (body ?? '').replaceAll('\r\n', '\n').split(/^## Decisions review context[ \t]*$/m);
  if (sections.length === 1) return [];
  const section = sections.length === 2 && sections[1].split(/^#{1,6}[ \t]/m, 1)[0].trim();
  return validateContextPaths(section ? section.split('\n').map(line => /^- `([^`]+)`[ \t]*$/.exec(line)?.[1]) : null);
}
