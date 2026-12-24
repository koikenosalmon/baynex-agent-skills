#!/usr/bin/env node
// Component 5: Major-Feature 9:16 Technical & Security Explainer Auto-Generator & Sync CLI
// Computes structural `security_arch_ir_digest` per majorFeature (ignoring pure CSS/copy edits),
// generates deterministic 9:16 ExplainerSpec JSON (with optional Gemini Flash enhancement),
// synthesizes narration via pluggable TTS (edge-tts default | gemini-tts + SHA-256 cache |
// local-oss | silent), renders 720x1280 slides + ffmpeg MP4, and publishes to Baynex
// (`POST /api/ci/v1/feature-explainers/prepare` -> signed PUT -> `complete`, scopeKind: "major").

import { spawnSync } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MANIFEST_PATH,
  callWorkExecMcp,
  getGitHeadSha,
  isCliEntrypoint,
  matchAnyGlob,
  normalizePosixPath,
  postCiJson,
  putSignedBinary,
  resolveAuthContext,
  sha256Hex,
} from './feature-sync-client.mjs';
import { loadAndValidateManifest } from './feature-manifest.mjs';
import { assertPlainExplainerCopy } from './explainer-copy-guard.mjs';

export const EXPLAINER_FORMAT_VERSION = 'plain-ja-v2';

const ARCHETYPE_LABELS = Object.freeze({
  interactive_ui: '操作できる画面',
  static_ui: '閲覧用の画面',
  backend_api: '裏側の処理',
  platform_infra: '土台のしくみ',
});

const SURFACE_LABELS = Object.freeze({
  mobile: 'スマホアプリ',
  web: 'ウェブ版',
  desktop: 'パソコン版',
  app: 'アプリ',
  api: 'サーバー連携',
  worker: '裏側の処理',
  cli: '運用ツール',
  pipeline: '自動処理',
  student: '生徒向けアプリ',
  coach: 'コーチ向けアプリ',
  admin: '管理画面',
  default: 'アプリ',
});

function hasJapaneseText(value) {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(String(value || ''));
}

function buildSurfaceLabelMap(manifest) {
  const map = {};
  const list = Array.isArray(manifest?.surfaces) ? manifest.surfaces : [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || '').trim();
    const label = String(entry.label || '').trim();
    if (!id) continue;
    if (label && hasJapaneseText(label)) {
      map[id] = label;
    } else if (entry.kind && SURFACE_LABELS[String(entry.kind).toLowerCase()]) {
      map[id] = SURFACE_LABELS[String(entry.kind).toLowerCase()];
    } else if (SURFACE_LABELS[id.toLowerCase()]) {
      map[id] = SURFACE_LABELS[id.toLowerCase()];
    }
  }
  return map;
}

function describeArchetype(archetype) {
  return ARCHETYPE_LABELS[String(archetype || '').trim()] || '主な機能';
}

function describeSurfaces(surfaces, surfaceLabels = {}) {
  const raw = Array.isArray(surfaces) && surfaces.length > 0 ? surfaces : ['app'];
  const labels = raw.map((id) => {
    const key = String(id || '').trim();
    if (surfaceLabels[key]) return surfaceLabels[key];
    if (SURFACE_LABELS[key.toLowerCase()]) return SURFACE_LABELS[key.toLowerCase()];
    if (hasJapaneseText(key)) return key;
    return '対象アプリ';
  });
  return [...new Set(labels)].join('・');
}

function describeFeatureAction(feature) {
  const archetype = String(feature?.archetype || 'interactive_ui');
  if (archetype === 'static_ui') {
    return '必要な情報を整理して、ひと目で分かりやすく確認できます';
  }
  if (archetype === 'backend_api') {
    return 'アプリからの依頼を受け取り、必要な処理と結果を正確に返します';
  }
  if (archetype === 'platform_infra') {
    return '全体の安定稼働と安全なデータのやり取りを裏側で支えます';
  }
  return '画面を見ながら操作でき、必要な確認や入力をスムーズに進められます';
}

function describeFeatureSafety(feature) {
  const hasApi = Boolean(feature?.match?.apiPrefixes?.length);
  const hasData = Boolean(feature?.match?.tablePrefixes?.length);
  if (hasApi && hasData) {
    return '利用権限を確認してから受け付け、必要な情報だけを分けて守ります';
  }
  if (hasApi) {
    return '窓口ごとに本人確認と利用権限の確認を行います';
  }
  if (hasData) {
    return '他の利用者の情報と混ざらないように分けて安全に管理します';
  }
  return '許可のない操作や想定外の入力は受付時に止めます';
}

