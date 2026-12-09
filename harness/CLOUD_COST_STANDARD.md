# Cloud Cost Design & Monitoring Standard（全プロジェクト共通・クラウドコスト設計・監視標準）

Cloudflare（D1 / R2 / Durable Objects / Workers）を中心に、クラウド従量課金の事故を未然に防ぎつつ、定期監視から継続的に最適化提案を回すための全プロジェクト共通ナレッジです。
共通開発ルールは [COMMON_HARNESS.md](COMMON_HARNESS.md)、運用 5 領域の標準契約は [OPERATIONS_STANDARD.md](OPERATIONS_STANDARD.md) を参照してください。

**品質ゲートとの役割分担（「止めすぎない」原則）**:
- コスト設計ルールは **Layer 1（CI ハード失敗）には入れず**、開発速度を止めません。
- **Layer 2（判断 AI PR 差分レビュー `.review-lint.json` の `conventions`）** と **非破壊の定期コスト監査（警告・最適化提案ベース）** で継続的に改善します。

---

## 1. Cloudflare D1（SQLite）設計・レビュー原則

Cloudflare Workers Paid Plan の D1 無料枠（アカウント合算）は **月 250 億行読取（$0.001 / 100 万行）・月 5,000 万行書込（$1.00 / 100 万行）・ストレージ 5 GB（$0.75 / GB-月、単一 DB 上限 10 GB）** です。実運用では書込より **高頻度クエリのフルスキャンによる `rowsRead` 爆発** が最も危険です。

1. **リクエスト毎の無条件バッチ・履歴走査を禁止する**
   - 読み取り API・ヘルスチェック・認証済み読み取り MCP 呼び出しなどのたびにバックグラウンド再集計・修復ジョブ（例: 未処理ジョブの掃き出しや履歴カーソル走査）を無条件起動しない。
   - **原則**: 実際に状態を変更した書き込みリクエスト時のみ起動する（リクエスト単位の捕捉フラグ等で判定）か、定期 Cron に集約する。
   - 対象が 0 件のときは `UPDATE` / `INSERT` バッチ自体をスキップする（空配列 `json_each('[]')` を `WHERE EXISTS(...)` に渡すと SQLite がテーブル全件スキャンを行うことがある）。
2. **インデックス設計と `EXPLAIN QUERY PLAN` での `SCAN` 排除**
   - 外部キー・系譜リンク（`predecessor_id`, `parent_id`）・状態絞り込み・相関 `NOT EXISTS` / `EXISTS`・`UPDATE ... WHERE` の絞り込み列には、適切な **複合インデックスまたは部分インデックス（`WHERE ...` 付き）** を設ける。
   - 特に相関 `NOT EXISTS` で索引が欠けると、テーブル行数 N に対して **O(N²) のネストループ走査** となり、数千行でも 1 クエリあたり数百万行読取へ爆発する。
   - `UPDATE` 対象を JSON 配列で渡す場合は、`WHERE EXISTS (SELECT 1 FROM json_each(?) ...)` だけでなく `WHERE pk IN (SELECT json_extract(value, '$.id') FROM json_each(?))` を併用し、`EXPLAIN QUERY PLAN` で `SEARCH ... USING INDEX` を確認する。
3. **`sqlite_master`（`tableExists` 等）の反復フルスキャンを避ける**
   - `sqlite_master` には二次索引がなく、テーブル・インデックス・トリガー合計が数百〜千件規模になると `SELECT 1 FROM sqlite_master WHERE type='table' AND name=?` の 1 回ごとに全スキーマ行（約 1,000 行超）をスキャンする。
   - ポーリングやループ内で `tableExists` を呼ばない（ループ外へ括り出す）。
   - マイグレーションで本番導入が確定済みのテーブルに対する存在チェックは段階的に撤去する。やむを得ず残す場合は DB インスタンス単位で `true` 結果をキャッシュする（なお、サーバーレス環境によってはリクエスト毎に DB ラッパーオブジェクトが再生成され得るため、高頻度パスでは存在チェック自体を持たない設計を優先する）。
4. **Cron の無限更新ループ・無変化書込を止める**
   - 5 分 Cron 等で「毎回失敗する恒久エラー行（例: 外部紐付け待ち・旧バージョン失効）」を無期限に再取得・`updated_at` 更新しない。終端状態・明示的再投入条件・指数バックオフ（`next_retry_at`）を設け、未処理キューの飢餓も防ぐ。
   - カタログや定義の差分監視は、上位ハッシュ／ダイジェスト（例: `catalog_sha256`）が前回チェック時と一致している場合に即スキップし、変更なし時の `last_checked_at` 更新を行わない。
   - 低緊急のバックグラウンド学習・棚卸しスキャンは 5 分毎ではなく毎時／日次＋変更検知スキップとする。
