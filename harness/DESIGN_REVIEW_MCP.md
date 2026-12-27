# MCP Design Review Guide（CI 外から呼べる判断AIデザインレビュー）

PR や CI を経由せず、**デザインモックアップ提案・画面ラフ・実画面スクリーンショット・UI 差分をオーナーへ提示する前**に、Baynex の独立した**純粋な判断AI（Gemini Decisions API `gemini-decision-2`・生成モデル呼び出しゼロ）**によるデザインレビュー（`review_design` MCP ツール）を実行するための共通ガイドです。

## 1. いつ必ず実行するか（運用ガードレール）

以下をオーナーへ提示する前は、**必ず** `review_design`（MCP ツールまたは `.baynex/harness/scripts/design-review.mjs`）を実行し、`blockingIssues` および強い AI感（`aiSlopRisk.level === "high"`）を解消して `readyForOwner: true`（`verdict: "pass"`）を確認してから提示してください。

- デザインモックアップ・画面案をオーナーへ共有・提案する前（`--stage mockup` / `wireframe`）
- 実装後の実画面スクリーンショットをオーナー確認・受入依頼へ出す前（`--stage screenshot`）
- UI 変更 PR や画面改修の差分を提示する前（`--stage ui_diff`）

> 判定は純粋な Gemini Decisions API（`gemini-decision-2`）で各ルール（正本ルール＋呼び出し元の `projectRules`）の YES/NO と確信度・違反確率・対象画像を判定します。**生成モデルは一切呼び出しません**。NO（`blockingIssues`：明確な AI感・引き算不足・課題と次アクションの即時理解性不足〔`R-COP-09`〕・過度な無機質化/業務フォーム化〔`R-LAY-14`〕・視認性/コントラスト/タップ領域/レイアウト破綻・UX 欠陥・プロジェクト固有ルール違反）が返った場合は、返却されるルール ID・判定基準・`remediationGuidance` に基づき、**呼び出し側エージェント（Antigravity 等）自身が該当スクリーンショットと UI コードを確認して原因特定・修正し、再度 `review_design` を実行**してください。同一入力の再送時は `input_digest` キャッシュが再利用されます（`cacheHit: true`）。好みの差や境界シグナル（`nonBlockingSuggestions`）ではハード停止しません。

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

### 必ず渡すもの（足りないと審査せずエラー）

| 渡すもの | CLI | MCP | ないとき |
|---|---|---|---|
| 今のアプリの同じ画面（なければ近い画面） | `--image current.png --role reference` | `images[].role: "reference"` | `reference_image_required` |
| 依頼の原文（オーナーの言葉のまま） | `--request-text` / `--request-text-file` | `requestText` | `request_text_required`。`workItemId` に依頼が残っていれば自動で使い、渡した文は使わない |
| 指摘を引く先 | `--project-id` か `--work-item-id` | `projectId` / `workItemId` | `owner_feedback_source_required` |

- 見本なしで出せるのは、**まだアプリがない新製品の最初の1画面だけ**（`--no-reference-reason` / `referenceException`、理由20字以上）。同じ製品に実画面（`stage=screenshot`）の審査記録があれば `reference_exception_rejected`。「新しい画面だから」は理由にならないので、いちばん近い今の画面を見本にする。
- 直近14日のオーナーの指摘は自動で質問になり、直っていなければ不合格。Baynex に残っていない指摘は `--owner-feedback` / `ownerFeedback` で原文のまま足す（足せるだけで、消せない）。
- 対象画面へのオーナーの指摘は件数で切らずに全部聞く。
- `UI-GATE-01`〜`UI-GATE-12`（見れば分かる違反）と `REF-BENCH-01`（よくできた公開アプリの水準との比較）は毎回必ず聞かれ、違反確率35%以上の1本だけで不合格。提出前に自分で12本を確かめる。
- `violation` と判定されたルールは確率に関係なく NO。必須ルールの僅差の合格は `HOLD`（`needs_revision`）で、オーナーには出せない。
- 出し直しは画面と `workItemId` の両方で数える（画面名を変えても戻らない）。5回目からは `fresh_eyes_required` で止まるので、別の担当に見てもらい構造から作り替え、`--fresh-eyes-reviewer` / `--fresh-eyes-findings` / `--structural-change`（MCP は `notes` に `freshEyes: reviewer=…; findings=…; structuralChange=…`）で内容を書いて出す。
- 画面の経路は必須。`--screen-key` / `--route-path` か、画面名の「画面名（/経路）」で伝える。無いと `screen_route_required` で断られる（アプリの指摘から始まった `workItemId` なら、指摘の経路で補う）。
- オーナーのカードに付けられるのは、審査に合格した画像と SHA-256 が同じものだけ。撮り直しや圧縮をしたら審査し直す（`ui_image_without_passing_review`）。

