# Baynex Common Harness Kit

複数のプロジェクト（Node/TS・Flutter/Dart・Python・その他言語）へ、最新の共通 AI ハーネス（pstack 適応の 10 原則・7 オンデマンドプレイブック・UI 差分時専門家セルフレビュー・緩い品質ゲート・Gemini Decisions API PR 差分レビュー）を単一正本からインポート・同期するためのポータブルキットです。

## 設計方針

- **進捗優先・判断AIフィードバック駆動**: 構文破壊・NUL バイト・秘密情報漏洩・本番保護などの最低限のハード境界だけを機械チェックし、設計・行数・命名・リファクタは判断AI（Decisions API / `review-lint`）の指摘ベースで改善します。
- **単一正本 + 薄いプロジェクト固有設定**: 共通ルールは `.baynex/harness/` へ同期し、各リポジトリの `AGENTS.md` / `CLAUDE.md` はプロジェクト固有設定（`projectId` / `documentId` / `repositoryId` / 固有制約）を保ったまま、`<!-- baynex-harness:begin -->` 〜 `<!-- baynex-harness:end -->` の管理ブロックだけを更新します。再同期時にプロジェクト固有の記述を破壊しません。

## クイックスタート（他プロジェクトへの導入）

Node.js 20 以上（Decisions PR レビューや `review-lint` 実行は Node.js 22 以上）が必要です。

### 1. 初回インポート（`init`）

```sh
node /path/to/harness/scripts/baynex-harness.mjs init \
  --target /path/to/your-project \
  --project-name "Your Project" \
  --project-id "<baynex-project-id>" \
  --document-id "<baynex-document-id>" \
  --repository-id "<repository-id>" \
  --kit-repo "koikenosalmon/baynex-agent-skills" \
  --kit-ref v1
```

初回インポートで生成・配置されるもの:

