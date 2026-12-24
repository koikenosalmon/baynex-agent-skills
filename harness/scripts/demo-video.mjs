#!/usr/bin/env node
// Records the finished behaviour, uploads it as review media (role `after`) and optionally reports it to chat.
// One command per outcome: `record` keeps the file local, `share` also attaches it, `reply` posts attached media.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { accessHeaders, callMcpTool, loadDesignReviewConfig } from './design-review.mjs';
import { narrateFromFile } from './narrate-video.mjs';
import { ensureSilentHost } from './silent-host.mjs';

const run = promisify(execFile);
// Chat plays videos up to 25 MiB; leave headroom so one recording works everywhere.
export const MAX_DEMO_VIDEO_BYTES = 24 * 1024 * 1024;
export const MIN_DEMO_VIDEO_SECONDS = 1;
export const MAX_DEMO_VIDEO_SECONDS = 180;
// Installed MCP bridges pin each tool's input schema, so the server accepts the demo-video fields without advertising
// them; this command is how a report carries them.
const REPORT_TOOLS = { manage_work: ['complete_work', 'report_done', 'ask_owner'], manage_orca_chat_dispatches: ['reply'] };
const ALLOWED_TOOLS = new Set(['attach_review_media', ...Object.keys(REPORT_TOOLS)]);
const VIEWPORTS = { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } };
const TARGET_FLAGS = { 'work-item': 'work_item', ticket: 'change_ticket', decision: 'decision_item' };
const VALUE_FLAGS = new Set(['url', 'steps', 'file', 'out', 'viewport', 'storage-state', 'simulator', 'seconds', 'title', 'cues',
  'project', 'work-item', 'ticket', 'decision', 'dispatch', 'text', 'media', 'endpoint', 'tool', 'args']);
const BOOLEAN_FLAGS = new Set(['completed', 'slack', 'json', 'help']);

export const USAGE = `実装した画面の動作確認動画を撮影し、作業とチャットへ共有します。

  record --url URL [--steps steps.mjs] [--viewport desktop|mobile|幅x高さ] [--storage-state state.json] --out demo.mp4
  record --simulator booted --seconds 20 --out demo.mp4
  share  (--url … | --simulator … | --file demo.mp4) --project ID (--work-item ID | --ticket ID | --decision ID) [--title 説明]
         [--dispatch ID --text 報告文 [--completed] [--slack]]
         読み上げなどの音は --cues cues.json（[{"atMs":1200,"text":"…"}]）で動画に合成します。スピーカーは鳴らしません。
  reply  --dispatch ID --text 報告文 --media rma-… [--completed] [--slack]
  report --tool manage_work|manage_orca_chat_dispatches --args '{"action":"complete_work",…,"demoVideoExemption":{"reason":"…","detail":"…"}}'
         動画が不要な理由（demoVideoExemption・changedFiles）を付けて完了を報告します。

steps.mjs は \`export default async ({ page, pause }) => { … }\` を書きます。省略時は画面を上から下まで表示します。
接続情報は design-review.mjs と同じ環境変数（~/.config/baynex/work-exec.env）を使います。`;

export function parseDemoVideoArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index].startsWith('--') ? rest[index].slice(2) : null;
    if (BOOLEAN_FLAGS.has(name)) { options[name] = true; continue; }
    if (!VALUE_FLAGS.has(name) || rest[index + 1] === undefined) throw new Error(`不明な指定です: ${rest[index]}`);
    options[name] = rest[index += 1];
  }
  if (!command || options.help || command === '--help') return { command: 'help', options };
  if (command === 'report') {
    const args = JSON.parse(options.args || 'null');
    if (!REPORT_TOOLS[options.tool]?.includes(args?.action)) throw new Error('--tool と --args に完了報告のツールと action を指定してください');
    return { command, options: { ...options, args } };
  }
  if (!['record', 'share', 'reply'].includes(command)) throw new Error(`不明なコマンドです: ${command}`);
  if (command !== 'reply') {
    const sources = ['url', 'simulator', 'file'].filter((name) => options[name]);
    if (sources.length !== 1) throw new Error('--url・--simulator・--file のどれか1つを指定してください');
  }
  if (command === 'record' && !options.out) throw new Error('--out を指定してください');
  if (command === 'share') {
    if (!options.project) throw new Error('--project を指定してください');
    if (Object.keys(TARGET_FLAGS).filter((name) => options[name]).length !== 1) {
      throw new Error('--work-item・--ticket・--decision のどれか1つを指定してください');
    }
  }
  if (command === 'reply' && !options.media) throw new Error('--media を指定してください');
  if (Boolean(options.dispatch) !== Boolean(options.text) || (command === 'reply' && !options.dispatch)) {
    throw new Error('--dispatch と --text は両方指定してください');
  }
  return { command, options };
}

export function parseViewport(value = 'desktop') {
  if (VIEWPORTS[value]) return VIEWPORTS[value];
  const [, width, height] = /^(\d{3,4})x(\d{3,4})$/.exec(value) || [];
  if (!width) throw new Error('--viewport は desktop・mobile・幅x高さ のどれかです');
  return { width: Number(width), height: Number(height) };
}

