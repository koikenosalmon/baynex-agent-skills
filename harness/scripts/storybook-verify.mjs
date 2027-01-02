// Opens every registered Storybook screen the way production serves it and checks that it can be used.
//
// The bytes under test are the exact bundle that would be published (same index.html and bootstrap patches), served with
// the same Content-Security-Policy sandbox, so each document runs in the opaque origin "null". Requests to any other
// host are blocked and reported, except Flutter's fallback fonts. A screen passes only when the requested story booted, its area is not blank, no error
// was logged, and operating one of its own controls changed something.
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectStorybookBundle } from './baynex-storybook-sync.mjs';
import { storyStateKind } from './feature-manifest.mjs';

// Mirrors buildFileResponse() of the serving Worker; a contract test keeps both equal.
export const STORYBOOK_DOCUMENT_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'";
export const STORYBOOK_ASSET_CSP = "frame-ancestors 'self'";

const TITLE = 'baynex-story:';
const TITLE_MISSING = 'baynex-story-missing:';
const ROOT = '[flt-semantics-identifier="baynex-story-root"]';
const CONTROLS = ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'slider', 'textbox', 'menuitem']
  .map(role => `[role="${role}"]:not([aria-disabled="true"])`).concat('[flt-tappable]:not([aria-disabled="true"])', 'input:not([disabled])', 'textarea:not([disabled])').join(', ');
