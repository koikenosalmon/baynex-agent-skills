#!/usr/bin/env node
// Adds the sound an app would have played to a silent recording without playing it: Simulator
// recordings carry no audio track, so the speech is rendered to files (`say -o`, or the app's own
// audio bytes) and mixed in with ffmpeg. Nothing here opens an audio output.
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const CUE_PREFIX = 'BX_AUDIO ';
export const JAPANESE_VOICE = 'Kyoko';
// Digital silence reads about -91 dB; the quietest synthesized speech is far above this.
const AUDIBLE_DB = -60;
const MAX_CUES = 500;

function run(program, args, { timeoutMs = 180_000 } = {}) {
  return new Promise(done => execFile(program, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
    done({ code: !error ? 0 : typeof error.code === 'number' ? error.code : 127, stdout: stdout ?? '', stderr: stderr || error?.message || '' })));
}
async function must(exec, program, args) {
  const result = await exec(program, args);
  if (result.code !== 0) throw new Error(`${program}: ${result.stderr.trim().split('\n').at(-1)?.slice(0, 240)}`);
  return result.stdout;
}

/** Cues the app printed into a `flutter test --machine` stream (integration_test/support/e2e_audio.dart). */
export function readAppCues(machineText) {
  const cues = [];
  for (const line of machineText.split('\n')) {
    if (!line.includes(CUE_PREFIX)) continue;
    try {
      const { type, message } = JSON.parse(line);
      if (type === 'print' && message.startsWith(CUE_PREFIX)) cues.push(JSON.parse(message.slice(CUE_PREFIX.length)));
    } catch { /* a cut-off last line */ }
  }
  return cues;
}

/** Start/stop events on the wall clock -> clips on the video's clock. A stop cuts its player's running clip. */
export function planClips(cues, { videoStartMs = 0, durationMs }) {
  const clips = [], running = new Map();
  const close = (player, atMs) => { const clip = running.get(player); if (clip) { clip.endMs = Math.min(clip.endMs, atMs); running.delete(player); } };
  for (const cue of cues.slice(0, MAX_CUES)) {
    const atMs = Math.round(cue.atMs - videoStartMs), player = cue.player ?? 'default';
    if (!Number.isFinite(atMs)) continue;
    close(player, atMs);
    if (cue.kind === 'stop' || atMs >= durationMs || (!cue.text && !cue.file)) continue;
    const clip = { atMs: Math.max(0, atMs), skipMs: Math.max(0, -atMs), endMs: durationMs, rate: Math.min(2, Math.max(0.5, Number(cue.rate) || 1)),
      ...(cue.file ? { file: cue.file } : { text: String(cue.text) }) };
    clips.push(clip); running.set(player, clip);
  }
  return clips.filter(clip => clip.endMs > clip.atMs);
}

export function mixArguments({ video, clips, out, durationMs }) {
  const seconds = ms => (ms / 1000).toFixed(3);
  const chains = clips.map((clip, index) => `[${index + 1}:a]atempo=${clip.rate},atrim=start=${seconds(clip.skipMs)}:duration=${seconds(clip.endMs - clip.atMs)},`
    + `asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,adelay=${clip.atMs}:all=1[c${index}]`);
  const mix = `${clips.map((_, index) => `[c${index}]`).join('')}amix=inputs=${clips.length}:normalize=0:duration=longest,apad,asetpts=N/SR/TB[mix]`;
  return ['-hide_banner', '-nostdin', '-y', '-i', video, ...clips.flatMap(clip => ['-i', clip.file]), '-filter_complex', [...chains, mix].join(';'),
    '-map', '0:v:0', '-map', '[mix]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-t', seconds(durationMs), '-movflags', '+faststart', out];
}

