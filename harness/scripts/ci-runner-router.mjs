#!/usr/bin/env node
/**
 * Baynex Common Harness — CI runner router
 *
 * Sends light, change-scoped CI jobs to the Mac mini while it has room and leaves them on Ubicloud otherwise.
 * It measures CPU, memory, external SSD latency and running jobs once a minute, then publishes the answer as the repository
 * variable CI_LIGHT_RUNNER. Workflows read it without any extra job:
 *
 *   runs-on: ${{ fromJSON(vars.CI_LIGHT_RUNNER || '["ubicloud-standard-2"]') }}
 *
 * The variable exists only while the Mac mini may take work. Deleting it is the safe state, so a missing measurement or an
 * offline runner falls back to the small Ubicloud runner written in the workflow itself. Only a host that dies between two
 * ticks leaves the variable behind; delete it by hand then (harness/CI_COST_GUARD_GUIDE.md).
 * A repository entry may name another variable (`"variable": "CI_TRUSTED_RUNNER"`), so jobs that hold secrets get their own runners.
 * Scheduled jobs must not use it: they name the Mac mini directly. Zero external dependencies.
 */
import { execFile } from 'node:child_process';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const VARIABLE = 'CI_LIGHT_RUNNER';
export const DEFAULT_THRESHOLDS = Object.freeze({
  // Above any of these the Mac mini is busy and new light jobs stay on Ubicloud.
  maxCpuPercent: 70,
  maxLoadPerCpu: 0.9,
  minMemoryFreePercent: 25,
  maxSwapUsedMb: 4096,
  maxSsdLatencyMs: 40,
  maxRunningJobs: 3,
  minIdleRunners: 1,
  // One bad sample is enough to leave; coming back needs this many good ones in a row, so the answer does not flap.
  goodSamplesToReturn: 3,
});
const HISTORY = 240;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const VARIABLE_NAME = /^CI_[A-Z][A-Z0-9_]{0,60}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** One route per repository and variable; the default variable keeps the bare repository name. */
const routeKey = ({ repository, variable = VARIABLE }) => variable === VARIABLE ? repository : `${repository}#${variable}`;

export function loadRouterConfig(raw) {
  const config = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const thresholds = { ...DEFAULT_THRESHOLDS, ...config?.thresholds };
  if (config?.version !== 1 || typeof config.ssdPath !== 'string' || !path.isAbsolute(config.ssdPath)
    || !Array.isArray(config.repositories) || !config.repositories.length
    || config.repositories.some(item => !REPOSITORY.test(item?.repository ?? '') || !Array.isArray(item.runnerLabels)
      || !item.runnerLabels.includes('self-hosted') || !item.runnerLabels.some(label => label.startsWith('mac-mini'))
      || !item.runnerLabels.every(label => LABEL.test(label)) || !VARIABLE_NAME.test(item.variable ?? VARIABLE))
    || new Set(config.repositories.map(routeKey)).size !== config.repositories.length
    || Object.keys(thresholds).some(key => !Object.hasOwn(DEFAULT_THRESHOLDS, key) || number(thresholds[key]) === null || thresholds[key] < 0)) {
    throw new Error('invalid_router_config');
  }
  return { ...config, thresholds };
}

/** Why the Mac mini cannot take a job now. A value that could not be measured is a reason, never a pass. */
export function busyReasons(sample, thresholds = DEFAULT_THRESHOLDS) {
  const checks = [
    ['cpu', sample.cpuPercent, value => value <= thresholds.maxCpuPercent],
    ['load', sample.loadPerCpu, value => value <= thresholds.maxLoadPerCpu],
    ['memory', sample.memoryFreePercent, value => value >= thresholds.minMemoryFreePercent],
    ['swap', sample.swapUsedMb, value => value <= thresholds.maxSwapUsedMb],
    ['ssd', sample.ssdLatencyMs, value => value <= thresholds.maxSsdLatencyMs],
    ['jobs', sample.runningJobs, value => value <= thresholds.maxRunningJobs],
    ['runners', sample.idleRunners, value => value >= thresholds.minIdleRunners],
  ];
  return checks.flatMap(([name, value, fits]) => number(value) === null ? [`${name}_unmeasured`] : fits(value) ? [] : [`${name}_busy`]);
}

