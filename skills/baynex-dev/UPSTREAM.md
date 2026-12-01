# pstack の出典と共通ハーネスへの適応記録

- 参照元リポジトリ: https://github.com/cursor/plugins/tree/main/pstack
- 参照バージョン: `0.15.49`
- 固定 commit: `4d5593ed7f5d978ab643800443aad3d8c131d289`（2026-11-29）
- ライセンス: MIT License（Copyright (c) 2026 Lauren Tan）。原文を同梱の [LICENSE-pstack.txt](LICENSE-pstack.txt) に保持。

## 採用・適応した要素

| pstack の要素 | 共通ハーネスでの配置・適応内容 |
| --- | --- |
| `poteto-mode`（タスク種別ルーター + オンデマンドプレイブック） | `SKILL.md` + `playbooks/` に 6 プレイブック（`investigation`, `bug-fix`, `feature`, `refactoring`, `blast-radius`, `pr-delivery`）へ厳選・日本語化して適応 |
| `Principles`（短い語彙によるステアリング原則群） | 10 原則を厳選し、`COMMON_HARNESS.md` に短縮インデックス、`references/principles.md` に詳細を集約 |
| `correct`（ルール ↔ 強制手段の対応表、構造強制優先） | `COMMON_HARNESS.md` に強制手段対応表を配置し、最小ハード境界（`quality-gate`）と判断AIソフトフィードバック（Decisions API）に役割分担 |
| `tdd` + `principle-prove-it-works`（適所 TDD・実測証跡・ラベル区別） | `references/correct-and-verify.md` と `CODE_STANDARDS_COMMON.md` へ統合 |
| 単一正本 + クライアント別薄アダプタ | `COMMON_HARNESS.md` を共通正本とし、各リポジトリの `AGENTS.md` / `CLAUDE.md` / `.agents/skills/` / `.claude/skills/` を薄いアダプタに整理 |
