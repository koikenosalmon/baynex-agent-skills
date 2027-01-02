# 触れる画面（Storybook）の必須化ガイド

画面を追加・変更したら、触れる画面が作られて動くまで反映を完了しません。人やエージェントに「モックを作って」と頼む運用はなく、足りなければ CI が止めます。対象は Flutter アプリです。

## 仕組み

| 段階 | 実行場所 | 不合格になる条件 |
| --- | --- | --- |
| 登録チェック `storybook-gate.mjs check` | PR と既定ブランチ | 変更した画面が `sources` に未登録／どの登録画面からも使われていない UI／画面だけ変わりストーリーが古い／ストーリー・画面ファイル・title がない／登録画面のストーリーのうち、登録されていないものがある（撮影も審査もされないため）／変更した画面が遷移先としてだけ開き（ルーターの行き先、別の画面の上に開く画面）、どのストーリーも組み立てず、アプリのルーターを動かすストーリーもその場所を開いていない（ほかの画面の `sources` に載せても誰にも見えないため）／変更で増えた状態（enum の値、`bool` の項目）で画面の表示が変わるのに、その状態を渡すストーリーがない（契約の種類などが1つ増えると、画面のファイルを変えなくても表示が変わり、審査は「変化なし」になるため）／変更が利用者向けの文（案内など）を状態に入れ始めたのに、その文を表示する画面がない（動きだけが先に届き、画面の変化がないので審査も「変化なし」になるため）／`interactive_ui` 機能の `expectedUiStates` に触れる画面がない |
| 動作確認 `storybook-gate.mjs verify` | PR（画面に影響するとき）と公開前 | 指定した画面が起動しない／白画面／エラーが出る／触れる部品がない／押しても変わらない／CanvasKit が未同梱／外部通信がある（Flutter の代替フォントを除く） |
| 台帳照合 `--require-catalog-coverage` | 公開直後 | Baynex の UI 画面一覧に、触れる画面のない画面が残っている（廃止済みと、設計案だけの画面を除く） |

動作確認は、公開するファイルそのものを、本番と同じ CSP サンドボックス（オリジンが `null`）で開きます。

判断できない場合は不合格です。例外は次の2つだけです。

- **見た目が変わらない変更**: PR 本文の行頭に `Storybook-No-Visual-Change: 理由（10文字以上）` を書くと「ストーリーが古い」だけを通します。未登録や動作不良は通りません。ストーリーが本物の画面部品を使っていれば、この申告自体が不要です。
- **導入時の未整備機能**: `gate.pendingFeatures` に機能と理由を書けます。書けるのは導入時の1回だけで、以後は減らすことしかできません。変更した画面には効きません。

## 導入手順

1. **契約ファイルを置く。** `templates/storybook/flutter/baynex_story_contract.dart` を、内容を変えずに Storybook のフォルダーへコピーします。
2. **Storybook の起動ファイルを用意する。** `main()` で `runApp` の前に `installBaynexStoryContract()` を呼び、`MaterialApp.title` に `baynexStoryTitle(id)` を渡し、ストーリー本体だけを `BaynexStoryRoot` で囲みます。
   - `?story=<storyId>` で画面を選びます。見つからないときは別の画面を出さず `baynexStoryTitle(id, found: false)` にします。
   - `setUrlStrategy(null)` を呼びます。隔離された画面では履歴の書き換えが失敗するためです。
   - 端末専用の部品、認証、本番通信を読み込みません。データは固定の見本を使い、個人情報や秘密情報を入れません。
   - ストーリーは本物の画面部品を使って組み立てます。写し書きにすると、画面を直すたびにストーリーも直す必要があります。
3. **画面を登録する。** `templates/storybook/storybook-screens.example.json` を `.baynex/storybook-screens.json` にコピーして埋めます。`screenId` は `.baynex/spec-manifest.json` の `match.screenKeys` に一致させます。異常系は `<screenId>--error` の形にします。
4. **手元で確認する。**

   ```bash
   node <kit>/harness/scripts/storybook-gate.mjs check --base origin/main
   flutter build web -t lib/storybook_main.dart --release --no-wasm-dry-run --no-web-resources-cdn
   node <kit>/harness/scripts/storybook-gate.mjs verify --dir build/web --playwright-dir <playwright を入れた場所>
   ```

5. **ワークフローを置く。** `templates/caller-storybook-gate.yml` を `.github/workflows/storybook.yml` にコピーし、既定ブランチ名と Flutter のバージョンを合わせます。
6. **弾けることを確かめる。** `sources` から1画面を外した PR と、例外を投げるストーリーを入れた PR が、どちらも赤になることを確認してから元に戻します。
7. **必須チェックにする。** `Storybook gate / Storybook` をブランチ保護の必須チェックに加えます。ここまで済むまで、赤でもマージできてしまいます。

## 認証

公開は GitHub OIDC で行うため、固定トークンは不要です。Baynex 側で、そのリポジトリがプロダクトに連携済みである必要があります。非公開の依存パッケージを使う場合だけ、`setup-command` と `GIT_DEPENDENCY_SSH_KEY` または `GIT_DEPENDENCY_TOKEN` を使います。

公開すると、まだ一覧にない画面は撮影した静止画とともに自動で登録されます。登録済みの画面の静止画は上書きしません。

## 不合格の直し方

| コード | 直し方 |
| --- | --- |
| `screen_unregistered` / `ui_unregistered` | ストーリーを作り、画面ファイルを `sources` に加える |
| `story_unregistered` | そのストーリーを `screens` に追加する。使っていないなら消す |
| `story_stale` | ストーリーを更新する。できれば本物の部品を使う形に変える |
| `feature_story_missing` | その機能・状態のストーリーを作る |
| `story_not_booted` | 端末専用の部品や `document.cookie` など、隔離された画面で使えない処理を外す |
| `story_missing` | `storyId` と Storybook 側の id をそろえる |
| `blank_screen` / `no_controls` / `not_operable` | 見本データと、押すと変わる操作を入れる |
| `canvaskit_not_bundled` | `--no-web-resources-cdn` を付けてビルドする |
| `storybook_catalog_incomplete` | 表示された画面のストーリーを作る。廃止済みの画面は一覧から外す |
