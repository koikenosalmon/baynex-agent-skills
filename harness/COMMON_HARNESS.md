# Common Agent Harness（全プロジェクト共通ルール正本）

この文書は複数プロジェクトで共通利用する AI エージェントハーネスの正本です。各リポジトリ固有の情報（`projectId` / `documentId` / 固有制約 / 言語別テスト・配備手順）はリポジトリルートの `AGENTS.md`（管理ブロック外）に薄く保ち、共通原則・プレイブック・品質方針はこの文書と `skills/baynex-dev/` からインポートして最新同期します。

**基本スタンス（進捗優先・判断AIフィードバック駆動）**: ビルド/構文破壊・NUL バイト・秘密情報漏洩・本番保護・基本契約（認可・管理資料の MCP 専用境界）だけは厳守する。それ以外の細かな設計・行数・命名・抽象化・予防的リファクタで手を止めず、まず動く最小変更を前に進め、品質・設計面の改善は判断AI（Decisions API / `review-lint`）の指摘を受けて直す。

## 1. タスク別エントリーポイント（必要なものだけ読む）

| 作業種別 | 先に読む場所 |
| --- | --- |
| コード調査・バグ修正・機能実装・リファクタ・波及確認・UI/UX セルフレビュー・PR/反映 | [skills/baynex-dev/SKILL.md](skills/baynex-dev/SKILL.md) |
| デザインモックアップ・実画面提示前の判断AIデザインレビュー（MCP / CLI・CI 不要） | [DESIGN_REVIEW_MCP.md](DESIGN_REVIEW_MCP.md) / [skills/baynex-dev/playbooks/ui-self-review.md](skills/baynex-dev/playbooks/ui-self-review.md) |
| Decisions PR 差分レビュー・BX-182 自動起動・E2E セキュリティ通過関数束の導入・運用 | [DECISIONS_PR_REVIEW_GUIDE.md](DECISIONS_PR_REVIEW_GUIDE.md) |
| 共通の緩いコード基準・検証方針 | [CODE_STANDARDS_COMMON.md](CODE_STANDARDS_COMMON.md) |
| 開発・運用自動化の全体青写真と 5 領域標準契約（Migrate/Seed/Observe/Secure/Release） | [OPS_AUTOMATION_BLUEPRINT.md](OPS_AUTOMATION_BLUEPRINT.md) / [OPERATIONS_STANDARD.md](OPERATIONS_STANDARD.md) |
| クラウドコスト設計・レビュー・定期監視標準（D1/R2/DO/Workers） | [CLOUD_COST_STANDARD.md](CLOUD_COST_STANDARD.md) |
| 画面の追加・変更（触れる Storybook の作成・動作確認が必須。CI が未登録・白画面・操作不能を止める） | [STORYBOOK_GATE_GUIDE.md](STORYBOOK_GATE_GUIDE.md) |
| 高速ミューテーションテスト導入・AI 改善ループ（`@mizchi/mutator` + Vitest 5） | [MUTATION_TESTING_GUIDE.md](MUTATION_TESTING_GUIDE.md) / [skills/baynex-dev/playbooks/mutation-test-loop.md](skills/baynex-dev/playbooks/mutation-test-loop.md) |
| プロジェクト固有 ID・制約・ビルド/テスト/配備手順 | リポジトリルートの `AGENTS.md`（管理ブロック外） |

## 2. ステアリング原則（pstack 適応・詳細: [principles.md](skills/baynex-dev/references/principles.md)）

人間が原則名で指示したら対応する判断へ切り替える。適用した原則は最終報告で変えた選択と対にして示す。

- **Subtract Before You Add**: 足す前に不要コード・重複ルール・形骸化手順を削る。
- **Foundational Thinking / Model the Domain**: ロジック前にデータ構造と状態モデルを決め、散らばる分岐を構造に落とす。
- **Boundary Discipline**: 検証と失敗処理はシステム境界で fail-closed に行い、内部は純粋関数に保つ。
- **Fix Root Causes**: 対症療法ではなく、再現と追跡で最初の原因を直す。
- **Prove It Works**: 自己申告やビルド通過ではなく実動作・実出力で証明し、`実測` / `推論` / `未実行` を区別する。
- **Test Behavior, Not Implementation**: 内部実装ではなく利用者・契約から見える振る舞いをテストする。
- **Sequence Verifiable Units**: 検証可能な最小垂直スライスで積む。
- **Guard the Context Window**: 常時読込を薄く保ち、長大なビルド/テスト/監査/E2E 出力は `.baynex/harness/scripts/stash-run.mjs` で `.harness-stash/` へ自動退避して要点プレビュー＋退避パスのみ参照する。大量探索や独立並列作業だけサブエージェントへ分離する。
- **Never Block on the Human**: 可逆作業は止まらず進め、不可逆操作（本番削除・強制 push・未合意の外部送信・承認）だけ確認する。
- **Encode Lessons in Structure**: 同じ注意を繰り返さず、最小ハード境界は機械強制、設計品質は判断AIへ委ねる。

