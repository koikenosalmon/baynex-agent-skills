import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import picomatch from 'picomatch';
import { LintError } from './util.mjs';

export const matches = (name, patterns) => patterns.some(pattern => picomatch.isMatch(name, pattern, { dot: true }));
export const secretPath = name => /(^|\/)(\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|credentials?[^/]*|secrets?[^/]*|id_(rsa|ed25519)|.*\.(pem|p12|pfx|key|keystore))$/i.test(name);
export const generatedPath = name => /(^|\/)(node_modules|vendor|\.git|\.dart_tool|\.next|\.gradle|\.venv|venv|build|dist|coverage|target|Pods|DerivedData|\.review-lint)(\/|$)/.test(name) || /(?:\.min\.[cm]?js|\.g\.(?:dart|cs)|\.freezed\.dart|\.generated\.[^.]+|\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(name);
const CREDENTIAL_TOKEN = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{20,})\b/;
const CREDENTIAL_ASSIGNMENT = /((?:password|api[_-]?key|client[_-]?secret|access[_-]?token|authorization)["']?\s*[=:]\s*["'])([^"'\s]{8,})(["'])/gi;
const PLACEHOLDER_VALUE = /^(?:op:\/\/|\$\{|<|YOUR_|REPLACE_|synthetic(?:-|$)|example(?:-|$))/i;
export const REDACTED_CREDENTIAL = '<redacted-credential-literal>';
export function sensitiveText(text) {
  if (CREDENTIAL_TOKEN.test(text)) return true;
  for (const match of text.matchAll(CREDENTIAL_ASSIGNMENT)) if (!PLACEHOLDER_VALUE.test(match[2])) return true;
  return false;
}
// One credential-shaped literal must not leave the whole pull request unreviewed. The value never leaves the
// runner; its position stays visible, so a hard-coded credential can still be judged.
export function redactSensitive(text) {
  const withoutKeys = text.replace(/(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)((?:(?:\\n|\r?\n)[-+ ]?\s*[A-Za-z0-9+/=]{16,})*)/g,
    (_, header, body) => REDACTED_CREDENTIAL + '\n'.repeat((body.match(/\n/g) || []).length));
  return withoutKeys.replace(new RegExp(CREDENTIAL_TOKEN.source, 'g'), REDACTED_CREDENTIAL)
    .replace(CREDENTIAL_ASSIGNMENT, (whole, before, value, after) => (PLACEHOLDER_VALUE.test(value) ? whole : before + REDACTED_CREDENTIAL + after));
}
export async function safeRead(repo, relative, limit) {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..') || relative.includes('\0')) throw new LintError('unsafe_path', 'Only repository-relative paths are allowed');
  if (secretPath(relative) || generatedPath(relative)) throw new LintError('protected_path', 'Credential/vendor/generated paths cannot be read as source or context', { file: relative });
  const target = path.resolve(repo, relative);
  let current = repo;
  for (const segment of relative.split('/')) {
    current = path.join(current, segment);
    if ((await lstat(current)).isSymbolicLink()) throw new LintError('symlink_excluded', 'Symlink content is never sent', { file: relative });
  }
  const root = await realpath(repo);
  const resolved = await realpath(target);
  if (!resolved.startsWith(`${root}${path.sep}`)) throw new LintError('outside_repository', 'Resolved file is outside repository');
  const stat = await lstat(target);
  if (!stat.isFile()) throw new LintError('not_regular_file', 'Not a regular file');
  if (stat.size > limit) throw new LintError('file_too_large', 'File exceeds explicit coverage limit', { file: relative, bytes: stat.size, limit });
  const buf = await readFile(target);
  if (buf.length > limit) throw new LintError('file_too_large', 'File grew beyond the explicit read limit', { file: relative, bytes: buf.length, limit });
  if (buf.includes(0) || buf.toString('utf8').includes('\ufffd')) throw new LintError('binary_excluded', 'Binary or invalid UTF-8 content excluded');
  return buf.toString('utf8');
}
