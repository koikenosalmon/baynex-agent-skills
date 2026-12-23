#!/usr/bin/env node
// Prints the validated release build-name (without a leading "v"), or nothing if this ref is not a release version.
// Precedence:
//   1. When effective config contains baynex.branch (object): trust Baynex classification; only kind === 'release'
//      with a strict numeric version yields a build-name.
//   2. Fallback (Baynex unreachable / apps.json without baynex.branch): parse BRANCH when it starts with "release/".
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { configPath, splitConfigArgs } from './config.mjs';

export const RELEASE_VERSION_PATTERN = /^v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.]+)?$/;

export function normalizeReleaseVersion(value) {
  if (typeof value !== 'string') return '';
  if (!RELEASE_VERSION_PATTERN.test(value)) return '';
  return value.startsWith('v') ? value.slice(1) : value;
}

export function resolveReleaseVersion(config, branch = '') {
  const branchInfo = config?.baynex?.branch;
  if (branchInfo && typeof branchInfo === 'object') {
    if (branchInfo.kind !== 'release') return '';
    return normalizeReleaseVersion(branchInfo.version);
  }
  if (typeof branch === 'string' && branch.startsWith('release/')) {
    return normalizeReleaseVersion(branch.slice('release/'.length));
  }
  return '';
}

async function readOptionalConfig(env) {
  const path = configPath(env);
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function runCli(args = process.argv.slice(2), env = process.env) {
  const parsed = splitConfigArgs(args, env);
  if (parsed.args.length) throw new Error('使い方: release-version.mjs [--config <apps.json>]（BRANCH 環境変数はフォールバック用）');
  const config = await readOptionalConfig(parsed.env);
  return resolveReleaseVersion(config, parsed.env.BRANCH);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const version = await runCli();
    if (version) process.stdout.write(`${version}\n`);
  } catch (error) {
    console.error(`エラー: ${error.message}`);
    process.exitCode = 1;
  }
}
