# Playbook: Feature（機能実装）

最小の安全な垂直スライスを、データ構造と境界の確定から実装・検証・配送まで進める。

## 手順

1. **影響範囲と前提を確認する。**
   - 対象サブシステム、既存契約（API スキーマ・DB マイグレーション・UI 定義・`AGENTS.md` の固有制約）を読む。
   - Baynex MCP 連携プロジェクトで管理仕様がある場合は、実装前に MCP で現行仕様と受け入れ基準を確認する。
2. **データ構造と境界を先に決める（`Foundational Thinking` / `Model the Domain`）。**
   - ロジックを書き始める前に、入力・出力・状態遷移・失敗モード（fail-closed）と正本の所在を決める。
   - DB クエリ・R2/ストレージ・Cron・Durable Objects に触れる場合は、高頻度パスのフルスキャン／無条件バッチ／無限再更新／高読取 R2 の未キャッシュ・IA 誤用を避け、主要 SQL は `EXPLAIN QUERY PLAN` で索引利用を確認する（基準: `CLOUD_COST_STANDARD.md`）。
   - 過度な事前分割やファイル行数最適化で手を止めず、まず動く最小垂直スライスを優先する。責務の肥大化や設計改善は判断AI（Decisions API）の指摘を受けて直す。
3. **不要なものがあれば先に削る（`Subtract Before You Add`）。** 重複ロジックや死んだコードに継ぎ足さず、必要最小限の土台に整えてから実装する。
4. **最小垂直スライスを実装し、振る舞いをテストする（`Test Behavior, Not Implementation`）。**
   - 利用者・API 契約・永続化結果・UI の意味構造から観測できる振る舞いをテストする。
   - 並列化はファイルや責務が明確に分離できる場合のみ行い、共有設定やマイグレーションは直列に扱う。
   - **画面を追加・変更したら Storybook も同じ PR で作る（必須）**: 触れる画面のストーリーを作り、`.baynex/storybook-screens.json` に登録する。人への作成依頼はしない。未登録・白画面・操作不能は CI が止める（`.baynex/harness/STORYBOOK_GATE_GUIDE.md`）。
5. **変更範囲の検証を実行する（`Prove It Works`）。**
   - 対象 focused test
   - 最小品質ゲート（`node .baynex/harness/scripts/quality-gate.mjs`）と対象言語のビルド/型検査
   - UI・外部連携変更時は可能な範囲で実ブラウザ / シミュレータ / 実ランタイム確認を行う。
   - **UI / 画面ファイルに変更がある場合のみ**: PR 前に [ui-self-review.md](ui-self-review.md) を実行し、別視点の UI/UX 専門家レビュー役からアドバイスを募る（バックエンドやスクリプトのみの変更時はスキップ。UI 定義・新規設計では使わない）。
6. **PR・CI・反映へ進む。** [pr-delivery.md](pr-delivery.md) に従う。

## 完了報告に含める内容

- **UI 変更時は動作確認動画（必須）**: `node .baynex/harness/scripts/demo-video.mjs share` で完成画面を撮影・添付したメディア ID
- ユーザー/システムから見た変更点とデータ/境界の設計判断
- 実行したコマンドと実測結果（および未実行範囲の明示）
- 管理資料の更新要否（Baynex MCP 連携時は監査付き writer + readback 結果）
