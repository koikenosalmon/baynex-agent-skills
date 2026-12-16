#!/usr/bin/env node
/**
 * Portable Node.js 24+ auto-detection wrapper for @mizchi/mutator + Vitest 5.
 *
 * Compatible with Node.js 20/22 as the launcher process so repositories whose main
 * test suite stays on Node 22 can invoke @mizchi/mutator cleanly without switching
 * their default Node version.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_NODE_MAJOR = 24;

export function parseNodeMajor(versionString) {
  const match = /^v?(\d+)\./.exec(String(versionString || '').trim());
  return match ? Number(match[1]) : null;
}

function probeNodeBinary(binPath) {
  if (!binPath || !existsSync(binPath)) return null;
  try {
    const version = execFileSync(binPath, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
    }).trim();
    const major = parseNodeMajor(version);
    if (major !== null && major >= MIN_NODE_MAJOR) {
      return { path: binPath, version, major };
    }
  } catch {
    return null;
  }
  return null;
}

function listMiseNodeCandidates(home) {
  const base = join(home, '.local/share/mise/installs/node');
  if (!existsSync(base)) return [];
  try {
    return readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, major: parseNodeMajor(entry.name) }))
      .filter((entry) => entry.major !== null && entry.major >= MIN_NODE_MAJOR)
      .sort((a, b) => {
        if (a.major === 24 && b.major !== 24) return -1;
        if (b.major === 24 && a.major !== 24) return 1;
        return b.name.localeCompare(a.name, undefined, { numeric: true });
      })
      .map((entry) => join(base, entry.name, 'bin/node'));
  } catch {
    return [];
  }
}

export function detectNode24({ env = process.env, currentExecPath = process.execPath, home = homedir() } = {}) {
  const candidates = [];
  if (env.BAYNEX_MUTATOR_NODE) candidates.push(env.BAYNEX_MUTATOR_NODE);
  candidates.push(currentExecPath);
  candidates.push(...listMiseNodeCandidates(home));
  candidates.push(
    '/opt/homebrew/opt/node@24/bin/node',
    '/opt/homebrew/opt/node@25/bin/node',
    '/opt/homebrew/opt/node@26/bin/node',
    '/opt/homebrew/opt/node/bin/node',
    '/usr/local/opt/node@24/bin/node',
    '/usr/local/opt/node/bin/node',
  );

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const probed = probeNodeBinary(candidate);
    if (probed) return probed;
  }
  return null;
}

export function resolveToolPaths(repoRoot) {
  const isolatedDir = join(repoRoot, 'tools/mutator');
  const hasIsolatedManifest = existsSync(join(isolatedDir, 'package.json'));
  const isolatedMutator = join(isolatedDir, 'node_modules/.bin/mutator');
  const isolatedVitest = join(isolatedDir, 'node_modules/.bin/vitest');
  const rootMutator = join(repoRoot, 'node_modules/.bin/mutator');
  const rootVitest = join(repoRoot, 'node_modules/.bin/vitest');

  if (existsSync(isolatedMutator)) {
    return {
      mode: 'isolated',
      toolDir: isolatedDir,
      mutatorBin: isolatedMutator,
      vitestBin: existsSync(isolatedVitest) ? isolatedVitest : rootVitest,
      installed: existsSync(isolatedMutator) && (existsSync(isolatedVitest) || existsSync(rootVitest)),
    };
  }
  if (existsSync(rootMutator)) {
    return {
      mode: 'root',
      toolDir: repoRoot,
      mutatorBin: rootMutator,
      vitestBin: rootVitest,
      installed: existsSync(rootMutator) && existsSync(rootVitest),
    };
  }
  return {
    mode: hasIsolatedManifest ? 'isolated' : 'root',
    toolDir: hasIsolatedManifest ? isolatedDir : repoRoot,
    mutatorBin: hasIsolatedManifest ? isolatedMutator : rootMutator,
    vitestBin: hasIsolatedManifest ? isolatedVitest : rootVitest,
    installed: false,
  };
}

export function resolveVitestConfig(repoRoot) {
  for (const name of [
    'tools/mutator/vitest.config.mutation.ts',
    'vitest.config.mutation.ts',
    'vitest.config.mutation.mts',
    'vitest.config.mutation.mjs',
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.mjs',
  ]) {
    if (existsSync(join(repoRoot, name))) return name;
  }
  return null;
}

function buildNodeEnv(nodeInfo) {
  const binDir = dirname(nodeInfo.path);
  return {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || ''}`,
  };
}

function printNode24Help() {
  console.error([
    `Error: @mizchi/mutator requires Node.js >= ${MIN_NODE_MAJOR}, but no Node.js ${MIN_NODE_MAJOR}+ binary was found.`,
    `Current Node.js: ${process.versions.node} (${process.execPath})`,
    'Install or expose Node.js 24+ via one of:',
    '  - mise install node@24',
    '  - brew install node@24  (or brew install node)',
    '  - BAYNEX_MUTATOR_NODE=/path/to/node24 node <script>',
  ].join('\n'));
}

function runCommand(command, args, { env, cwd }) {
  const res = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (res.error) {
    console.error(`Failed to run ${command}: ${res.error.message}`);
    return 1;
  }
  return res.status ?? 1;
}

export function runMutationCli(argv, { repoRoot = process.cwd() } = {}) {
  const [subcommand, ...rest] = argv;
  if (subcommand === '--help' || subcommand === '-h') {
    console.log([
      'Usage: mutation-loop.mjs [command] [args...]',
      '',
      'Commands:',
      '  doctor               Print detected Node.js 24+ and mutator/vitest status as JSON',
      '  install              Install isolated tools/mutator dependencies with Node.js 24+',
      '  vitest [args...]     Run the Vitest 5 mutation test suite',
      '  diff [ref] [args...] Run diff-driven mutation test (default ref: origin/main)',
      '  agent [ref] [args..] Run diff-driven agent JSON report (stdout=JSON, stderr=logs)',
      '  [mutator args...]    Pass through directly to @mizchi/mutator (e.g. --only <key>, accept <key> --reason ...)',
    ].join('\n'));
    return 0;
  }

  const nodeInfo = detectNode24();
  if (!nodeInfo) {
    printNode24Help();
    return 1;
  }

  const env = buildNodeEnv(nodeInfo);
  const tools = resolveToolPaths(repoRoot);
  const vitestConfig = resolveVitestConfig(repoRoot);

  if (subcommand === 'doctor') {
    const readVersion = (bin) => {
      if (!bin || !existsSync(bin)) return null;
      try {
        return execFileSync(nodeInfo.path, [bin, '--version'], { encoding: 'utf8', env, cwd: repoRoot }).trim();
      } catch {
        return null;
      }
    };
    const report = {
      ok: Boolean(nodeInfo && tools.installed),
      node: nodeInfo,
      mode: tools.mode,
      installed: tools.installed,
      mutatorVersion: readVersion(tools.mutatorBin),
      vitestVersion: readVersion(tools.vitestBin),
      configs: {
        mutator: existsSync(join(repoRoot, 'mutator.config.ts')) || existsSync(join(repoRoot, 'mutator.config.mjs')),
        vitest: vitestConfig,
      },
    };
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (subcommand === 'install') {
    const hasLock = existsSync(join(tools.toolDir, 'package-lock.json'));
    const npmCmd = join(dirname(nodeInfo.path), 'npm');
    const npmBin = existsSync(npmCmd) ? npmCmd : 'npm';
    const npmArgs = hasLock
      ? ['ci', '--prefix', tools.toolDir, '--ignore-scripts', '--no-audit', '--no-fund', ...rest]
      : ['install', '--prefix', tools.toolDir, '--ignore-scripts', '--no-audit', '--no-fund', ...rest];
    return runCommand(npmBin, npmArgs, { env, cwd: repoRoot });
  }

  if (!tools.installed) {
    console.error([
      `Error: @mizchi/mutator / vitest not installed (expected in ${tools.mode === 'isolated' ? 'tools/mutator/node_modules' : 'node_modules'}).`,
      tools.mode === 'isolated'
        ? 'Run `npm run mutation:install` (or `node .baynex/harness/scripts/mutation-loop.mjs install`) once.'
        : 'Install with `npm install -D @mizchi/mutator vitest` using Node.js 24+.',
    ].join('\n'));
    return 1;
  }

  if (subcommand === 'vitest') {
    const args = [tools.vitestBin, 'run'];
    if (vitestConfig) args.push('--config', vitestConfig);
    args.push(...rest);
    return runCommand(nodeInfo.path, args, { env, cwd: repoRoot });
  }

  if (subcommand === 'diff') {
    const hasRef = rest[0] && !rest[0].startsWith('-');
    const baseRef = hasRef ? rest[0] : 'origin/main';
    const extra = hasRef ? rest.slice(1) : rest;
    return runCommand(nodeInfo.path, [tools.mutatorBin, '--since', baseRef, ...extra], { env, cwd: repoRoot });
  }

  if (subcommand === 'agent') {
    const hasRef = rest[0] && !rest[0].startsWith('-');
    const baseRef = hasRef ? rest[0] : 'origin/main';
    const extra = hasRef ? rest.slice(1) : rest;
    return runCommand(nodeInfo.path, [tools.mutatorBin, '--since', baseRef, '--reporter', 'agent', ...extra], {
      env,
      cwd: repoRoot,
    });
  }

  return runCommand(nodeInfo.path, [tools.mutatorBin, ...argv], { env, cwd: repoRoot });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runMutationCli(process.argv.slice(2));
}
