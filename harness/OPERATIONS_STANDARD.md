# Operations Standard（全プロジェクト共通・運用自動化 5 領域標準契約）

本ドキュメントは [OPS_AUTOMATION_BLUEPRINT.md](OPS_AUTOMATION_BLUEPRINT.md) の実装・運用標準です。
各プロジェクトは `.baynex/ops-automation.json` で自プロジェクトのスタックと適用範囲を宣言し、`ops-check.mjs` と判断AI（Decisions PR レビュー）の二層で運用健全性を維持します。

---

## 1. マイグレーション自動化（Database & Schema Migration）

### 1.1 基本原則（Expand-Contract）
- **後方互換の 3 段階分離**: 稼働中のアプリコードと新スキーマが同時に動いても壊れない変更を原則とします。
  1. **Expand**: 新テーブル・新列（`NULL` 許容または `DEFAULT` 付き）・新インデックスを追加する。
  2. **Migrate / Dual-Write**: アプリを新旧両対応にして配備し、既存データを安全にバックフィルする。
  3. **Contract**: 旧列・旧テーブルを参照するコードが本番から完全に消えた後、別 PR・別リリースで削除する。
- **適用済みマイグレーションの不変性**: 本番・共有環境へ適用済みのマイグレーションファイルは書き換えず、常に新しい連番ファイルで前進修正する。既存リポジトリ導入時は `.baynex/ops-automation.json` の `migrations.legacyBaselineUntil` で適用済み基準点を宣言する。

### 1.2 PR 時の破壊的 DDL 検知契約
`node .baynex/harness/scripts/ops-check.mjs --base origin/main`（または `baynex-harness ops-check`）は新規・変更マイグレーションを検査します。

| 検知対象 | 判定 | 回避・承認方法 |
| --- | --- | --- |
| `DROP TABLE` / `DROP COLUMN` / `TRUNCATE TABLE` / `WHERE` なし `DELETE FROM` / `ALTER TABLE ... RENAME` | **ハードエラー（最小境界）** | Expand-Contract へ分割するか、バックアップと互換性確認の根拠を `-- ops-check:allow-destructive reason=<理由>` で明記する（`*.down.sql` ロールバック用ファイルは対象外） |
| `ALTER TABLE ... ADD COLUMN ... NOT NULL`（`DEFAULT` なし） | **警告（アドバイザリ）** | 既存行がある環境では適用失敗するため、`DEFAULT` 付与または nullable 追加を検討 |
| `CREATE TABLE` / `CREATE INDEX` に `IF NOT EXISTS` なし | **警告（アドバイザリ）** | 再実行耐性のため可能な範囲で `IF NOT EXISTS` を付与 |

### 1.3 Dry-Run・適用・ロールバック手順
1. **PR / ローカル検証**: クリーンなローカル DB（またはエミュレータ）へ先頭から全マイグレーションを適用し、スモーク／結合テストを通す。
2. **本番適用前スナップショット**: 適用直前に必ず復元点を記録する（D1: `time-travel info` ブックマーク、Postgres/Cloud SQL: オンデマンドスナップショット、Firestore: エクスポート／ルールバージョン記録）。
3. **適用と読戻し確認**: 正規のリリース workflow のみから適用し、適用後に未適用マイグレーションが 0 件であることを機械検証する（手元 CLI からの本番直叩き禁止）。
4. **ロールバック方針**:
   - スキーマ破壊を伴わない場合は、アプリのみ直前リリースへロールバック（Expand 済みの列・テーブルはそのまま残す）。
   - データ破損を伴う緊急時のみ、適用前に記録した Time Travel ブックマーク／スナップショットから復旧し、復旧完了後に原因と再発防止を記録する。

### 1.4 スタック別パターン
- **Cloudflare D1 (SQLite)**: SQLite の `ALTER TABLE` 制約でテーブル再構築が必要な場合、1 トランザクション内で行コピー・検証を行い、ファイル冒頭に `-- ops-check:allow-destructive reason=sqlite-table-rebuild-with-d1-time-travel` を明記する。適用は CI の guarded release で Time Travel ブックマーク取得→適用→残件ゼロ確認を自動化する。
- **Firebase / Firestore**: ドキュメントスキーマは後方互換リーダー（新旧フィールド両読込）を先行配備し、一括バックフィルは冪等・バッチ上限付きで実行する。`firestore.rules` と `firestore.indexes.json` は PR 毎に Emulator ユニットテストで検証し、predeploy スクリプトで本番誤爆を防ぐ。
- **Postgres / MySQL（SQL / TypeORM / Prisma / Alembic）**: タイムスタンプ／連番順序検査を CI に入れ、大テーブルのインデックス作成はロック回避（例: `CREATE INDEX CONCURRENTLY`）を検討する。`up` / `down` または forward-fix 手順をリポジトリに明記する。

