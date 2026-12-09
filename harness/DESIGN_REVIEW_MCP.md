# MCP Design Review Guide（CI 外から呼べる判断AIデザインレビュー）

PR や CI を経由せず、**デザインモックアップ提案・画面ラフ・実画面スクリーンショット・UI 差分をオーナーへ提示する前**に、Baynex の独立した判断AIデザインレビュー（`review_design` MCP ツール）を実行するための共通ガイドです。

## 1. いつ必ず実行するか（運用ガードレール）

以下をオーナーへ提示する前は、**必ず** `review_design`（MCP ツールまたは `.baynex/harness/scripts/design-review.mjs`）を実行し、`blockingIssues` および強い AI感（`aiSlopRisk.level === "high"`）を解消して `readyForOwner: true`（`verdict: "pass"`）を確認してから提示してください。

- デザインモックアップ・画面案をオーナーへ共有・提案する前（`--stage mockup` / `wireframe`）
- 実装後の実画面スクリーンショットをオーナー確認・受入依頼へ出す前（`--stage screenshot`）
- UI 変更 PR や画面改修の差分を提示する前（`--stage ui_diff`）

> 判定は「オーナー提示前に必ず直すべき問題（`blockingIssues`：明確な AI感・引き算不足・課題と次アクションの即時理解性不足〔`R-COP-09`〕・過度な無機質化/業務フォーム化〔`R-LAY-14`〕・視認性/コントラスト/タップ領域/レイアウト破綻・UX 欠陥・プロジェクト禁止事項違反）」と「好みの差・任意の磨き込み（`nonBlockingSuggestions`）」を厳密に分離します。

## 2. 方法 A: ローカル CLI から 1 コマンドで投げる（CI 不要）

`baynex-harness init` / `sync` で各リポジトリへ配置される `.baynex/harness/scripts/design-review.mjs` を使います（外部 npm 依存なし・Node.js 20 以上）。

### 必要な環境変数（または `~/.config/baynex/work-exec.env`, `chmod 600`）

| 変数名 | 必須 | 説明 |
| --- | --- | --- |
| `BAYNEX_MCP_ENDPOINT` | 必須 | Baynex MCP エンドポイント URL（HTTPS） |
| `BAYNEX_WORK_EXEC_TOKEN` | 必須 | `work-exec` プロファイル用 Bearer トークン（仕様書アクセス隔離済み） |
| `CLOUDFLARE_ACCESS_CLIENT_ID` | 環境による | Cloudflare Access 保護配下の場合の Service Token ID |
| `CLOUDFLARE_ACCESS_CLIENT_SECRET` | 環境による | Cloudflare Access 保護配下の場合の Service Token Secret |

※ 秘密値は絶対にリポジトリ・ログ・PR 本文・チャットへ書かないこと。

### 実行例

```sh
node .baynex/harness/scripts/design-review.mjs \
  --image ./screenshots/mockup-home.png \
  --viewport 390x844 \
  --stage mockup \
  --project-name "Your Project" \
  --screen "ホーム画面モックアップ" \
  --audience "対象ユーザー層（例: 高齢者 / 中高生 / 業務担当者）" \
  --purpose "画面の主目的（例: 今日のタスクを迷わず開始する）" \
  --design-context "フラットで落ち着いたUI。装飾グラデーション禁止。" \
  --rule "業務画面の上部に宣伝カードやキャッチコピーを置かない"
```

- 画像は PNG / JPEG / WebP を最大 4 枚（1 枚 2.5 MiB / 合計 5 MiB まで）自動 Base64 化して送信します。
- UI コードや差分も `--code-file ./path/to/Screen.tsx` / `--diff-file ./ui.diff` で併用（または単独指定）できます。
- 機械処理する場合は `--json` を付与します。
- 終了コード:
  - `0`: `verdict === "pass"` かつ `readyForOwner === true`
  - `1`: `needs_revision` または `fail`（修正して再実行）
  - `2`: 入力エラー・認証エラー・通信/プロバイダエラー（fail-closed。黙って合格扱いにしない）

## 3. 方法 B: MCP クライアント（Claude / Codex / Antigravity / Orca）から直接呼ぶ

MCP テンプレート [templates/mcp-design-review.json](templates/mcp-design-review.json) を参考に、`work-exec` プロファイルの Baynex MCP サーバーをクライアントへ登録すると、以下のツールを直接呼び出せます。

- `review_design`: 画像（`images` / `mediaIds` / `workItemId`）や UI コード・差分（`code` / `diff`）とプロジェクト文脈（`projectId`, `projectName`, `targetAudience`, `screenPurpose`, `designContext`, `projectRules`, `stage`）を渡し、判断AIの構造化レビュー結果を取得する。
- `list_design_reviews`: `reviewId` / `workItemId` / `projectId` で直近のデザインレビュー履歴・合格証跡を確認する。

### ツール入力の要点

- `projectId` は登録済みプロダクト ID でも、未登録・汎用プロジェクト向けの任意 ID（または省略）でも利用できます。
- `workItemId` と `projectId` を指定すると、レビュー結果の軽量監査履歴が紐づけられ、`includeWorkItemMedia: true`（または画像省略時）で既存の添付スクリーンショットを自動評価できます。
