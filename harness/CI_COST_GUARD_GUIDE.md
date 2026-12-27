# 無駄CI防止ゲートと自動ルーティング

CI の設定を変える PR は、必須チェック `Decisions code diff review` の中で2つの検査を受ける。どちらかが違反と答えるか、答えが揃わなければマージできない。

1. **静的検査**（`packages/baynex-review-lint/lib/ci-cost-guard.mjs`）：全ワークフローの起動条件・ランナー・実行コマンドを追い、`package.json` のスクリプト、シェル、composite action、再利用ワークフローの中まで読む。
2. **判断AI**（`gemini-decision-2`、`ci-cost-review.mjs`）：変更した CI ファイルを、規則と静的検査の事実を添えて読ませる。無回答・確信度0.8未満は「合格」にしない。

判定に使うコードと方針は `main` のもので、PR は自分の判定を変えられない。

## 対象

`.github/workflows/**`、`.github/actions/**`、`scripts/ci/**`、差分選択のコード（`ci-plan`・`select-tests`・`fast-ci` など）、`package.json` のスクリプト、他社 CI の設定ファイル、`.baynex/ci-policy.json`。触っていないワークフローが間接的にフル CI になる変更（スクリプトの書き換えなど）も止める。

## 規則

| 規則 | 止めるもの | 直し方 |
| --- | --- | --- |
| `ci-full-run-per-change` | PR・マージのたびのフルテスト、全シャード、`full_sync` | 差分に関係するテストだけにし、フル CI は定期実行へ |
| `ci-paid-runner-size` | `ubicloud-standard-4` 以上、3つ以上の並列 | `ubicloud-standard-2` 1ジョブか自動ルーティング |
| `ci-github-hosted-runner` | GitHub 標準ランナー（`ubuntu-*`・`windows-*`・`macos-*`）。手動起動・再利用ワークフローの既定値・公開リポジトリも含み、例外は置けない | 定期は Mac mini、都度は自動ルーティングか `ubicloud-standard-2` |
| `ci-schedule-runner` | `schedule` のジョブが有料ランナーか自動ルーティングを使う | Mac mini のラベルを直接書く |
| `ci-full-run-frequency` | 24時間に1回を超えるフル CI | cron を1日1回に |
| `ci-full-run-runner` | 有料ランナーでのフル CI | Mac mini へ |
| `ci-unresolved-runner` | 実行先を確認できない式 | 文字列か承認済みの変数 |
| `ci-selection-escalation` | `.github/` の変更や小さな件数で全件へ昇格 | 理由を記録して定期実行へ回す |
| `ci-branch-flow` | リリースブランチを通らない検査・配布・`main` へのマージ | 下のブランチ運用に合わせる |
| `ci-policy-limits` | 方針ファイルで有料ランナーの上限を上げる、リリースブランチ運用の検査を外す、例外にできない規則を例外にする | ワークフローの方を規則に合わせる |
| `ci-unreadable-config` | 解析できない設定、他社 CI | 正しい GitHub Actions の YAML |

## 通る形

```yaml
on:
  pull_request:
    branches: [main, 'release*']
jobs:
  selected-tests:            # 都度は差分だけ
    runs-on: ${{ fromJSON(vars.CI_LIGHT_RUNNER || '["ubicloud-standard-2"]') }}
```

```yaml
on:
  schedule:
    - cron: '10 18 * * *'    # フル CI は1日1回、Mac mini だけ
jobs:
  full:
    runs-on: [self-hosted, macOS, ARM64, mac-mini-<repository>]
```

## 方針ファイル `.baynex/ci-policy.json`

- `releaseFlow`：`internal`（リリースブランチ → 配布・本番反映 → 自動で `main`）か `release-only`（本番リリース前のアプリ。`main` への配布・マージをしない）。
- `promotionWorkflows`：`main` へマージしてよい唯一のワークフロー。
- `lightRunnerVariables`：自動ルーティングの変数名。
- `exceptions`：`file`・`rule`・`reason`・`expires`（必須）。期限を過ぎると再び止まる。例外の追加も判断AIの対象で、`main` に入るまで効かない。毎回のフル CI・24時間に1回を超えるフル CI・`schedule` の有料実行は、オーナーの決定なので例外にできない。

## 手元での確認

```sh
node packages/baynex-review-lint/bin/ci-cost-guard.mjs                 # このcheckoutのCI全体
node packages/baynex-review-lint/bin/ci-cost-guard.mjs --base origin/main
node --test packages/baynex-review-lint/test/ci-cost-guard.test.mjs    # 見本（わざと無駄なCIと準拠構成）
```

見本を実際の判断AIに通すには `decisions-pr-review.yml` を `verify_layers=true` で起動する。静的検査か判断AIのどちらかが無駄CIを1件でも「準拠」とするか、準拠構成が1件でも止まれば失敗する。判断AIの保留は、本番の PR でもマージを止めるので「止めた」に数える。見本は `packages/baynex-review-lint/fixtures/ci-cost/cases.mjs` に足す。

## 自動ルーティング

`harness/scripts/ci-runner-router.mjs` を Mac mini の LaunchAgent から1分ごとに起動する。依存パッケージはない。

```sh
node harness/scripts/ci-runner-router.mjs probe --ssd <dir>                      # 測るだけ
node harness/scripts/ci-runner-router.mjs tick --config <config.json> --state <dir> # 測って変数を更新
node harness/scripts/ci-runner-router.mjs status --state <dir>
```

```json
{ "version": 1, "ssdPath": "/path/to/external-ssd/ci",
  "repositories": [{ "repository": "owner/app", "runnerLabels": ["self-hosted", "macOS", "ARM64", "mac-mini-app"] }] }
```

| 測るもの | 余裕ありの条件 |
| --- | --- |
| CPU 使用率 / 1コアあたりの負荷 | 70%以下 / 0.9以下 |
| 空きメモリ / スワップ | 25%以上 / 4GB以下 |
| 外付け SSD の書き込み応答（4KB＋fsync の中央値） | 40ミリ秒以下 |
| 端末全体で実行中の CI ジョブ | 3件以下 |
| そのリポジトリの空きランナー | 1台以上 |

- 1つでも外れるか測れなければ、その回で変数 `CI_LIGHT_RUNNER` を消して Ubicloud へ戻す。Mac mini に戻すのは3回続けて条件を満たしたとき。
- 秘密値を使うジョブは別のランナーへ分ける。設定の項目に `"variable": "CI_TRUSTED_RUNNER"` と専用ラベルを書き、`lightRunnerVariables` にも同じ名前を加える。PR のコードを動かすランナーとは混ぜない。
- 割り当て済みのジョブは動かさない。Mac mini の電源が落ちた場合だけは変数が残るため、`gh variable delete CI_LIGHT_RUNNER -R <owner/repo>` で戻す。
- `schedule` のジョブは対象外で、混雑中も有料へ逃がさず Mac mini の順番を待つ。

## 「判断できない」の扱い

判断AIが答えを決められなかった質問は、合格にせず止める。例外は、変更前後で動くジョブ・ランナー・コマンドが同じワークフローだけ（コメントや成果物の保存だけを変えた場合）。その質問は参考情報（`advisory`）として残し、止めない。「違反」の判定、回答そのものがない場合、新しいワークフロー、呼び出すスクリプトが変わった場合は、これまでどおり止める。