---

## 2. シーディング自動化（Deterministic Synthetic Seeding）

### 2.1 標準契約
- **冪等性（Idempotency）**: 同じシードコマンドを 2 回以上連続実行してもエラーにならず、重複レコードが増えないこと（固定 ID + `INSERT OR IGNORE` / `ON CONFLICT DO UPDATE` / `set(..., { merge: true })`）。
- **合成データ専用（Zero Real PII）**:
  - 本番データベースのダンプや実在顧客のメールアドレス・電話番号・氏名を dev / preview / E2E シードへ持ち込まない。
  - テスト用ドメインは RFC 2606 予約ドメイン（`@example.invalid`, `@example.com`, `@synthetic.test`）と明らかな合成識別子（`synthetic-*`, `demo-*`, `e2e-*`）を使う。
  - `ops-check.mjs` はシードファイル内の実ドメイン風メールアドレス等を警告として検出する。
- **ワンコマンド再初期化**: 各プロジェクトは `.baynex/ops-automation.json` の `seeding.resetCommand` / `seeding.seedCommand` に、ローカル／E2E 環境をゼロから再現できる単一コマンドを定義する（例: `reset -> migrate -> seed -> smoke`）。

---

## 3. ログ監視・エラー検知・アラート自動化（Observability & Alerting）

### 3.1 構造化 JSON ログ契約
アプリケーション・バッチ・Worker の標準ログは **1 行 1 JSON** で出力します（ポータブル実装例: [templates/ops/structured-logger.mjs](templates/ops/structured-logger.mjs)）。

| フィールド | 必須 | 型・規約 | 目的 |
| --- | --- | --- | --- |
| `ts` | 必須 | ISO-8601 UTC 文字列 | 時系列突合 |
| `level` | 必須 | `debug` \| `info` \| `warn` \| `error` | フィルタ・アラート判定 |
| `service` | 必須 | サービス識別子 | マルチサービス横断検索 |
| `env` | 必須 | `local` \| `dev` \| `preview` \| `production` | 環境分離 |
| `event` | 必須 | `snake_case` イベント名（例: `http_request`, `auth_denied`, `job_failed`） | 機械集計 |
| `requestId` / `traceId` | 推奨 | 相関 ID（ヘッダ引継ぎまたは UUID） | 1 リクエストの横断追跡 |
| `operation` | 推奨 | 正規化された操作名（生 URL や ID 埋め込み禁止） | 低カーディナリティ集計 |
| `actorHash` / `anonId` | 任意 | 不可逆ハッシュまたは匿名 ID | 生 PII を残さない追跡 |
| `status` / `durationMs` | 任意 | HTTP ステータス / 所要時間(ms) | 性能・エラー率観測 |
| `errorCode` | エラー時必須 | 正規化エラーコード（`HTTP_5XX`, `JOB_FAILED`, `TIMEOUT` 等） | fingerprint 集約 |
| `release` | 推奨 | Git SHA またはバージョン ID | リリース起因の即時切り分け |

**ログ出力禁止事項**: `Authorization`, `Cookie`, `Set-Cookie`, API キー、JWT 生文字列、パスワード、クレジットカード番号、クエリ文字列内の機密パラメータ、生の個人連絡先。

### 3.2 エラー集約・ノイズ抑制・アラート設計
- **Fingerprint 集約**: `(service, env, operation, errorCode, signature)` で同一障害を集約し、インシデント 1 件ごとに発生回数・初回/最終時刻・リリース SHA を保持する。
- **ノイズ抑制**:
  - 同一 fingerprint への通知にはクールダウン（例: 15 分〜60 分）または指数バックオフを設ける。
  - 4xx の通常バリデーションエラーはアラート対象外とし、5xx・未処理例外・ジョブ失敗・認証/認可異常スパイクに絞る。
  - 性能劣化（p95 予算超過など）は単発スパイクで鳴らさず、最小標本数と連続超過条件を満たした場合のみ通知する。
- **死活・外形監視**: すべてのバックエンドは軽量な `/healthz`（プロセス死活）または `/readyz`（主要依存疎通）を提供し、定期外形プローブ（例: [templates/ops/ops-health-check.yml](templates/ops/ops-health-check.yml)）で連続失敗時に通知する。
- **コスト急増アラート**: クラウド課金（Cloudflare / GCP / AWS / LLM API）に日次・月次予算閾値（無料枠消化率 70% 警告 / 100% 超過・日次 1.5 倍スパイク等）と、アプリ側のクエリ予算・バッチ上限（D1 クエリ数上限、LLM 月次上限等）を設定する。D1 / R2 / Durable Objects / Workers の具体的な設計原則と監視閾値は [CLOUD_COST_STANDARD.md](CLOUD_COST_STANDARD.md) を参照する。

