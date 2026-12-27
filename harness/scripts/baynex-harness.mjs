#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runQualityGate } from './quality-gate.mjs';
import { OPS_MANIFEST_PATH, runOpsCheck } from './ops-check.mjs';
import { computeStashStats, pruneStashDir } from './stash-run.mjs';
import { initFeatureManifest, loadAndValidateManifest } from './feature-manifest.mjs';

export const HARNESS_VERSION = '1.8.0';
export const DEFAULT_KIT_REPO = 'koikenosalmon/baynex-agent-skills';
export const DEFAULT_KIT_REF = 'main';
export const MARKER_BEGIN = '<!-- baynex-harness:begin -->';
export const MARKER_END = '<!-- baynex-harness:end -->';

const DEFAULT_SOURCE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MANAGED_SUBDIR = '.baynex/harness';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function listFilesRecursive(rootDir, prefix = '') {
  const dir = prefix ? join(rootDir, prefix) : rootDir;
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === '__pycache__' || entry.name === '.DS_Store' || entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo')) {
      continue;
    }
    if (entry.isSymbolicLink()) throw new Error(`symlink_not_allowed:${prefix ? `${prefix}/${entry.name}` : entry.name}`);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(rootDir, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files.sort();
}

function detectSourceCommit(sourceRoot) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: sourceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function extractLocalMarkdownLinks(text) {
  const links = [];
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^(https?:|mailto:|baynex:)/i.test(target)) continue;
    links.push(target);
  }
  return links;
}

export function renderAgentsManagedBlock({ kitRepo, kitRef }) {
  const sourceHint = kitRepo ? `${kitRepo}@${kitRef}` : 'baynex-harness';
  return [
    MARKER_BEGIN,
    `<!-- managed by baynex-harness v${HARNESS_VERSION} (${sourceHint}); do not edit inside markers -->`,
    '## 共通開発ハーネス（Imported Common Harness）',
    '',
    '- **基本スタンス（進捗優先・判断AIフィードバック駆動）**: 構文/ビルド破壊・NUL バイト・秘密情報漏洩・本番保護・基本契約（認可・MCP 専用境界）のみ厳守する。細かな設計・行数・命名・リファクタは判断AI（Decisions API / `review-lint`）の指摘を受けて直す。',
    '- **共通ルール正本**: [COMMON_HARNESS.md](.baynex/harness/COMMON_HARNESS.md)',
    '- **緩いコード基準**: [CODE_STANDARDS_COMMON.md](.baynex/harness/CODE_STANDARDS_COMMON.md)',
    '- **運用自動化青写真・標準契約**: [OPS_AUTOMATION_BLUEPRINT.md](.baynex/harness/OPS_AUTOMATION_BLUEPRINT.md) / [OPERATIONS_STANDARD.md](.baynex/harness/OPERATIONS_STANDARD.md)',
    '- **クラウドコスト設計・監視標準**: [CLOUD_COST_STANDARD.md](.baynex/harness/CLOUD_COST_STANDARD.md)（D1/R2/DO/Workers のコスト設計と判断AIレビュー基準）',
    '- **オンデマンド開発プレイブック**: [baynex-dev SKILL.md](.baynex/harness/skills/baynex-dev/SKILL.md)（調査・バグ修正・機能実装・リファクタ・ミューテーションテスト改善ループ・波及確認・判断AIデザインレビュー/UIセルフレビュー・PR 配送）',
    '- **オーナー提示前の判断AIデザインレビュー（CI 不要・必須）**: デザインモックアップ・実画面スクショ・UI 差分をオーナーへ提示する前は必ず MCP `review_design` または `node .baynex/harness/scripts/design-review.mjs --image <png> --image <今の画面.png> --role reference --project-id <id> --request-text <依頼の原文>` を実行し、`blockingIssues` と AI感を解消して合格してから提示する（詳細: [DESIGN_REVIEW_MCP.md](.baynex/harness/DESIGN_REVIEW_MCP.md)）',
    '- **実装完了時の動作確認動画（UI変更は必須）**: 完成画面を `node .baynex/harness/scripts/demo-video.mjs share --url <画面URL> --steps <操作.mjs> --project <ID> --work-item <ID>` で撮影・添付してから完了報告する。動画がないUI変更の完了報告は `demo_video_required` で止まる。画面の変更がない作業は対象外',
    '- **機能マップ 5 観点自動同期基盤**: `.baynex/spec-manifest.json` v2・差分テスト取込・ヘッドレス UI 撮影・M:N E2E 動画・大機能 9:16 解説動画の共通 CLI / Reusable Workflow は [FEATURE_MAP_5PILLARS_GUIDE.md](.baynex/harness/FEATURE_MAP_5PILLARS_GUIDE.md) を参照',
    '- **技術構成・アーキテクチャ自動同期**: 決定論的静的スキャナ `node .baynex/harness/scripts/architecture-scan.mjs --scan` / `--sync --auth oidc`（外部 npm 依存・LLM ゼロ、ORM 不使用明示）で Baynex 横断比較マトリクスへ同期',
    '- **最小品質・運用安全ゲート**: `node .baynex/harness/scripts/quality-gate.mjs` / `node .baynex/harness/scripts/ops-check.mjs`（構文・NUL・秘密情報・無注釈破壊的 DDL・全開放ルールのみ機械ブロック）',
    '- **コンテキスト分離（Strands Stash 型 Progressive Disclosure）**: 長大なビルド・テスト・監査・E2E 出力は `node .baynex/harness/scripts/stash-run.mjs -- <cmd>` で `.harness-stash/` へ自動退避し、要点プレビューと退避パスのみ LLM へ返す（KPI 集計: `--stats`、清掃: `--prune`）',
    '- **ステアリング原則（詳細: [principles.md](.baynex/harness/skills/baynex-dev/references/principles.md)）**: Subtract Before You Add / Foundational Thinking / Boundary Discipline / Fix Root Causes / Prove It Works / Test Behavior, Not Implementation / Sequence Verifiable Units / Guard the Context Window / Never Block on the Human / Encode Lessons in Structure',
    MARKER_END,
  ].join('\n');
}

