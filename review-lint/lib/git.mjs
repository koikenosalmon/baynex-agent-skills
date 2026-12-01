import { execFileSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { hash, LintError } from './util.mjs';

export function git(repo, args) {
  // Never invoke a shell, repository scripts, external diff, filters or hooks.
  try { return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch { throw new LintError('git_failed', `Read-only Git operation failed: ${args[0]}`); }
}
export async function repository(requested) {
  const input = await realpath(requested);
  const root = await realpath(git(input, ['rev-parse', '--show-toplevel']).trim());
  const common = await realpath(path.resolve(root, git(root, ['rev-parse', '--git-common-dir']).trim()));
  const gitdir = await realpath(path.resolve(root, git(root, ['rev-parse', '--git-dir']).trim()));
  return { root, repoId: hash(common), cursorId: hash({ root, gitdir }) };
}
export function inventoryPaths(repo) {
  const tracked = new Set(git(repo, ['ls-files', '--cached', '-z']).split('\0').filter(Boolean));
  const untracked = git(repo, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return { tracked: [...tracked].sort(), untracked: untracked.sort() };
}