function buildForbiddenTermsFromDigestInfo(majorDigestInfo) {
  const terms = new Set();
  for (const f of majorDigestInfo?.childFeatures || []) {
    if (f?.featureKey && /[._/-]/.test(f.featureKey)) terms.add(f.featureKey);
    for (const a of f?.match?.apiPrefixes || []) {
      if (a && String(a).length >= 4) terms.add(String(a));
    }
  }
  for (const a of majorDigestInfo?.apiPrefixes || []) {
    if (a && String(a).length >= 4) terms.add(String(a));
  }
  for (const p of majorDigestInfo?.evidenceFiles || []) {
    if (p && String(p).length >= 4) terms.add(String(p));
  }
  if (majorDigestInfo?.securityArchIrDigest) {
    terms.add(String(majorDigestInfo.securityArchIrDigest).slice(0, 12));
  }
  return [...terms];
}

const SECURITY_ARCH_PATH_RE = /(?:auth|rbac|session|token|security|middleware|guard|policy|migration|schema|firestore\.rules|storage\.rules|proto|openapi|router|route|api|worker|monitor|error|adr)/i;
const PURE_VISUAL_EXT_RE = /\.(?:css|scss|sass|less|svg|png|jpg|jpeg|webp|gif|ico|woff2?|ttf|otf|arb|po|pot)$/i;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.harness-stash', 'build', 'dist', '.next', '.dart_tool', 'coverage']);

const TECH_READING_DICT = [
  [/\bD1\b/g, 'ディーワン'],
  [/\bR2\b/g, 'アールツー'],
  [/\bAPI\b/g, 'エーピーアイ'],
  [/\bOIDC\b/g, 'オーアイディーシー'],
  [/\bJWT\b/g, 'ジョット'],
  [/\bRBAC\b/g, 'アールバック'],
  [/\bHMAC\b/g, 'エイチマック'],
  [/\bSHA-?256\b/gi, 'シャーニーゴロク'],
  [/\bE2E\b/g, 'イートゥーイー'],
  [/\bMCP\b/g, 'エムシーピー'],
  [/\bUI\b/g, 'ユーアイ'],
  [/\bCI\b/g, 'シーアイ'],
  [/\bSQL\b/g, 'エスキューエル'],
  [/\bgRPC\b/gi, 'ジーアールピーシー'],
  [/\bHTTPS\b/g, 'エイチティーティーピーエス'],
  [/\bTTL\b/g, 'ティーティーエル'],
  [/\bPII\b/g, '個人情報'],
  [/\bIR\b/g, 'アイアール'],
];

export function normalizeNarrationText(text) {
  let out = String(text || '').trim();
  for (const [pattern, reading] of TECH_READING_DICT) {
    out = out.replace(pattern, reading);
  }
  return out;
}

async function listRepoFiles(rootDir, prefix = '', maxFiles = 4000) {
  const dir = prefix ? join(rootDir, prefix) : rootDir;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const e of entries) {
    if (files.length >= maxFiles) break;
    if (e.isSymbolicLink() || IGNORED_DIRS.has(e.name)) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      files.push(...(await listRepoFiles(rootDir, rel, maxFiles - files.length)));
    } else if (e.isFile()) {
      files.push(normalizePosixPath(rel));
    }
  }
  return files.sort();
}

/**
 * Computes deterministic `security_arch_ir_digest` for each `majorFeature` in a v2 manifest.
 * Pure visual/CSS/i18n edits do NOT change this digest, avoiding unnecessary video rebuilds.
 */
