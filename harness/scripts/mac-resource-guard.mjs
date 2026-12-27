#!/usr/bin/env node
/**
 * Baynex Common Harness — Mac mini Resource Guard & Simulator Cleanup CLI
 *
 * Prevents swap exhaustion and CPU/RAM thrashing on shared macOS build/test hosts by:
 *   1. Enforcing cross-project concurrency limits per heavy slot (flutter-analyze, android-build, ios-build, video-render)
 *   2. Checking macOS swap pressure before admitting heavy local tasks (fail-closed with exit 75)
 *   3. Safely shutting down idle booted iOS Simulators when no active Simulator/native build lock is held
 *
 * Zero external dependencies. Portable across all Baynex-managed repositories.
 */
import { execFile, spawn } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const EXIT_LOCK_TIMEOUT = 74;
export const EXIT_MEMORY_PRESSURE = 75;

export const DEFAULT_SLOTS = Object.freeze({
  'flutter-analyze': { maxParallel: 1, minFreeSwapMb: 512 },
  'android-build': { maxParallel: 1, minFreeSwapMb: 1536 },
  'ios-build': { maxParallel: 1, minFreeSwapMb: 1536 },
  'video-render': { maxParallel: 1, minFreeSwapMb: 1536 },
});

const SLOT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function parseSwapUsage(text) {
  if (typeof text !== 'string') return null;
  const totalMatch = /total\s*=\s*([0-9]+(?:\.[0-9]+)?)([MGK]?)/i.exec(text);
  const usedMatch = /used\s*=\s*([0-9]+(?:\.[0-9]+)?)([MGK]?)/i.exec(text);
  const freeMatch = /free\s*=\s*([0-9]+(?:\.[0-9]+)?)([MGK]?)/i.exec(text);
  if (!totalMatch || !usedMatch || !freeMatch) return null;
  const toMb = (val, unit) => {
    const num = Number(val);
    const u = (unit || 'M').toUpperCase();
    if (u === 'G') return num * 1024;
    if (u === 'K') return num / 1024;
    return num;
  };
  const totalMb = Number(toMb(totalMatch[1], totalMatch[2]).toFixed(1));
  const usedMb = Number(toMb(usedMatch[1], usedMatch[2]).toFixed(1));
  const freeMb = Number(toMb(freeMatch[1], freeMatch[2]).toFixed(1));
  return {
    totalMb,
    usedMb,
    freeMb,
    usedPercent: totalMb > 0 ? Number(((usedMb / totalMb) * 100).toFixed(1)) : 0,
  };
}

export function defaultLockRoot(env = process.env) {
  if (typeof env.BAYNEX_MAC_GUARD_LOCK_DIR === 'string' && env.BAYNEX_MAC_GUARD_LOCK_DIR.trim()) {
    return resolve(env.BAYNEX_MAC_GUARD_LOCK_DIR.trim());
  }
  if (typeof env.MAC_MINI_SSD_ARTIFACTS === 'string' && env.MAC_MINI_SSD_ARTIFACTS.trim()) {
    return join(resolve(env.MAC_MINI_SSD_ARTIFACTS.trim()), 'mac-resource-locks');
  }
  return join(tmpdir(), 'baynex-mac-resource-locks');
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export async function readSwapUsage({ platform = process.platform, exec = execFileAsync } = {}) {
  if (platform !== 'darwin') return null;
  try {
    const { stdout } = await exec('/usr/sbin/sysctl', ['vm.swapusage'], { encoding: 'utf8', timeout: 5000 });
    return parseSwapUsage(stdout);
  } catch {
    try {
      const { stdout } = await exec('sysctl', ['vm.swapusage'], { encoding: 'utf8', timeout: 5000 });
      return parseSwapUsage(stdout);
    } catch {
      return null;
    }
  }
}

export async function listBootedSimulators({ platform = process.platform, exec = execFileAsync } = {}) {
  if (platform !== 'darwin') return [];
  try {
    const { stdout } = await exec('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8', timeout: 10_000 });
    const parsed = JSON.parse(stdout || '{}');
    const devices = [];
    for (const [runtime, entries] of Object.entries(parsed.devices || {})) {
      for (const dev of Array.isArray(entries) ? entries : []) {
        if (dev?.state === 'Booted' && typeof dev.udid === 'string') {
          devices.push({ udid: dev.udid, name: dev.name || dev.udid, runtime });
        }
      }
    }
    return devices;
  } catch {
    return [];
  }
}