| パス | 役割 | 再同期時の扱い |
| --- | --- | --- |
| `.baynex/harness/COMMON_HARNESS.md` | 共通ルール・10 原則・強制手段対応表 | 正本から上書き同期 |
| `.baynex/harness/CODE_STANDARDS_COMMON.md` | 緩いコード基準 | 正本から上書き同期 |
| `.baynex/harness/OPS_AUTOMATION_BLUEPRINT.md` | AI 中心の開発・運用自動化青写真 | 正本から上書き同期 |
| `.baynex/harness/OPERATIONS_STANDARD.md` | 運用自動化 5 領域の標準契約（Migrate/Seed/Observe/Secure/Release） | 正本から上書き同期 |
| `.baynex/harness/CLOUD_COST_STANDARD.md` | クラウドコスト設計・レビュー・定期監視標準（D1/R2/DO/Workers） | 正本から上書き同期 |
| `.baynex/harness/DESIGN_REVIEW_MCP.md` | CI 不要の判断AIデザインレビュー（MCP / ローカル CLI）利用ガイド | 正本から上書き同期 |
| `.baynex/harness/DECISIONS_PR_REVIEW_GUIDE.md` | Decisions PR 差分レビュー・BX-182 2段階自動起動・E2E セキュリティ通過関数束導入ガイド | 正本から上書き同期 |
| `.baynex/harness/STORYBOOK_GATE_GUIDE.md` | 触れる画面（Storybook）の必須チェックと自動公開の導入ガイド | 正本から上書き同期 |
| `.baynex/harness/FEATURE_MAP_5PILLARS_GUIDE.md` | 機能マップ 5 観点自動統合基盤（Manifest v2・差分テスト・UI 撮影・M:N E2E・9:16 大機能解説）利用ガイド | 正本から上書き同期 |
| `.baynex/harness/scripts/feature-manifest.mjs` | `.baynex/spec-manifest.json` Schema v2 検証・初期化・OIDC/MCP 同期 CLI | 正本から上書き同期 |
| `.baynex/harness/scripts/report-test-results.mjs` | Flutter / Vitest / JUnit / Node テスト出力の差分シャード取込 CLI | 正本から上書き同期 |
| `.baynex/harness/scripts/baynex-ui-sync.mjs` | ヘッドレス UI 撮影 PNG の `sha256` Preflight ＆差分アップロード同期 CLI | 正本から上書き同期 |
| `.baynex/harness/scripts/baynex-e2e-sync.mjs` | `@@BX_E2E_START/STEP/END@@` マーカー解析・M:N チャプター E2E 動画アップロード CLI | 正本から上書き同期 |
| `.baynex/harness/scripts/baynex-explainer-sync.mjs` | 大機能 9:16 解説動画の構造 IR 鮮度判定・プラガブル TTS・Linux レンダリング＆公開 CLI | 正本から上書き同期 |
| `.baynex/harness/templates/ui-capture/` | Flutter (`bx_ui_capture.dart`) / Playwright (`bx-ui-capture.mjs`) の 1 行ヘッドレス撮影ヘルパー | 正本から上書き同期 |
| `.baynex/harness/ERROR_MONITORING_GUIDE.md` | Native・サーバー共通エラー＆サイレント異常監視基盤（SDK/ラッパー）導入ガイド | 正本から上書き同期 |
| `.baynex/harness/MUTATION_TESTING_GUIDE.md` | 高速ミューテーションテスト（`@mizchi/mutator` + Vitest 5）導入・非ブロッキング運用ガイド | 正本から上書き同期 |
| `.baynex/harness/templates/error-monitor/` | Flutter/Dart SDK・iOS/Android ネイティブ契約・Workers/Node 共通サーバーラッパー・相関ID・構造化ログ・個人情報マスキング | 正本から上書き同期 |
| `.baynex/harness/skills/baynex-dev/` | 8 プレイブック（判断AIデザインレビュー＆UI セルフレビュー、ミューテーションテスト改善ループ含む）・原則・オフライン UI/UX レビュー検索 CLI/データ・MIT 帰属 | 正本から上書き同期 |
| `.baynex/harness/scripts/design-review.mjs` | ローカル画像/コード→Baynex MCP `review_design` 呼出 CLI（`--serve-mcp` で単体 stdio MCP サーバー起動可） | 正本から上書き同期 |
| `.baynex/harness/scripts/design-review-mcp.mjs` | 依存ゼロの単体 stdio MCP サーバー（`review_design`〔`imagePaths`/`imageFiles` 対応〕と `list_design_reviews` のみ公開） | 正本から上書き同期 |
| `.baynex/harness/scripts/demo-video.mjs` | 完成画面の動作確認動画を撮影（Playwright / iOS シミュレーター）・H.264 変換・作業へ添付・チャット返信する CLI（要 `ffmpeg`、Web 撮影は要 `playwright`） | 正本から上書き同期 |
| `.baynex/harness/scripts/silent-host.mjs` | 検証前に Mac の音声出力が無音かを確認し、できなければ止める（`demo-video.mjs` などが使う） | 正本から上書き同期 |
| `.baynex/harness/scripts/narrate-video.mjs` | 無音の録画へ、スピーカーを鳴らさず読み上げ・音声ファイルを合成する CLI（要 `ffmpeg`、読み上げは macOS） | 正本から上書き同期 |
| `.baynex/harness/templates/mcp-design-review.json` | Claude / Codex / Antigravity / Orca 向け単体 MCP 設定テンプレート | 正本から上書き同期 |
| `.baynex/harness/scripts/observability-gate.mjs` | 個人情報ログ・未マスク例外送信・空catch・監視漏れの検査規則（`quality-gate.mjs` から実行） | 正本から上書き同期 |
| `.baynex/harness/scripts/quality-gate.mjs` | 最小ハード境界検査（構文・NUL・秘密情報・運用致命境界） | 正本から上書き同期 |
| `.baynex/harness/scripts/ops-check.mjs` | 運用自動化安全性・健全性チェッカー（PR 破壊的 DDL・ルール・シード・Observability サンプリング・Safe Outputs 権限分離・マニフェスト） | 正本から上書き同期 |
| `.baynex/harness/scripts/cf-issue-triage.mjs` | Cloudflare Workers Issues（MCP Events）＆Unified Logs 401/403・WAF スパイク AI 一次調査 CLI（自動マスキング付き） | 正本から上書き同期 |
| `.baynex/harness/scripts/safe-outputs-validator.mjs` | GitHub Actions Read-Only AI 推論→Safe Outputs 契約バリデータ（許可アクション・件数/文字数上限・秘密情報/WF 改変遮断） | 正本から上書き同期 |
| `.baynex/harness/scripts/stash-run.mjs` | Strands Stash 型出力退避ラッパー CLI（長大出力を `.harness-stash/` へ分離・KPI 計測・TTL/容量清掃） | 正本から上書き同期 |
| `.baynex/harness/scripts/mac-resource-guard.mjs` | Mac mini リソース保護 CLI（アイドル iOS Simulator 自動整理・同時ビルド/解析/動画レンダリング排他ロック・スワップ圧迫ガード） | 正本から上書き同期 |
| `.baynex/harness/scripts/mutation-loop.mjs` | `@mizchi/mutator` + Vitest 5 用 Node.js 24+ 自動検出ラッパー CLI（`doctor` / `install` / `vitest` / `diff` / `agent`） | 正本から上書き同期 |
| `.baynex/harness/scripts/dispatch-pr-decision-reviews.mjs` | BX-182 準拠 2 段階 `workflow_run` PR レビューディスパッチャ（`main` / `dev` 両対応・`GITHUB_TOKEN` 完結） | 正本から上書き同期 |
| `.baynex/harness/scripts/format-pr-review-comment.mjs` | Layer 1 Decisions PR 差分レビュー結果の PR コメント整形 CLI | 正本から上書き同期 |
| `.baynex/harness/scripts/pr-e2e-security-review.mjs` | Layer 2 E2E セキュリティ通過関数束（V8 カバレッジ＋AST）抽出・評価 CLI | 正本から上書き同期 |
| `.baynex/harness/templates/ops/` | スタック別運用マニフェスト・構造化ロガー・ヘルスチェック WF・Safe Outputs 2 ジョブ分離 WF・Flutter/Android オフロード WF・ランブック・`.gitignore` ひな形 | 正本から上書き同期 |
| `.baynex/harness/hooks/pre-commit` | 任意の軽量 Git hook | 正本から上書き同期 |
| `.baynex/harness/manifest.json` | 同期メタデータ・SHA-256 ダイジェスト | 正本から更新 |
| `.baynex/ops-automation.json` | プロジェクト固有の運用自動化契約（`--stack` / `ops-init` 指定時のみ作成） | 既存ファイルを保持 |
| `.agents/skills/baynex-dev/SKILL.md` | Codex / Antigravity 用薄アダプタ | 正本から上書き同期 |
| `.claude/skills/baynex-dev/SKILL.md` | Claude Code 用薄アダプタ | 正本から上書き同期 |
| `AGENTS.md` / `CLAUDE.md` | 薄いプロジェクト固有設定 + 管理ブロック | 管理ブロック内のみ更新（固有部は保持） |
| `.github/workflows/decisions-pr-review.yml` | Decisions PR レビュー呼出 workflow（任意） | 未変更時または `--update-workflow` 時のみ更新 |
| `.github/workflows/decisions-pr-signal.yml` / `decisions-pr-dispatch.yml` | BX-182 2 段階自動起動 workflow（`--with-auto-dispatch` 指定時） | 未変更時または `--update-workflow` 時のみ更新 |
| `.review-lint.json` | 最小レビュー設定（未存在時のみ作成） | 既存ファイルを保持 |

