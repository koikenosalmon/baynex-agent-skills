# AI-First Operations Automation Blueprint（全プロジェクト共通・開発運用自動化青写真）

AI 中心でシステムを**安定的・安全・高速**に設計・実装・検証・運用・自己改善するための全プロジェクト共通アーキテクチャ正本です。
開発ルール正本は [COMMON_HARNESS.md](COMMON_HARNESS.md)、5 領域の具体契約・実装規約は [OPERATIONS_STANDARD.md](OPERATIONS_STANDARD.md) を参照してください。

---

## 1. 全体アーキテクチャ（7 ステージ閉ループ）

開発と運用を分断せず、単一ハーネス（`.baynex/harness/` + `.baynex/ops-automation.json`）の上で次の閉ループを回します。

```
[Build] -> [Review] -> [Migrate] -> [Seed / E2E] -> [Release] -> [Observe & Secure] -> [Self-Improve]
   ^                                                                                          |
   +---------------------- インシデント / アラート -> 一次調査 -> 回帰テスト・規約反映 --------+
```

| ステージ | 目的 | 機械チェック（最小ハード境界） | 判断AI・自動検証（フィードバック駆動） |
| --- | --- | --- | --- |
| **Build** | 変更実装・型/構文維持 | 構文エラー・NUL バイト・秘密情報混入（`quality-gate.mjs`） | 既存ユニットテスト・各言語ビルド/型検査 |
| **Review** | 設計・運用安全性の早期指摘 | PR 差分内の無注釈破壊的 DDL・危険な全開放ルール（`ops-check.mjs`） | Decisions PR 差分レビュー（設計・責務・運用安全性・エラー処理） |
| **Migrate** | 無停止スキーマ変更 | 破壊的 DDL の無警告混入禁止（Expand-Contract 逸脱は明示承認必須） | Dry-run・直前スナップショット/Time Travel 記録・適用後残件ゼロ検証 |
| **Seed / E2E** | 決定的な検証環境再現 | シード内シークレット混入禁止 | 冪等シード実行・合成データ PII 警告・ワンコマンド再初期化・合成データ E2E |
| **Release** | 安全な段階反映と検証 | 非リリースブランチ配備拒否・資格情報検証 | デプロイ後 SHA readback・`/healthz` 自動検証・失敗時ロールバック導線 |
| **Observe** | 障害・劣化・コスト異常検知 | 監視/ログ設定の基本構文検証 | 構造化 JSON ログ・fingerprint 集約通知・ノイズ抑制・外形監視・コスト急増アラート |
| **Secure** | 不正アクセス・脆弱性防御 | 秘密ファイル/鍵パターン・全開放権限ルール拒否 | 401/403 スパイク検知・レート制限・監査ログ・依存脆弱性定期検査 |

---

## 2. 二層品質ゲート方針（速度と安全性の両立）

AI 中心開発の最大のリスクは **「過剰な事前ブロックによる開発停止」** と **「致命的事故の素通り」** の両極端です。本基盤は二層で分離します。

### Layer 1: 最小ハード境界（機械ブロック・即時停止）
CI または任意 `pre-commit` で即座に失敗させる対象は、回復コストが極めて高い致命的欠陥に限定します。
1. **シークレット・秘密鍵の誤混入**（`.env`、秘密鍵ファイル、API キー・トークンリテラル）
2. **構文破壊・バイナリ破損**（JS/MJS/CJS 構文エラー、ソース内 NUL バイト、管理 JSON 構文破綻）
3. **無警告・無注釈の破壊的 DB 操作**（新規マイグレーションでの `DROP TABLE/COLUMN`、`TRUNCATE`、`WHERE` なし `DELETE`、`RENAME` に `-- ops-check:allow-destructive reason=...` がない場合）
4. **明らかな全開放セキュリティ設定**（Firestore Rules の `allow read, write: if true` / `allow write: if true` の無注釈定義など）
5. **配備・本番保護違反**（対象外ブランチからの本番配備、未適用マイグレーション放置）

### Layer 2: 判断AI & 警告（開発を止めずに直す）
設計・命名・行数・ログ粒度・非破壊マイグレーションの推奨パターン・シードの疑似データ衛生・監視設定の未整備などは **ハード失敗にせず**、次の 2 経路で継続改善します。
- `ops-check.mjs` の `warnings`（非ゼロ終了しないアドバイザリ出力）
- **Gemini Decisions PR 差分レビュー**（`.review-lint.json` の `conventions` と `prContextPaths` を通じて差分レビューし、妥当な指摘を修正）