async function defaultSteps({ page, pause }) {
  await pause(1500);
  const height = await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  for (let y = 0; y < Math.min(height, 6000); y += 300) {
    await page.mouse.wheel(0, 300);
    await pause(250);
  }
  await pause(1500);
}

/** Any failing step rejects: a recording of a broken run must never pass as proof. */
export async function recordWeb({ url, steps, viewport, storageState, directory }) {
  const { chromium } = await import('playwright').catch(() => import('@playwright/test'));
  const script = steps ? (await import(pathToFileURL(resolve(steps)).href)).default : defaultSteps;
  if (typeof script !== 'function') throw new Error('steps ファイルは default で関数を export してください');
  const size = parseViewport(viewport);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: size, locale: 'ja-JP', timezoneId: 'Asia/Tokyo', recordVideo: { dir: directory, size },
      ...(storageState ? { storageState } : {}),
    });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'load', timeout: 45_000 });
    if (response && !response.ok()) throw new Error(`画面を開けませんでした（HTTP ${response.status()}）`);
    await script({ page, context, pause: (ms) => page.waitForTimeout(ms) });
    await context.close();
  } finally {
    await browser.close();
  }
  const recorded = (await readdir(directory)).filter((name) => name.endsWith('.webm'));
  const sizes = await Promise.all(recorded.map(async (name) => ({ name, size: (await stat(join(directory, name))).size })));
  const main = sizes.sort((a, b) => b.size - a.size)[0];
  if (!main) throw new Error('動画が保存されませんでした');
  return join(directory, main.name);
}

export async function recordSimulator({ device = 'booted', seconds = '15', directory, silence = ensureSilentHost }) {
  const duration = Number(seconds);
  if (!(duration >= MIN_DEMO_VIDEO_SECONDS && duration <= MAX_DEMO_VIDEO_SECONDS)) throw new Error(`--seconds は ${MIN_DEMO_VIDEO_SECONDS}〜${MAX_DEMO_VIDEO_SECONDS} です`);
  // The recording has no audio track, but the app it films would still play through the Mac's speakers.
  await silence();
  const output = join(directory, 'simulator.mov');
  const child = spawn('xcrun', ['simctl', 'io', device, 'recordVideo', '--codec=h264', output], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  await new Promise((done, fail) => {
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error(`シミュレーターを録画できませんでした（終了コード ${code}）: ${log.trim().slice(-300)}`)));
    child.stderr.on('data', (chunk) => { log += chunk; if (/Recording started/i.test(log)) done(); });
  });
  await new Promise((done) => { setTimeout(done, duration * 1000); });
  const closed = new Promise((done) => { child.once('exit', done); });
  child.kill('SIGINT');
  await closed;
  return output;
}

export async function probeVideo(path) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=width,height,codec_name:format=duration', '-of', 'json', path]);
  const parsed = JSON.parse(stdout);
  const stream = parsed.streams?.[0];
  const durationSec = Number(parsed.format?.duration);
  if (!stream || !(durationSec >= MIN_DEMO_VIDEO_SECONDS)) throw new Error('動画が空か短すぎます');
  return { width: stream.width, height: stream.height, codec: stream.codec_name, durationSec: Math.round(durationSec * 10) / 10 };
}

