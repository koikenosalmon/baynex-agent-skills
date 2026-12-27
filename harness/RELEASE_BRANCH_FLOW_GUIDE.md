# リリースブランチ運用

`main` には本番反映済みのコードだけを置く。開発は `release<version>`（例 `release1.0.0`）へ集める。

```
開発PR → release1.0.0 へマージ → 配布・本番反映（Baynex に 1.0.0 として記録）→ 必須チェック → 自動で main へマージ
```

- **社内アプリ**（`releaseFlow: internal`）：上の流れをすべて自動で行う。
- **オーナーが手動で反映するアプリ**（`releaseFlow: release-only`）：リリースブランチから配布するところまでを自動で行う。`main` へのマージは、Baynex のモバイルアプリでオーナーが行う操作だけ。

ブランチ名は `release` の直後に2〜4個の数字を点でつなぐ（`release1.0`、`release1.0.0`）。`release/1.0.0` や接尾辞つきは対象外。

## 手動で `main` へ反映するアプリ

対象のプロダクトは Baynex の `src/main-merge-policy.js` にコードで固定する。設定・MCP・自動化では外せない。

オーナーは iPhone・Android 版の「アプリ」→「本番へ反映」でリリースを選び、確認してマージする。画面に出したコミットだけを、Baynex の GitHub App がマージする。

| 入口 | 扱い |
| --- | --- |
| iOS・Android 版へログインしたオーナーの操作 | 実行できる |
| Web・Mac版・MCP・Slack・承認ルール・AIワーカー | サーバーが `baynex_mobile_required` で拒否する |
| GitHub 上のマージ・auto-merge・直接 push・Actions | `main` のルールセットが拒否する（迂回できるのは Baynex の GitHub App だけ） |
| `release-promotion.yml` | `releaseFlow` が `release-only` のとき起動しても何もマージしない |

リリースブランチがその後更新された、CI が失敗または実行中、オーナー権限を失った、のどれかなら、GitHub へ書き込む前に止まる。

## 使い方

```sh
git fetch origin && git push origin origin/main:refs/heads/release1.0.0   # 版の始まりに1回だけ
gh pr create --base release1.0.0
```

マージの後は待つだけでよい。`main` への反映は `release-promotion.yml` が行う。

## 守られること

| 段階 | 検査 |
| --- | --- |
| リリースブランチへのマージ | `main` と同じ必須チェックとブランチ保護 |
| 本番反映の開始 | 最新の `main` をすべて含む。`main` より先の全コミットが、必須チェックに通ったPRのマージである。どちらかが欠ければ認証情報を読む前に止める |
| `main` へのマージ | 本番反映が成功したコミットそのもの。必須チェックがすべて成功。マージコミットで取り込む |
| `main` マージ後 | 本番と同じ内容なので、もう一度は配備しない。同じリリースブランチへ次の変更を続けて入れてよい |

判断AIのレビューは、リリースブランチへのマージ時に全変更が合格していれば `main` への昇格PRへ引き継ぐ。証拠が1件でも欠ければ、昇格PRを通常どおり審査する。

## 止まったとき

| 表示 | 対応 |
| --- | --- |
| `release_behind_main` | `main` をリリースブランチへ取り込むPRを作り、マージコミットで取り込む（`gh pr merge --merge`。squash では遅れが残る） |
| `release_contains_unreviewed_commits` | 直接 push されたコミットを取り除き、PR で入れ直す |
| `release_delivery_failed` | 失敗した配布を直して再実行する。成功すると昇格も自動で動く |
| `promotion_pull_request_missing` | 上の `gh pr create` で昇格PRを作り、止まった `Release Promotion` の実行を再実行する |
| `promotion_checks_failed` | 昇格PRの失敗したチェックを直す修正をリリースブランチへ入れる |
| `promotion_checks_timeout` | チェックの完了後、`release-promotion.yml` を手動で起動する（`branch` にリリースブランチ） |

## `main` への直接マージを止める

`.baynex/ci-policy.json` の `releaseBranchRequiredFrom` に日時を入れると、その時刻から `main` を対象にした通常のPRは必須チェックで止まる。`null` の間は移行期間で、`main` へのマージも従来どおり本番反映する。対象にされたPRは base を変更すれば同じコミットのまま審査される。

## 他のリポジトリで使う

配布ワークフローを `push: branches: ['release*']` で起動し、`harness/templates/caller-release-promotion.yml` を `.github/workflows/release-promotion.yml` へ置く。`deploy-workflows` に配布・本番反映のファイル名、`required-checks` に必須チェック名を書く。

そのコミットの配布がすべて成功するまで待ち、`main` より先の全コミットが `required-checks` すべてに通ったPRのマージであることを確かめてから、配布したコミットを `main` へマージする。1件でも欠ければ止まる。

`main` に必須チェックがあるリポジトリは、昇格PRを通してだけマージする。Actions の `GITHUB_TOKEN` で作ったPRではチェックが始まらないので、昇格PRは開発者が作る。リリースブランチへ最初のPRを入れた後と、`main` へ反映された後に次の変更を入れたときに1回ずつ実行する。

```sh
gh pr create --base main --head release1.0.0 --title 'chore(release): 1.0.0 を main へ反映' --body '配布の成功後に自動でマージする。'
```

配布の成功後、`main` の必須チェックがそろうのを最大12分待ち、自動でマージする。

Baynex の配布は、製品ごとの設定に関係なく `release1.0.0` をリリースブランチとして版 `1.0.0` へ登録する。`release/1.0.0` は、配布設定に接頭辞やパターンがないか、`release/{version}` を含むときに同じ版として扱う。