export function renderClaudeManagedBlock() {
  return [
    MARKER_BEGIN,
    `<!-- managed by baynex-harness v${HARNESS_VERSION}; do not edit inside markers -->`,
    '## Claude Code 共通アダプタ',
    '',
    '- 全ルール・固有設定の正本は [AGENTS.md](AGENTS.md) と [COMMON_HARNESS.md](.baynex/harness/COMMON_HARNESS.md)。タスク種別に応じて [baynex-dev SKILL.md](.baynex/harness/skills/baynex-dev/SKILL.md) をオンデマンドで読む。',
    '- 小〜中規模の調査・実装・修正・テストはメインエージェントが直接実行してよい。大量探索や互いに重複しない並列作業だけサブエージェントへ分離する（`Guard the Context Window`）。',
    '- リポジトリローカルのスキルは `.claude/skills/` から解決し、相対リンクは本体ディレクトリ基準で解決する。',
    MARKER_END,
  ].join('\n');
}

function renderStarterAgents({ projectName, projectId, documentId, repositoryId, baynexUrl, managedBlock }) {
  const lines = [
    `# ${projectName || 'Project'} Agent Rules`,
    '',
    'このファイルの上部にはこのプロジェクト固有の設定・ID・制約だけを薄く記述します。下部の `baynex-harness` 管理ブロックは共通ハーネス同期で自動更新されます。',
    '',
    '## プロジェクト固有設定',
    '',
    `- Baynex URL: ${baynexUrl || '<利用環境のHTTPS origin>'}`,
    `- projectId / productId: ${projectId || '<実際のプロダクトID>'}`,
    `- 参照する documentId / specificationId: ${documentId || '<実際の仕様書ID>'}`,
    `- テスト連携の repositoryId: ${repositoryId || '<このリポジトリ固有のID>'}`,
    '- ビルド・テスト・デプロイ・ブランチ規約: このプロジェクト固有のコマンドや制約をここへ追記する。',
    '- 秘密値や資格情報はリポジトリへ保存しない。',
    '',
    managedBlock,
    '',
  ];
  return lines.join('\n');
}

function renderStarterClaude({ projectName, managedBlock }) {
  return [
    `# ${projectName || 'Project'} Claude Code アダプタ`,
    '',
    managedBlock,
    '',
  ].join('\n');
}

export function spliceManagedBlock(existingText, managedBlock) {
  const beginMatches = [...existingText.matchAll(new RegExp(MARKER_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))];
  const endMatches = [...existingText.matchAll(new RegExp(MARKER_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))];

  if (beginMatches.length === 0 && endMatches.length === 0) {
    const trimmed = existingText.endsWith('\n') ? existingText : `${existingText}\n`;
    return `${trimmed}\n${managedBlock}\n`;
  }
  if (beginMatches.length !== 1 || endMatches.length !== 1 || beginMatches[0].index >= endMatches[0].index) {
    throw new Error('malformed_harness_markers');
  }
  const start = beginMatches[0].index;
  const end = endMatches[0].index + MARKER_END.length;
  return `${existingText.slice(0, start)}${managedBlock}${existingText.slice(end)}`;
}

function renderSkillAdapter() {
  return [
    '---',
    'name: baynex-dev',
    'description: 共通開発ハーネスのタスク（調査・バグ修正・機能実装・リファクタリング・波及確認・PR〜main反映）を、pstack 由来のタスク種別プレイブック・原則・実測証跡ベースで進める。',
    '---',
    '',
    '# 共通開発プレイブック（`baynex-dev`）',
    '',
    '[共通のスキル本文](../../../.baynex/harness/skills/baynex-dev/SKILL.md)を読み、その手順に従う。',
    '本体とプレイブック・参照文書はこのファイルから `../../../.baynex/harness/skills/baynex-dev/` にある。相対リンクはすべて `.baynex/harness/skills/baynex-dev/` 基準で解決する。',
    '',
  ].join('\n');
}

async function renderCallerWorkflow({ sourceRoot, kitRepo, kitRef, baseBranch, crossOwner }) {
  const templateName = crossOwner
    ? 'caller-decisions-pr-review-cross-owner.yml'
    : 'caller-decisions-pr-review.yml';
  let content = await readFile(join(sourceRoot, 'templates', templateName), 'utf8');
  if (kitRepo) {
    content = content
      .replaceAll('koikenosalmon/baynex-agent-skills', kitRepo)
      .replace(/(uses:\s*)[^\s/]+\/[^\s/]+(\/\.github\/workflows\/decisions-pr-review\.yml@)/g, `$1${kitRepo}$2`)
      .replace(/(kit-repository:\s*)[^\s]+/g, `$1${kitRepo}`);
  }
  if (kitRef) {
    content = content
      .replace(/(decisions-pr-review\.yml@)[^\s]+/g, `$1${kitRef}`)
      .replace(/(kit-ref:\s*)[^\s]+/g, `$1${kitRef}`);
  }
  if (baseBranch) {
    content = content.replace(/(base-branch:\s*)[^\s]+/g, `$1${baseBranch}`);
  }
  return content;
}

