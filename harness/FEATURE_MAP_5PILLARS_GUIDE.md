# Baynex Feature Map 5-Pillars Sync Guide

全プロジェクト（Flutter / Next.js / Workers / Node / Python 等）から Baynex 機能マップの 5 観点（仕様・UI・E2E 動画・9:16 大機能解説動画・テスト保証）を GitHub OIDC または Work-Exec MCP 経由で自動同期するための共通ハーネスガイドです。

## 含まれる 6 コンポーネント

| # | ファイル | 役割 |
| --- | --- | --- |
| 1 | `scripts/feature-manifest.mjs` | `.baynex/spec-manifest.json` Schema v2 の検証・初期生成 (`init`)・同期 (`sync`) |
| 2 | `scripts/report-test-results.mjs` | Flutter (`--machine`) / Vitest JSON / JUnit XML / Node TAP テスト出力の差分シャード取込 (`POST /api/ci/v1/test-assurance/ingest`) |
| 3 | `templates/ui-capture/` ＋ `scripts/baynex-ui-sync.mjs` | Flutter (`bx_ui_capture.dart`) / Playwright (`bx-ui-capture.mjs`) の 1 行ヘッドレス撮影（通常＋異常系）＋ `sha256` Preflight 差分アップロード |
| 4 | `scripts/baynex-e2e-sync.mjs` | `@@BX_E2E_START/STEP/END@@`（旧 `@@E2E_START/END@@` 互換）パーサーによる M:N 機能チャプター紐付け＆ MP4 署名アップロード |
| 5 | `scripts/baynex-explainer-sync.mjs` ＋ `workflows/feature-5pillars-sync.yml` | 大機能単位 9:16 解説動画の構造 IR 鮮度判定（`security_arch_ir_digest`）・プラガブル TTS（既定 `edge-tts` / `gemini-tts` + SHA-256 キャッシュ / `local-oss` / `silent`）・Linux レンダリング＆公開 |
| 6 | `templates/review-lint.minimal.json` | 新規ルート・画面追加時の `.baynex/spec-manifest.json` 未分類を非ブロックで提案する Decisions PR レビュー規約 |

## 最短導入レシピ

```sh
# 1. 共通ハーネス同期
node /path/to/baynex-harness.mjs sync --target /path/to/your-project

# 2. .baynex/spec-manifest.json Schema v2 の初期作成と検証
node .baynex/harness/scripts/feature-manifest.mjs init --project-id "<project-id>" --surfaces app,api
node .baynex/harness/scripts/feature-manifest.mjs validate

# 3. Feature Manifest v2 同期（GitHub Actions OIDC または Work-Exec MCP）
node .baynex/harness/scripts/feature-manifest.mjs sync --mode auto

# 4. テスト保証 差分シャード取込（例: Flutter / Vitest / JUnit / Node）
node .baynex/harness/scripts/report-test-results.mjs --input test-report.json --format auto --sync-mode delta

# 5. ヘッドレス UI 状態キャプチャの SHA-256 Preflight 同期（未変更 PNG はスキップ）
node .baynex/harness/scripts/baynex-ui-sync.mjs --dir .harness-stash/ui-captures

# 6. M:N E2E 動画チャプター解析＆アップロード
node .baynex/harness/scripts/baynex-e2e-sync.mjs upload --video ./e2e.mp4 --log ./e2e.log --transcode

# 7. 大機能 9:16 解説動画の差分計画・レンダリング・公開
node .baynex/harness/scripts/baynex-explainer-sync.mjs plan
node .baynex/harness/scripts/baynex-explainer-sync.mjs render --tts edge-tts --publish
```

## 穴を残さない（マージ前の点検と監査役）

`node scripts/feature-map-gate.mjs --base <PR の base SHA>` を必須の PR 検査に入れる。通信も AI も使わず、毎回リポジトリ全体を調べる。

- 未分類のテスト・画面・画面コード、該当ファイルのない登録、200件を超える規則
- 目的（`purpose`）が20〜240字で書かれていない機能
- 仕様（`@baynex-spec`）・Storybook・約束した状態の画面・E2E テスト・自動テストが空の機能、動くテストが1件もないテストファイル
- 「足りないものを人に依頼する」ボタンや文言、点検対象（`coverage.sourceGlobs`・`coverage.uiGlobs`）を減らす変更

