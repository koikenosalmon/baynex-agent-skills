#!/usr/bin/env node
// Writes the --dart-define-from-file JSON for one app. Used only when the caller sets `dart-defines: true`.
//   dart-defines.mjs write <file>
// Later sources win:
//   1. RELEASE_SHA / APP_VERSION / APP_BUILD_NUMBER of this build
//   2. `dartDefines` of the app in apps.json (public values)
//   3. the DART_DEFINES_JSON secret, a JSON object such as {"SOME_TOKEN":"..."}
// Secret values never reach an argument list. Build tools echo defines as base64("KEY=value"), a form GitHub
// does not mask by itself, so both the value and that form are registered with ::add-mask::.
import { rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readConfig, splitConfigArgs } from './config.mjs';

const keyPattern = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
// Shorter values are ordinary words; masking them would blank unrelated log text and job outputs.
const MIN_MASKED_VALUE = 8;

function readDefines(source, label) {
  if (source === undefined || source === null) return {};
  if (typeof source !== 'object' || Array.isArray(source)) throw new Error(`${label} は {"KEY": "値"} の形にしてください`);
  const defines = {};
  for (const [key, value] of Object.entries(source)) {
    if (!keyPattern.test(key)) throw new Error(`${label} のキー名が不正です`);
    if (!['string', 'number', 'boolean'].includes(typeof value) || /[\x00-\x1f]/.test(String(value))) throw new Error(`${label} の ${key} は改行を含まない文字列・数値・真偽値にしてください`);
    defines[key] = String(value);
  }
  return defines;
}

export function secretDefines(json) {
  if (typeof json !== 'string' || !json.trim()) return {};
  let parsed;
  // The parser quotes its input in the message, so the original error must not be shown.
  try { parsed = JSON.parse(json); } catch { throw new Error('DART_DEFINES_JSON が JSON として読めません'); }
  return readDefines(parsed, 'DART_DEFINES_JSON');
}

/** Every form in which a build log can show the secret defines. */
export function secretForms(json) {
  const forms = [];
  for (const [key, value] of Object.entries(secretDefines(json))) {
    if (!value) continue;
    if (value.length >= MIN_MASKED_VALUE) forms.push(value);
    const encoded = Buffer.from(`${key}=${value}`, 'utf8').toString('base64');
    // Xcode prints its build settings shell-escaped (`\=\=`), so the padded form alone would not match there.
    const body = encoded.replace(/=+$/, '');
    forms.push(...new Set([encoded, body, body.replaceAll('+', '\\+')]));
  }
  return forms;
}

export function resolveDartDefines(config, env = {}) {
  const app = (Array.isArray(config?.apps) ? config.apps : []).find(({ id }) => id === env.APP_ID);
  if (!app) throw new Error('APP_ID に一致するアプリが apps.json にありません');
  const build = { RELEASE_SHA: env.GITHUB_SHA, APP_VERSION: env.BUILD_NAME, APP_BUILD_NUMBER: env.BUILD_NUMBER };
  return {
    ...Object.fromEntries(Object.entries(build).filter(([, value]) => value)),
    ...readDefines(app.dartDefines, 'apps.json の dartDefines'),
    ...secretDefines(env.DART_DEFINES_JSON),
  };
}

export async function main(args, env = process.env, log = console.log) {
  const parsed = splitConfigArgs(args, env);
  const [command, file] = parsed.args;
  if (command !== 'write' || !file || parsed.args.length !== 2) throw new Error('使い方: dart-defines.mjs write <file> [--config <path>]');
  for (const form of secretForms(env.DART_DEFINES_JSON)) log(`::add-mask::${form.replaceAll('%', '%25')}`);
  const defines = resolveDartDefines(await readConfig(parsed.env), env);
  rmSync(file, { force: true });
  writeFileSync(file, JSON.stringify(defines), { mode: 0o600, flag: 'wx' });
  log(`dart-define: ${Object.keys(defines).sort().join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(`エラー: ${error.message}`); process.exitCode = 1; });
}