export async function computeMajorArchDigests({
  manifest,
  repoRoot = process.cwd(),
  repoFiles = null,
} = {}) {
  const allFiles = repoFiles || (await listRepoFiles(resolve(repoRoot)));
  const majors = Array.isArray(manifest?.majorFeatures) ? manifest.majorFeatures : [];
  const features = Array.isArray(manifest?.features) ? manifest.features : [];
  const results = [];

  for (const major of majors) {
    const majorKey = major.majorKey || major.key;
    const childFeatures = features.filter((f) => f.majorKey === majorKey && f.lifecycle !== 'deprecated');
    const sourceGlobs = [];
    const apiPrefixes = [];
    const tablePrefixes = [];

    for (const f of childFeatures) {
      const m = f.match || {};
      for (const g of m.sourceGlobs || m.sources || []) sourceGlobs.push(g);
      for (const a of m.apiPrefixes || []) apiPrefixes.push(a);
      for (const t of m.tablePrefixes || []) tablePrefixes.push(t);
    }

    const matchedFiles = allFiles.filter((filePath) => {
      if (PURE_VISUAL_EXT_RE.test(filePath)) return false;
      if (sourceGlobs.length > 0 && matchAnyGlob(sourceGlobs, filePath)) return true;
      return false;
    });

    const securityRelevantFiles = matchedFiles.filter((f) => SECURITY_ARCH_PATH_RE.test(f));
    const filesToHash = securityRelevantFiles.length > 0 ? securityRelevantFiles : matchedFiles.slice(0, 60);

    const fileHashes = [];
    for (const rel of filesToHash.slice(0, 120)) {
      const bytes = await readFile(resolve(repoRoot, rel)).catch(() => null);
      if (!bytes) continue;
      fileHashes.push({ path: rel, sha256: sha256Hex(bytes).slice(0, 16) });
    }

    const irPayload = {
      explainerFormatVersion: EXPLAINER_FORMAT_VERSION,
      majorKey,
      title: major.title,
      childFeatureKeys: childFeatures.map((f) => f.featureKey).sort(),
      archetypes: childFeatures.map((f) => `${f.featureKey}:${f.archetype || 'interactive_ui'}`).sort(),
      apiPrefixes: [...new Set(apiPrefixes)].sort(),
      tablePrefixes: [...new Set(tablePrefixes)].sort(),
      files: fileHashes,
    };
    const securityArchIrDigest = sha256Hex(JSON.stringify(irPayload));

    results.push({
      majorKey,
      title: major.title,
      explainerFormatVersion: EXPLAINER_FORMAT_VERSION,
      targetDurationSec: Number(major.explainer?.targetDurationSec || 150),
      childFeatures,
      apiPrefixes: irPayload.apiPrefixes,
      tablePrefixes: irPayload.tablePrefixes,
      evidenceFiles: fileHashes.map((f) => f.path),
      securityArchIrDigest,
    });
  }

  return results;
}

/**
 * Generates a deterministic 9:16 ExplainerSpec with chapters mapped to `coveredFeatureKeys`.
 */
export function buildDeterministicExplainerSpec(
  majorDigestInfo,
  { projectName = '対象プロダクト', surfaceLabels = {} } = {},
) {
  const { majorKey, title, childFeatures, apiPrefixes, tablePrefixes, securityArchIrDigest } = majorDigestInfo;
  const subKeys = childFeatures.map((f) => f.featureKey);
  const allSurfacesText = describeSurfaces(
    childFeatures.flatMap((f) => (Array.isArray(f.surfaces) ? f.surfaces : ['app'])),
    surfaceLabels,
  );

  const scenes = [
    {
      id: 'ch-overview',
      title: `${title} の全体像`,
      kind: 'overview',
      coveredFeatureKeys: subKeys.slice(0, 2),
      narration: `${projectName} の「${title}」でできることと、安心して使うための安全対策を紹介します。対象となる ${childFeatures.length} 個の機能の使い方を順番に確認します。`,
      bullets: childFeatures.slice(0, 4).map((f) => `${f.title}（${describeArchetype(f.archetype)}）`),
    },
    ...childFeatures.slice(0, 5).map((f, idx) => {
      const surfaceText = describeSurfaces(f.surfaces, surfaceLabels);
      const actionText = describeFeatureAction(f);
      const safetyText = describeFeatureSafety(f);
      return {
        id: `ch-feat-${idx + 1}`,
        title: f.title,
        kind: idx % 2 === 0 ? 'architecture' : 'dataflow',
        coveredFeatureKeys: [f.featureKey],
        narration: `「${f.title}」は${surfaceText}で使える機能です。${actionText}。また、${safetyText}。`,
        bullets: [
          `対象アプリ: ${surfaceText}`,
          `できること: ${actionText}`,
          `安全対策: ${safetyText}`,
        ],
      };
    }),
    {
      id: 'ch-security',
      title: '安心して使うための安全対策',
      kind: 'security',
      coveredFeatureKeys: subKeys,
      narration: '最後に安全対策です。本人確認と権限チェック、情報の保護、そして変更が入ったときの自動見直しによって、いつでも安心して使える状態を保ちます。',
      bullets: [
        apiPrefixes.length ? '安全対策: 窓口ごとに本人確認と利用権限の確認を行います' : '安全対策: 許可のない操作は受付時にすべて止めます',
        tablePrefixes.length ? 'データ保護: 必要な情報だけを分けて安全に管理します' : 'データ保護: 他の利用者や案件の情報と混ざらないように守ります',
        '鮮度管理: 内容に大きな変更が入ったときは解説を自動で見直します',
      ],
    },
  ];

  const designPoints = [
    {
      category: '全体構成',
      title: `${title}（${childFeatures.length}つの機能をまとめて案内）`,
      detail: `対象アプリは${allSurfacesText}です。できることと使い方を分かりやすく確認できます。`,
    },
    ...(apiPrefixes.length > 0 ? [{
      category: 'できること',
      title: '依頼の受付と確認の流れ',
      detail: 'アプリからの操作を正しい手順で受け取り、必要な結果だけを分かりやすく返します。',
    }] : []),
    ...(tablePrefixes.length > 0 ? [{
      category: '安全対策',
      title: '情報の安全な保管',
      detail: '必要な情報だけを整理して保管し、関係のない利用者の情報と混ざらないように守ります。',
    }] : []),
  ];

  const securityCheckpoints = [
    {
      area: '本人確認',
      title: '許可のない操作の遮断',
      status: 'verified',
      detail: '利用権限のないアクセスや想定外の操作は、入口で確実に止めます。',
    },
    {
      area: '鮮度管理',
      title: '解説内容の自動更新チェック',
      status: 'verified',
      detail: '機能や安全対策に大きな変更が入ったときだけ、解説を新しい内容へ作り直します。',
    },
  ];

  const spec = {
    majorKey,
    scopeKind: 'major',
    explainerFormatVersion: EXPLAINER_FORMAT_VERSION,
    title: `${title}｜やさしい機能と安全対策ガイド`,
    summary: `${title} の対象アプリ・できること・安全対策を縦型動画で分かりやすく案内します`,
    securityArchIrDigest,
    scenes,
    designPoints,
    securityCheckpoints,
  };

  assertPlainExplainerCopy(spec, {
    context: 'deterministic_spec',
    forbiddenTerms: buildForbiddenTermsFromDigestInfo(majorDigestInfo),
  });
  return spec;
}