`.baynex/spec-manifest.json` に画面コードの場所を登録する。

```json
"coverage": { "sourceGlobs": ["app/lib/features/**"], "uiGlobs": ["app/lib/**", "web/src/**"] }
```

動画や同期漏れのように本番でしか分からない穴は、Baynex の監査役が1時間ごとに全製品を調べ、製品と種類ごとに1件だけ起票する。直ればチケットを自動で閉じ、直っていなければ修復へ戻す。

### 目的を満たしているかの審査

各機能の `purpose` に、だれが何をでき、何を防ぐかを書く。

```json
{ "featureKey": "booking", "purpose": "生徒が空いている時間を選んで予約でき、同じ時間に二重で予約が入ることを防ぐ。" }
```

判断AIが、仕様・画面・E2E・テストの名前だけを見て、目的を満たすかを観点ごとに答える。空の観点は AI を呼ばずに不合格にする。

- PR: 必須チェック `Decisions E2E Security Trace Review` の中で、内容が変わった機能だけを審査し、目的を満たさなくなった変更を止める。比べるのは分岐した地点で、変えていない観点と、合格線の近くで揺れた答えでは止めない。
- 本番: 監査役が6時間ごとに全製品を審査し、不足を起票する。

答えは入力のハッシュごとに署名して保存するので、変わらない機能の費用は0になる。毎回、良い見本と空っぽの見本を先に審査し、1つでも間違えたらその回の判定を使わない。答えがない審査も合格にしない。

## 仕様ルールとテストの紐付け

機能ごとの「仕様ごとのテスト担保状況」は、次の3点がそろって初めて0%以外になります。テストが何件合格していても、紐付けがなければ担保とは数えません。

1. **仕様ルールを実装のそばに書く。** `scripts/extract-spec-rules.mjs` が決定的に抽出し、`feature-manifest.mjs sync --spec-index` で登録します。分類は必須で、書式の誤り・未知の機能・IDの重複があると失敗します。
   ```js
   // @baynex-spec auth-access functional auth.pairing-once: ペアリングのコードは一度しか使えない
   // @baynex-spec auth-access non_functional auth.token-expiry: トークンは10分で失効する
   ```
2. **検証しているテストの直前に、ルールのIDを書く。** テスト名が文字列リテラルのケースと `group` / `describe` に対応します。ファイルの先頭に書くと、そのファイルの全ケースが対象になります。実際に検証しているケースだけに付けてください。
   ```js
   // @baynex-rule:auth.pairing-once
   test('使用済みのコードは拒否する', () => {});
   ```
3. **CIでテストを実行して取り込む。** 再利用ワークフローに `spec-index-path`、`test-command`、`test-report-path` を渡します。依存パッケージが必要なら `setup-command`（例: `npm ci`）も渡します。

取り込み結果（合格・失敗・紐付けの件数）は、ワークフローの要約と出力に残ります。失敗があるとき、または仕様ルールがあるのに紐付けが0件のときは警告になります。`fail-on-test-failure` と `fail-on-missing-rule-links` を `true` にすると、取り込みを終えたあとで実行を失敗にします。

同期スクリプトは、既定で `kit-repository` の `kit-ref` を使います。`.baynex/harness/scripts` に置いた複製は更新されないまま古くなるため、使う場合だけ `harness-source: local` を指定します。

## 認証・安全性

- **GitHub Actions（推奨）**: `permissions: { id-token: write }` による短命 OIDC JWT をエンドポイント別 audience（`https://api.baynex.jp/ci/v1/<endpoint>`）で自動発行します。長期シークレット不要です。
- **ローカル / 補助同期**: `BAYNEX_WORK_EXEC_TOKEN` と `BAYNEX_MCP_URL` を指定すると Work-Exec MCP へ自動フォールバックします（仕様書隔離契約を維持）。
- **音声合成の切り替え**: 既定は無料の `edge-tts`。`--tts local-oss`（`BAYNEX_LOCAL_TTS_CMD`）または `--tts silent`（CIスモーク用）へ切替できます。従量課金の `gemini-tts` は Item #656 で廃止済みです。