### 2. 最新版への再同期（`sync`）

```sh
node /path/to/harness/scripts/baynex-harness.mjs sync --target /path/to/your-project
```

管理ブロック外に追記したプロジェクト固有ルール・ID・デプロイ制約はそのまま保持されます。

### 3. 整合・最小品質ゲート確認（`check` / `quality-gate`）

```sh
# ハーネス整合（マニフェスト・ダイジェスト・リンク切れ）+ 最小品質ゲートを実行
node /path/to/harness/scripts/baynex-harness.mjs check --target /path/to/your-project

# 最小品質ゲートだけを実行（対象リポジトリ内で単体実行可能）
node .baynex/harness/scripts/quality-gate.mjs
node .baynex/harness/scripts/quality-gate.mjs --staged
node .baynex/harness/scripts/quality-gate.mjs --base origin/main

# 運用自動化マニフェストの初期化と PR 差分/全体チェック
node /path/to/harness/scripts/baynex-harness.mjs ops-init --target /path/to/your-project --stack cloudflare-d1
node .baynex/harness/scripts/ops-check.mjs --base origin/main

# 長大出力の退避実行（Strands Stash 型 Progressive Disclosure）・KPI 集計・自動清掃
node .baynex/harness/scripts/stash-run.mjs --label test-run -- npm test
node .baynex/harness/scripts/stash-run.mjs --stats
node .baynex/harness/scripts/stash-run.mjs --prune

# CI 不要の判断AIデザインレビュー（オーナーへモックアップ・スクショを提示する前の必須チェック）
node .baynex/harness/scripts/design-review.mjs --image ./mockup.png --stage mockup --project-name "Your Project" --screen "対象画面"
```