async function renderAutoDispatchWorkflows({ sourceRoot, kitRepo, kitRef, baseBranch }) {
  let signal = await readFile(join(sourceRoot, 'templates/caller-decisions-pr-signal.yml'), 'utf8');
  if (baseBranch) {
    signal = signal.replace(/(branches:\s*\[)[^\]]+(\])/g, `$1${baseBranch}$2`);
  }
  let dispatch = await readFile(join(sourceRoot, 'templates/caller-decisions-pr-dispatch.yml'), 'utf8');
  if (kitRepo) {
    dispatch = dispatch
      .replaceAll('koikenosalmon/baynex-agent-skills', kitRepo)
      .replace(/(repository:\s*)[^\s]+/g, `$1${kitRepo}`);
  }
  if (kitRef) {
    dispatch = dispatch.replace(/(path:\s*review-kit)/, '$1').replace(/^(\s*ref:\s*)(?!\$\{\{)[^\s]+$/m, `$1${kitRef}`);
  }
  return { signal, dispatch };
}

async function collectSourceHarnessFiles(sourceRoot) {
  const entries = [
    { src: 'COMMON_HARNESS.md', dest: 'COMMON_HARNESS.md', mode: 0o644 },
    { src: 'CODE_STANDARDS_COMMON.md', dest: 'CODE_STANDARDS_COMMON.md', mode: 0o644 },
    { src: 'OPS_AUTOMATION_BLUEPRINT.md', dest: 'OPS_AUTOMATION_BLUEPRINT.md', mode: 0o644 },
    { src: 'OPERATIONS_STANDARD.md', dest: 'OPERATIONS_STANDARD.md', mode: 0o644 },
    { src: 'CLOUD_COST_STANDARD.md', dest: 'CLOUD_COST_STANDARD.md', mode: 0o644 },
    { src: 'DESIGN_REVIEW_MCP.md', dest: 'DESIGN_REVIEW_MCP.md', mode: 0o644 },
    { src: 'DECISIONS_PR_REVIEW_GUIDE.md', dest: 'DECISIONS_PR_REVIEW_GUIDE.md', mode: 0o644 },
    { src: 'ERROR_MONITORING_GUIDE.md', dest: 'ERROR_MONITORING_GUIDE.md', mode: 0o644 },
    { src: 'FEATURE_MAP_5PILLARS_GUIDE.md', dest: 'FEATURE_MAP_5PILLARS_GUIDE.md', mode: 0o644 },
    { src: 'STORYBOOK_GATE_GUIDE.md', dest: 'STORYBOOK_GATE_GUIDE.md', mode: 0o644 },
    { src: 'MUTATION_TESTING_GUIDE.md', dest: 'MUTATION_TESTING_GUIDE.md', mode: 0o644 },
    { src: 'scripts/design-review.mjs', dest: 'scripts/design-review.mjs', mode: 0o755 },
    { src: 'scripts/design-review-mcp.mjs', dest: 'scripts/design-review-mcp.mjs', mode: 0o755 },
    { src: 'scripts/demo-video.mjs', dest: 'scripts/demo-video.mjs', mode: 0o755 },
    { src: 'scripts/narrate-video.mjs', dest: 'scripts/narrate-video.mjs', mode: 0o755 },
    { src: 'scripts/silent-host.mjs', dest: 'scripts/silent-host.mjs', mode: 0o644 },
    { src: 'scripts/dispatch-pr-decision-reviews.mjs', dest: 'scripts/dispatch-pr-decision-reviews.mjs', mode: 0o755 },
    { src: 'scripts/format-pr-review-comment.mjs', dest: 'scripts/format-pr-review-comment.mjs', mode: 0o755 },
    { src: 'scripts/pr-e2e-security-review.mjs', dest: 'scripts/pr-e2e-security-review.mjs', mode: 0o755 },
    { src: 'scripts/feature-sync-client.mjs', dest: 'scripts/feature-sync-client.mjs', mode: 0o644 },
    { src: 'scripts/feature-manifest.mjs', dest: 'scripts/feature-manifest.mjs', mode: 0o755 },
    { src: 'scripts/report-test-results.mjs', dest: 'scripts/report-test-results.mjs', mode: 0o755 },
    { src: 'scripts/baynex-ui-sync.mjs', dest: 'scripts/baynex-ui-sync.mjs', mode: 0o755 },
    { src: 'scripts/baynex-storybook-sync.mjs', dest: 'scripts/baynex-storybook-sync.mjs', mode: 0o755 },
    { src: 'scripts/storybook-gate.mjs', dest: 'scripts/storybook-gate.mjs', mode: 0o755 },
    { src: 'scripts/feature-map-gate.mjs', dest: 'scripts/feature-map-gate.mjs', mode: 0o755 },
    { src: 'scripts/storybook-verify.mjs', dest: 'scripts/storybook-verify.mjs', mode: 0o644 },
    { src: 'scripts/baynex-e2e-sync.mjs', dest: 'scripts/baynex-e2e-sync.mjs', mode: 0o755 },
    { src: 'scripts/explainer-copy-guard.mjs', dest: 'scripts/explainer-copy-guard.mjs', mode: 0o644 },
    { src: 'scripts/baynex-explainer-sync.mjs', dest: 'scripts/baynex-explainer-sync.mjs', mode: 0o755 },
    { src: 'scripts/quality-gate.mjs', dest: 'scripts/quality-gate.mjs', mode: 0o755 },
    { src: 'scripts/observability-gate.mjs', dest: 'scripts/observability-gate.mjs', mode: 0o644 },
    { src: 'scripts/ops-check.mjs', dest: 'scripts/ops-check.mjs', mode: 0o755 },
    { src: 'scripts/cf-issue-triage.mjs', dest: 'scripts/cf-issue-triage.mjs', mode: 0o755 },
    { src: 'scripts/safe-outputs-validator.mjs', dest: 'scripts/safe-outputs-validator.mjs', mode: 0o755 },
    { src: 'scripts/stash-run.mjs', dest: 'scripts/stash-run.mjs', mode: 0o755 },
    { src: 'scripts/mac-resource-guard.mjs', dest: 'scripts/mac-resource-guard.mjs', mode: 0o755 },
    { src: 'scripts/mutation-loop.mjs', dest: 'scripts/mutation-loop.mjs', mode: 0o755 },
    { src: 'templates/mcp-design-review.json', dest: 'templates/mcp-design-review.json', mode: 0o644 },
    { src: 'templates/caller-feature-5pillars-sync.yml', dest: 'templates/caller-feature-5pillars-sync.yml', mode: 0o644 },
    { src: 'templates/caller-decisions-pr-signal.yml', dest: 'templates/caller-decisions-pr-signal.yml', mode: 0o644 },
    { src: 'templates/caller-decisions-pr-dispatch.yml', dest: 'templates/caller-decisions-pr-dispatch.yml', mode: 0o644 },
    { src: 'templates/caller-decisions-e2e-security-review.yml', dest: 'templates/caller-decisions-e2e-security-review.yml', mode: 0o644 },
    { src: 'hooks/pre-commit', dest: 'hooks/pre-commit', mode: 0o755 },
  ];
  const errorMonitorTemplateRoot = join(sourceRoot, 'templates/error-monitor');
  if (await exists(errorMonitorTemplateRoot)) {
    const errorMonitorFiles = await listFilesRecursive(errorMonitorTemplateRoot);
    for (const rel of errorMonitorFiles) {
      entries.push({ src: `templates/error-monitor/${rel}`, dest: `templates/error-monitor/${rel}`, mode: 0o644 });
    }
  }
  const uiCaptureTemplateRoot = join(sourceRoot, 'templates/ui-capture');
  if (await exists(uiCaptureTemplateRoot)) {
    const uiCaptureFiles = await listFilesRecursive(uiCaptureTemplateRoot);
    for (const rel of uiCaptureFiles) {
      entries.push({
        src: `templates/ui-capture/${rel}`,
        dest: `templates/ui-capture/${rel}`,
        mode: 0o644,
      });
    }
  }
  const opsTemplateRoot = join(sourceRoot, 'templates/ops');
  if (await exists(opsTemplateRoot)) {
    const opsTemplateFiles = await listFilesRecursive(opsTemplateRoot);
    for (const rel of opsTemplateFiles) {
      entries.push({
        src: `templates/ops/${rel}`,
        dest: `templates/ops/${rel}`,
        mode: 0o644,
      });
    }
  }
  const skillRoot = join(sourceRoot, 'skills/baynex-dev');
  const skillFiles = await listFilesRecursive(skillRoot);
  for (const rel of skillFiles) {
    const info = await lstat(join(skillRoot, rel));
    const mode = (info.mode & 0o111) !== 0 ? 0o755 : 0o644;
    entries.push({
      src: `skills/baynex-dev/${rel}`,
      dest: `skills/baynex-dev/${rel}`,
      mode,
    });
  }
  return entries;
}

const OPS_STACK_TEMPLATES = Object.freeze({
  'cloudflare-d1': 'templates/ops/ops-automation.cloudflare-d1.json',
  'firebase-firestore': 'templates/ops/ops-automation.firebase-firestore.json',
  'sql-backend': 'templates/ops/ops-automation.sql-backend.json',
});

export async function initOpsManifest({
  target,
  sourceRoot = DEFAULT_SOURCE_ROOT,
  stack = 'cloudflare-d1',
  serviceName = null,
  force = false,
} = {}) {
  if (!target) throw new Error('target_required');
  const templateRel = OPS_STACK_TEMPLATES[stack];
  if (!templateRel) {
    throw new Error(`unsupported_ops_stack:${stack} (expected ${Object.keys(OPS_STACK_TEMPLATES).join('|')})`);
  }
  const repoRoot = resolve(target);
  const resolvedSource = resolve(sourceRoot);
  const destPath = join(repoRoot, OPS_MANIFEST_PATH);
  const existing = await exists(destPath);
  if (existing && !force) {
    return { ok: true, status: 'preserved_existing', path: OPS_MANIFEST_PATH, stack };
  }
  const raw = JSON.parse(await readFile(join(resolvedSource, templateRel), 'utf8'));
  if (serviceName && typeof serviceName === 'string' && serviceName.trim()) {
    raw.service = serviceName.trim();
  }
  await writeManagedFile(destPath, Buffer.from(`${JSON.stringify(raw, null, 2)}\n`, 'utf8'), 0o644);
  return { ok: true, status: existing ? 'replaced' : 'created', path: OPS_MANIFEST_PATH, stack };
}

async function writeManagedFile(destPath, contentBuffer, mode) {
  await mkdir(dirname(destPath), { recursive: true });
  await writeFile(destPath, contentBuffer, { mode });
  if (mode === 0o755) await chmod(destPath, 0o755);
}

export async function ensureGitignoreStashEntry(repoRoot) {
  const gitignorePath = join(repoRoot, '.gitignore');
  const existing = (await exists(gitignorePath)) ? await readFile(gitignorePath, 'utf8') : null;
  if (existing !== null) {
    if (/^\s*\.harness-stash\/?\s*$/m.test(existing)) {
      return { status: 'unchanged', path: '.gitignore' };
    }
    const base = existing.endsWith('\n') || existing.length === 0 ? existing : `${existing}\n`;
    const prefix = base.length > 0 && !base.endsWith('\n\n') ? '\n' : '';
    const updated = `${base}${prefix}# Strands Stash progressive disclosure artifacts and KPI metrics\n.harness-stash/\n`;
    await writeFile(gitignorePath, updated, 'utf8');
    return { status: 'updated', path: '.gitignore' };
  }
  await writeFile(
    gitignorePath,
    '# Strands Stash progressive disclosure artifacts and KPI metrics\n.harness-stash/\n',
    'utf8',
  );
  return { status: 'created', path: '.gitignore' };
}

function normalizeTargets(targets) {
  const list = Array.isArray(targets)
    ? targets
    : String(targets || 'both')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  if (list.includes('both')) return ['codex', 'claude'];
  const valid = list.filter((t) => t === 'codex' || t === 'claude');
  if (!valid.length) throw new Error('invalid_targets');
  return [...new Set(valid)];
}

export async function installHooks({ target, force = false } = {}) {
  const repoRoot = resolve(target);
  const sourceHook = join(repoRoot, MANAGED_SUBDIR, 'hooks/pre-commit');
  if (!(await exists(sourceHook))) {
    throw new Error('harness_not_initialized: run init before install-hooks');
  }
  const hookDest = join(repoRoot, '.githooks/pre-commit');
  const content = await readFile(sourceHook);
  const existing = await exists(hookDest);
  let status = 'installed';
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('invalid_hook_destination');
    const prev = await readFile(hookDest);
    if (prev.equals(content)) {
      status = 'unchanged';
    } else if (!force) {
      throw new Error('existing_pre_commit_hook_differs: pass --force to replace');
    } else {
      status = 'replaced';
    }
  }
  if (status !== 'unchanged') {
    await writeManagedFile(hookDest, content, 0o755);
  }
  let hooksPathConfigured = false;
  if (await exists(join(repoRoot, '.git'))) {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    hooksPathConfigured = true;
  }
  return { status, hookPath: '.githooks/pre-commit', hooksPathConfigured };
}