5. **単一 DB 容量と履歴テーブル保持ポリシー**
   - アカウント合計 5 GB（無料枠）・単一 DB 10 GB（ハード上限）に対し、70% 到達前に肥大テーブル（履歴・検索インデックス・イベントログ等）の保持期間・パージ方針を点検する。

---

## 2. Cloudflare R2 設計・レビュー原則

Cloudflare R2 の無料枠（アカウント合算）は **ストレージ 10 GB/月・Class A（Put/List 等）100 万回/月・Class B（Get/Head 等）1,000 万回/月・Egress 無料** です。

1. **不変ハッシュ（SHA-256 等）オブジェクトはキャッシュして Class B を削減する**
   - コンテンツアドレス（SHA-256 キー等）の不変 JSON・アセットをリクエスト毎に `bucket.get()` で取り直すと、容易に数百万回/週の Class B 操作と帯域負荷が発生する。
   - 同一ハッシュの中身は不変かつダイジェスト検証で整合性を保証できるため、Worker Isolate 内 LRU キャッシュ・Cache API・CDN (`Cache-Control: immutable`) のいずれかでキャッシュし、品質を落とさず Class B 操作を削減する。
2. **ログ・テスト動画・一時成果物バケットに Object Lifecycle Rules を設定する**
   - 実行ログ・Context Pack・E2E 動画・一時アップロード等のバケットには、作成時から **自動期限削除ルール（例: 30〜90 日）** と未完了マルチパート中断ルール（7 日）を設定し、10 GB 無料枠超過と無制限肥大を防ぐ。
   - 正本スナップショット・監査証拠など削除不可のデータは、一時成果物バケットまたはプレフィックスを分離してライフサイクルを安全に適用できるようにする。
3. **Infrequent Access (IA) ストレージクラスの誤用防止**
   - IA はストレージ単価が Standard（$0.015/GB-月）より 33% 安い（$0.010/GB-月）一方、**データ取得費（$0.01/GB）と 30 日最低課金** が発生する。
   - **高読取バケット（仕様書チャンク・頻繁に参照されるアセット・直近ログ）へ IA を適用すると取得費で大幅な赤字（逆効果）になる**。IA は 30 日超の低頻度アーカイブ（月数回しか読まれないバックアップ・過去証拠等）に限定し、まず不要データの自動削除（10 GB 無料枠収容）を優先する。

---

## 3. Durable Objects / Workers 設計・レビュー原則

Workers Paid Plan の無料枠（アカウント合算）は **Durable Objects: 100 万 req/月・40 万 GB-s/月**、**Workers: 1,000 万 req/月・3,000 万 CPU ms/月** です。

1. **Durable Objects の滞在時間（GB-s）最適化**
   - WebSocket 接続維持は **WebSocket Hibernation API** を活用し、アイドル時の課金（GB-s）を発生させない。
   - DO Duration の実課金集計・超過判定には Cloudflare の実課金基準である **`durableObjectsPeriodicGroups.activeTime`** を使用する（`durableObjectsInvocationsAdaptiveGroups.wallTime` は WebSocket Hibernation の待機時間を含むため過大計上になる。`wallTime` は参考値として併記する）。
   - 不要な高頻度 `alarm()` ポーリングや、1 リクエスト内で長時間外部 API を待ち続ける設計を避け、状態遷移イベント駆動へ寄せる。
2. **Workers CPU 時間とポーリング頻度の適正化**
   - ホスト／エージェントからのポーリングは適正間隔・バックオフを設け、1 回の応答で巨大 JSON の再シリアライズや不要な全件クエリを繰り返さない。
3. **Workers Observability / ログボリューム課金（2026-12-01 発効）のサンプリング防衛**
   - 2026-12-01 より Cloudflare Workers Observability / Logs はボリューム課金（Paid Plan **50 GB/月込み・超過 $0.25/GB**）が適用される。`observability.enabled: true` のまま `head_sampling_rate` を未指定にすると **デフォルト `1.0`（全リクエスト 100% 保存）** となり、高トラフィックや Cron/ポーリング集中時に無料枠 50 GB/月を容易に超過する。
   - **標準サンプリング設定**:
     - 通常リクエストログは **`head_sampling_rate: 0.1`（10% 目安、高トラフィック Worker は `0.01`〜`0.05`）** および **`redact_query_string: true`** を基本とする。
     - ログ保存（`logs.persist: true`）を有効にする全 Worker は、`wrangler.toml` または `wrangler.*` の `observability` ブロックに明示的な `head_sampling_rate`（または `logs.head_sampling_rate`）を設定する。
     - **異常系・エラーの可視性確保**: 通常ログのサンプリング率を下げても、**Workers Issues（リアルタイム例外検知）**・構造化エラー集約（5xx / 未処理例外 / 認証異常スパイク）・Custom Alerts によって異常系を捕捉し、平常時ログの全量保存に依存しない設計にする。
   - **例外許容と機械検知（止めすぎない運用）**:
     - `ops-check.mjs` は `observability.enabled: true` かつ `head_sampling_rate` 未指定または `>= 1.0` を **非ブロック警告（`worker_observability_full_sampling`）** として検出する。
     - 一時的な障害調査や極低トラフィックの監査専用 Worker で意図的に全量保存（`1.0`）する場合は、設定ファイル内のコメントに `ops-check:allow-full-sampling reason=<理由>` を明記するか、コメント不可の JSON では `.baynex/ops-automation.json` の `observability.allowFullSampling` に `{ "file": "...", "reason": "..." }` を宣言して許容する（調査終了後は `0.1` 等の標準値へ戻す）。