## 3. ルールと強制手段の対応表

| ルール | 強制手段（機械検証 / 構造） |
| --- | --- |
| 構文破壊（JS/MJS/CJS）・NUL バイト・秘密情報漏洩・鍵ファイル誤コミット | `.baynex/harness/scripts/quality-gate.mjs`（CI / 任意 pre-commit hook） |
| 長大コマンド出力のコンテキスト分離（Progressive Disclosure）と KPI/TTL 管理 | `.baynex/harness/scripts/stash-run.mjs`（4KB/60 行超を `.harness-stash/` へ退避・`--stats` / `--prune`） |
| 無注釈の破壊的 DDL（DROP/TRUNCATE/RENAME/無条件 DELETE）・全開放 Firestore Rules・運用マニフェスト構文 | `.baynex/harness/scripts/ops-check.mjs`（`quality-gate` / `baynex-harness check` 統合） |
| ハーネス整合・リンク切れ・同期鮮度 | `baynex-harness check` |
| 設計・責務分割・行数・命名・エラー処理・運用安全性・クラウドコスト設計（D1/R2/DO/Workers）・UI/UX 品質観点 | 判断AI（Decisions API PR 差分レビュー / `review-lint`）と、オーナー提示前の判断AIデザインレビュー（`review_design` MCP / `.baynex/harness/scripts/design-review.mjs`・[ui-self-review.md](skills/baynex-dev/playbooks/ui-self-review.md)）の指摘で修正 |
| 管理資料（仕様・UI 定義・カタログ・テスト定義）の書込境界 | 認可済み Baynex MCP writer のみ（利用プロジェクトの `AGENTS.md` 設定に従う） |
| 仕様・UI の方向性合意、可逆/不可逆の判断 | 人間レビュー + プレイブック判断（機械強制不可） |

## 4. 必須ハード境界（全プロジェクト共通）

1. **秘密情報・資格情報の保護**: API キー・トークン・秘密鍵・`.env`（サンプル除く）・生認証ログをリポジトリやログへ保存・出力しない。
2. **本番保護と不可逆操作の分離**: 本番データ削除、共有ブランチへの force push、未合意の外部送信、人の承認代行を行わない。デプロイや DB マイグレーションは各プロジェクトの正規手順に従う。
3. **管理資料の MCP 専用境界（Baynex 連携プロジェクト）**: 仕様書・DB/API カタログ・保証/テストカタログ・HTML UI 定義・ワイヤーフレームの AI 書込は認可済み Baynex MCP writer のみで行い、ブラウザ・REST・直接 DB・ローカルファイルで代用しない。1 監査元=1 書込、失敗時ゼロ書込、更新後は正規 MCP readback を必須とする。
4. **最小検証の誠実な報告**: 変更範囲の focused test と最小品質ゲート（`quality-gate`）を実測し、未実行の検査を合格扱いしない。
5. **デザイン提示前の判断AIレビュー必須**: PR 前・モックアップ提案・画面スクショ共有を含め、デザイン案や画面をオーナーへ提示する前は必ず判断AIデザインレビュー（MCP `review_design` または `node .baynex/harness/scripts/design-review.mjs`）を実行し、`blockingIssues` と強い AI感を解消して合格（`readyForOwner: true`）してから提示する（好みの差の `nonBlockingSuggestions` は任意対応）。今のアプリの画面（`--role reference`）と依頼の原文（`--request-text`）を必ず付ける。
6. **UI 変更の完了報告は動作確認動画つき**: 完成した画面の操作を `node .baynex/harness/scripts/demo-video.mjs share` で録画・添付してから完了を報告する。Baynex サーバーが PR の変更ファイルを見て、動画のない UI 変更の完了報告を `demo_video_required` で止める。画面の変更がない作業は対象外で、判定できない場合だけ `demo-video.mjs report` で `changedFiles` か `demoVideoExemption` を付けて理由を示す。
