# Baynex Feature Map 5-Pillars Sync Guide

全プロジェクト（Flutter / Next.js / Workers / Node / Python 等）から Baynex 機能マップの 5 観点（仕様・UI・E2E 動画・9:16 大機能解説動画・テスト保証）を GitHub OIDC または Work-Exec MCP 経由で自動同期するための共通ハーネスガイドです。

## 含まれる 6 コンポーネント

| # | ファイル | 役割 |
| --- | --- | --- |
| 1 | `scripts/feature-manifest.mjs` | `.baynex/spec-manifest.json` Schema v2 の検証・初期生成 (`init`)・同期 (`sync`) |
| 2 | `scripts/report-test-results.mjs` | Flutter (`--machine`) / Vitest JSON / JUnit XML / Node TAP テスト出力の差分シャード取込 (`POST /api/ci/v1/test-assurance/ingest`) |
| 3 | `templates/ui-capture/` ＋ `scripts/baynex-ui-sync.mjs` | Flutter (`bx_ui_capture.dart`) / Playwright (`bx-ui-capture.mjs`) の 1 行ヘッドレス撮影（通常＋異常系）＋ `sha256` Preflight 差分アップロード |
| 4 | `scripts/baynex-e2e-sync.mjs` | `@@BX_E2E_START/STEP/END@@`（旧 `@@E2E_START/END@@` 互換）パーサーによる M:N 機能チャプター紐付け＆ MP4 署名アップロード |
| 5 | `scripts/baynex-explainer-sync.mjs` ＋ `workflows/feature-5pillars-sync.yml` | 大機能単位 9:16 解説動画の構造 IR 鮮度判定（`security_arch_ir_digest`）・プラガブル TTS（既定 `edge-tts` / `gemini-tts` + SHA-256 キャッシュ / `local-oss` / `silent`）・Linux レンダリング＆公開 |
| 6 | `templates/review-lint.minimal.json` | 新規ルート・画面追加時の `.baynex/spec-manifest.json` 未分類を非ブロックで提案する Decisions PR レビュー規約 |

## 最短導入レシピ

```sh
# 1. 共通ハーネス同期
node /path/to/baynex-harness.mjs sync --target /path/to/your-project

# 2. .baynex/spec-manifest.json Schema v2 の初期作成と検証
node .baynex/harness/scripts/feature-manifest.mjs init --project-id "<project-id>" --surfaces app,api
node .baynex/harness/scripts/feature-manifest.mjs validate

# 3. Feature Manifest v2 同期（GitHub Actions OIDC または Work-Exec MCP）
node .baynex/harness/scripts/feature-manifest.mjs sync --mode auto

# 4. テスト保証 差分シャード取込（例: Flutter / Vitest / JUnit / Node）
node .baynex/harness/scripts/report-test-results.mjs --input test-report.json --format auto --sync-mode delta

# 5. ヘッドレス UI 状態キャプチャの SHA-256 Preflight 同期（未変更 PNG はスキップ）
node .baynex/harness/scripts/baynex-ui-sync.mjs --dir .harness-stash/ui-captures

# 6. M:N E2E 動画チャプター解析＆アップロード
node .baynex/harness/scripts/baynex-e2e-sync.mjs upload --video ./e2e.mp4 --log ./e2e.log --transcode

# 7. 大機能 9:16 解説動画の差分計画・レンダリング・公開
node .baynex/harness/scripts/baynex-explainer-sync.mjs plan
node .baynex/harness/scripts/baynex-explainer-sync.mjs render --tts edge-tts --publish
```

## 認証・安全性

- **GitHub Actions（推奨）**: `permissions: { id-token: write }` による短命 OIDC JWT をエンドポイント別 audience（`https://api.baynex.jp/ci/v1/<endpoint>`）で自動発行します。長期シークレット不要です。
- **ローカル / 補助同期**: `BAYNEX_WORK_EXEC_TOKEN` と `BAYNEX_MCP_URL` を指定すると Work-Exec MCP へ自動フォールバックします（仕様書隔離契約を維持）。
- **音声合成の切り替え**: 既定は無料の `edge-tts`。`--tts gemini-tts`（`GEMINI_API_KEY` + `.harness-stash/tts-cache/` SHA-256 キャッシュ）や `--tts local-oss`（`BAYNEX_LOCAL_TTS_CMD`）へ即切替できます。
