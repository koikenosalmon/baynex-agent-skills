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
3. **認証・不正アクセス異常（401 / 403 / 429・WAF スパイク）の切り分け**
   - `event="auth_denied"` または `event="rate_limited"` を `operation`・`actorHash` 単位で集計する。
   - 正規リリース直後のトークン検証設定ミス（audience / issuer / clock skew）か、外部からの高頻度アクセス（WAF / レート制限で抑止すべき事象）かを切り分ける。

---

## 2. Cloudflare Unified Logs / Custom Alerts 標準テンプレート（独自ログ基盤なし運用）

### 2.1 標準アラート設計テンプレート

| アラート名 | 対象シグナル | 推奨閾値・評価窓 | クールダウン | 一次調査トリガ |
| --- | --- | --- | --- | --- |
| `cf-workers-realtime-issue` | Workers Issues (`cloudflare.alert.workers_observability_real_time_issue`) | 新規例外 / 再発 / 急増イベント | 15 分 | `cf-issue-triage.mjs` で影響範囲・直近デプロイ照合・仮説生成 |
| `cf-auth-401-403-spike` | Unified Logs / Workers Observability（HTTP 401 / 403） | 5 分間で 30 件以上、または直近 7 日同時間帯平均の 3 倍超 | 15〜30 分 | 下記クエリでパス・ステータス・直近デプロイを切り分け |
| `cf-waf-block-spike` | Unified Logs（Firewall / WAF `block` / `managed_challenge` / `ratelimit`） | 5 分間で 50 件以上、または単一ルール急増 | 15〜30 分 | ルール ID・ASN・パス偏りから攻撃 vs 誤検知を判定 |
| `cf-worker-5xx-burst` | Workers Observability（HTTP 5xx / `outcome="exception"`） | 5 分間で 10 件以上、またはエラー率 2% 超 | 15 分 | 直近デプロイ SHA と例外メッセージを突き合わせ |

### 2.2 Unified Logs / Workers Observability 標準クエリ

1. **401 / 403 認証・認可スパイク抽出**
   - Workers Observability / Unified Logs フィルタ例:
     ```text
     $metadata.service = "<service-name>"
     AND ($workers.event.response.status IN (401, 403) OR event = "auth_denied")
     GROUP BY $workers.event.response.status, operation, $workers.scriptVersion.id
     ```
   - 切り分け基準:
     - **直近 60 分以内のデプロイ後に複数クライアント/複数パスで一斉 401/403**: Access AUD/JWT/OAuth 設定または認可ミドルウェア回帰を第一仮説とする。
     - **特定パス（`/login`, `/oauth/*`, `/api/*`）かつ少数 IP/ASN 集中**: クレデンシャルスタッフィング・スキャンを第一仮説とし、WAF / `ratelimits` 動作を確認する。
2. **WAF / レート制限スパイク抽出**
   - Cloudflare Security Events / Unified Logs フィルタ例:
     ```text
     action IN ("block", "managed_challenge", "jschallenge", "ratelimit")
     AND host = "<service-host>"
     GROUP BY action, rule_id, client_asn, client_request_path
     ```
   - 切り分け基準:
     - **特定 `rule_id` が正規 API パス（例: webhook・JSON POST）を遮断**: WAF 誤検知（マネージドルール例外設定の要否）を確認する。
     - **単一 ASN / 多様な存在しないパスへの連打**: 外部スキャン・ボット攻撃として遮断継続し、オリジン/Worker 負荷とログ課金増（サンプリング率）を点検する。
3. **サンプリング率防衛の併設確認**
   - 通常ログは `head_sampling_rate: 0.1` 以下・`redact_query_string: true` を維持し（2026-12-01 発効の 50 GB/月超過 $0.25/GB 防衛）、エラー捕捉は Workers Issues と構造化エラーログに任せる。

---

## 3. Workers Issues AI 一次調査フロー（MCP Events / Webhook → 5 分以内）

Cloudflare Workers Issues の MCP Events（`cloudflare.alert.workers_observability_real_time_issue`）または Custom Alerts Webhook を受信したら、次の軽量 CLI で即座に一次調査サマリーを生成する（秘密情報・トークン・生メールアドレスは自動マスキングされる）。

```sh
# 受信ペイロード JSON から構造化一次調査サマリー（Markdown）を生成
node .baynex/harness/scripts/cf-issue-triage.mjs \
  --input /path/to/event.json \
  --repo . \
  --format markdown

# JSON 形式で後続自動化・Issue 起票へ渡す場合
cat /path/to/event.json | node .baynex/harness/scripts/cf-issue-triage.mjs --input - --repo . --format json
```

生成されたサマリーで以下を 5 分以内に確定する:
1. **影響範囲**: 対象 Worker・環境・発生件数・エンドポイント・ステータスコード。
2. **直近デプロイ照合**: `release` / `version` SHA または発生時刻前後 60 分以内のコミットとの一致有無。
3. **切り分け仮説（優先度順）**: 最も確度の高い原因仮説と、そのまま貼れる Unified Logs 確認クエリ。
4. **次アクション**: 読み取り確認 → 止血（ロールバック/WAF 調整）→ 再発防止 PR。

---

## 4. 止血・ロールバック手順

> 本番 DB のリストアやデータ削除は不可逆操作のため、必ず人間の明示承認を得てから実行する。

1. **アプリ起因（新リリース直後の 5xx / 機能破綻）**
   - Expand-Contract 原則によりスキーマは後方互換を保っている前提のため、まずアプリケーションのみ直前の正常バージョンへロールバックする。
   - ロールバック後に `/healthz` と主要 API スモークを確認する。
2. **マイグレーション起因（スキーマ・データ整合性障害）**
   - 自動デプロイログに記録された事前スナップショット / Time Travel ブックマークを特定する。
   - 人の承認を得て、正規復旧手順でリストアまたは forward-fix マイグレーションを適用する。
3. **コスト急増 / 暴走ジョブ / ログ量急増**
   - 該当 cron / キュー / バッチ処理のトリガを一時停止し、リトライループや N+1 クエリを特定する。
   - Observability ログ量が急増している場合は、対象 Worker の `head_sampling_rate` が `1.0`（未指定含む）になっていないか点検し、`0.1` 以下へ引き下げる。

## 5. 再発防止（Self-Improvement Loop）

復旧後、必ず次を PR として構造へ落とす（`Encode Lessons in Structure`）:
1. 事象を再現する **回帰テスト** を追加する。
2. 機械検知できる致命パターンは `ops-check.mjs` / `quality-gate.mjs` へ反映する。
3. 設計・運用レビュー観点は `.review-lint.json` の `conventions` と本ランブックへ追記する。