export async function syncHarness({
  mode = 'sync',
  target,
  sourceRoot = DEFAULT_SOURCE_ROOT,
  projectName,
  projectId,
  documentId,
  repositoryId,
  baynexUrl,
  kitRepo,
  kitRef,
  baseBranch,
  crossOwner,
  targets,
  withDecisionsReview,
  withAutoDispatch,
  updateWorkflow = false,
  installHooksFlag = false,
  forceHooks = false,
  opsStack = null,
  forceOps = false,
} = {}) {
  if (!target) throw new Error('target_required');
  const repoRoot = resolve(target);
  const resolvedSource = resolve(sourceRoot);
  const manifestPath = join(repoRoot, MANAGED_SUBDIR, 'manifest.json');
  const prevManifest = (await exists(manifestPath))
    ? JSON.parse(await readFile(manifestPath, 'utf8'))
    : null;

  if (mode === 'sync' && !prevManifest) {
    throw new Error('harness_not_initialized: run init first');
  }

  const effectiveKitRepo = kitRepo ?? prevManifest?.kit?.repository ?? DEFAULT_KIT_REPO;
  const effectiveKitRef = kitRef ?? prevManifest?.kit?.ref ?? DEFAULT_KIT_REF;
  const effectiveBaseBranch = baseBranch ?? prevManifest?.kit?.baseBranch ?? 'main';
  const effectiveCrossOwner = crossOwner ?? prevManifest?.kit?.crossOwner ?? false;
  const effectiveTargets = normalizeTargets(targets ?? prevManifest?.targets ?? 'both');
  const effectiveWithWorkflow =
    withDecisionsReview ?? (mode === 'init' ? true : Boolean(prevManifest?.workflow?.enabled));
  const effectiveWithAutoDispatch =
    withAutoDispatch ?? Boolean(prevManifest?.autoDispatch?.enabled);

  // Pre-validate existing AGENTS.md and CLAUDE.md markers before writing anything (fail-closed).
  const agentsPath = join(repoRoot, 'AGENTS.md');
  const claudePath = join(repoRoot, 'CLAUDE.md');
  const agentsManaged = renderAgentsManagedBlock({ kitRepo: effectiveKitRepo, kitRef: effectiveKitRef });
  const claudeManaged = renderClaudeManagedBlock();

  const existingAgents = (await exists(agentsPath)) ? await readFile(agentsPath, 'utf8') : null;
  const existingClaude = (await exists(claudePath)) ? await readFile(claudePath, 'utf8') : null;

  const nextAgents = existingAgents !== null
    ? spliceManagedBlock(existingAgents, agentsManaged)
    : renderStarterAgents({ projectName, projectId, documentId, repositoryId, baynexUrl, managedBlock: agentsManaged });

  const nextClaude = existingClaude !== null
    ? spliceManagedBlock(existingClaude, claudeManaged)
    : renderStarterClaude({ projectName, managedBlock: claudeManaged });

  const sourceFiles = await collectSourceHarnessFiles(resolvedSource);
  const manifestFiles = [];
  for (const item of sourceFiles) {
    const content = await readFile(join(resolvedSource, item.src));
    const destRel = `${MANAGED_SUBDIR}/${item.dest}`;
    await writeManagedFile(join(repoRoot, destRel), content, item.mode);
    manifestFiles.push({ path: destRel, sha256: sha256(content), bytes: content.byteLength });
  }

  const adapterContent = Buffer.from(renderSkillAdapter(), 'utf8');
  for (const client of effectiveTargets) {
    const adapterRel = client === 'codex'
      ? '.agents/skills/baynex-dev/SKILL.md'
      : '.claude/skills/baynex-dev/SKILL.md';
    await writeManagedFile(join(repoRoot, adapterRel), adapterContent, 0o644);
    manifestFiles.push({ path: adapterRel, sha256: sha256(adapterContent), bytes: adapterContent.byteLength });
  }

  await writeFile(agentsPath, nextAgents, 'utf8');
  await writeFile(claudePath, nextClaude, 'utf8');
  const gitignoreResult = await ensureGitignoreStashEntry(repoRoot);

  let workflowStatus = 'skipped';
  let workflowSha256 = prevManifest?.workflow?.sha256 ?? null;
  if (effectiveWithWorkflow) {
    const workflowRel = '.github/workflows/decisions-pr-review.yml';
    const workflowPath = join(repoRoot, workflowRel);
    const rendered = Buffer.from(
      await renderCallerWorkflow({
        sourceRoot: resolvedSource,
        kitRepo: effectiveKitRepo,
        kitRef: effectiveKitRef,
        baseBranch: effectiveBaseBranch,
        crossOwner: effectiveCrossOwner,
      }),
      'utf8',
    );
    const existingWf = await exists(workflowPath);
    if (!existingWf) {
      await writeManagedFile(workflowPath, rendered, 0o644);
      workflowStatus = 'created';
      workflowSha256 = sha256(rendered);
    } else {
      const currentBytes = await readFile(workflowPath);
      const currentHash = sha256(currentBytes);
      if (currentHash === sha256(rendered)) {
        workflowStatus = 'unchanged';
        workflowSha256 = currentHash;
      } else if (updateWorkflow || (prevManifest?.workflow?.sha256 && currentHash === prevManifest.workflow.sha256)) {
        await writeManagedFile(workflowPath, rendered, 0o644);
        workflowStatus = 'updated';
        workflowSha256 = sha256(rendered);
      } else {
        workflowStatus = 'preserved_custom_workflow';
      }
    }

    const reviewLintPath = join(repoRoot, '.review-lint.json');
    if (!(await exists(reviewLintPath))) {
      const minimalConfig = await readFile(join(resolvedSource, 'templates/review-lint.minimal.json'));
      await writeManagedFile(reviewLintPath, minimalConfig, 0o644);
    }
  }

  let autoDispatchStatus = 'skipped';
  let signalSha256 = prevManifest?.autoDispatch?.signalSha256 ?? null;
  let dispatchSha256 = prevManifest?.autoDispatch?.dispatchSha256 ?? null;
  if (effectiveWithAutoDispatch) {
    const renderedAuto = await renderAutoDispatchWorkflows({
      sourceRoot: resolvedSource,
      kitRepo: effectiveKitRepo,
      kitRef: effectiveKitRef,
      baseBranch: effectiveBaseBranch,
    });
    const syncOneWorkflow = async (rel, contentStr, prevSha) => {
      const wfPath = join(repoRoot, rel);
      const renderedBytes = Buffer.from(contentStr, 'utf8');
      const nextSha = sha256(renderedBytes);
      const existingWf = await exists(wfPath);
      if (!existingWf) {
        await writeManagedFile(wfPath, renderedBytes, 0o644);
        return { status: 'created', sha: nextSha };
      }
      const curSha = sha256(await readFile(wfPath));
      if (curSha === nextSha) return { status: 'unchanged', sha: curSha };
      if (updateWorkflow || (prevSha && curSha === prevSha)) {
        await writeManagedFile(wfPath, renderedBytes, 0o644);
        return { status: 'updated', sha: nextSha };
      }
      return { status: 'preserved_custom_workflow', sha: prevSha };
    };
    const sigRes = await syncOneWorkflow('.github/workflows/decisions-pr-signal.yml', renderedAuto.signal, signalSha256);
    const dispRes = await syncOneWorkflow('.github/workflows/decisions-pr-dispatch.yml', renderedAuto.dispatch, dispatchSha256);
    signalSha256 = sigRes.sha;
    dispatchSha256 = dispRes.sha;
    autoDispatchStatus = sigRes.status === dispRes.status ? sigRes.status : `${sigRes.status}/${dispRes.status}`;
  }

  const manifest = {
    schemaVersion: 1,
    harnessVersion: HARNESS_VERSION,
    sourceCommit: detectSourceCommit(resolvedSource),
    syncedAt: new Date().toISOString(),
    targets: effectiveTargets,
    kit: {
      repository: effectiveKitRepo,
      ref: effectiveKitRef,
      baseBranch: effectiveBaseBranch,
      crossOwner: effectiveCrossOwner,
    },
    workflow: {
      enabled: effectiveWithWorkflow,
      path: '.github/workflows/decisions-pr-review.yml',
      sha256: workflowSha256,
    },
    autoDispatch: {
      enabled: effectiveWithAutoDispatch,
      signalPath: '.github/workflows/decisions-pr-signal.yml',
      signalSha256,
      dispatchPath: '.github/workflows/decisions-pr-dispatch.yml',
      dispatchSha256,
    },
    files: manifestFiles.sort((a, b) => a.path.localeCompare(b.path)),
  };
  await writeManagedFile(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), 0o644);

  let opsResult = null;
  if (opsStack) {
    opsResult = await initOpsManifest({
      target: repoRoot,
      sourceRoot: resolvedSource,
      stack: opsStack,
      serviceName: repositoryId || projectName || null,
      force: forceOps,
    });
  }

  let hooksResult = null;
  if (installHooksFlag) {
    hooksResult = await installHooks({ target: repoRoot, force: forceHooks });
  }

  return {
    ok: true,
    mode,
    target: repoRoot,
    harnessVersion: HARNESS_VERSION,
    managedFiles: manifest.files.length,
    targets: effectiveTargets,
    workflowStatus,
    autoDispatchStatus,
    gitignoreStatus: gitignoreResult.status,
    ops: opsResult,
    hooks: hooksResult,
  };
}

