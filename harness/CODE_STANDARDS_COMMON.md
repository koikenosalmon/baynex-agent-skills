# Common Code Standards（全プロジェクト共通・緩い品質基準）

複数プロジェクト（Node/TS・Flutter/Dart・Python・その他言語）で共通利用する実装・テスト・レビューのガイドラインです。必須ハード境界と原則は [COMMON_HARNESS.md](COMMON_HARNESS.md)、タスク実行手順は [skills/baynex-dev/SKILL.md](skills/baynex-dev/SKILL.md) を参照してください。

**運用方針**: ビルド/構文破壊・NUL バイト・秘密情報漏洩・本番保護・基本契約だけは厳守する。細かなファイル行数・抽象化・予防的リファクタ基準で開発の手を止めず、まず動く最小変更を前に進め、設計・品質面の改善は判断AI（Decisions API / `review-lint`）の指摘を受けて直す。

## Core principles

1. **Correctness over convenience.** 認証・認可、ID スコープ、リビジョン、外部副作用、永続化を省略・推測・部分受理しない。
2. **Fail closed.** 不明・重複・欠落・不正な状態を正常値へ丸めない。安全を証明できない場合は識別可能なエラーで停止する。
3. **One source of truth.** 正規状態を複製しない。UI 状態・キャッシュ・DB・外部サービスのどれが正本かを境界ごとに明示する。
4. **Small, reversible changes.** 巨大書き換えではなく、現行挙動を固定したうえで 1 責務ずつ変更・抽出する。
5. **No hidden side effects.** 外部通知・永続化・課金・デプロイなどの副作用は関数名・契約・テストから判別可能にする。

## Module boundaries（最小ハード境界は機械強制、設計・サイズは判断AIの指摘で改善）

- 1 モジュールは 1 変更理由を持つ。画面描画・状態遷移・永続化・通信・入力検証を無闇に混在させない。
- 公開契約（URL・DB 列・環境変数・storage key・イベント名・API/MCP 契約）は移行計画と互換テストなしに破壊しない。
- **モジュールサイズ（目安・CI ハードゲートなし）**: 400 行前後を目安とし、責務が肥大化したり判断AIから指摘されたタイミングで分割する。行数超過だけで CI や commit を落とさない。
- **最小ハード境界（機械強制）**: JS/MJS/CJS の構文検証、ソース内 NUL バイト禁止、秘密情報・鍵ファイル誤混入防止、無注釈の破壊的 DB 操作・全開放セキュリティルール拒否（`.baynex/harness/scripts/quality-gate.mjs` / `ops-check.mjs`）。言語固有のコンパイル/型検査（例: `tsc`, `dart analyze`, `pytest`）は各プロジェクトの既存 CI に従う。
- **運用標準（Migrate / Seed / Observe / Secure / Release）**: スキーマ変更は Expand-Contract、シードは冪等な合成データ専用、ログは構造化 JSON（秘密値・生 PII マスク）、特権操作は監査ログ記録を基本とし、細かな改善は `ops-check` の警告と判断AIレビューで継続修正する（詳細: [OPERATIONS_STANDARD.md](OPERATIONS_STANDARD.md)）。
- **クラウドコスト設計（D1 / R2 / DO / Workers）**: リクエスト毎の無条件バッチ・フルスキャン・`sqlite_master` 反復走査・Cron の無限更新ループ・R2 高頻度オブジェクトの未キャッシュ取得・高読取バケットへの IA 誤用を避ける。CI ハード失敗にはせず、判断AIレビューと定期コスト監査で継続改善する（詳細: [CLOUD_COST_STANDARD.md](CLOUD_COST_STANDARD.md)）。

## State, data contracts, and error handling

- 外部入力と永続データは利用直前の境界で型・許可フィールド・長さ・列挙値・参照整合性を検証する。`null`・欠落・空配列・削除済みを同一視しない。
- `catch {}` や空のエラー握りつぶしを避け、業務エラーは識別可能なエラーコードと安全なレスポンスへ変換する。内部例外や秘密情報を外部へ露出しない。
- 不可逆副作用後の永続化失敗時は自動再送せず、冪等キー・操作 ID で照合・再開する。
- **Secrets**: secret・token・秘密鍵・生認証情報をログ・例外・リポジトリへ残さない。

## Testing and verification

- **適所 TDD**: 安く確実なローカルテスト経路があるバグ修正や契約変更は failing test first で進める。高コスト・曖昧な場合は最も近い実行可能な回帰検証を使う（[correct-and-verify.md](skills/baynex-dev/references/correct-and-verify.md)）。
- **振る舞いをテストする**: 実装詳細やモック呼び出し回数ではなく、利用者・API 契約・永続化結果・UI の意味構造で観測可能な振る舞いを検証する。
- **PR 前の検証範囲**: 変更範囲の focused test・最小品質ゲート（`quality-gate`）・対象プロジェクトの必須 CI を実測する。未実行項目は `未実行` と明示する。
- **コード衛生**: 未使用コードや到達不能なコメントアウト残骸を残さない。生成物は正本を編集して再生成する。

## Definition of done

- 変更の目的と仕様・契約との整合が説明できる。
- 変更範囲の focused test と最小品質ゲートが実測で通っている（未実行の項目は `未実行` と明示する）。
- UI や外部連携を変えた場合、可能な範囲で実ランタイムまたは実ブラウザ/シミュレータで主要経路を確認している。
- 必須 CI がグリーンで、判断AI・レビューの妥当な指摘に対応済みである。
- 一時ファイルや不要な生成差分、秘密情報が残っていない。