/** H.264 + faststart plays in Safari/WKWebView, Android WebView and Chrome without a second format. */
export async function encodeForSharing(source, output) {
  const info = await probeVideo(source);
  if (info.durationSec > MAX_DEMO_VIDEO_SECONDS) throw new Error(`動画は${MAX_DEMO_VIDEO_SECONDS}秒以内にしてください`);
  await mkdir(dirname(resolve(output)), { recursive: true });
  const encode = (quality) => run('ffmpeg', ['-y', '-v', 'error', '-i', source, '-an',
    '-vf', "scale='min(1600,iw)':'min(1600,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30",
    '-c:v', 'libx264', '-preset', 'medium', ...quality, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output]);
  await encode(['-crf', '24']);
  if ((await stat(output)).size > MAX_DEMO_VIDEO_BYTES) {
    const kbps = Math.floor((MAX_DEMO_VIDEO_BYTES * 8 * 0.9) / info.durationSec / 1000);
    await encode(['-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps}k`]);
    if ((await stat(output)).size > MAX_DEMO_VIDEO_BYTES) throw new Error('動画を24MB以内にできませんでした。短く撮り直してください');
  }
  return probeVideo(output);
}

export async function extractPoster(video, output, durationSec) {
  await run('ffmpeg', ['-y', '-v', 'error', '-ss', String(durationSec / 2), '-i', video, '-frames:v', '1',
    '-vf', "scale='min(960,iw)':-2", '-q:v', '4', output]);
  return output;
}

function connection(options, env, fetchImpl) {
  const config = loadDesignReviewConfig(env);
  return { ...config, ...(options.endpoint ? { endpoint: options.endpoint } : {}), fetchImpl };
}

async function callTool(client, name, args) {
  const result = await callMcpTool({ ...client, name, args, allowedTools: ALLOWED_TOOLS });
  const value = result.structuredContent ?? JSON.parse(result.content[0]?.text || '{}');
  if (result.isError || value.error) {
    throw Object.assign(new Error([value.error, value.message, value.remediationGuidance].filter(Boolean).join('\n') || `${name} failed`), { detail: value });
  }
  return value;
}

async function uploadMedia(client, path, args) {
  const bytes = await readFile(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const created = await callTool(client, 'attach_review_media', {
    ...args, filename: basename(path), byteSize: bytes.byteLength, sha256, idempotencyKey: `demo-video-${args.targetId}-${sha256.slice(0, 32)}`.slice(0, 128),
  });
  const { attachment, upload } = created;
  if (!/^rma-[0-9a-f-]{36}$/.test(attachment?.id || '')) throw new Error('添付先の応答が正しくありません');
  if (upload) {
    // The signed URL carries its own authorization; pin it to the configured origin and never
    // send the MCP token. Access guards the whole origin, so it needs the same service token as the tool call.
    const target = new URL(upload.url, client.endpoint);
    if (target.origin !== new URL(client.endpoint).origin || target.pathname !== `/api/v2/review-media/${attachment.id}/content`) {
      throw new Error('アップロード先が接続先と一致しません');
    }
    const response = await client.fetchImpl(target, {
      method: 'PUT', body: bytes, redirect: 'error', signal: AbortSignal.timeout(180_000),
      headers: { ...accessHeaders(client), 'content-type': args.contentType, 'x-baynex-content-sha256': sha256 },
    });
    if (!response.ok) throw new Error(`動画をアップロードできませんでした（HTTP ${response.status}）`);
  }
  return attachment.id;
}

export async function shareVideo(client, { video, poster, info, options }) {
  const flag = Object.keys(TARGET_FLAGS).find((name) => options[name]);
  const title = options.title || '動作確認動画';
  const target = { projectId: options.project, targetKind: TARGET_FLAGS[flag], targetId: options[flag], role: 'after' };
  const posterMediaId = await uploadMedia(client, poster, {
    ...target, contentType: 'image/jpeg', caption: `${title}（サムネイル）`, metadata: { kind: 'demo_video_poster' },
  });
  const mediaId = await uploadMedia(client, video, {
    ...target, contentType: 'video/mp4', caption: title, viewport: `${info.width}x${info.height}`,
    metadata: { kind: 'demo_video', posterMediaId, durationSec: info.durationSec, width: info.width, height: info.height },
  });
  return { mediaId, posterMediaId };
}

export const replyWithVideo = (client, { dispatch, text, media, completed, slack }) => callTool(client, 'manage_orca_chat_dispatches', {
  action: 'reply', dispatchId: dispatch, text, mediaIds: media.split(','),
  ...(completed ? { workStatus: 'completed' } : {}), ...(slack ? { postToSlack: true } : {}),
});

export async function runDemoVideo(argv, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const { command, options } = parseDemoVideoArgs(argv);
  if (command === 'help') return { usage: USAGE };
  if (command === 'report') return { report: await callTool(connection(options, env, fetchImpl), options.tool, options.args) };
  if (command === 'reply') return { reply: await replyWithVideo(connection(options, env, fetchImpl), options) };
  const directory = await mkdtemp(join(tmpdir(), 'baynex-demo-video-'));
  try {
    let source = options.file;
    if (options.url) source = await recordWeb({ url: options.url, steps: options.steps, viewport: options.viewport, storageState: options['storage-state'], directory });
    if (options.simulator) source = await recordSimulator({ device: options.simulator, seconds: options.seconds, directory });
    const video = options.out ? resolve(options.out) : join(directory, `${basename(source, extname(source))}-share.mp4`);
    if (resolve(source) === video) throw new Error('--out には入力と別のファイルを指定してください');
    const info = await encodeForSharing(source, video);
    const narration = options.cues ? await narrateFromFile({ video, cues: options.cues, out: video }) : null;
    if (narration && (await stat(video)).size > MAX_DEMO_VIDEO_BYTES) throw new Error('音声を加えると24MBを超えます。短く撮り直してください');
    const base = { ...info, ...(narration ? { narration } : {}), ...(options.out ? { file: video } : {}) };
    if (command === 'record') return base;
    const client = connection(options, env, fetchImpl);
    const poster = await extractPoster(video, join(directory, 'poster.jpg'), info.durationSec);
    const shared = await shareVideo(client, { video, poster, info, options });
    if (!options.dispatch) return { ...base, ...shared };
    try {
      return { ...base, ...shared, reply: await replyWithVideo(client, { ...options, media: shared.mediaId }) };
    } catch (error) {
      // The upload already succeeded; keep the id so only the reply needs a retry.
      error.message = `動画は添付済みです（${shared.mediaId}）。返信だけ失敗しました: ${error.message}`;
      throw error;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await runDemoVideo(process.argv.slice(2));
    console.log(result.usage || JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