export async function checkHarness({ target, sourceRoot = null, skipQualityGate = false, skipOpsCheck = false } = {}) {
  if (!target) throw new Error('target_required');
  const repoRoot = resolve(target);
  const errors = [];
  const manifestPath = join(repoRoot, MANAGED_SUBDIR, 'manifest.json');
  if (!(await exists(manifestPath))) {
    return { ok: false, errors: [{ kind: 'missing_manifest', file: `${MANAGED_SUBDIR}/manifest.json` }], qualityGate: null };
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    return { ok: false, errors: [{ kind: 'invalid_manifest', file: `${MANAGED_SUBDIR}/manifest.json`, detail: error.message }], qualityGate: null };
  }

  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) {
    errors.push({ kind: 'invalid_manifest_schema', file: `${MANAGED_SUBDIR}/manifest.json` });
  } else {
    for (const entry of manifest.files) {
      const abs = join(repoRoot, entry.path);
      const info = await exists(abs);
      if (!info || info.isSymbolicLink() || !info.isFile()) {
        errors.push({ kind: 'missing_managed_file', file: entry.path });
        continue;
      }
      const bytes = await readFile(abs);
      if (sha256(bytes) !== entry.sha256) {
        errors.push({ kind: 'digest_mismatch', file: entry.path });
      }
    }
  }

  for (const docRel of ['AGENTS.md', 'CLAUDE.md']) {
    const abs = join(repoRoot, docRel);
    if (!(await exists(abs))) {
      errors.push({ kind: 'missing_entrypoint', file: docRel });
      continue;
    }
    const text = await readFile(abs, 'utf8');
    try {
      const beginIdx = text.indexOf(MARKER_BEGIN);
      const endIdx = text.indexOf(MARKER_END);
      if (beginIdx === -1 || endIdx === -1 || beginIdx >= endIdx) {
        errors.push({ kind: 'missing_or_malformed_markers', file: docRel });
      }
    } catch {
      errors.push({ kind: 'missing_or_malformed_markers', file: docRel });
    }
  }

  // Verify all local markdown links resolve.
  const markdownFiles = ['AGENTS.md', 'CLAUDE.md'];
  if (Array.isArray(manifest.files)) {
    for (const entry of manifest.files) {
      if (entry.path.endsWith('.md')) markdownFiles.push(entry.path);
    }
  }
  for (const rel of [...new Set(markdownFiles)]) {
    const abs = join(repoRoot, rel);
    if (!(await exists(abs))) continue;
    const text = await readFile(abs, 'utf8');
    for (const link of extractLocalMarkdownLinks(text)) {
      const resolved = resolve(dirname(abs), link);
      const info = await stat(resolved).catch(() => null);
      if (!info) {
        errors.push({ kind: 'broken_link', file: rel, detail: link });
      }
    }
  }

  if (sourceRoot) {
    const resolvedSource = resolve(sourceRoot);
    const sourceFiles = await collectSourceHarnessFiles(resolvedSource);
    for (const item of sourceFiles) {
      const expectedHash = sha256(await readFile(join(resolvedSource, item.src)));
      const destRel = `${MANAGED_SUBDIR}/${item.dest}`;
      const actualPath = join(repoRoot, destRel);
      if (!(await exists(actualPath))) {
        errors.push({ kind: 'source_drift_missing', file: destRel });
      } else if (sha256(await readFile(actualPath)) !== expectedHash) {
        errors.push({ kind: 'source_drift', file: destRel });
      }
    }
  }

  let qualityGate = null;
  if (!skipQualityGate) {
    qualityGate = await runQualityGate({ target: repoRoot, staged: false });
    if (!qualityGate.ok) {
      for (const failure of qualityGate.failures) {
        errors.push({ kind: `quality_gate:${failure.kind}`, file: failure.file, detail: failure.detail });
      }
    }
  }

  let opsCheck = null;
  if (!skipOpsCheck) {
    opsCheck = await runOpsCheck({ target: repoRoot, staged: false });
    if (skipQualityGate && !opsCheck.ok) {
      for (const err of opsCheck.errors) {
        errors.push({ kind: `ops_check:${err.kind}`, file: err.file, detail: err.detail });
      }
    }
  }

  return { ok: errors.length === 0, target: repoRoot, checkedFiles: manifest.files?.length ?? 0, errors, qualityGate, opsCheck };
}

