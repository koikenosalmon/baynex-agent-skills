// Verification never plays through this Mac's speakers: runners that start an app call
// ensureSilentHost() first and stop when the outputs cannot be silenced. There is no opt-out.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const silentAudioHome = (home = homedir()) => join(home, '.local/share/baynex-silent-audio');
export const guardPath = (home = homedir()) => join(silentAudioHome(home), 'silent-audio-guard');

export class HostAudioError extends Error {
  constructor(message) { super(message); this.name = 'HostAudioError'; this.code = 'host_audio_not_silent'; this.exitCode = 2; }
}

function run(program, args, { timeoutMs = 20_000 } = {}) {
  return new Promise(done => execFile(program, args, { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout, stderr) =>
    done({ code: !error ? 0 : typeof error.code === 'number' ? error.code : 127, stdout: stdout ?? '', stderr: stderr || error?.message || '' })));
}

/** Simulators whose I/O menu names an output that has no mute control; they bypass the Mac's default output. */
async function simulatorsRoutedTo(uids, home) {
  const devices = join(home, 'Library/Developer/CoreSimulator/Devices'), routed = [];
  for (const udid of uids.length ? await readdir(devices).catch(() => []) : []) {
    const settings = await readFile(join(devices, udid, 'data/var/run/simulatoraudio/audiosettings.plist'), 'utf8').catch(() => '');
    const output = /<key>sim_output_device_uid<\/key>\s*<string>([^<]*)<\/string>/.exec(settings)?.[1];
    if (uids.includes(output)) routed.push(udid);
  }
  return routed;
}

const describe = device => `${device.name || device.uid}（${device.transport}）`;

/** Silences and reads back. The installed guard checks every output; without it, only the default one. */
export async function ensureSilentHost({ platform = process.platform, exec = run, home = homedir(), exists = existsSync, log = () => {} } = {}) {
  if (platform !== 'darwin') return { silent: true, method: 'not_macos' };
  const guard = guardPath(home);
  if (exists(guard)) {
    const result = await exec(guard, ['enforce']);
    let report = null;
    try { report = JSON.parse(result.stdout); } catch { /* reported below */ }
    if (result.code === 0 && report?.silent === true) {
      const routed = await simulatorsRoutedTo(report.devices.filter(device => device.silencedBy === 'unused').map(device => device.uid), home);
      if (routed.length) throw new HostAudioError(`Simulator ${routed.join('、')} の音声出力先がミュートできないモニターです。Simulator の I/O > Audio Output を System に戻してください`);
      return { silent: true, method: 'guard', watching: Number.isInteger(report.watcherPid), devices: report.devices.map(device => ({ uid: device.uid, silencedBy: device.silencedBy })) };
    }
    const audible = (report?.devices ?? []).filter(device => !device.silencedBy).map(describe).join('、');
    throw new HostAudioError(`Mac の音声出力を無音にできないため検証を始めません: ${audible || result.stderr.trim().split('\n')[0] || 'guard_failed'}。Baynex リポジトリの npm run silent-audio -- install で常駐ガードを入れ直してください`);
  }
  const muted = await exec('/usr/bin/osascript', ['-e', 'set volume output muted true', '-e', 'output muted of (get volume settings)']);
  if (muted.code !== 0 || muted.stdout.trim() !== 'true') {
    throw new HostAudioError('既定の音声出力をミュートできないため検証を始めません。Baynex リポジトリの npm run silent-audio -- install で常駐ガードを入れてください');
  }
  log('Mac の既定の音声出力をミュートしました（常駐ガードは未導入。解除はメニューバーの音量から）');
  return { silent: true, method: 'default_output_mute' };
}
