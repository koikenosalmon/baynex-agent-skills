import { mkdir, rmdir, writeFile, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicJSON, readJSON, LintError } from './util.mjs';

export class Store {
  constructor(base, identity, simulation) {
    this.root = path.join(base, simulation ? `simulation-${simulation}` : 'live', identity.repoId);
    this.cursor = path.join(this.root, 'worktrees', identity.cursorId);
    this.lock = path.join(this.cursor, 'lock');
  }
  async acquire() {
    await mkdir(this.cursor, { recursive: true, mode: 0o700 });
    try { await mkdir(this.lock); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Never silently steal a lock after a crash. The owner can inspect/remove it.
      throw new LintError('state_locked', 'Another review owns this worktree state; inspect the lock before removing a stale lock', { lock: this.lock });
    }
    await writeFile(path.join(this.lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  }
  async release() { await unlink(path.join(this.lock, 'owner.json')); await rmdir(this.lock); }
  baseline() { return readJSON(path.join(this.cursor, 'baseline.json'), null); }
  saveBaseline(baseline) { return atomicJSON(path.join(this.cursor, 'baseline.json'), baseline); }
  cache(key) { return readJSON(path.join(this.root, 'results', `${key}.json`), null); }
  saveCache(key, value) { return atomicJSON(path.join(this.root, 'results', `${key}.json`), value); }
  journal() { return readJSON(path.join(this.cursor, 'journal.json'), { version: 1, requests: {} }); }
  saveJournal(journal) { return atomicJSON(path.join(this.cursor, 'journal.json'), journal); }
  saveReport(report) { return atomicJSON(path.join(this.cursor, 'last-report.json'), report); }
  lastReport() { return readJSON(path.join(this.cursor, 'last-report.json'), null); }
}