function parseCli(argv) {
  const [command, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`unexpected_argument:${token}`);
    const eq = token.indexOf('=');
    let key;
    let value;
    if (eq !== -1) {
      key = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      key = token.slice(2);
      const flagKeys = new Set([
        'cross-owner', 'with-decisions-review', 'no-decisions-review', 'with-auto-dispatch', 'no-auto-dispatch',
        'update-workflow', 'install-hooks', 'force', 'staged', 'json', 'skip-quality-gate', 'skip-ops-check', 'dry-run',
      ]);
      if (flagKeys.has(key)) value = true;
      else if (rest[i + 1] !== undefined) value = rest[++i];
      else throw new Error(`missing_value:--${key}`);
    }
    opts[key] = value;
  }
  return { command, opts };
}

async function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log([
      'Usage:',
      '  baynex-harness init --target <dir> [--project-name <name>] [--project-id <id>] [--document-id <id>] [--repository-id <id>] [--baynex-url <url>] [--kit-repo <owner/repo>] [--kit-ref <ref>] [--base-branch <branch>] [--cross-owner] [--no-decisions-review] [--with-auto-dispatch] [--targets both|codex|claude] [--stack cloudflare-d1|firebase-firestore|sql-backend] [--install-hooks]',
      '  baynex-harness sync --target <dir> [--kit-repo <owner/repo>] [--kit-ref <ref>] [--base-branch <branch>] [--cross-owner] [--with-auto-dispatch] [--update-workflow] [--targets both|codex|claude]',
      '  baynex-harness check --target <dir> [--source <harness-dir>] [--skip-quality-gate] [--skip-ops-check]',
      '  baynex-harness quality-gate --target <dir> [--staged] [--base <git-ref>] [--json]',
      '  baynex-harness ops-init --target <dir> [--stack cloudflare-d1|firebase-firestore|sql-backend] [--service <name>] [--force]',
      '  baynex-harness ops-check --target <dir> [--staged] [--base <git-ref>] [--json]',
      '  baynex-harness feature-init --target <dir> [--project-id <id>] [--repository-id <id>] [--surfaces app,api] [--force]',
      '  baynex-harness feature-validate --target <dir> [--manifest .baynex/spec-manifest.json]',
      '  baynex-harness stash-stats --target <dir> [--since <days|ISO>] [--json]',
      '  baynex-harness stash-prune --target <dir> [--ttl-days <n>] [--max-total-mb <n>] [--dry-run] [--json]',
      '  baynex-harness install-hooks --target <dir> [--force]',
    ].join('\n'));
    return;
  }
  const { command, opts } = parseCli(argv);
  const target = opts.target || process.cwd();
  if (command === 'init' || command === 'sync') {
    const withDecisionsReview = opts['no-decisions-review']
      ? false
      : opts['with-decisions-review']
        ? true
        : undefined;
    const withAutoDispatch = opts['no-auto-dispatch']
      ? false
      : opts['with-auto-dispatch']
        ? true
        : undefined;
    const result = await syncHarness({
      mode: command,
      target,
      sourceRoot: opts.source || DEFAULT_SOURCE_ROOT,
      projectName: opts['project-name'],
      projectId: opts['project-id'],
      documentId: opts['document-id'],
      repositoryId: opts['repository-id'],
      baynexUrl: opts['baynex-url'],
      kitRepo: opts['kit-repo'],
      kitRef: opts['kit-ref'],
      baseBranch: opts['base-branch'],
      crossOwner: opts['cross-owner'] ? true : undefined,
      targets: opts.targets,
      withDecisionsReview,
      withAutoDispatch,
      updateWorkflow: Boolean(opts['update-workflow']),
      installHooksFlag: Boolean(opts['install-hooks']),
      forceHooks: Boolean(opts.force),
      opsStack: opts.stack || null,
      forceOps: Boolean(opts.force),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'check') {
    const result = await checkHarness({
      target,
      sourceRoot: opts.source || null,
      skipQualityGate: Boolean(opts['skip-quality-gate']),
      skipOpsCheck: Boolean(opts['skip-ops-check']),
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'quality-gate') {
    const result = await runQualityGate({
      target,
      staged: Boolean(opts.staged),
      base: opts.base || null,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'ops-init') {
    const result = await initOpsManifest({
      target,
      sourceRoot: opts.source || DEFAULT_SOURCE_ROOT,
      stack: opts.stack || 'cloudflare-d1',
      serviceName: opts.service || opts['project-name'] || null,
      force: Boolean(opts.force),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'ops-check') {
    const result = await runOpsCheck({
      target,
      staged: Boolean(opts.staged),
      base: opts.base || null,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'feature-init') {
    const surfaces = opts.surfaces
      ? String(opts.surfaces).split(',').map((s) => s.trim()).filter(Boolean)
      : ['app', 'api'];
    const result = await initFeatureManifest({
      target,
      manifestPath: opts.manifest || '.baynex/spec-manifest.json',
      projectId: opts['project-id'] || 'project-id',
      repositoryId: opts['repository-id'] || '',
      surfaces,
      force: Boolean(opts.force),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'feature-validate') {
    const { absPath, validation } = await loadAndValidateManifest(
      opts.manifest || '.baynex/spec-manifest.json',
      target,
    );
    console.log(JSON.stringify({ ...validation, path: absPath }, null, 2));
    if (!validation.ok) process.exitCode = 1;
    return;
  }
  if (command === 'stash-stats') {
    const result = await computeStashStats({
      cwd: target,
      stashDir: opts['stash-dir'],
      since: opts.since || null,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'stash-prune') {
    const result = await pruneStashDir({
      cwd: target,
      stashDir: opts['stash-dir'],
      ttlDays: opts['ttl-days'] !== undefined ? Number(opts['ttl-days']) : undefined,
      maxTotalMb: opts['max-total-mb'] !== undefined ? Number(opts['max-total-mb']) : undefined,
      dryRun: Boolean(opts['dry-run']),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'install-hooks') {
    const result = await installHooks({ target, force: Boolean(opts.force) });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error(`unknown_command:${command}`);
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 2;
  });
}