---

## 3. 運用自動化 5 領域の設計柱

各領域の具体契約・手順・チェックリストは [OPERATIONS_STANDARD.md](OPERATIONS_STANDARD.md) に定義します。

1. **マイグレーション自動化（Migrate）**
   - 原則 **Expand-Contract**（追加 → 二重書込/バックフィル → 読込切替 → 旧要素削除を別リリースに分離）。
   - 既存リポジトリは `.baynex/ops-automation.json` の `migrations.legacyBaselineUntil` で過去マイグレーションを保護し、**新規差分のみ**を厳格検査。
   - 適用前は必ずバックアップ／Time Travel ブックマークを取得し、適用後に未適用 0 件を読み戻し検証。
2. **シーディング自動化（Seed）**
   - dev / preview / E2E 向けシードは **冪等**（何度再実行しても同じ状態に収束）かつ **100% 合成データ**（実ユーザーの個人情報・本番ダンプ持込ゼロ）。
   - `reset -> migrate -> seed -> smoke` のワンコマンド再初期化を各プロジェクトで宣言。
3. **ログ監視・エラー検知・アラート自動化（Observe）**
   - JSON 構造化ログ（`ts`, `level`, `service`, `env`, `event`, `requestId`, `traceId`, `operation`, `actorHash`, `status`, `durationMs`, `errorCode`, `release`）を標準化し、秘密値・生 PII を自動マスク。
   - エラーは fingerprint で集約し、連投抑制（クールダウン／バックオフ）付きで Slack / Issue へ通知。
   - 外形ヘルスチェック（`/healthz` / `/readyz`）と日次/月次コスト急増アラートを併用し、AI が即座に一次調査できるログ検索クエリ・ランブックを常備。
4. **不正アクセス・セキュリティ監視（Secure）**
   - 401/403・認証失敗スパイクの検知、IP/Actor/ルート別のレート制限、WAF/Bot 保護。
   - 管理者操作・権限変更・AI 書込操作は改ざんしにくい監査ログ（誰が・いつ・何を・監査元 ID・対象リビジョン）へ記録。
   - シークレット漏洩検査（毎コミット/PR）＋依存脆弱性検査・権限ルール検査（PR/定期）を継続実行。
5. **AI 中心の高速・安全リリース＆自己改善ループ（Release & Loop）**
   - プレビュー環境・合成データ E2E・判断AI PR レビューを経て `main`（または正規リリースブランチ）へ統合。
   - 本番配備はマイグレーション先行 → アプリ配備 → リリース SHA readback → 自動ヘルスチェックの順で実行し、失敗時は直前バージョン／Time Travel へ即戻せる手順を明文化。
   - 障害発生時はインシデント記録 → 根本原因修正 → 回帰テスト追加 → `ops-check` またはレビュー規約への構造化反映（`Encode Lessons in Structure`）までを 1 サイクルとする。

---

## 4. スタック別適用方針

共通ハーネスは言語・クラウドに依存しない宣言ファイル `.baynex/ops-automation.json` とテンプレート群（[templates/ops/](templates/ops/)）でスタック差を吸収します。

| スタック類型 | テンプレート | マイグレーション | シーディング | ログ・監視・アラート | セキュリティ監視 | リリース検証 |
| --- | --- | --- | --- | --- | --- | --- |
| **Cloudflare Workers + D1 (+ Next/Flutter)** | `ops-automation.cloudflare-d1.json` | SQL 連番 + D1 Time Travel + `migrations list` 読戻し | ローカル SQL / Miniflare 合成 fixture | Workers Observability（`redact_query_string`）+ 構造化 JSON + エラー集約 + D1/API コスト監視 | Workers `ratelimits` + Cloudflare Access / WAF + 監査テーブル | `deploy` ワークフロー + Version SHA readback + `/healthz` |
| **Firebase / Firestore + Cloud Functions (+ Flutter/Web)** | `ops-automation.firebase-firestore.json` | 後方互換フィールド移行 + `firestore.rules` / `indexes` 検証 + predeploy 環境ガード | Firebase Emulator 用決定的 fixture + ルールユニットテスト | Cloud Logging 構造化 JSON + Error Reporting / Slack 転送 + Cloud Billing 予算アラート | `firestore.rules` ユニットテスト + App Check / Auth 失敗監視 + 管理者監査ログ | Emulator テスト → dev 検証 → 本番環境ガード付きデプロイ |
| **SQL Backend（Postgres/MySQL + Node/Go/Python）** | `ops-automation.sql-backend.json` | 連番 SQL / TypeORM / Prisma / Alembic + 順序検査 + 事前スナップショット | 冪等 SQL / TS シード（`ON CONFLICT DO NOTHING/UPDATE`） | 構造化 JSON ロガー + エラー集約 + `/healthz` / `/readyz` + DB/API コスト監視 | レート制限 + CSRF/CORS 検査 + 監査テーブル + 依存脆弱性スキャン | Migration 先行 → Container/Server 配備 → Readiness probe → ロールバック手順 |
| **Frontend / Mobile 単体・軽量ツール** | `ops-automation.sql-backend.json`（DB 項目 `not_applicable`） | 該当なし（クライアント互換バージョン管理のみ） | ローカルモック・合成 fixture | クラッシュ/例外レポート + 構造化クライアントイベント | 秘密情報混入防止 + 依存脆弱性スキャン + 配布署名保護 | ビルド検証 + プレビュー/テスト配布 + スモーク確認 |