/**
 * Pluggable TTS synthesis:
 *  - `edge-tts`: Free Microsoft neural Japanese TTS (`ja-JP-KeitaNeural`)
 *  - `local-oss`: User-supplied shell command (`BAYNEX_LOCAL_TTS_CMD`, e.g. VOICEVOX / Piper)
 *  - `silent`: Deterministic silent WAV via ffmpeg (offline CI smoke test)
 *  (Metered `gemini-tts` was retired under Item #656.)
 */
export async function synthesizeTtsAudio({
  text,
  outPath,
  provider = 'auto',
  voice = 'ja-JP-KeitaNeural',
  cacheDir = '.harness-stash/tts-cache',
  env = process.env,
} = {}) {
  const normalized = normalizeNarrationText(text);
  const resolvedProvider = provider === 'auto'
    ? (env.BAYNEX_TTS_PROVIDER || (env.BAYNEX_LOCAL_TTS_CMD ? 'local-oss' : 'edge-tts'))
    : provider;

  const cacheKey = sha256Hex(`${resolvedProvider}:${voice}:${normalized}`);
  const absCacheDir = resolve(cacheDir);
  await mkdir(absCacheDir, { recursive: true });
  const ext = extname(outPath) || '.mp3';
  const cachedPath = join(absCacheDir, `${cacheKey}${ext}`);

  const cachedStat = await stat(cachedPath).catch(() => null);
  if (cachedStat?.isFile() && cachedStat.size > 0) {
    const bytes = await readFile(cachedPath);
    await writeFile(outPath, bytes);
    return { provider: resolvedProvider, cacheHit: true, path: outPath };
  }

  if (resolvedProvider === 'silent') {
    const approxSec = Math.max(2, Math.min(12, Math.ceil(normalized.length / 12)));
    const res = spawnSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono',
      '-t', String(approxSec), '-q:a', '9', outPath,
    ], { encoding: 'utf8', timeout: 20_000 });
    if (res.status !== 0) throw new Error(`silent_tts_failed:${(res.stderr || '').slice(-300)}`);
    await writeFile(cachedPath, await readFile(outPath));
    return { provider: 'silent', cacheHit: false, path: outPath };
  }

  if (resolvedProvider === 'edge-tts') {
    const bin = env.EDGE_TTS_BIN || 'edge-tts';
    const res = spawnSync(bin, ['--voice', voice, '--text', normalized, '--write-media', outPath], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (res.status !== 0) {
      throw new Error(`edge_tts_failed:${(res.stderr || res.error?.message || '').slice(-300)}`);
    }
    await writeFile(cachedPath, await readFile(outPath));
    return { provider: 'edge-tts', cacheHit: false, path: outPath };
  }

  if (resolvedProvider === 'local-oss') {
    const cmdTemplate = env.BAYNEX_LOCAL_TTS_CMD;
    if (!cmdTemplate) throw new Error('local_oss_tts_missing_BAYNEX_LOCAL_TTS_CMD');
    const cmd = cmdTemplate
      .replaceAll('{text}', normalized.replaceAll('"', '\\"'))
      .replaceAll('{out}', outPath);
    const res = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 60_000 });
    if (res.status !== 0) throw new Error(`local_oss_tts_failed:${(res.stderr || '').slice(-300)}`);
    await writeFile(cachedPath, await readFile(outPath));
    return { provider: 'local-oss', cacheHit: false, path: outPath };
  }

  throw new Error(`unsupported_tts_provider:${resolvedProvider}`);
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderSlideHtml(scene, { index, total, majorTitle }) {
  assertPlainExplainerCopy({ majorTitle, scenes: [scene] }, { context: 'slide_html' });
  const segs = Array.from({ length: total }, (_, i) => `<div class="seg ${i <= index ? 'on' : ''}"></div>`).join('');
  const items = (scene.bullets || []).map((b) => `<div class="item">${escapeHtml(b)}</div>`).join('');
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><style>
  *{box-sizing:border-box;margin:0;padding:0;font-family:"Noto Sans JP","Hiragino Sans",sans-serif}
  body{width:720px;height:1280px;background:linear-gradient(180deg,#0E1D2D 0%,#08111B 100%);color:#F1F5F9;padding:52px 42px;display:flex;flex-direction:column}
  .segs{display:flex;gap:8px;margin-bottom:28px}.seg{flex:1;height:6px;border-radius:99px;background:rgba(255,255,255,.18)}.seg.on{background:#6EE7C8}
  .pill{align-self:flex-start;padding:10px 18px;border-radius:999px;background:rgba(110,231,200,.14);border:1px solid rgba(110,231,200,.4);color:#6EE7C8;font-size:20px;font-weight:700;margin-bottom:22px}
  h1{font-size:44px;line-height:1.3;font-weight:800;margin-bottom:32px}
  .card{flex:1;display:flex;flex-direction:column;gap:18px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.14);border-radius:24px;padding:30px}
  .item{background:rgba(15,23,42,.75);border:1px solid rgba(148,163,184,.25);border-radius:16px;padding:22px 24px;font-size:26px;line-height:1.45;font-weight:600}
  .sub{margin-top:28px;background:rgba(0,0,0,.68);border-radius:18px;padding:24px 26px;font-size:26px;line-height:1.5;font-weight:700;text-align:center}
  </style></head><body>
  <div class="segs">${segs}</div>
  <div class="pill">第${index + 1}章 / 全${total}章 · ${escapeHtml(majorTitle)}</div>
  <h1>${escapeHtml(scene.title)}</h1>
  <div class="card">${items}</div>
  <div class="sub">${escapeHtml(scene.narration)}</div>
  </body></html>`;
}

export async function planMajorExplainerSync({
  manifestPath = DEFAULT_MANIFEST_PATH,
  repoRoot = process.cwd(),
  existingDigests = {},
  onlyMajor = null,
  force = false,
  maxPerRun = 3,
} = {}) {
  const { manifest, validation } = await loadAndValidateManifest(manifestPath, repoRoot);
  if (!validation.ok) throw new Error(`invalid_feature_manifest:${validation.errors.join(',')}`);
  const digests = await computeMajorArchDigests({ manifest, repoRoot });
  const filtered = onlyMajor ? digests.filter((d) => d.majorKey === onlyMajor) : digests;
  const surfaceLabels = buildSurfaceLabelMap(manifest);
  const projectName = manifest.projectName || manifest.projectTitle || '対象プロダクト';

  const actions = [];
  let queued = 0;
  for (const d of filtered) {
    const prevDigest = existingDigests[d.majorKey] || '';
    const changed = force || !prevDigest || prevDigest !== d.securityArchIrDigest;
    const withinBudget = queued < maxPerRun;
    const action = !changed ? 'skip_unchanged' : (withinBudget ? 'generate' : 'defer_budget_cap');
    if (action === 'generate') queued += 1;
    actions.push({
      majorKey: d.majorKey,
      title: d.title,
      action,
      securityArchIrDigest: d.securityArchIrDigest,
      previousDigest: prevDigest || null,
      coveredFeatureKeys: d.childFeatures.map((f) => f.featureKey),
      spec: action === 'generate' ? buildDeterministicExplainerSpec(d, { projectName, surfaceLabels }) : null,
    });
  }

  return {
    ok: true,
    totalMajors: filtered.length,
    toGenerateCount: queued,
    skippedCount: actions.filter((a) => a.action === 'skip_unchanged').length,
    deferredCount: actions.filter((a) => a.action === 'defer_budget_cap').length,
    actions,
  };
}

export async function publishMajorExplainer({
  videoPath,
  thumbnailPath = null,
  spec,
  chapters,
  durationSec,
  projectId,
  commitSha = null,
  authMode = 'auto',
  apiOrigin = DEFAULT_API_ORIGIN,
  mcpUrl = '',
  envFile = '',
  dryRun = false,
  fetchImpl = globalThis.fetch,
  env = process.env,
} = {}) {
  assertPlainExplainerCopy(
    {
      ...spec,
      ...(Array.isArray(chapters) ? { chapters } : {}),
    },
    { context: 'publish_major_explainer' },
  );

  const videoBytes = await readFile(videoPath);
  const videoSha = sha256Hex(videoBytes);
  const thumbBytes = thumbnailPath ? await readFile(thumbnailPath).catch(() => null) : null;

  const preparePayload = {
    projectId,
    featureKey: spec.majorKey,
    featureTitle: spec.title,
    scopeKind: 'major',
    securityArchIrDigest: spec.securityArchIrDigest,
    title: spec.title,
    summary: spec.summary,
    contentType: 'video/mp4',
    byteSize: videoBytes.byteLength,
    sha256: videoSha,
    durationSec: Number(durationSec || 0),
    width: 720,
    height: 1280,
    chapters,
    designPoints: spec.designPoints || [],
    securityCheckpoints: spec.securityCheckpoints || [],
    ...(commitSha ? { sourceCommitSha: commitSha } : {}),
    hasThumbnail: Boolean(thumbBytes),
  };

  if (dryRun) return { ok: true, dryRun: true, preparePayload };

  const auth = await resolveAuthContext({ mode: authMode, apiOrigin, mcpUrl, envFile, env, fetchImpl });
  const prepared = auth.mode === 'oidc'
    ? await postCiJson('/api/ci/v1/feature-explainers/prepare', preparePayload, auth, {
      idempotencyKey: `explainer-${projectId}-${spec.majorKey}-${videoSha.slice(0, 12)}`,
      fetchImpl,
    })
    : await callWorkExecMcp('manage_feature_explainers', {
      action: 'prepare_explainer_video',
      ...preparePayload,
    }, auth, { fetchImpl });

  const contentUrl = prepared?.upload?.contentUrl;
  if (!contentUrl) throw new Error(`explainer_prepare_missing_upload_url:${JSON.stringify(prepared)}`);
  await putSignedBinary(contentUrl, videoBytes, { contentType: 'video/mp4', auth, fetchImpl });
  if (thumbBytes && prepared?.upload?.thumbnailUrl) {
    await putSignedBinary(prepared.upload.thumbnailUrl, thumbBytes, { contentType: 'image/png', auth, fetchImpl });
  }

  const completed = auth.mode === 'oidc'
    ? await postCiJson('/api/ci/v1/feature-explainers/complete', { projectId, videoId: prepared.videoId }, auth, { fetchImpl })
    : await callWorkExecMcp('manage_feature_explainers', {
      action: 'complete_explainer_video',
      projectId,
      videoId: prepared.videoId,
    }, auth, { fetchImpl });

  return { ok: true, transport: auth.mode, videoId: prepared.videoId, completed };
}

function probeDurationSec(filePath) {
  const res = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'csv=p=0',
    filePath,
  ], { encoding: 'utf8', timeout: 15_000 });
  const dur = Number.parseFloat((res.stdout || '').trim());
  return Number.isFinite(dur) && dur > 0 ? dur : 4;
}

/**
 * Renders a 720x1280 9:16 MP4 + thumbnail PNG + chapter timestamp list from a Major ExplainerSpec
 * using Playwright Chromium + pluggable TTS + ffmpeg (runs on GitHub Actions ubuntu-latest).
 */
export async function renderMajorExplainerVideo({
  spec,
  outDir = '.harness-stash/explainers',
  ttsProvider = 'auto',
  voice = 'ja-JP-KeitaNeural',
  cacheDir = '.harness-stash/tts-cache',
  playwrightChromium = null,
  env = process.env,
} = {}) {
  assertPlainExplainerCopy(spec, { context: 'render_major_explainer' });

  const workDir = resolve(outDir, spec.majorKey);
  await mkdir(workDir, { recursive: true });

  let chromium = playwrightChromium;
  if (!chromium) {
    const pw = await import('playwright').catch(() => import('@playwright/test'));
    chromium = pw.chromium;
  }

  const browser = await chromium.launch({ headless: true });
  const segmentPaths = [];
  const chapters = [];
  let cursorSec = 0;

  try {
    const page = await browser.newPage({ viewport: { width: 720, height: 1280 } });
    for (let i = 0; i < spec.scenes.length; i += 1) {
      const scene = spec.scenes[i];
      const slidePng = join(workDir, `slide-${i + 1}.png`);
      const audioPath = join(workDir, `voice-${i + 1}.mp3`);
      const segMp4 = join(workDir, `seg-${i + 1}.mp4`);

      const html = renderSlideHtml(scene, { index: i, total: spec.scenes.length, majorTitle: spec.title });
      await page.setContent(html, { waitUntil: 'load' });
      await page.screenshot({ path: slidePng, type: 'png' });

      await synthesizeTtsAudio({
        text: scene.narration,
        outPath: audioPath,
        provider: ttsProvider,
        voice,
        cacheDir,
        env,
      });

      const dur = Number(probeDurationSec(audioPath).toFixed(2));
      const enc = spawnSync('ffmpeg', [
        '-y',
        '-loop', '1', '-i', slidePng,
        '-i', audioPath,
        '-c:v', 'libx264', '-tune', 'stillimage', '-r', '30',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        '-shortest',
        '-movflags', '+faststart',
        segMp4,
      ], { encoding: 'utf8', timeout: 120_000 });
      if (enc.status !== 0) {
        throw new Error(`ffmpeg_scene_encode_failed:${(enc.stderr || '').slice(-400)}`);
      }
      segmentPaths.push(segMp4);

      const startSec = Number(cursorSec.toFixed(2));
      const endSec = Number((cursorSec + dur).toFixed(2));
      chapters.push({
        id: scene.id || `ch-${i + 1}`,
        title: scene.title,
        startSec,
        endSec,
        summary: String(scene.narration || '').slice(0, 140),
        kind: scene.kind || 'architecture',
        coveredFeatureKeys: Array.isArray(scene.coveredFeatureKeys) ? scene.coveredFeatureKeys : [],
      });
      cursorSec = endSec;
    }
  } finally {
    await browser.close();
  }

  const concatListPath = join(workDir, 'concat.txt');
  await writeFile(concatListPath, `${segmentPaths.map((p) => `file '${p.replaceAll("'", "'\\''")}'`).join('\n')}\n`, 'utf8');
  const videoPath = join(workDir, `${spec.majorKey}.mp4`);
  const cat = spawnSync('ffmpeg', [
    '-y', '-f', 'concat', '-safe', '0', '-i', concatListPath,
    '-c', 'copy', '-movflags', '+faststart', videoPath,
  ], { encoding: 'utf8', timeout: 120_000 });
  if (cat.status !== 0) throw new Error(`ffmpeg_concat_failed:${(cat.stderr || '').slice(-400)}`);

  const thumbnailPath = join(workDir, 'slide-1.png');
  const manifestOut = join(workDir, 'explainer-manifest.json');
  await writeFile(manifestOut, `${JSON.stringify({ ...spec, durationSec: cursorSec, chapters, videoPath, thumbnailPath }, null, 2)}\n`, 'utf8');

  return { ok: true, videoPath, thumbnailPath, durationSec: cursorSec, chapters, manifestPath: manifestOut };
}

function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  const flags = new Set(['force', 'dry-run', 'json', 'publish']);
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (!tok.startsWith('--')) throw new Error(`unexpected_arg:${tok}`);
    const eq = tok.indexOf('=');
    if (eq !== -1) opts[tok.slice(2, eq)] = tok.slice(eq + 1);
    else {
      const k = tok.slice(2);
      if (flags.has(k)) opts[k] = true;
      else if (rest[i + 1] !== undefined) opts[k] = rest[++i];
      else throw new Error(`missing_value:--${k}`);
    }
  }
  return { command, opts };
}

async function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log([
      'Usage:',
      '  baynex-explainer-sync plan [--manifest .baynex/spec-manifest.json] [--major <majorKey>] [--max-per-run 3] [--force] [--json]',
      '  baynex-explainer-sync render [--manifest .baynex/spec-manifest.json] [--major <majorKey>] [--tts auto|edge-tts|local-oss|silent] [--out-dir .harness-stash/explainers] [--max-per-run 3] [--force] [--publish] [--project-id <id>] [--mode auto|oidc|mcp] [--dry-run]',
      '  baynex-explainer-sync publish --video <mp4> --spec <spec.json> [--thumbnail <png>] [--duration <sec>] [--project-id <id>] [--mode auto|oidc|mcp] [--api-origin <url>] [--mcp-url <url>] [--dry-run]',
    ].join('\n'));
    return;
  }
  const { command, opts } = parseCli(argv);
  const cwd = opts.target || process.cwd();

  if (command === 'plan') {
    const existingDigests = opts['existing-digests'] ? JSON.parse(await readFile(resolve(cwd, opts['existing-digests']), 'utf8')) : {};
    const plan = await planMajorExplainerSync({
      manifestPath: opts.manifest || DEFAULT_MANIFEST_PATH,
      repoRoot: cwd,
      existingDigests,
      onlyMajor: opts.major || null,
      force: Boolean(opts.force),
      maxPerRun: opts['max-per-run'] ? Number(opts['max-per-run']) : 3,
    });
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  if (command === 'render') {
    const existingDigests = opts['existing-digests'] ? JSON.parse(await readFile(resolve(cwd, opts['existing-digests']), 'utf8')) : {};
    const plan = await planMajorExplainerSync({
      manifestPath: opts.manifest || DEFAULT_MANIFEST_PATH,
      repoRoot: cwd,
      existingDigests,
      onlyMajor: opts.major || null,
      force: Boolean(opts.force),
      maxPerRun: opts['max-per-run'] ? Number(opts['max-per-run']) : 3,
    });
    const rendered = [];
    for (const item of plan.actions.filter((a) => a.action === 'generate' && a.spec)) {
      if (opts['dry-run']) {
        rendered.push({ majorKey: item.majorKey, dryRun: true, securityArchIrDigest: item.securityArchIrDigest });
        continue;
      }
      const out = await renderMajorExplainerVideo({
        spec: item.spec,
        outDir: resolve(cwd, opts['out-dir'] || '.harness-stash/explainers'),
        ttsProvider: opts.tts || 'auto',
      });
      let pub = null;
      if (opts.publish) {
        pub = await publishMajorExplainer({
          videoPath: out.videoPath,
          thumbnailPath: out.thumbnailPath,
          spec: item.spec,
          chapters: out.chapters,
          durationSec: out.durationSec,
          projectId: opts['project-id'] || process.env.BAYNEX_PROJECT_ID || '',
          commitSha: opts['commit-sha'] || process.env.GITHUB_SHA || getGitHeadSha(cwd) || null,
          authMode: opts.mode || 'auto',
          apiOrigin: opts['api-origin'] || DEFAULT_API_ORIGIN,
          mcpUrl: opts['mcp-url'] || '',
          envFile: opts['env-file'] || '',
        });
      }
      rendered.push({ majorKey: item.majorKey, ...out, publish: pub });
    }
    console.log(JSON.stringify({ ok: true, planSummary: { toGenerateCount: plan.toGenerateCount, skippedCount: plan.skippedCount }, rendered }, null, 2));
    return;
  }

  if (command === 'publish') {
    if (!opts.video || !opts.spec) throw new Error('missing_required:--video_and_--spec');
    const spec = JSON.parse(await readFile(resolve(cwd, opts.spec), 'utf8'));
    const chapters = Array.isArray(spec.chapters) ? spec.chapters : (spec.scenes || []).map((s, idx) => ({
      id: s.id || `ch-${idx + 1}`,
      title: s.title,
      startSec: Number(s.startSec ?? idx * 20),
      ...(s.endSec !== undefined ? { endSec: Number(s.endSec) } : {}),
      summary: s.summary || s.narration?.slice(0, 120) || '',
      kind: s.kind || 'architecture',
      coveredFeatureKeys: Array.isArray(s.coveredFeatureKeys) ? s.coveredFeatureKeys : [],
    }));
    const result = await publishMajorExplainer({
      videoPath: resolve(cwd, opts.video),
      thumbnailPath: opts.thumbnail ? resolve(cwd, opts.thumbnail) : null,
      spec,
      chapters,
      durationSec: opts.duration ? Number(opts.duration) : 60,
      projectId: opts['project-id'] || spec.projectId || process.env.BAYNEX_PROJECT_ID || '',
      commitSha: opts['commit-sha'] || process.env.GITHUB_SHA || getGitHeadSha(cwd) || null,
      authMode: opts.mode || 'auto',
      apiOrigin: opts['api-origin'] || DEFAULT_API_ORIGIN,
      mcpUrl: opts['mcp-url'] || '',
      envFile: opts['env-file'] || '',
      dryRun: Boolean(opts['dry-run']),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`unknown_command:${command}`);
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exitCode = 2;
  });
}