### 3.3 AI 一次調査の導線とランブック
アラート通知には、人間または AI エージェントが即座に一次調査を開始できる最小コンテキスト（`service`, `env`, `operation`, `errorCode`, `release`, `firstSeenAt`, `occurrences`, ランブックパス）を含めます。標準ランブックひな形は [templates/ops/runbook-incident.md](templates/ops/runbook-incident.md) を使用します。

- **Cloudflare Workers Observability サンプリング防衛**: 通常ログは `head_sampling_rate: 0.1` 以下＋`redact_query_string: true` を標準とし（詳細は [CLOUD_COST_STANDARD.md](CLOUD_COST_STANDARD.md)）、異常系は **Workers Issues** および **Unified Logs / Custom Alerts** で捕捉します。
- **Workers Issues / 401・403・WAF スパイク AI 一次調査 CLI**: MCP Events（`cloudflare.alert.workers_observability_real_time_issue`）や Custom Alerts / Webhook ペイロードは `.baynex/harness/scripts/cf-issue-triage.mjs` へ渡すことで、秘密情報・生メールの自動マスキング済みの一次調査サマリー（影響範囲・直近デプロイ照合・切り分け仮説・Unified Logs クエリ・次アクション）を 5 分以内（通常数秒）で構造化生成できます。

### 3.4 長大出力のファイルシステム分離（Strands Stash 型 Progressive Disclosure）
コスト監査・運用チェック・E2E ログ回収・テスト実行・ビルド出力などの長大出力をそのまま LLM コンテキストへ流すとトークン消費と精度劣化を招きます。エージェントによる調査・検証コマンドでは共通ラッパー `.baynex/harness/scripts/stash-run.mjs`（または対応スクリプトの `--stash` オプション）を利用します。

- **自動退避と素通し**: 既定閾値（4KB または 60 行）を超えた出力のみ `.harness-stash/<timestamp>-<slug>.<ext>` へ保存し、端末へは終了コード・サイズ・要点プレビュー・退避パス・`grep`/`sed`/`jq` での深掘り例だけを返します。短い出力はそのまま素通しします。
- **KPI 計測と秘密マスキング**: 実行ごとに元バイト数・返却バイト数・削減率・終了コードを `.harness-stash/metrics.jsonl` へ記録します（一般的な API キー・Bearer トークン等は自動マスク）。効果検証時は `node .baynex/harness/scripts/stash-run.mjs --stats` で集計します。
- **自動清掃と Git 除外**: 既定 7 日 TTL および総容量上限 50MB を超えた古い退避ファイルは自動削除（または `--prune` で手動清掃）され、`.harness-stash/` は `.gitignore`（標準ひな形: [templates/ops/gitignore.harness-stash](templates/ops/gitignore.harness-stash)）でコミット対象から除外します。

---

## 4. 不正アクセス・セキュリティ監視（Security & Abuse Monitoring）

### 4.1 認証・認可異常とトラフィック保護
- **401 / 403・WAF スパイク検知（Unified Logs / Custom Alerts）**: 認証失敗（401）・権限拒否（403）・レート制限発動（429）・WAF Block/Challenge を構造化イベント（`auth_denied`, `rate_limited`）または Cloudflare Unified Logs として記録し、独自ログ基盤を持たずに Custom Alerts で短時間スパイクを検知・通知する（標準クエリとアラート設計テンプレートは [templates/ops/runbook-incident.md](templates/ops/runbook-incident.md) を参照）。
- **レート制限・WAF・Bot 保護**:
  - 認証エンドポイント・書込 API・公開フォーム・OAuth 登録には必ずレート制限を配置する（例: 認証 20 req/min、書込 120 req/min、読取 600 req/min を目安に用途調整）。
  - 外部公開エンドポイントは Cloudflare WAF / Cloud Armor 等のエッジ保護と適切な CORS（`*` と `Access-Control-Allow-Credentials: true` の併用禁止）を設定する。

### 4.2 管理者操作・特権書込の監査ログ
- 権限変更・メンバー招待/削除・シークレット操作・本番設定変更・AI による管理資料書込は、**誰が（actor）・いつ（timestamp）・何を（action/target）・どの依頼根拠で（auditSource/requestId）・結果（outcome）**を不可変の監査ログへ記録する。
- 監査ログ記録と状態変更は可能な限り同一トランザクション／バッチで原子的に確定させる。

