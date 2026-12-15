# 高速ミューテーションテスト導入・運用ガイド（`@mizchi/mutator` + Vitest 5）

本ガイドは、AI 実装ワーカーのテスト品質を「行カバレッジ」ではなく「バグ（ミュータント）を殺せるアサーション力」で測り改善するための共通導入標準です。

## 1. 設計原則（止めすぎない品質ゲート）

- **PR の必須ブロッカーにしない**: ミューテーションスコアのグローバル閾値（`thresholds.break`）を PR 必須チェックへ組み込まない。等価ミュータントや変更外のテスト負債で開発速度を止めないため。
- **差分駆動 + AI 改善ループで使う**: AI 実装ワーカーがローカルで `--since <base> --reporter agent` を回し、ギャップ分類（`notReached` / `notInfected` / `notDetected`）に沿って振る舞いベースのテストを補強する（手順: [mutation-test-loop.md](skills/baynex-dev/playbooks/mutation-test-loop.md)）。
- **外部 I/O が少なく価値の高い純粋コアロジックから先行適用する**: 状態遷移、認可・境界判定、品質ゲート、集計・計算、ポリシー評価など。E2E や外部 API 結合層へは広げない。
- **既存テスト・Node 22 ランタイムと完全共存する**: `@mizchi/mutator` は Node.js 24+ と Vitest 5 を要求する。既存リポジトリが Node 22 + `node --test` 等を使う場合は、`tools/mutator/package.json` へ依存を隔離し、`mutation-loop.mjs` で Node 24+ を自動検出して実行する。

## 2. 標準ファイル構成

| パス | 役割 | Git 管理 |
| --- | --- | --- |
| `tools/mutator/package.json` + `package-lock.json` | Node 24+ 専用の隔離依存（`@mizchi/mutator`, `vitest` 5）。ルート `npm ci` に影響しない | コミットする |
| `tools/mutator/vitest.config.mutation.ts` | ミューテーションテスト専用の Vitest 5 設定（`tools/mutator/package.json` と同居させることで `@mizchi/mutator-vitest` が隔離ツールチェーンを自動解決） | コミットする |
| `mutator.config.ts` | 対象純粋モジュール（`include`）・レポーター・非ブロッキング設定 | コミットする |
| `mutator.accepted.json` | 真の等価ミュータントの理由付き受入台帳（`mutator accept` で更新） | コミットする |
| `.mutator/` | キャッシュ・スナップショット・ローカルレポート・作業台帳（`ledger.md`） | `.gitignore` で除外 |

## 3. 実行コマンド（Node 24+ 自動検出）

共通ハーネスのラッパー（`node .baynex/harness/scripts/mutation-loop.mjs` または各リポジトリの `npm run mutation:*`）は、現在の `node` が 22 でも `BAYNEX_MUTATOR_NODE` / `mise` / Homebrew から Node 24+ を自動検出して実行します。

```sh
# 環境・バージョン確認
node .baynex/harness/scripts/mutation-loop.mjs doctor

# 隔離ツール依存の初回インストール（ルート package.json に影響なし）
node .baynex/harness/scripts/mutation-loop.mjs install

# Vitest 5 ベースライン実行
node .baynex/harness/scripts/mutation-loop.mjs vitest

# 差分ミューテーション実行（AI 向け JSON 出力）
mkdir -p .mutator
node .baynex/harness/scripts/mutation-loop.mjs agent origin/main > .mutator/agent.json

# 特定ミュータントだけ高速再検証
node .baynex/harness/scripts/mutation-loop.mjs --only <key> --reporter agent

# 不要コード候補の確認（削除系サバイバーの抽出）
node .baynex/harness/scripts/mutation-loop.mjs --reporter simplify

# 真の等価ミュータントを理由付きで受入
node .baynex/harness/scripts/mutation-loop.mjs accept <key> --reason "equivalent: <理由>"
```

## 4. 非ブロッキング PR ワークフロー

CI テンプレートは [templates/ops/mutation-advisory.yml](templates/ops/mutation-advisory.yml) にあります。

- `paths:` で対象コアモジュールとミューテーションテストに変更がある PR（および `workflow_dispatch`）のみ起動する。
- `continue-on-error: true` + `failOnSurvived: false` の advisory 扱いとし、ブランチ保護の必須ステータスチェックへは登録しない。
- `--since origin/<base> --reporter text --reporter agent --time-budget 180` で軽量実行し、Job Summary とアーティファクトへ結果を残す。