// Release builds log framework errors as plain text, so console level alone is not enough.
const LOGGED_ERROR = /BAYNEX_STORY_ERROR|EXCEPTION CAUGHT BY|Another exception was thrown/;
// CanvasKit fetches glyphs missing from the bundle from here. Without them text falls back to boxes, never to a blank
// screen, and no code is loaded, so this is the only request allowed to leave the bundle.
const FALLBACK_FONT = /^https:\/\/fonts\.gstatic\.com\/s\/[^?#]+\.(?:woff2|ttf|otf)$/;
const BLANK_SHARE = 0.995;
const MAX_CONTROLS_TRIED = 6;

export function deriveVariantGroup(screenId) {
  const raw = String(screenId ?? '').trim();
  const idx = raw.indexOf('--');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

const STATE_LABELS = { normal: '通常', empty: '空', error: 'エラー', loading: '読み込み中', permission: '権限なし', offline: 'オフライン', edge_case: '特殊' };

export async function loadPlaywright(playwrightDir) {
  const bases = [playwrightDir, process.cwd()].filter(Boolean).map(dir => join(resolve(dir), 'package.json'));
  for (const base of bases) {
    for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
      try {
        const module = await import(pathToFileURL(createRequire(base).resolve(name)).href);
        const chromium = module.chromium ?? module.default?.chromium;
        if (chromium) return chromium;
      } catch { /* Try the next location. */ }
    }
  }
  throw new Error('Playwright が見つかりません（npm install playwright と npx playwright install chromium が必要）');
}

export function serveBundle(bundle) {
  const media = new Map(bundle.files.map(file => [file.path, file.mediaType]));
  const server = http.createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname.replace(/^\/build\//, ''));
    const bytes = bundle.contents.get(path);
    if (!bytes) { response.writeHead(404).end(); return; }
    const type = media.get(path);
    const document = /^(?:text\/html|image\/svg\+xml)/.test(type);
    response.writeHead(200, {
      'content-type': type,
      'content-security-policy': document ? STORYBOOK_DOCUMENT_CSP : STORYBOOK_ASSET_CSP,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      ...(document ? {} : { 'access-control-allow-origin': '*' }),
    });
    response.end(bytes);
  });
  return new Promise((done, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', () => done({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

/** Share of the most common colour, measured by the browser itself so no image library is needed. */
async function dominantShare(helper, png) {
  return helper.evaluate(async base64 => {
    const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const counts = new Map();
    let top = 0;
    for (let index = 0; index < data.length; index += 4) {
      const colour = (data[index] << 16) | (data[index + 1] << 8) | data[index + 2];
      const count = (counts.get(colour) ?? 0) + 1;
      counts.set(colour, count);
      if (count > top) top = count;
    }
    return top / (data.length / 4);
  }, png.toString('base64'));
}

const visibleArea = (box, viewport) => {
  if (!box) return null;
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  const width = Math.min(viewport.width, box.x + box.width) - x;
  const height = Math.min(viewport.height, box.y + box.height) - y;
  return width >= 8 && height >= 8 ? { x, y, width, height } : null;
};

/** Flutter rebuilds the story root when a font arrives, so one measurement can catch it without a size. */
async function storyArea(page, root, viewport, timeoutMs) {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const area = visibleArea(await root.boundingBox({ timeout: 1000 }).catch(() => null), viewport);
    if (area || Date.now() >= deadline) return area;
    await page.waitForTimeout(200);
  }
}

async function settledScreenshot(page, clip) {
  let previous = await page.screenshot({ clip });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await page.waitForTimeout(250);
    const current = await page.screenshot({ clip });
    if (current.equals(previous)) return current;
    previous = current;
  }
  return previous;
}

const semantics = page => page.evaluate(selector => {
  const root = document.querySelector(selector);
  if (!root) return null;
  return [...root.querySelectorAll('*')].map(node => [node.getAttribute('role'), node.getAttribute('aria-label'), node.getAttribute('aria-checked'),
    node.getAttribute('aria-selected'), node.getAttribute('aria-expanded'), node.getAttribute('aria-current'), node.value, node.childElementCount ? '' : node.textContent].join('|')).join('\n');
}, ROOT);

/** True as soon as one control of the story, scrolled into view when needed, changes the story or leaves it. */
async function operate(page, viewport) {
  const count = Math.min(await page.locator(ROOT).first().locator(CONTROLS).count(), MAX_CONTROLS_TRIED);
  for (let index = 0; index < count; index += 1) {
    const control = page.locator(ROOT).first().locator(CONTROLS).nth(index);
    let box = await control.boundingBox().catch(() => null);
    if (box && (box.y < 0 || box.y + box.height > viewport.height)) {
      await page.mouse.move(viewport.width / 2, viewport.height * 0.7);
      await page.mouse.wheel(0, box.y - viewport.height / 2);
      // On a busy machine the scroll is drawn late; a control judged before that looks out of reach.
      for (const deadline = Date.now() + 5000; ;) {
        await page.waitForTimeout(400);
        box = await control.boundingBox().catch(() => null);
        if (visibleArea(box, viewport) || Date.now() >= deadline) break;
      }
    }
    const target = visibleArea(box, viewport);
    if (!target) continue;
    await page.mouse.move(0, 0);
    const before = [await semantics(page), await settledScreenshot(page)];
    await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(300);
    const after = [await semantics(page), await settledScreenshot(page)];
    if (before[0] !== after[0] || !before[1].equals(after[1])) return true;
  }
  return false;
}

/**
 * A story that reads its data after the first frame asks for its Japanese fonts later than network idle, and would be
 * captured as empty boxes. The returned wait ends once no font was requested or is still loading for a moment.
 */
export function watchFallbackFonts(page, { quietMs = 700, limitMs = 10_000 } = {}) {
  let loading = 0;
  let lastAt = Date.now();
  const count = change => request => {
    if (!FALLBACK_FONT.test(request.url())) return;
    loading += change;
    lastAt = Date.now();
  };
  page.on('request', count(1));
  page.on('requestfinished', count(-1));
  page.on('requestfailed', count(-1));
  return async () => {
    const started = Date.now();
    lastAt = Math.max(lastAt, started);
    while (Date.now() - started < limitMs && (loading > 0 || Date.now() - lastAt < quietMs)) await page.waitForTimeout(100);
  };
}

async function verifyScreen({ browser, origin, bundle, screen, timeoutMs, captureDir }) {
  const started = Date.now();
  const findings = [];
  const fail = (code, message) => findings.push({ code, message: String(message).replace(/\s+/g, ' ').slice(0, 300) });
  const viewport = bundle.manifest.viewports?.[screen.viewport] ?? { width: 390, height: 844 };
  const context = await browser.newContext({ viewport, locale: 'ja-JP' });
  const errors = [];
  const external = new Set();
  try {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol) || FALLBACK_FONT.test(url.href)) return route.continue();
      external.add(`${url.origin}${url.pathname}`);
      return route.abort();
    });
    const page = await context.newPage();
    const fontsSettled = watchFallbackFonts(page);
    page.on('pageerror', error => errors.push(`${error.name}: ${error.message}`));
    page.on('console', message => {
      if (message.type() === 'error' || LOGGED_ERROR.test(message.text())) errors.push(message.text());
    });
    const query = bundle.manifest.storyUrl.replace('{entry}', bundle.manifest.entry).replace('{storyId}', encodeURIComponent(screen.storyId));
    await page.goto(`${origin}/build/${query}`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForFunction(() => document.title.startsWith('baynex-story'), null, { timeout: timeoutMs }).catch(() => {});
    const { title, isolated } = await page.evaluate(() => ({ title: document.title, isolated: globalThis.origin === 'null' }));
    if (!isolated) fail('not_sandboxed', '本番と同じ隔離状態で開けていません');
    if (title.startsWith(TITLE_MISSING)) fail('story_missing', `ストーリー「${screen.storyId}」が Storybook にありません`);
    else if (title !== `${TITLE}${screen.storyId}`) fail('story_not_booted', `画面が起動しませんでした（title: ${title || 'なし'}）`);
    else {
      await page.evaluate(() => document.querySelector('flt-semantics-placeholder')?.click());
      const root = page.locator(ROOT).first();
      await root.waitFor({ state: 'attached', timeout: 10_000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
      await fontsSettled();
      const clip = await storyArea(page, root, viewport, Math.min(timeoutMs, 10_000));
      if (!clip) fail('blank_screen', 'ストーリーの表示領域がありません');
      else {
        const helper = await browser.newPage();
        const share = await settledScreenshot(page, clip).then(png => dominantShare(helper, png)).finally(() => helper.close());
        if (share > BLANK_SHARE) fail('blank_screen', `表示領域の ${(share * 100).toFixed(1)}% が単色です`);
        if (captureDir) await capture(page, screen, captureDir);
        const isLoading = storyStateKind(screen.stateId) === 'loading';
        if (!isLoading) {
          if (await root.locator(CONTROLS).count() === 0) fail('no_controls', '触れる部品がありません');
          else if (!await operate(page, viewport)) fail('not_operable', '部品を押しても何も変わりません');
        }
      }
    }
  } catch (error) {
    fail('verify_failed', error.message);
  } finally {
    await context.close();
  }
  for (const url of external) fail('external_request', `外部への通信: ${url}`);
  for (const error of new Set(errors)) if (!/net::ERR_FAILED/.test(error) || !external.size) fail('runtime_error', error);
  return { screenId: screen.screenId, stateId: screen.stateId, storyId: screen.storyId, ok: findings.length === 0, findings, ms: Date.now() - started };
}

/** Screenshot plus the sidecar that baynex-ui-sync.mjs reads to register the screen in the UI catalog. */
async function capture(page, screen, captureDir) {
  const stateKind = storyStateKind(screen.stateId);
  const name = screen.screenId.replace(/[^A-Za-z0-9._-]/g, '_');
  await writeFile(join(captureDir, `${name}.png`), await page.screenshot());
  await writeFile(join(captureDir, `${name}.meta.json`), `${JSON.stringify({
    file: `${name}.png`,
    screenKey: screen.screenId,
    screenName: screen.title ?? screen.screenId,
    variantGroup: deriveVariantGroup(screen.screenId),
    stateKey: screen.stateId === 'default' ? 'normal' : screen.stateId,
    stateKind,
    stateLabel: STATE_LABELS[stateKind],
    ...(screen.appSurface ? { appSurface: screen.appSurface } : {}),
  }, null, 2)}\n`);
}

function bundleFindings(bundle) {
  const findings = [];
  const bootstrap = bundle.contents.get('flutter_bootstrap.js')?.toString('utf8') ?? '';
  if (!/"useLocalCanvasKit"\s*:\s*true/.test(bootstrap) || !bundle.contents.has('canvaskit/canvaskit.wasm')) {
    findings.push({ code: 'canvaskit_not_bundled', message: 'CanvasKit が同梱されていません（--no-web-resources-cdn でビルドしてください）' });
  }
  return findings;
}

export async function verifyStorybook({ dir, config, captureDir, playwrightDir, concurrency = 3, timeoutMs = 45_000, only }) {
  const kind = config.kind ?? 'flutter-web';
  if (kind !== 'flutter-web') throw new Error(`未対応の Storybook 種別: ${kind}`);
  const screens = config.screens.filter(screen => !only || screen.storyId === only);
  if (!screens.length) throw new Error('確認する画面がありません');
  const bundle = await collectStorybookBundle({
    dir,
    projectId: config.projectId ?? 'local',
    repositoryId: config.repositoryId ?? 'local',
    revision: '0'.repeat(40),
    kind,
    entry: config.entry ?? 'index.html',
    storyUrl: config.storyUrl,
    viewports: config.viewports ?? undefined,
    screens,
  });
  const findings = bundleFindings(bundle);
  if (captureDir) await mkdir(captureDir, { recursive: true });
  const chromium = await loadPlaywright(playwrightDir);
  const { server, origin } = await serveBundle(bundle);
  const browser = await chromium.launch(process.env.BAYNEX_CHROMIUM_PATH ? { executablePath: process.env.BAYNEX_CHROMIUM_PATH } : {}).catch(error => {
    server.close();
    throw error;
  });
  try {
    const results = new Array(screens.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, screens.length) }, async () => {
      while (next < screens.length) {
        const index = next;
        next += 1;
        results[index] = await verifyScreen({ browser, origin, bundle, screen: screens[index], timeoutMs, captureDir });
      }
    }));
    return { ok: findings.length === 0 && results.every(result => result.ok), findings, screens: results };
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise(done => server.close(done));
  }
}
