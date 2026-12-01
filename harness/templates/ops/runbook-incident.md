# Incident Triage & Rollback Runbook（AI 一次調査対応テンプレート）

対象サービス: `<service-name>`
運用マニフェスト: `.baynex/ops-automation.json`

## 1. 一次切り分け（5 分以内に事実を確定）

1. **影響範囲と発生時刻を固定する**
   - アラートに含まれる `service`, `env`, `operation`, `errorCode`, `release`, `firstSeenAt`, `occurrences` を確認する。
   - 直近のデプロイ履歴（GitHub Actions `Deploy` / リリース SHA）と発生時刻を突き合わせる。
2. **構造化ログ検索の導線**
   - `level="error"` AND `service="<service-name>"` AND `operation="<operation>"` で該当時間帯を抽出する。
   - `requestId` / `traceId` で単一リクエストの前後イベントを辿る（生 PII や秘密値を出力・転記しない）。
3. **認証・不正アクセス異常（401 / 403 / 429 スパイク）の切り分け**
   - `event="auth_denied"` または `event="rate_limited"` を `operation`・`actorHash` 単位で集計する。
   - 正規リリース直後のトークン検証設定ミス（audience / issuer / clock skew）か、外部からの高頻度アクセス（WAF / レート制限で抑止すべき事象）かを切り分ける。

## 2. 止血・ロールバック手順

> 本番 DB のリストアやデータ削除は不可逆操作のため、必ず人間の明示承認を得てから実行する。

1. **アプリ起因（新リリース直後の 5xx / 機能破綻）**
   - Expand-Contract 原則によりスキーマは後方互換を保っている前提のため、まずアプリケーションのみ直前の正常バージョンへロールバックする。
   - ロールバック後に `/healthz` と主要 API スモークを確認する。
2. **マイグレーション起因（スキーマ・データ整合性障害）**
   - 自動デプロイログに記録された事前スナップショット / Time Travel ブックマークを特定する。
   - 人の承認を得て、正規復旧手順でリストアまたは forward-fix マイグレーションを適用する。
3. **コスト急増 / 暴走ジョブ**
   - 該当 cron / キュー / バッチ処理のトリガを一時停止し、リトライループや N+1 クエリを特定する。

## 3. 再発防止（Self-Improvement Loop）

復旧後、必ず次を PR として構造へ落とす（`Encode Lessons in Structure`）:
1. 事象を再現する **回帰テスト** を追加する。
2. 機械検知できる致命パターンは `ops-check.mjs` / `quality-gate.mjs` へ反映する。
3. 設計・運用レビュー観点は `.review-lint.json` の `conventions` と本ランブックへ追記する。
