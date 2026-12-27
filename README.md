# Baynex Agent Skills

Baynex仕様書、実装タスク、HTML UI定義をAIエージェントから安全に扱うための、ポータブルな[Agent Skills](https://agentskills.io/)とMCPアダプターです。

Skillのソースコードは公開されていますが、Baynexの仕様書データは公開されません。実データへのアクセスと更新は、Cloudflare AccessとBaynex MCPの認証・権限によって制御されます。

## Skills

必要なSkillだけをimportできます。

| Skill | 用途 | 書き込み |
| --- | --- | --- |
| `baynex-read-specifications` | 仕様、構造、カタログ、保証、タスク、関連UIの参照 | なし |
| `baynex-update-specifications` | Slack監査付きの仕様・構造・カタログ・保証・タスク更新 | あり |
| `baynex-manage-ui-definitions` | 画面、状態、HTML、仕様リンクの参照・更新 | あり |
| `baynex-app-distribution-setup` | アプリリポジトリの Baynex「アプリ配布」設定と確認 | GCP / GitHub 設定 |
| `baynex-dev` | 共通開発ハーネスの7プレイブック（オーナー提示前判断AIデザインレビュー＆UIセルフレビュー含む）・10原則・実測証跡ベースの開発進行 | なし（ガイド） |

## Import

リポジトリを取得し、利用するSkillディレクトリだけをクライアントのSkill探索場所へコピーまたは同期してください。

```sh
git clone --depth 1 https://github.com/koikenosalmon/baynex-agent-skills.git
mkdir -p .agents/skills
cp -R baynex-agent-skills/skills/baynex-read-specifications .agents/skills/
```

書き込みが必要なプロジェクトだけ、追加のSkillをimportします。

```sh
cp -R baynex-agent-skills/skills/baynex-update-specifications .agents/skills/
cp -R baynex-agent-skills/skills/baynex-manage-ui-definitions .agents/skills/
cp -R baynex-agent-skills/skills/baynex-app-distribution-setup .agents/skills/
cp -R baynex-agent-skills/skills/baynex-dev .agents/skills/
```

`.agents/skills` を探索しないクライアントでは、そのクライアント固有のSkillディレクトリへ同じフォルダを配置してください。Claude Codeでは `.claude/skills` が一般的です。Skill機構を持たないエージェントでは、選択した `SKILL.md` をプロジェクト指示としてimportし、相対参照される `references/` も一緒に渡します。

リリースタグをcheckoutして固定すると、プロジェクト間で同じ手順を再現できます。

## MCP connection

Node.js 20以上を用意し、認証情報をクライアントのsecret managerまたは起動環境へ設定します。値をリポジトリやMCP設定ファイルへ直接書かないでください。

```sh
export BAYNEX_MCP_ACCESS_CLIENT_ID='...'
export BAYNEX_MCP_ACCESS_CLIENT_SECRET='...'
export BAYNEX_MCP_TOKEN='...'
```

stdio MCPに対応するクライアントでは、次の設定をクライアント固有のMCP設定へimportします。`args` はclone先の絶対パスへ変更してください。

```json
{
  "mcpServers": {
    "baynex-specifications": {
      "command": "node",
      "args": ["/absolute/path/baynex-agent-skills/scripts/baynex-mcp-stdio.mjs"]
    }
  }
}
```

接続確認:

```sh
node scripts/baynex-mcp-stdio.mjs --verify
```

リポジトリルートはCodex pluginとしても利用できます。`.codex-plugin/plugin.json` と `.mcp.json` がSkillと同じstdioアダプターを登録します。

## Common Harness & Decisions PR Review kit

他プロジェクト（Node/TS・Flutter/Dart・Python など）へ、共通開発ハーネス v1.8.0（`COMMON_HARNESS.md`、`CODE_STANDARDS_COMMON.md`、`CLOUD_COST_STANDARD.md`、`DECISIONS_PR_REVIEW_GUIDE.md`、CI不要の判断AIデザインレビュー MCP 連携 `DESIGN_REVIEW_MCP.md` / `design-review.mjs` / 単体軽量 stdio MCP サーバー `design-review-mcp.mjs` / `templates/mcp-design-review.json`、Native・サーバー共通エラー監視 v2（即時起票・相関ID・構造化ログ・多層の個人情報マスキング）のガイド・SDK テンプレート `ERROR_MONITORING_GUIDE.md` / `templates/error-monitor/*` と検査 `observability-gate.mjs`、`baynex-dev` スキル＋オフライン UI/UX セルフレビュー検索 CLI、Strands Stash 出力退避 `stash-run.mjs`、Mac mini リソース保護 `mac-resource-guard.mjs`、最小品質ゲート `quality-gate.mjs`）、運用自動化パック v1（`OPS_AUTOMATION_BLUEPRINT.md`、`OPERATIONS_STANDARD.md`、`ops-check.mjs`、`cf-issue-triage.mjs`、`safe-outputs-validator.mjs`、スタック別テンプレート `templates/ops/*`）、および二層判断AI PR レビュー（強化版 `@baynex/review-lint`〔独立 `security` ルール・確定違反優先・大型 PR 予算/トークン/hunk 圧縮・部分差分分離・E2E 通過関数束エンジン〕、BX-182 2段階 `workflow_run` 自動起動テンプレート〔`main`/`dev` 両対応・`GITHUB_TOKEN` 完結〕、Layer 2 E2E セキュリティ通過関数束テンプレート）を 1 コマンドでインポート・再同期できます。詳細は [harness/README.md](harness/README.md)、[harness/DECISIONS_PR_REVIEW_GUIDE.md](harness/DECISIONS_PR_REVIEW_GUIDE.md)、および [review-lint/README.md](review-lint/README.md) を参照してください。

### 1 コマンドでの導入・再同期

```sh
git clone --depth 1 https://github.com/koikenosalmon/baynex-agent-skills.git ../baynex-agent-skills

# 初回インポート（.baynex/harness/、.agents/.claude スキルアダプタ、AGENTS.md / CLAUDE.md 管理ブロック、caller workflow を生成）
# 運用自動化マニフェスト（.baynex/ops-automation.json）を同時に作る場合は --stack を指定
node ../baynex-agent-skills/harness/scripts/baynex-harness.mjs init \
  --target . \
  --project-name "Your Project" \
  --project-id "<baynex-project-id>" \
  --document-id "<baynex-document-id>" \
  --repository-id "<repository-id>" \
  --stack cloudflare-d1 \
  --kit-repo "koikenosalmon/baynex-agent-skills" \
  --kit-ref main

# 既存プロジェクトへ運用自動化マニフェストのみを追加（cloudflare-d1 | firebase-firestore | sql-backend）
node ../baynex-agent-skills/harness/scripts/baynex-harness.mjs ops-init \
  --target . \
  --stack cloudflare-d1

# 最新版への再同期（AGENTS.md / CLAUDE.md のプロジェクト固有記述・.baynex/ops-automation.json・カスタム設定は保持）
node ../baynex-agent-skills/harness/scripts/baynex-harness.mjs sync --target .

# ハーネス整合・最小品質ゲート・運用安全性チェック・判断AIデザインレビュー CLI の確認
node ../baynex-agent-skills/harness/scripts/baynex-harness.mjs check --target .
node .baynex/harness/scripts/quality-gate.mjs --base origin/main
node .baynex/harness/scripts/ops-check.mjs --base origin/main
node .baynex/harness/scripts/design-review.mjs --help
```

### Decisions PR 差分レビュー（Reusable Workflow）

対象リポジトリの GitHub Actions Secrets に `BAYNEX_GEMINI_API_KEY`（または `BAYNEX_OPENAI_API_KEY`）を設定し、`.github/workflows/decisions-pr-review.yml` に数行の caller workflow を置くだけで利用できます（`init` 時に自動生成されます）。

```yaml
name: Decisions code diff review

on:
  schedule:
    - cron: '17 0,12 * * *'
  workflow_dispatch:
    inputs:
      pr_number:
        description: Optional same-repository PR number
        required: false
        type: string
      diagnose_evidence:
        description: Inspect evidence for one PR without publishing a review status
        type: boolean
        default: false

permissions:
  contents: read
  pull-requests: write
  statuses: write

concurrency:
  group: decisions-pr-review-${{ github.event.inputs.pr_number || 'schedule' }}
  cancel-in-progress: false

jobs:
  review:
    uses: koikenosalmon/baynex-agent-skills/.github/workflows/decisions-pr-review.yml@main
    with:
      kit-repository: koikenosalmon/baynex-agent-skills
      kit-ref: main
      base-branch: main
      pr-number: ${{ inputs.pr_number || '' }}
      diagnose-evidence: ${{ inputs.diagnose_evidence == true }}
      post-pr-comment: true
    secrets: inherit
```

- 通常 PR 作成・更新時に自動でレビューを起動したい場合は `--with-auto-dispatch` を付けて `init` / `sync` するか、[harness/templates/caller-decisions-pr-signal.yml](harness/templates/caller-decisions-pr-signal.yml) と [harness/templates/caller-decisions-pr-dispatch.yml](harness/templates/caller-decisions-pr-dispatch.yml) を配置します（`main` / `dev` 両対応・`GITHUB_TOKEN` 完結・BX-182 準拠）。
- 別オーナー／別組織のリポジトリから呼ぶ場合は `--cross-owner` を付けて `init` するか、[harness/templates/caller-decisions-pr-review-cross-owner.yml](harness/templates/caller-decisions-pr-review-cross-owner.yml) を使い、`BAYNEX_GEMINI_API_KEY` / `BAYNEX_OPENAI_API_KEY` を明示的に渡してください。
- 再現性を固定したい場合は `@main` / `kit-ref: main` の代わりに特定のコミット SHA（またはリリースブランチ）を指定できます。

## App Distribution kit

別の Flutter アプリを Baynex「アプリ配布」に接続する手順と再利用可能な GitHub Actions workflow は [app-distribution/README.md](app-distribution/README.md) にあります。

## Mutation policy

- 管理対象の仕様書やUI定義は、認可されたBaynex MCP writerだけで更新します。
- ブラウザ編集、汎用REST、D1、プロバイダーコンソールをwrite fallbackにしません。
- Slack監査元の準備に失敗した場合は、管理成果物へ一切書き込みません。
- 更新後は同じMCP接続からcanonical readbackを行います。
- UIの状態は別画面へ複製せず、同一screenの`states[]`として管理します。

## Development

```sh
npm run check
npm test
```

License: MIT
