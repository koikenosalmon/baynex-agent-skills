# Decisions PR 差分レビュー・BX-182 自動起動・E2E セキュリティ通過関数束ガイド

複数プロジェクトへ共通導入できる 2 層判断AI PR レビュー基盤の導入・運用ガイドです。

## 1. 全体構成（2 層判断AI + BX-182 安全自動起動）

| レイヤー / 役割 | 実行エンジン・スクリプト | ワークフローテンプレート | 目的・特徴 |
| --- | --- | --- | --- |
| **自動起動 Stage 1（Signal）** | なし（軽量 GitHub Actions） | `templates/caller-decisions-pr-signal.yml` | `pull_request` で発火。`contents: read`・シークレットゼロで同一リポ通常 PR を検証し、`draft` / フォーク / `canary/*` / `canary-probe` / `do-not-merge` を除外 |
| **自動起動 Stage 2（Dispatch）** | `scripts/dispatch-pr-decision-reviews.mjs` | `templates/caller-decisions-pr-dispatch.yml` | `workflow_run`（デフォルトブランチ `main` / `dev` 両対応）で発火。`GITHUB_TOKEN` 完結（PAT 不要・シークレットゼロ）でソース差分あり PR のみ `workflow_dispatch` 起動、差分なしは `success`（skipped）を記録 |
| **Layer 1: PR 差分レビュー** | `review-lint/bin/pr-review.mjs` + `scripts/format-pr-review-comment.mjs` | `templates/caller-decisions-pr-review.yml` / `caller-decisions-pr-review-cross-owner.yml` | 独立 `security` ルール・確定違反優先・大型 PR 予算/質問/トークン/hunk 圧縮・部分差分 `passed_with_partial_context` 分離・PR コメント自動投稿＋コミットステータス報告 |
| **Layer 2: E2E セキュリティ通過関数束**（任意） | `review-lint/lib/e2e-v8-coverage.mjs` / `e2e-ast-extractor.mjs` / `e2e-security-rules.mjs` / `e2e-security-review.mjs` + `scripts/pr-e2e-security-review.mjs` | `templates/caller-decisions-e2e-security-review.yml` | 2-Job VM 分離（Job 1 はシークレットゼロ・read-only で PR head の V8 カバレッジ＆AST 関数束 JSON を抽出、Job 2 は信頼ブランチのみで JSON を評価）によりファイル横断の認証・テナント分離・IDOR・秘密漏洩を検証 |

## 2. クイック導入（Layer 1 + BX-182 自動起動）

### 必要な GitHub Actions Secret

対象リポジトリに以下を登録します（値は決してリポジトリやログへ書かないこと）:
- `BAYNEX_GEMINI_API_KEY`（必須: Gemini Decisions API キー）
- `BAYNEX_OPENAI_API_KEY`（任意: `provider: openai` を使う場合のみ）

> **同一オーナー vs 別オーナー（Cross-Owner）**:
> - キットリポジトリと**同一オーナー**のリポジトリは `caller-decisions-pr-review.yml`（`secrets: inherit`）を使用します。
> - **別オーナー / 別 Organization** のリポジトリは `caller-decisions-pr-review-cross-owner.yml`（`BAYNEX_GEMINI_API_KEY` を明示渡し）を使用します。

### コマンド 1 発で導入・同期

```sh
# 既存リポジトリを最新ハーネス + Layer 1 + BX-182 自動起動へ同期（デフォルトブランチが main の場合）
node /path/to/harness/scripts/baynex-harness.mjs sync \
  --target /path/to/your-project \
  --kit-repo koikenosalmon/baynex-agent-skills \
  --kit-ref <commit-sha-or-main> \
  --base-branch main \
  --update-workflow \
  --with-auto-dispatch

# デフォルトブランチが dev のリポジトリは --base-branch dev を指定
node /path/to/harness/scripts/baynex-harness.mjs sync \
  --target /path/to/your-project \
  --kit-repo koikenosalmon/baynex-agent-skills \
  --kit-ref <commit-sha-or-main> \
  --base-branch dev \
  --update-workflow \
  --with-auto-dispatch

# 別オーナー / 別 Organization のリポジトリは --cross-owner を併用
node /path/to/harness/scripts/baynex-harness.mjs init \
  --target /path/to/your-project \
  --kit-repo koikenosalmon/baynex-agent-skills \
  --kit-ref <commit-sha-or-main> \
  --base-branch main \
  --cross-owner \
  --with-auto-dispatch
```

配置・更新されるワークフロー:
1. `.github/workflows/decisions-pr-review.yml` — Layer 1 レビュー本体（`pull-requests: write` + `post-pr-comment: true` + `statuses: write`）
2. `.github/workflows/decisions-pr-signal.yml` — BX-182 Stage 1（`branches: [main]` または `[dev]`、`contents: read`・シークレットゼロ）
   - 既定ブランチが `main` で `dev` も使う場合は、`branches: [main, dev, 'release*']` とする。`dev` 宛ての結果は `Decisions code diff review (dev)` という別名で付くため、`dev` の必須チェックにはこの名前を登録する。`dev` での合格が、同じコミットの `main` 宛てPRに流用されることはない。`dev` ではセキュリティ追跡レビューを起動しない。
   - 同じコミットから `main` と `dev` の両方へPRを出すと、自動起動は片方だけになる。もう片方は未審査のまま止まるので、`decisions-pr-review.yml` をPR番号付きで手動起動する。
3. `.github/workflows/decisions-pr-dispatch.yml` — BX-182 Stage 2（`workflow_run`、デフォルトブランチ自動追従、`GITHUB_TOKEN` 完結）
4. `.review-lint.json` — 未存在時のみ生成（SQL マイグレーション・テスト用 `exceptions` 付き最小構成。既存ファイルは破壊せず保持）

## 3. Layer 2（E2E セキュリティ通過関数束）を任意導入する場合

Node.js / TypeScript サーバーや Workers API を持つリポジトリで、認証・認可・テナント境界・IDOR・秘密情報漏洩のファイル横断フローを自動検証したい場合:

1. リポジトリに `.baynex/e2e-security-cases.mjs` を作成し、`export const E2E_SECURITY_CASES = [ ... ]` で対象 E2E ケース（`caseId`, `title`, `description`, `targetPaths`, `setup`, `run`）を定義します。
2. `.baynex/harness/templates/caller-decisions-e2e-security-review.yml` を `.github/workflows/decisions-e2e-security-review.yml` へコピーし、`koikenosalmon/baynex-agent-skills` と `@<ref>` を設定します。
3. `.github/workflows/decisions-e2e-security-review.yml` が存在すると、`decisions-pr-dispatch.yml` が自動的に Layer 2 も並列ディスパッチします。

## 4. セキュリティ境界（BX-182 契約）

- `decisions-pr-signal.yml` は `pull_request` イベントで動作するため、**シークレットを一切参照せず**、`permissions: { contents: read }` のみを持ちます。
- `decisions-pr-dispatch.yml` は信頼済みデフォルトブランチ上で `workflow_run` として動作し、フォーク PR・Draft PR・`canary/*`・`canary-probe`・`do-not-merge` を再検証した上で `GITHUB_TOKEN` のみで `workflow_dispatch` を呼び出します。
- Layer 2 の `extract` ジョブは PR head コードを V8 カバレッジ下で実行するため、**シークレットゼロ・read-only 権限の独立 VM** で実行し、プレーン JSON アーティファクト（`bundles.json`）のみを別 VM の `e2e-security-review` ジョブへ受け渡します。