/** Next routing state. Leaves at once, returns only after a run of good samples. */
export function decideRoute(previous, sample, thresholds = DEFAULT_THRESHOLDS) {
  const reasons = busyReasons(sample, thresholds);
  const goodSamples = reasons.length ? 0 : Math.min((previous?.goodSamples ?? 0) + 1, thresholds.goodSamplesToReturn);
  const stay = previous?.target === 'mac-mini' && !reasons.length;
  return { target: stay || goodSamples >= thresholds.goodSamplesToReturn ? 'mac-mini' : 'paid', goodSamples, reasons };
}

const run = async (command, args) => (await exec(command, args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
const attempt = async read => { try { return await read(); } catch { return null; } };

/** Median of a few 4 KB writes that reach the device. A stalled disk shows here long before free space or CPU do. */
export function probeSsd(directory, { rounds = 5, now = () => performance.now() } = {}) {
  const file = path.join(directory, `.ci-router-probe-${process.pid}`);
  const block = Buffer.alloc(4096, 1);
  const samples = [];
  try {
    for (let round = 0; round < rounds; round++) {
      const started = now();
      const handle = openSync(file, 'w', 0o600);
      try { writeSync(handle, block); fsyncSync(handle); } finally { closeSync(handle); }
      samples.push(now() - started);
      // One very slow answer already says enough; do not queue more writes behind it.
      if (samples.at(-1) > 1000) return samples.at(-1);
    }
  } finally { try { unlinkSync(file); } catch { /* nothing was written */ } }
  return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
}

async function cpuPercent(wait = 1000) {
  const read = () => cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, total: sum.total + Object.values(times).reduce((a, b) => a + b, 0) }), { idle: 0, total: 0 });
  const before = read();
  await new Promise(resolve => setTimeout(resolve, wait));
  const after = read();
  return after.total > before.total ? 100 * (1 - (after.idle - before.idle) / (after.total - before.total)) : null;
}

export async function measureHost(ssdPath, { command = run, probe = probeSsd, cpu = cpuPercent } = {}) {
  const [busy, memory, swap, processes] = await Promise.all([
    attempt(cpu),
    attempt(async () => Number(/free percentage:\s*(\d+)%/.exec(await command('/usr/bin/memory_pressure', ['-Q']))[1])),
    attempt(async () => {
      const [, value, unit] = /used\s*=\s*([\d.]+)([KMG])/.exec(await command('/usr/sbin/sysctl', ['vm.swapusage']));
      return Number(value) * { K: 1 / 1024, M: 1, G: 1024 }[unit];
    }),
    // Every GitHub Actions job on this machine, of any repository, has one Runner.Worker.
    attempt(async () => (await command('/bin/ps', ['-axo', 'command='])).split('\n').filter(line => /\/Runner\.Worker(?:\s|$)/.test(line)).length),
  ]);
  const round = value => number(value) === null ? null : Math.round(value * 10) / 10;
  return { cpuPercent: round(busy), loadPerCpu: Math.round(100 * loadavg()[0] / cpus().length) / 100, memoryFreePercent: round(memory),
    swapUsedMb: round(swap), ssdLatencyMs: round(await attempt(async () => probe(ssdPath))), runningJobs: processes };
}

export async function countIdleRunners(repository, labels, api) {
  const { runners } = JSON.parse(await api(['api', `repos/${repository}/actions/runners?per_page=100`]));
  return runners.filter(runner => runner.status === 'online' && !runner.busy
    && labels.every(label => runner.labels.some(item => item.name === label))).length;
}