`init` / `sync` 実行時は対象リポジトリの `.gitignore` へ `.harness-stash/` を自動追記します（標準スニペット: `.baynex/harness/templates/ops/gitignore.harness-stash`）。

プロジェクト固有の正当な例外パス（レガシーディレクトリやコメント不可の JSON 等）は `.baynex/ops-automation.json` の `qualityGate.ignorePaths` / `qualityGate.ignoreRules` で宣言できます。

### 4. 任意の軽量 Git pre-commit hook の導入

```sh
node /path/to/harness/scripts/baynex-harness.mjs install-hooks --target /path/to/your-project
```

`.githooks/pre-commit` を配置し、`git config core.hooksPath .githooks` を設定します（既存のカスタム hook がある場合は `--force` なしでは上書きしません）。Node/TS・Flutter・Python など言語を問わず、ステージ済みの変更に対して最小ハード境界（JS/MJS 構文・NUL バイト・秘密情報パターン）だけを高速チェックします。

## Decisions PR 差分レビュー・自動起動・E2E セキュリティ（GitHub Actions Reusable Workflow）

他プロジェクトから数行の YAML で Gemini Decisions API による PR 差分レビュー（独立 `security` ルール・確定違反優先・大型 PR 予算最適化・PR コメント投稿）、BX-182 2 段階自動起動（`main` / `dev` 両対応・`GITHUB_TOKEN` 完結）、および Layer 2 E2E セキュリティ通過関数束レビューを導入できます（詳細: [DECISIONS_PR_REVIEW_GUIDE.md](DECISIONS_PR_REVIEW_GUIDE.md)）。

- 同一オーナーのリポジトリ: [templates/caller-decisions-pr-review.yml](templates/caller-decisions-pr-review.yml)（`secrets: inherit` を使用）
- 別オーナーのリポジトリ: [templates/caller-decisions-pr-review-cross-owner.yml](templates/caller-decisions-pr-review-cross-owner.yml)（`BAYNEX_GEMINI_API_KEY` を明示渡し）
- 通常 PR 自動起動（2 段階 `workflow_run`）: [templates/caller-decisions-pr-signal.yml](templates/caller-decisions-pr-signal.yml) + [templates/caller-decisions-pr-dispatch.yml](templates/caller-decisions-pr-dispatch.yml)（`--with-auto-dispatch` で一括配置可能）
- Layer 2 E2E セキュリティ通過関数束（任意）: [templates/caller-decisions-e2e-security-review.yml](templates/caller-decisions-e2e-security-review.yml)

対象リポジトリの GitHub Actions Secrets に `BAYNEX_GEMINI_API_KEY` を登録すると、通常 PR 作成・更新時の自動起動および定期/手動実行で PR 差分を評価し、PR コメントと `Decisions code diff review` コミットステータスを報告します。