async function readActiveExternalLockOwner(lockDir, processAlive = isProcessAlive) {
  try {
    const raw = await readFile(join(lockDir, 'owner.json'), 'utf8');
    const owner = JSON.parse(raw);
    if (owner && typeof owner === 'object') {
      const pid = Number.isInteger(owner.pid) ? owner.pid : Number.isInteger(owner.ownerPid) ? owner.ownerPid : null;
      if (pid === null || processAlive(pid)) {
        return { active: true, lockDir, owner };
      }
    }
    return { active: false, stale: true, lockDir, owner };
  } catch {
    return { active: false, lockDir, owner: null };
  }
}

export async function detectActiveSimulatorLocks({ env = process.env, processAlive = isProcessAlive } = {}) {
  const candidates = [];
  if (typeof env.MAC_MINI_SSD_ARTIFACTS === 'string' && env.MAC_MINI_SSD_ARTIFACTS.trim()) {
    const base = resolve(env.MAC_MINI_SSD_ARTIFACTS.trim());
    candidates.push(join(base, 'mobile-e2e', 'simulator.lock'));
    candidates.push(join(base, 'current-native-e2e-execution', 'active.lock'));
  }
  const active = [];
  for (const lockDir of candidates) {
    const status = await readActiveExternalLockOwner(lockDir, processAlive);
    if (status.active) active.push(status);
  }
  return active;
}

export async function cleanupIdleSimulators({
  dryRun = false,
  force = false,
  platform = process.platform,
  env = process.env,
  exec = execFileAsync,
  processAlive = isProcessAlive,
} = {}) {
  if (platform !== 'darwin') {
    return { ok: true, skipped: true, reason: 'non_darwin', booted: [], shutdown: [], activeLocks: [] };
  }
  const activeLocks = force ? [] : await detectActiveSimulatorLocks({ env, processAlive });
  const booted = await listBootedSimulators({ platform, exec });
  if (activeLocks.length > 0) {
    return {
      ok: true,
      skipped: true,
      reason: 'active_simulator_or_build_lock',
      booted,
      shutdown: [],
      activeLocks,
    };
  }
  if (booted.length === 0) {
    return { ok: true, skipped: false, reason: 'no_booted_simulators', booted: [], shutdown: [], activeLocks: [] };
  }
  const shutdown = [];
  const errors = [];
  for (const device of booted) {
    if (dryRun) {
      shutdown.push({ ...device, action: 'would_shutdown' });
      continue;
    }
    try {
      await exec('xcrun', ['simctl', 'shutdown', device.udid], { encoding: 'utf8', timeout: 30_000 });
      shutdown.push({ ...device, action: 'shutdown' });
    } catch (error) {
      errors.push({ udid: device.udid, name: device.name, error: error?.code || 'shutdown_failed' });
    }
  }
  return {
    ok: errors.length === 0,
    skipped: false,
    dryRun,
    booted,
    shutdown,
    errors,
    activeLocks: [],
  };
}