const missing = error => /HTTP 404|Not Found/.test(`${error?.stderr ?? ''}${error?.message ?? ''}`);
/** Makes the repository variable say what was decided. Absent means "stay on the paid runner of the workflow". */
export async function publishRoute({ repository, variable = VARIABLE, target, labels, api }) {
  const url = `repos/${repository}/actions/variables`;
  if (target !== 'mac-mini') {
    try { await api(['api', '--method', 'DELETE', `${url}/${variable}`]); } catch (error) { if (!missing(error)) throw error; }
    return;
  }
  const value = JSON.stringify(labels);
  try { await api(['api', '--method', 'PATCH', `${url}/${variable}`, '-f', `name=${variable}`, '-f', `value=${value}`]); }
  catch (error) {
    if (!missing(error)) throw error;
    await api(['api', '--method', 'POST', url, '-f', `name=${variable}`, '-f', `value=${value}`]);
  }
}

async function readState(file) { return await attempt(async () => JSON.parse(await readFile(file, 'utf8'))) ?? {}; }
async function writeState(file, value) {
  await writeFile(`${file}.tmp`, `${JSON.stringify(value)}\n`);
  await rename(`${file}.tmp`, file);
}

/** One measurement and, when the answer changed or was never confirmed, one update per repository. */
export async function routerTick({ config, state, api, measure = measureHost, now = () => new Date() }) {
  await mkdir(state, { recursive: true });
  const stateFile = path.join(state, 'state.json');
  const previous = await readState(stateFile);
  const host = await measure(config.ssdPath);
  const repositories = {};
  for (const route of config.repositories) {
    const { repository, variable, runnerLabels } = route, key = routeKey(route);
    const before = previous.repositories?.[key];
    const idleRunners = await attempt(() => countIdleRunners(repository, runnerLabels, api));
    const decision = decideRoute(before, { ...host, idleRunners }, config.thresholds);
    let published = before?.published ?? null;
    let error = null;
    // Reconfirmed hourly: somebody may have edited the variable by hand.
    const due = published !== decision.target || !(now() - Date.parse(before?.publishedAt ?? '') < 3_600_000);
    let publishedAt = before?.publishedAt ?? null;
    if (due) {
      try { await publishRoute({ repository, variable, target: decision.target, labels: runnerLabels, api }); published = decision.target; publishedAt = now().toISOString(); }
      catch (failure) { published = null; error = String(failure?.stderr || failure?.message || 'publish_failed').trim().slice(0, 200); }
    }
    repositories[key] = { ...decision, idleRunners, published, publishedAt, ...(error ? { error } : {}) };
  }
  const record = { at: now().toISOString(), host, repositories };
  await writeState(stateFile, record);
  const log = path.join(state, 'history.jsonl');
  await appendFile(log, `${JSON.stringify(record)}\n`);
  if ((await stat(log)).size > 400_000) await writeFile(log, `${(await readFile(log, 'utf8')).trim().split('\n').slice(-HISTORY).join('\n')}\n`);
  return record;
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const option = name => { const index = rest.indexOf(name); return index < 0 ? null : rest[index + 1]; };
  if (command === 'probe') {
    console.log(JSON.stringify(await measureHost(option('--ssd') ?? process.cwd()), null, 2));
    return 0;
  }
  if (!['tick', 'status'].includes(command) || !option('--state')) {
    console.error('usage: ci-runner-router.mjs probe [--ssd <dir>] | tick --config <file> --state <dir> [--gh <path>] | status --state <dir>');
    return 64;
  }
  if (command === 'status') {
    const record = await readState(path.join(option('--state'), 'state.json'));
    console.log(JSON.stringify(record, null, 2));
    return Date.now() - Date.parse(record.at ?? '') < 10 * 60_000 && Object.values(record.repositories ?? {}).every(item => !item.error) ? 0 : 1;
  }
  const config = loadRouterConfig(readFileSync(option('--config'), 'utf8'));
  const gh = option('--gh') ?? 'gh';
  const record = await routerTick({ config, state: option('--state'), api: args => run(gh, args) });
  console.log(JSON.stringify(record));
  return Object.values(record.repositories).some(item => item.error) ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 70; });
}
