// Portable 1-line Playwright UI state capture helper (normal + abnormal states).
// Zero overhead during normal Playwright runs: only captures PNG + metadata when
// `BAYNEX_CAPTURE_UI=true` (or `1`) is set in the environment.

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const BX_UI_STATE_KINDS = Object.freeze([
  'normal',
  'empty',
  'error',
  'loading',
  'permission',
  'offline',
  'edge_case',
]);

function isCaptureEnabled(env = process.env) {
  const val = String(env.BAYNEX_CAPTURE_UI || '').trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes';
}

function normalizeStateKind(raw) {
  const val = String(raw || 'normal').trim().toLowerCase();
  if (val === 'permission_denied') return 'permission';
  return BX_UI_STATE_KINDS.includes(val) ? val : 'normal';
}

/**
 * Captures the current Playwright `page` (or locator) as PNG + `.meta.json`
 * for `baynex-ui-sync.mjs` SHA-256 preflight & delta upload.
 *
 * No-op unless `BAYNEX_CAPTURE_UI=true` is set.
 */
export async function captureBaynexUiState(page, {
  featureKey,
  screenKey,
  screenName,
  surface = 'web',
  stateKey = 'normal',
  stateKind = 'normal',
  stateLabel = '通常',
  fullPage = false,
  outDir = process.env.BAYNEX_CAPTURE_UI_DIR || '.harness-stash/ui-captures',
  env = process.env,
} = {}) {
  if (!isCaptureEnabled(env)) return { captured: false };
  if (!page || typeof page.screenshot !== 'function') {
    throw new Error('playwright_page_required');
  }
  if (!screenKey) throw new Error('screenKey_required');

  const safeScreen = String(screenKey).replace(/[^A-Za-z0-9._-]/g, '_');
  const safeState = String(stateKey || 'normal').replace(/[^A-Za-z0-9._-]/g, '_');
  const stem = safeState === 'normal' ? safeScreen : `${safeScreen}--${safeState}`;
  const dir = resolve(outDir);
  await mkdir(dir, { recursive: true });

  const pngPath = join(dir, `${stem}.png`);
  await page.screenshot({ path: pngPath, fullPage: Boolean(fullPage) });

  const meta = {
    featureKey: featureKey || null,
    appSurface: surface || 'web',
    screenKey: stem,
    variantGroup: screenKey,
    screenName: screenName || screenKey,
    stateKey: stateKey || 'normal',
    stateKind: normalizeStateKind(stateKind),
    stateLabel: stateLabel || '通常',
    file: `${stem}.png`,
    capturedAt: new Date().toISOString(),
  };
  await writeFile(join(dir, `${stem}.meta.json`), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { captured: true, pngPath, meta };
}