---

## 5. 全プロジェクト横展開ロードマップ（成熟度モデル・優先順）

各プロジェクトは一括移行せず、次の 4 段階で最小垂直スライスを積み上げます。

| レベル | 到達状態 | 主な反映物 | 目安工数 |
| --- | --- | --- | --- |
| **L0: ハーネス導入** | 共通開発ルール・最小品質ゲート・判断AI PR レビュー稼働 | `baynex-harness init`（`.baynex/harness/`, `AGENTS.md`, `decisions-pr-review.yml`, `.review-lint.json`） | 小 |
| **L1: 運用契約＋安全ゲート** | スタック宣言・PR 時破壊的 DDL / 危険ルール検知・構造化ログ契約適用 | `baynex-harness ops-init --stack <stack>`、`.baynex/ops-automation.json`、PR `ops-check --base`、ランブック配置 | 小〜中 |
| **L2: 自動シード＋監視・アラート** | ワンコマンド冪等シード、構造化 JSON ログ出力、エラー集約・外形監視・401/403 検知・コスト監視稼働 | 冪等シードコマンド、構造化ロガー統合、ヘルスチェック workflow、Slack アラート・コスト閾値設定 | 中 |
| **L3: 完全閉ループ運用** | プレビュー＋合成 E2E＋段階デプロイ＋SHA readback＋自動ロールバック＋障害→回帰テスト自動化 | リリース検証ゲート、自動ロールバック手順実証、障害ランブックからの AI 一次調査自動化 | 中〜大 |

### 横展開の優先順位と依存関係

1. **フェーズ 1（正本確立）**: 共通ハーネス正本リポジトリで設計正本・`ops-check`・テンプレート・判断AI連携・公開エクスポートを実装・検証し、正本自身へ L1/L2 を適用する。
2. **フェーズ 2（公開配布元同期）**: `export-public-kit.mjs` で秘密情報・社内固有情報ゼロを監査したうえで公開配布リポジトリへ同期し、タグを更新する。
3. **フェーズ 3（Tier 1: 本番稼働・DB/認証を持つ主力サービス）**: 変更頻度が高く障害影響が大きい Workers+D1 / Firestore / SQL 本番サービスから順に L0 → L1 → L2 を導入する。
4. **フェーズ 4（Tier 2: 開発中・プレビュー中心サービス）**: 開発中のサービスへ L0 → L1 を導入し、マイグレーションとシードの基盤を初期から標準化する。
5. **フェーズ 5（Tier 3: 補助ツール・実験・静的アプリ）**: 最小品質ゲート・秘密情報保護・依存脆弱性検査のみを軽量適用する（不要な DB/監視項目は `not_applicable` 宣言）。

---

## 6. 関連ドキュメント・スクリプト

- 5 領域の運用標準契約・ランブック: [OPERATIONS_STANDARD.md](OPERATIONS_STANDARD.md)
- クラウドコスト設計・監視標準（D1 / R2 / DO / Workers）: [CLOUD_COST_STANDARD.md](CLOUD_COST_STANDARD.md)
- 共通開発ルール正本: [COMMON_HARNESS.md](COMMON_HARNESS.md)
- 緩いコード基準: [CODE_STANDARDS_COMMON.md](CODE_STANDARDS_COMMON.md)
- 運用自動化パック CLI / チェッカー: `baynex-harness` CLI / [scripts/ops-check.mjs](scripts/ops-check.mjs) / [scripts/quality-gate.mjs](scripts/quality-gate.mjs)
- 運用テンプレート群: [templates/ops/](templates/ops/)