### 4.3 継続的セキュリティ検査
- **コミット/PR 毎（ハード境界）**: `quality-gate.mjs` による秘密情報・鍵ファイル検査、`ops-check.mjs` による危険な全開放ルール（Firestore `allow read, write: if true` 等）検査。
- **定期/PR（アドバイザリ）**: 依存パッケージ脆弱性検査（`npm audit --audit-level=high` / `dart pub outdated` / `pip-audit` 等）、CORS・セキュリティヘッダ点検、判断AI による認証境界バイパスレビュー。

---

## 5. AI 中心の高速・安全リリース＆自己改善ループ

### 5.1 標準リリースフロー
1. **隔離ブランチ・最小垂直スライス**: 小さな変更単位で実装し、変更範囲の focused test・`quality-gate`・`ops-check --base origin/main` をローカル実測する。
2. **PR ゲート（高速＋判断AI）**:
   - Fast CI（構文・型・契約・focused test・最小ハード境界）を数分以内で完了させる。
   - プレビュー環境があるプロジェクトは合成データで主要 E2E スモークを実行する。
   - Gemini Decisions PR 差分レビューで設計・エラー処理・運用安全性の指摘を受け、妥当なものを修正する。
3. **ガード付き段階デプロイ**:
   - 正規リリースブランチのみ許可（非対象ブランチは認証情報読込前に拒否）。
   - 順序: `バックアップ/Time Travel 記録 -> マイグレーション適用・残件ゼロ確認 -> アプリ配備 -> 本番 SHA/Version readback -> /healthz スモーク確認`。
4. **失敗時ロールバック**:
   - 配備後の readback 不一致または `/healthz` 連続失敗時は、アプリを直前の正常バージョンへロールバックし、リリース通知・インシデント記録へ残す。

### 5.2 自己改善ループ（Encode Lessons in Structure）
障害・ヒヤリハット・判断AI の繰り返し指摘が発生したら、人への口頭注意で終わらせず次の優先順位で構造へ落とします。
1. **再発防止の回帰テスト**を追加する。
2. 致命的パターンなら `quality-gate.mjs` / `ops-check.mjs` のハード境界または警告へ追加する。
3. 設計・運用判断パターンなら `.review-lint.json` の `conventions` または `OPERATIONS_STANDARD.md` / ランブックへ反映する。

---

## 6. `.baynex/ops-automation.json` マニフェスト契約（Schema v1）

各プロジェクトはルートに `.baynex/ops-automation.json` を置き、スタックと 5 領域の契約を宣言します。テンプレートは [templates/ops/](templates/ops/) を参照してください。

```json
{
  "schemaVersion": 1,
  "stack": "cloudflare-d1",
  "service": "example-api",
  "migrations": {
    "status": "enabled",
    "tool": "wrangler-d1",
    "directories": ["migrations"],
    "legacyBaselineUntil": null,
    "dryRunCommand": "npm run db:migrate:local",
    "applyWorkflow": ".github/workflows/deploy.yml",
    "rollbackStrategy": "expand-contract + d1-time-travel"
  },
  "seeding": {
    "status": "enabled",
    "syntheticOnly": true,
    "directories": ["seeds"],
    "seedCommand": "npm run db:seed:local",
    "resetCommand": "npm run db:reset:local"
  },
  "observability": {
    "status": "enabled",
    "structuredLogging": true,
    "healthEndpoint": "/healthz",
    "errorAlertChannel": "slack",
    "costAlertConfigured": true,
    "runbookPath": "docs/runbooks/incident.md"
  },
  "security": {
    "status": "enabled",
    "rateLimiting": true,
    "authSpikeAlert": true,
    "auditLogEnabled": true,
    "dependencyAuditWorkflow": ".github/workflows/ops-health-check.yml"
  },
  "release": {
    "status": "enabled",
    "previewEnabled": true,
    "postDeployHealthCheck": true,
    "shaReadbackVerified": true,
    "rollbackProcedureDoc": "docs/runbooks/incident.md"
  },
  "qualityGate": {
    "ignorePaths": ["legacy_archive/**"],
    "ignoreRules": [
      { "path": "docs/**", "rules": ["google_api_key", "secret_assignment"] }
    ]
  }
}
```

- 各領域の `status` は `"enabled"` | `"partial"` | `"planned"` | `"not_applicable"` を許可します。
- `"planned"` や `"partial"` はハードエラーにせず、進捗可視化とアドバイザリに用います。
- `qualityGate`（任意）で `quality-gate.mjs` のプロジェクト固有 allowlist（`ignorePaths`: パス/glob 配列、`ignoreRules`: ルール名または `{ path, rule | rules }` 配列）を宣言できます。コメント不可の JSON やレガシー資産に対する安全な例外制御に使用します。PR CI では `quality-gate.mjs --base origin/main` により変更差分のみ検査します。