export async function acquireSlotLease({
  lockRoot,
  slot,
  maxParallel = 1,
  waitMs = 120_000,
  pollMs = 1000,
  owner = {},
  processAlive = isProcessAlive,
  now = () => Date.now(),
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
} = {}) {
  if (!SLOT_RE.test(slot || '')) throw new Error(`invalid_slot:${slot}`);
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 16) {
    throw new Error(`invalid_max_parallel:${maxParallel}`);
  }
  const slotDir = join(lockRoot, slot);
  await mkdir(slotDir, { recursive: true });

  const deadline = now() + Math.max(0, waitMs);
  for (;;) {
    for (let index = 0; index < maxParallel; index++) {
      const candidate = join(slotDir, `slot-${index}.lock`);
      try {
        await mkdir(candidate);
        const metadata = {
          slot,
          index,
          pid: process.pid,
          cwd: process.cwd(),
          startedAt: new Date(now()).toISOString(),
          ...owner,
        };
        await writeFile(join(candidate, 'owner.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
        let released = false;
        return {
          lockDir: candidate,
          index,
          metadata,
          release: async () => {
            if (released) return;
            released = true;
            await rm(candidate, { recursive: true, force: true });
          },
        };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        // Reap stale lock if owner PID is demonstrably dead.
        try {
          const raw = await readFile(join(candidate, 'owner.json'), 'utf8');
          const existing = JSON.parse(raw);
          if (Number.isInteger(existing?.pid) && !processAlive(existing.pid)) {
            await rm(candidate, { recursive: true, force: true });
            index--;
          }
        } catch {
          // Owner file may still be in flight; leave it alone and check next slot/poll.
        }
      }
    }
    if (now() >= deadline) {
      const holders = await listSlotHolders(slotDir, processAlive);
      const err = new Error(`mac_guard_slot_busy:${slot}`);
      err.code = 'mac_guard_slot_busy';
      err.holders = holders;
      throw err;
    }
    await sleep(Math.min(pollMs, Math.max(50, deadline - now())));
  }
}

export async function listSlotHolders(slotDir, processAlive = isProcessAlive) {
  const entries = await readdir(slotDir).catch(() => []);
  const holders = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.lock')) continue;
    try {
      const owner = JSON.parse(await readFile(join(slotDir, name), 'utf8').catch(() => readFile(join(slotDir, name, 'owner.json'), 'utf8')));
      holders.push({
        lock: name,
        alive: Number.isInteger(owner?.pid) ? processAlive(owner.pid) : null,
        ...owner,
      });
    } catch {
      holders.push({ lock: name, alive: null });
    }
  }
  return holders;
}

export async function inspectGuardStatus({
  lockRoot = defaultLockRoot(),
  platform = process.platform,
  env = process.env,
  exec = execFileAsync,
  processAlive = isProcessAlive,
} = {}) {
  const [swap, bootedSimulators, externalLocks] = await Promise.all([
    readSwapUsage({ platform, exec }),
    listBootedSimulators({ platform, exec }),
    detectActiveSimulatorLocks({ env, processAlive }),
  ]);
  const slotNames = await readdir(lockRoot).catch(() => []);
  const slots = {};
  for (const slot of slotNames.sort()) {
    const holders = await listSlotHolders(join(lockRoot, slot), processAlive);
    if (holders.length) slots[slot] = holders;
  }
  return {
    ok: true,
    platform,
    lockRoot,
    swap,
    bootedSimulators,
    externalSimulatorLocks: externalLocks,
    slots,
  };
}

