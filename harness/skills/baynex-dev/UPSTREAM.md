# pstack の出典と共通ハーネスへの適応記録

- 参照元リポジトリ: https://github.com/cursor/plugins/tree/main/pstack
- 参照バージョン: `0.15.49`
- 固定 commit: `4d5593ed7f5d978ab643800443aad3d8c131d289`（2026-11-29）
- ライセンス: MIT License（Copyright (c) 2026 Lauren Tan）。原文を同梱の [LICENSE-pstack.txt](LICENSE-pstack.txt) に保持。

## 採用・適応した要素

| pstack の要素 | 共通ハーネスでの配置・適応内容 |
| --- | --- |
| `poteto-mode`（タスク種別ルーター + オンデマンドプレイブック） | `SKILL.md` + `playbooks/` に 7 プレイブック（`investigation`, `bug-fix`, `feature`, `refactoring`, `blast-radius`, `ui-self-review`, `pr-delivery`）へ厳選・日本語化して適応 |
| `Principles`（短い語彙によるステアリング原則群） | 10 原則を厳選し、`COMMON_HARNESS.md` に短縮インデックス、`references/principles.md` に詳細を集約 |
| `correct`（ルール ↔ 強制手段の対応表、構造強制優先） | `COMMON_HARNESS.md` に強制手段対応表を配置し、最小ハード境界（`quality-gate`）と判断AIソフトフィードバック（Decisions API）に役割分担 |
| `tdd` + `principle-prove-it-works`（適所 TDD・実測証跡・ラベル区別） | `references/correct-and-verify.md` と `CODE_STANDARDS_COMMON.md` へ統合 |
| 単一正本 + クライアント別薄アダプタ | `COMMON_HARNESS.md` を共通正本とし、各リポジトリの `AGENTS.md` / `CLAUDE.md` / `.agents/skills/` / `.claude/skills/` を薄いアダプタに整理 |

---

# ui-ux-pro-max-skill の出典と共通ハーネスへの適応記録

- 参照元リポジトリ: https://github.com/nextlevelbuilder/ui-ux-pro-max-skill
- 固定 commit: `eceaaca451febd5d6928f7edde90809ad20d7831`（2026-12-03）
- ライセンス: MIT License（Copyright (c) 2024 Next Level Builder）。原文を同梱の [LICENSE-ui-ux-pro-max.txt](LICENSE-ui-ux-pro-max.txt) に保持。
- 導入方針: **UI 定義・新規設計では使用せず、UI 差分があるときの PR 前セルフレビュー専用**としてスリムに取り込む。

## 採用・適応した要素

| ui-ux-pro-max-skill の要素 | 共通ハーネスでの配置・適応内容 |
| --- | --- |
| `stack/.claude/agents/design-review.md`（ライブ観察優先・7 観点・重要度別レビュー） | [playbooks/ui-self-review.md](playbooks/ui-self-review.md) へ日本語化して適応。実装とは別視点の専門家サブエージェントへ実画面＋差分を渡す手順と、緩い判定方針（`Blocker`/`High` 修正、`Medium`/`Nit` 取捨選択・PR 要点記載、CI ハード失敗化しない）を整備 |
| `src/ui-ux-pro-max/scripts/core.py` / `search.py`（BM25 オフライン検索） | `ui-review/scripts/core.py` / `search.py` へスリム適応（Python 3 標準ライブラリのみ・外部依存ゼロ）。`--design-system` / `--persist` / `--preview` / `--tokens` 等の生成系オプションを完全除去し、レビュー専用ドメイン（`ux`, `web`, `react`, `icons`, `chart`, `motion`）と 14 Web/Mobile スタック検索に限定 |
| レビュー・監査向け CSV 知見データ | `ui-review/data/` へ最小セット（`ux-guidelines.csv`, `app-interface.csv`, `react-performance.csv`, `icons.csv`, `charts.csv`, `motion.csv`, および Web/Mobile 14 スタックの `stacks/*.csv`）のみを同梱 |

## 見送った要素と理由

- **デザインシステム生成・永続化・プレビュー（`design_system.py`, `preview.py`, `reasoning_contract.py`, `--design-system`, `--persist`, `--tokens`, `styles.csv`, `colors.csv`, `products.csv`, `landing.csv`, `typography.csv`, `google-fonts.csv`, `google-font-licenses.json`, `phosphor-icons-upstream.json`, `ui-reasoning.csv`）**: UI 定義・新規設計の段階では使わず、既存プロジェクトのデザインシステムや自由な実装フローを制約しないため完全除外。
- **ブランド・ロゴ・バナー・スライド生成資産、CLI インストーラ、レガシーデスクトップ専用スタック（`uwp`, `wpf`, `winui`, `avalonia`, `uno`, `javafx`, `pyside6-qss`）**: セルフレビュー用途に対して肥大化するため見送り。
