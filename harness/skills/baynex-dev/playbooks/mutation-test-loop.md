# Playbook: Mutation Test Loop（高速ミューテーションテスト改善ループ）

`@mizchi/mutator`（Node.js 24+ / Vitest 5）を使い、変更差分のテスト品質を「行カバレッジ」ではなく「ミュータントを殺せるアサーション力」で測り改善するプレイブック。PR の必須ブロッカーにはせず、AI 実装ワーカーのローカル改善ループとリファクタリング・コアロジック品質補強に使う。

## 適用対象

- 外部 I/O が少なくビジネス価値・バグ影響が高い純粋コアロジック（状態遷移、認可・境界判定、品質ゲート、ポリシー評価、集計・計算）を変更・リファクタリングしたとき
- テスト不足（境界値漏れ・アサーション不足）やデッドコード候補を実測で洗い出したいとき
- 非対象: E2E、外部 API 結合層、UI レイアウト、純粋ロジック以外の変更（スキップ可）

## 0. 前提確認

```sh
node .baynex/harness/scripts/mutation-loop.mjs doctor
```

- Node.js 24+ と Vitest 5（および `@mizchi/mutator`）が必要。リポジトリ本体が Node 22 の場合は `tools/mutator/` へ隔離し、`mutation-loop.mjs` の自動検出（`BAYNEX_MUTATOR_NODE` / `mise` / Homebrew）経由で実行する。
- `.mutator/` が `.gitignore` に含まれていることを確認する（キャッシュ・レポート・作業台帳の格納先）。
- `mutator.accepted.json`（ルート配置）はコミット対象。

## 1. 差分ギャップの抽出（`--since <base> --reporter agent`）

```sh
mkdir -p .mutator
node .baynex/harness/scripts/mutation-loop.mjs agent origin/main > .mutator/agent.json
```

- 進捗ログは `stderr`、機械可読 JSON は `stdout` に出力される。`score` は `0.0`〜`1.0` の比率。
- 全件ベースラインを測りたいときは `--since` を外し `node .baynex/harness/scripts/mutation-loop.mjs --reporter agent > .mutator/agent.json` を実行する。
- まず `warnings` を確認する：
  - `uncollectedTest`: 変更テストがランナー設定に拾われていない。先に `vitest.config.mutation.ts` 等を直す。
  - `skippedTest`: `skip` / `todo` のテストがある。理由を確認して有効化または報告する。
  - `childProcessTest`: 子プロセス経由のテストはインメモリ変異を観測できない。可能ならインプロセステストを追加する。
- 終了コード `4` はミュータント適用前のベースラインテスト失敗。先に既存テストを直す。終了コード `2` は品質ゲート未達だが JSON は完結しているため続行する。
- 不要コード候補を俯瞰する場合は `--reporter simplify` も併用する。
- 複数ギャップを扱う場合は `.mutator/ledger.md` に 1 行 1 ギャップの作業台帳を作り、各行の `verdict` を `killed` / `accepted` / `suspected bug` / `could not kill` / `not testable` のいずれかで更新する。

## 2. ギャップ分類とテスト補強（`Test Behavior, Not Implementation`）

`scope.id`（関数単位）でまとめ、`coveredBy` のテストファイルを読んで既存スタイルに合わせて追加・補強する。

| `gap` | 原因 | 対処 |
| --- | --- | --- |
| `notReached` | どのテストもその経路を通っていない | 分岐・早期リターン・フォールバックへ到達するテストケースを追加する。到達不能なデッドコードなら削除を検討する |
| `notInfected` | 経路は通るが、元の式と変異後の式で値が変わる入力がない | 境界値そのもの（例: `>=` → `>` なら等号成立値）や両者を分離する入力を追加する |
| `notDetected` | 値は変わったがアサーションが検知していない | 戻り値・例外・状態変化を観測するアサーションを厳密化する（`toBeTruthy` → `toBe`、部分一致 → `toEqual` 等） |

テスト作成の非妥協ルール：

- **呼び出し側から観測できる振る舞いだけを検証する**: 内部実装・プライベート状態・内部呼び出し順を固定しない。
- **テスト名はミュータント名ではなく振る舞いを説明する**。
- **テスト対象コード自身で期待値を計算しない**: `expect(f(x)).toBe(f(x))` のような自己参照を禁止し、仕様・手計算・独立検証から期待値を導く。
- **ミュータントを殺すためだけにプロダクションコードを書き換えない**: 本物のバグや到達不能デッドコードを見つけた場合のみ根拠を示して修正する。
- **テスト対象コードの戻り値を使って削除・終了処理を行わない**: 変異時に意図しないファイルやプロセスを破壊し得るため、テスト側で生成したリソースのみ操作する。

## 3. 高速再検証（`--only <key>`）

```sh
node .baynex/harness/scripts/mutation-loop.mjs --only <key1> --only <key2> --reporter agent
```

- `--only` は対象ミュータントだけを再実行し、残りは `.mutator/` キャッシュを再利用するため数秒で完了する。
- `gaps` から消え `counts.killed` へ移れば解決。`unknownKey` 警告が出た場合はコード変更でキーが変わっているため手順 1 を再実行する。
- 同一ミュータントで 2 回再検証しても殺せない場合は、無理に実装結合テストを書かず `could not kill` として台帳へ記録し次へ進む。

## 4. 真の等価ミュータントの受入（`mutator accept`）

どの入力でも外部挙動が変わらない等価ミュータント（常に非 null な値への `?.`、後続が順序を見ない `.sort()`、呼び出し側で既に保証済みの防御分岐など）は、実装詳細テストで無理に殺さず理由付きで記録する。

```sh
node .baynex/harness/scripts/mutation-loop.mjs accept <key> --reason "equivalent: <外部から観測不能な具体的理由>"
```

- ルートの `mutator.accepted.json` へ追記されるため、コードと一緒にコミット・レビューする。
- 後続実行で `acceptance.killed`（今はテストで殺せる）や `acceptance.stale`（対象消滅）が出たエントリは削除する。
- 等価か判断できない場合は無理に `accept` せず、報告へ残す。

## 5. 最終照合と完了報告

1. すべてのテスト編集が終わったら手順 1（`--since origin/main --reporter agent`）を再実行し、台帳と最新結果を照合する。
2. 作業用メモ `.mutator/ledger.md` のみを削除する（`.mutator/` のキャッシュは残してよい）。
3. 報告に以下を実測値で明記する：
   - 実行モード（全件 / `--since`）、所要時間、改善前後のスコアと内訳（Killed / Survived / Timeout / CompileError / Ignored）
   - 追加・補強したテストと検出したテスト不足／デッドコードの具体例
   - `mutator.accepted.json` に記録した等価ミュータントと理由（あれば）
   - 残件（`suspected bug` / `could not kill` / `not testable` があれば）