---

## 4. 判断 AI（Decisions PR レビュー）のコスト観点チェックリスト

PR 差分レビューでは、以下の「観測可能なコスト欠陥」を指摘対象とします（抽象的な最適化要求はしない）：
- 読み取り API・高頻度ハンドラ内で、変更有無を問わず全件走査やバックグラウンド一括処理を起動していないか。
- 新規 SQL・マイグレーションに、インデックスのない列での相関サブクエリ（`NOT EXISTS`）・全件 `UPDATE`・`sqlite_master` ループ走査が紛れていないか。
- Cron タスクが恒久失敗行や未変更データを毎ティック `UPDATE` し続ける構造になっていないか。
- R2 の不変オブジェクトをキャッシュなしで高頻度 `GetObject` していないか、新規一時成果物バケット／プレフィックスに保持期限の方針があるか。
- 高読取バケットへ R2 Infrequent Access (IA) を誤設定していないか。
- Workers 設定（`wrangler.toml` / `wrangler.*`）で `observability.enabled: true` にしたまま `head_sampling_rate` 未指定（デフォルト `1.0`）または `1.0` 放置になっていないか（正当理由なしの全量保存は `0.1` 以下を推奨、`redact_query_string: true` も併せて確認）。

---

## 5. 定期コスト監視・最適化提案の標準運用

全プロジェクト横断で定期監視（日次または週次）を回し、次の閾値で最適化提案を起票・通知します。

| 監視項目 | 警告（提案）閾値 | 超過（要対応）閾値 | 典型的な打ち手 |
| --- | --- | --- | --- |
| 各サービスの月間無料枠消化率（実測 30 日または 7 日ペースの月換算） | **70% 以上** | **100% 以上**（実超過課金発生） | 上位クエリ・上位バケットの特定と根本修正 |
| 単一 D1 DB 容量 | **3.5 GB 以上**（無料枠 5 GB の 70%） | **5.0 GB 以上**（超過課金・10 GB 上限接近） | 履歴テーブルのパージ・R2 退避・保持ポリシー見直し |
| 日次スパイク（直近 24h vs 直近 7d 日平均） | **1.5 倍以上**（かつ有意な利用量） | **2.5 倍以上** | 直近デプロイ・Cron・外部クライアント増加の切り分け |
| R2 ライフサイクル未設定バケット | **0.5 GB 以上**で削除ルールなし | **2.0 GB 以上**で削除ルールなし | 一時成果物・ログ・過去動画への Lifecycle 削除ルール追加 |
| R2 高頻度 `GetObject` バケット | **7 日間 10 万回以上** | **月間換算 1,000 万回接近/超過** | 不変ハッシュキャッシュ導入（IA 誤用を禁止） |
| Workers Observability ログ容量・サンプリング | **35 GB/月以上**（50 GB 無料枠の 70%）または **`head_sampling_rate: 1.0` 放置** | **50 GB/月超過**（超過 $0.25/GB） | 通常ログ `head_sampling_rate: 0.1` 以下へ調整し、異常系は Workers Issues / Custom Alerts で捕捉 |

> **グロス推計と実請求の区別**: ダッシュボード等で無料枠未控除の「従量推計」を表示する場合も、監視レポートでは必ず **アカウント全体の無料枠控除後の実超過課金見込み** を併記し、「本当に課金が出ている項目」と「無料枠内で 0 円の項目」を混同しないようにする。
>
> **エージェント実行時の出力分離（Progressive Disclosure）**: 監査スクリプト（Markdown/JSON とも十数〜数十 KB に達しうる）を AI エージェントから実行する場合は `--stash` または `.baynex/harness/scripts/stash-run.mjs` 経由で `.harness-stash/` へ退避し、要点プレビューと必要箇所の `jq` / `grep` のみ参照する。
