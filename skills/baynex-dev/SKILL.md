---
name: baynex-dev
description: 共通開発ハーネスのタスク（調査・バグ修正・機能実装・リファクタリング・波及確認・PR〜main反映）を、pstack 由来のタスク種別プレイブック・原則・実測証跡ベースで進める。
---

# 共通開発プレイブック（`baynex-dev`）

対象リポジトリの `AGENTS.md` と共通ハーネス（`COMMON_HARNESS.md`）の必須境界を前提に、開発タスクを種別ごとのプレイブックへルーティングして進める。依頼に関係するプレイブックと参照だけを読み、全部を先に読み込まない。

## 1. タスク種別ルーター

| タスク種別 | 該当する依頼 | 開くプレイブック |
| --- | --- | --- |
| 調査（読み取り専用） | 仕組みの把握・原因調査・方針比較（コード変更なし） | [playbooks/investigation.md](playbooks/investigation.md) |
| バグ修正 | 不具合の再現・根本原因特定・最小修正・再検証 | [playbooks/bug-fix.md](playbooks/bug-fix.md) |
| 機能実装 | 新機能・仕様変更の最小垂直スライス実装 | [playbooks/feature.md](playbooks/feature.md) |
| リファクタリング | 外部挙動を変えない構造整理・重複削減・分割 | [playbooks/refactoring.md](playbooks/refactoring.md) |
| ミューテーションテスト改善ループ | コアロジック変更・リファクタ・テスト品質補強（`--since` / `--reporter agent` / `--only` / `accept`） | [playbooks/mutation-test-loop.md](playbooks/mutation-test-loop.md) |
| 波及・安全確認 | 変更が壊しうる範囲の洗い出しと安全根拠の実行証明 | [playbooks/blast-radius.md](playbooks/blast-radius.md) |
| 判断AIデザインレビュー＆UI/UX セルフレビュー | デザインモックアップ・実画面スクショ・UI 差分をオーナーへ提示する前（CI 不要・必須） | [playbooks/ui-self-review.md](playbooks/ui-self-review.md) |
| PR・CI・マージ・反映 | PR 作成・CI 監視・レビュー対応・`main` マージ・配備確認 | [playbooks/pr-delivery.md](playbooks/pr-delivery.md) |

## 2. 参照リファレンス（必要時のみ読む）

- [references/principles.md](references/principles.md) — 10 原則の詳細とアンチパターン
- [references/correct-and-verify.md](references/correct-and-verify.md) — 再発防止の階層（`correct`）、適所 TDD、実動作ベースの完了証跡基準
- [UPSTREAM.md](UPSTREAM.md) / [LICENSE-pstack.txt](LICENSE-pstack.txt) / [LICENSE-ui-ux-pro-max.txt](LICENSE-ui-ux-pro-max.txt) — `cursor/plugins/pstack` および `nextlevelbuilder/ui-ux-pro-max-skill`（ともに MIT）の出典・適応内訳

## 3. 共通の非妥協ルール

1. **進捗優先で最小変更を前に進める。** ビルド/構文破壊・NUL バイト・秘密情報漏洩・本番保護・基本契約（認可・MCP 専用書込境界）だけは厳守する。細かな行数・抽象化・事前最適化・予防的リファクタで手を止めず、まず動く最小変更を出し、品質・設計面の改善は判断AI（Decisions API / `review-lint`）や人から指摘されたら直す。
2. **最初に目的と最小変更を固定する。** 変更前に「何を変えるか・何を変えないか・どう検証するか」を 1〜3 行で明確にする。
3. **可逆作業は止まらず進め、不可逆操作だけ確認する（`Never Block on the Human`）。** 調査・実装・テスト・修正は進めて結果を示す。本番データ削除・共有ブランチの force push・未合意の外部送信・人の承認代行は行わない。
4. **実測で証明する（`Prove It Works`）。** コンパイル通過や自己申告を完了証拠にしない。実行コマンドと実出力を確認し、報告では各主張に `実測` / `推論` / `未実行` を明示する。自分で実行できる確認を人間に丸投げしない。
5. **コンテキストを守る（`Guard the Context Window`）。** 1〜数ファイルの変更や単一検証は直接実行する。大量探索・独立並列タスク・別視点レビューだけサブエージェントへ分離し、メインには要約と実測証拠だけ持ち帰る。
6. **原則の適用を可視化する。** 判断を変えた原則があれば、最終報告で「どの原則でどの選択を変えたか」を簡潔に添える。
7. **簡潔で具体的な報告を書く。** 結論とユーザー/システムへの影響を先に書き、根拠パス・コマンド・残件を明記する。
8. **デザイン提示前は必ず判断AIレビューを通す。** PR 前・モックアップ段階・スクショ共有を含め、オーナーへデザイン案や画面を提示する前に必ず MCP `review_design`（純粋な Gemini Decisions API `gemini-decision-1`）または `.baynex/harness/scripts/design-review.mjs` を実行し、NO となったルールは呼び出し側エージェント自身が画面とコードを調査・修正して再レビューし、合格（`readyForOwner: true`）してから提示する。