async function durationOf(exec, video) {
  const seconds = Number((await must(exec, 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', video])).trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('動画の長さを読めません');
  return seconds * 1000;
}

/** Writes `out` (may be `video` itself) and reads back that it has an audible audio track. */
export async function narrateVideo({ video, cues, out, videoStartMs = 0, exec = run }) {
  const durationMs = await durationOf(exec, video), clips = planClips(cues, { videoStartMs, durationMs });
  if (!clips.length) return { narrated: false, clips: 0 };
  const work = await mkdtemp(join(dirname(resolve(out)), '.narrate-'));
  try {
    for (const [index, clip] of clips.entries()) {
      if (clip.file) continue;
      const script = join(work, `${index}.txt`);
      clip.file = join(work, `${index}.aiff`);
      await writeFile(script, clip.text, { mode: 0o600 });
      // -o renders to the file; without it `say` would use the speaker.
      await must(exec, '/usr/bin/say', ['-v', JAPANESE_VOICE, '-o', clip.file, '-f', script]);
    }
    const mixed = join(work, `mixed${extname(out) || '.mp4'}`);
    await must(exec, 'ffmpeg', mixArguments({ video, clips, out: mixed, durationMs }));
    const check = await exec('ffmpeg', ['-hide_banner', '-nostdin', '-i', mixed, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-']);
    const maxVolumeDb = Number(/max_volume: (-?[\d.]+) dB/.exec(check.stderr)?.[1] ?? NaN);
    if (!(maxVolumeDb > AUDIBLE_DB)) throw new Error(`合成した音声が無音です（max_volume ${maxVolumeDb} dB）`);
    await rename(mixed, out);
    return { narrated: true, clips: clips.length, maxVolumeDb };
  } finally { await rm(work, { recursive: true, force: true }); }
}

/**
 * Replaces a scenario's silent recording with the narrated one. Audio bytes the app kept are
 * copied next to the video first; only files under the scenario's own Simulator are accepted.
 */
export async function narrateScenario({ machineText, video, videoStartMs, udid, exec = run }) {
  const cues = readAppCues(machineText);
  if (!cues.length) return null;
  const dir = dirname(video), notes = [];
  try {
    for (const [index, cue] of cues.entries()) {
      if (!cue.file) continue;
      const source = await realpath(cue.file).catch(() => null);
      delete cue.file;
      if (!source?.includes(`/CoreSimulator/Devices/${udid}/data/`)) { notes.push(`音声ファイルを回収できません（${index}）`); continue; }
      const kept = join(dir, `audio-${index}${extname(source)}`);
      await copyFile(source, kept);
      await rm(source, { force: true });
      cue.file = kept;
    }
    const silent = join(dir, 'video.silent.mp4');
    await copyFile(video, silent);
    const result = await narrateVideo({ video: silent, cues, out: video, videoStartMs, exec });
    if (!result.narrated) await rm(silent, { force: true });
    return { ...result, ...(notes.length ? { notes } : {}) };
  } catch (error) { return { narrated: false, clips: 0, notes: [...notes, `音声を合成できません: ${error.message}`] }; }
}

/** Hand-written cues: [{ atMs, text | file, rate? }] on the video's clock, files relative to the JSON. */
export async function narrateFromFile({ video, cues: path, out }) {
  const cues = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(cues)) throw new Error('--cues は配列の JSON にしてください');
  for (const cue of cues) if (cue.file && !isAbsolute(cue.file)) cue.file = resolve(dirname(path), cue.file);
  const result = await narrateVideo({ video, cues, out });
  if (!result.narrated) throw new Error('動画の長さの中に入る音声がありません');
  return result;
}

const HELP = `無音で録画した動画に、スピーカーを鳴らさず読み上げ音声を合成する

Usage: npm run video:narrate -- --video <mp4> --cues <json> --out <mp4>

  --cues  [{"atMs":1200,"text":"読み上げる文"},{"atMs":9000,"file":"voice.wav","rate":1.25}]
          atMs は動画の先頭からのミリ秒。file は JSON からの相対パスでもよい`;

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { video: { type: 'string' }, cues: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) { process.stdout.write(`${HELP}\n`); return 0; }
  if (!values.video || !values.cues || !values.out) { process.stderr.write(`${HELP}\n`); return 2; }
  const result = await narrateFromFile({ video: values.video, cues: values.cues, out: values.out });
  process.stdout.write(`${JSON.stringify({ ...result, out: basename(values.out) })}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { process.stderr.write(`video:narrate: ${error.message}\n`); process.exitCode = 1; });
}