export function parseGuardArgs(argv) {
  const sepIndex = argv.indexOf('--');
  const head = sepIndex === -1 ? argv : argv.slice(0, sepIndex);
  const commandArgs = sepIndex === -1 ? [] : argv.slice(sepIndex + 1);
  const subcommand = head[0] || 'status';
  const flags = {};
  for (let i = 1; i < head.length; i++) {
    const token = head[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq !== -1) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      const next = head[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { subcommand, flags, commandArgs };
}

function runChild(program, args, { env = process.env } = {}) {
  return new Promise((resolveExit, reject) => {
    const child = spawn(program, args, { stdio: 'inherit', env });
    const forward = (signal) => {
      try { child.kill(signal); } catch {}
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    child.once('error', (error) => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      reject(error);
    });
    child.once('close', (code, signal) => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      resolveExit(signal ? 128 : (code ?? 1));
    });
  });
}

export async function main(argv, deps = {}) {
  const env = deps.env || process.env;
  const platform = deps.platform || process.platform;
  const exec = deps.exec || execFileAsync;
  const out = deps.out || ((text) => process.stdout.write(`${text}\n`));
  const err = deps.err || ((text) => process.stderr.write(`${text}\n`));
  const { subcommand, flags, commandArgs } = parseGuardArgs(argv);
  const lockRoot = typeof flags['lock-dir'] === 'string' ? resolve(flags['lock-dir']) : defaultLockRoot(env);

  if (subcommand === 'status') {
    const report = await inspectGuardStatus({ lockRoot, platform, env, exec });
    out(JSON.stringify(report, null, 2));
    return 0;
  }

  if (subcommand === 'cleanup-simulators') {
    const result = await cleanupIdleSimulators({
      dryRun: Boolean(flags['dry-run']),
      force: Boolean(flags.force),
      platform,
      env,
      exec,
    });
    out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  if (subcommand === 'run') {
    const slot = typeof flags.slot === 'string' ? flags.slot : 'flutter-analyze';
    const preset = DEFAULT_SLOTS[slot] || { maxParallel: 1, minFreeSwapMb: 512 };
    const maxParallel = flags['max-parallel'] !== undefined ? Number(flags['max-parallel']) : preset.maxParallel;
    const waitSec = flags['wait-sec'] !== undefined ? Number(flags['wait-sec']) : 180;
    const minFreeSwapMb = flags['min-free-swap-mb'] !== undefined
      ? Number(flags['min-free-swap-mb'])
      : (env.BAYNEX_MAC_GUARD_MIN_FREE_SWAP_MB !== undefined ? Number(env.BAYNEX_MAC_GUARD_MIN_FREE_SWAP_MB) : preset.minFreeSwapMb);
    const cleanupSimulatorsAfter = Boolean(flags['cleanup-simulators']);

    if (!commandArgs.length) {
      err('mac-resource-guard: missing command after --');
      return 2;
    }

    if (platform === 'darwin' && Number.isFinite(minFreeSwapMb) && minFreeSwapMb > 0) {
      const isSwapPressured = (info) => Boolean(info && info.totalMb > 0 && info.freeMb < minFreeSwapMb);
      const swap = await readSwapUsage({ platform, exec });
      if (isSwapPressured(swap)) {
        // Attempt idle simulator cleanup once before failing closed on swap pressure.
        await cleanupIdleSimulators({ platform, env, exec });
        const rechecked = await readSwapUsage({ platform, exec });
        if (isSwapPressured(rechecked)) {
          err(JSON.stringify({
            error: 'mac_memory_pressure',
            slot,
            freeSwapMb: rechecked.freeMb,
            minFreeSwapMb,
            usedPercent: rechecked.usedPercent,
          }));
          return EXIT_MEMORY_PRESSURE;
        }
      }
    }

    let lease;
    try {
      lease = await acquireSlotLease({
        lockRoot,
        slot,
        maxParallel,
        waitMs: Math.max(0, waitSec) * 1000,
        owner: { command: commandArgs.slice(0, 4).join(' ') },
      });
    } catch (error) {
      if (error?.code === 'mac_guard_slot_busy') {
        err(JSON.stringify({ error: 'mac_guard_slot_busy', slot, holders: error.holders || [] }));
        return EXIT_LOCK_TIMEOUT;
      }
      throw error;
    }

    try {
      const runner = deps.runChild || runChild;
      return await runner(commandArgs[0], commandArgs.slice(1), { env });
    } finally {
      await lease.release();
      if (cleanupSimulatorsAfter) {
        await cleanupIdleSimulators({ platform, env, exec }).catch(() => {});
      }
    }
  }

  err(`Usage: mac-resource-guard.mjs <status|cleanup-simulators|run> [options] [-- <command...>]`);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`mac-resource-guard: ${error?.message || error}\n`);
      process.exitCode = 1;
    },
  );
}