### 実行例

```sh
node .baynex/harness/scripts/design-review.mjs \
  --image ./screenshots/mockup-home.png --viewport 390x844 --role mockup \
  --image ./screenshots/current-home.png --viewport 390x844 --role reference \
  --stage mockup \
  --project-id your-project-id \
  --request-text "オーナーの依頼の原文" \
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

## 3. 方法 B: 単体 stdio MCP サーバーとしてクライアントから直接呼ぶ（他プロジェクト・Orca Bot 推奨）

`baynex-harness init` / `sync` で配置される **依存ゼロの単体 stdio MCP サーバー**（`.baynex/harness/scripts/design-review-mcp.mjs` または `node .baynex/harness/scripts/design-review.mjs --serve-mcp`）を Claude / Codex / Antigravity / Orca 等の MCP クライアントへ登録します。ローカルの Baynex チェックアウトに一切依存せず、以下の 2 ツールだけを公開します（仕様書ツール・その他ツール完全隔離）。

- `review_design`:
  - **`imagePaths`**（ローカル画像ファイルパス配列、例 `["./screenshots/mockup-home.png"]`）や **`imageFiles`**（`[{ path, screenName, viewport, caption, label, role }]`）を渡すだけで、stdio サーバー側で安全にファイル検証・自動 Base64 化して Baynex MCP へ転送します（LLM が巨大な Base64 を生成する必要なし）。
  - 既存のインライン `images`（Base64 / data URL）・`mediaIds`・`workItemId`・UI コード/差分（`code` / `diff`）やプロジェクト文脈（`projectId`, `projectName`, `targetAudience`, `screenPurpose`, `designContext`, `projectRules`, `stage`）もそのまま利用可能。
- `list_design_reviews`: `reviewId` / `workItemId` / `projectId` で直近のデザインレビュー履歴・合格証跡を確認する。

設定テンプレートは [templates/mcp-design-review.json](templates/mcp-design-review.json) を参照してください。認証情報（`BAYNEX_WORK_EXEC_TOKEN`・Access 認証）は `~/.config/baynex/work-exec.env`（`chmod 600`）または環境変数から読み込み、未設定時は fail-closed でエラーを返します。

```sh
# 起動確認例（環境変数または --endpoint で接続先を指定）
node .baynex/harness/scripts/design-review-mcp.mjs --endpoint https://<your-baynex-host>/mcp
# または
node .baynex/harness/scripts/design-review.mjs --serve-mcp --endpoint https://<your-baynex-host>/mcp
```

### ツール入力の要点

- `projectId` は登録済みプロダクト ID でも、未登録・汎用プロジェクト向けの任意 ID（または省略）でも利用できます。
- `imagePaths` / `imageFiles` は PNG / JPEG / WebP の実ファイルのみ読み込み（1 枚 2.5 MiB / 合計 5 MiB / 最大 4 枚、存在しないパス・ディレクトリ・破損画像は fail-closed で拒否）。
- `workItemId` と `projectId` を指定すると、レビュー結果の軽量監査履歴が紐づけられ、`includeWorkItemMedia: true`（または画像省略時）で既存の添付スクリーンショットを自動評価できます。
