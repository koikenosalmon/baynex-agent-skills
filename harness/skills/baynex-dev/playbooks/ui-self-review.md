# Playbook: Design Review & UI/UX Self-Review（判断AIデザインレビュー＆UI/UX 専門家セルフレビュー）

デザインモックアップ・画面ラフ・実画面スクリーンショット・UI 差分を**オーナーへ提示する前（PR/CI 経由か否かを問わず）**に、独立した**判断AIデザインレビュー（MCP `review_design` / CLI）**と**別視点の UI/UX 専門家セルフレビュー**を通すためのオンデマンドプレイブック。

出典: [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill)（MIT License・同梱 [LICENSE-ui-ux-pro-max.txt](../LICENSE-ui-ux-pro-max.txt)）の `design-review` 観点とレビュー用知見データを共通ハーネス向けに適応。

## 1. 適用範囲と厳守事項

- **必ず判断AIデザインレビュー（MCP / CLI）を通す場面（CI 不要・最優先ガードレール）**:
  - **モックアップ提案・画面ラフ・実画面スクショ共有・UI 変更 PR を含め、デザイン案や画面をオーナーへ提示する前は必ず** `review_design` MCP ツールまたは `node .baynex/harness/scripts/design-review.mjs` を実行する（詳細: `.baynex/harness/DESIGN_REVIEW_MCP.md`）。
  - `review_design` は生成モデルを一切呼ばず、純粋な Gemini Decisions API（`gemini-decision-2`）で正本ルール＋`projectRules` の合否（YES/NO・確信度・対象画像）のみを判定する。NO（`blockingIssues`：明確な AI感／AIスロップ・引き算不足・課題と次アクションの即時理解性不足〔`R-COP-09`〕・過度な無機質化/業務フォーム化〔`R-LAY-14`〕・視覚階層/視認性/タップ領域/レイアウト破綻・UX 欠陥・プロジェクト固有ルール違反）が返った場合は、呼び出し側エージェント（Antigravity 等）自身が該当スクリーンショットと UI コードを直接調査・修正して再レビューし、`readyForOwner: true`（`verdict: "pass"`）になってからオーナーへ提示する。
  - バックエンド・API・DB マイグレーション・CLI・ドキュメントのみの変更時は **スキップ** する。
- **使わない場面（厳守）**:
  - デザインシステム生成（`--design-system` / `--persist`）やブランド・ロゴ・スライド・バナー生成は同梱しておらず、使用しない。既存プロジェクトのデザインシステムや自由な実装フローを制約しない。
- **好みの差は非ブロッキング（オーナー方針）**:
  - `nonBlockingSuggestions` / `Medium` / `Nit` のような好みの差で開発や CI をハード停止しない。

## 1.5 判断AIデザインレビュー実行（CI 不要・全プロジェクト共通）

1. **ローカル CLI から投げる（モックアップ・実画面スクショ共通）**:
   ```sh
   node .baynex/harness/scripts/design-review.mjs \
     --image ./path/to/mockup-or-screenshot.png --viewport 390x844 --role mockup \
     --image ./path/to/current-app.png --viewport 390x844 --role reference \
     --project-id "<プロジェクトID>" \
     --request-text "<依頼の原文>" \
     --stage mockup \
     --project-name "<プロジェクト名>" \
     --screen "<画面名>" \
     --audience "<対象ユーザー>" \
     --purpose "<画面の主目的>" \
     --design-context "<プロジェクト固有のデザイン方針>"
   ```
2. **MCP ツールから直接呼ぶ（Claude / Codex / Antigravity / Orca）**:
   - `review_design` に `images`（または stdio MCP の `imagePaths` / `imageFiles`）・`mediaIds`・`workItemId`・`code`・`diff` とプロジェクト文脈（`projectId`, `projectName`, `targetAudience`, `screenPurpose`, `designContext`, `projectRules`, `requestText`, `ownerFeedback`, `stage`）を渡す。
   - **今のアプリの画面（`role: reference`）と依頼の原文は必須。** 直近のオーナーの指摘は自動で質問になり、直っていなければ不合格になる。`attention` に `fresh_eyes_required` が出たら、同じ直し方を続けず別の担当・別の案で見直す（詳細: `.baynex/harness/DESIGN_REVIEW_MCP.md` §2）。
   - NO（`blockingIssues`）が返った場合は、返却されたルール ID・判定基準・`remediationGuidance` をもとに呼び出し側エージェント（Antigravity 等）自身が画面とコードを調査・修正して再実行し、`readyForOwner: true` の `reviewId` を提示メッセージや PR 本文へ添える。

## 2. レビュー手順（別視点の専門家サブエージェントに募る）

1. **実画面の証跡を用意する（ライブ体験優先）。**
   - 可能な範囲で対象画面を実ブラウザ・シミュレータ・実機で開き、操作確認とスクリーンショット（またはアクセシビリティツリー / コンソール出力）を取得する。
   - 実画面を開けない環境では、その事実を明記したうえで差分コード・DOM/ウィジェット構造に基づく静的レビューに限定する（観測していない不具合を推測で捏造しない）。
2. **実装とは別視点の「UI/UX 専門家レビュー役（サブエージェント）」へ依頼する。**
   - 実装者自身のバイアスを避けるため、新規のレビュー専用サブエージェントへ「変更対象ファイル一覧・差分要約・対象スタック・実画面スクショ／動作確認ログ」を渡し、以下の 7 観点と報告フォーマットでレビューを募る。
   - サブエージェントが使えない環境のみ、メインエージェントが別視点チェックとして同じ 7 観点を自己実施し、PR 本文にその旨を記す。
3. **必要に応じてオフライン専門知見検索 CLI を引く。**
   - 迷ったアクセシビリティ基準やフレームワーク固有の UX 落とし穴は、同梱の Python 3 標準ライブラリ専用 CLI（外部依存ゼロ・オフライン動作）で確認する。

```sh
# 共通 UX / WCAG ガイドライン検索
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "contrast focus keyboard" --domain ux

# フォーム・ARIA・インターフェース品質 / React 性能 / アイコン / チャート / モーション
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "icon button aria label" --domain web
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "waterfall rerender" --domain react
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "navigation close" --domain icons
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "time series trend" --domain chart
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "reduced motion hover" --domain motion

# 検出したスタック別のガイドライン検索（--list で全一覧を表示）
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "semantics listview" --stack flutter
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "server component image" --stack nextjs
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py "dynamic type accessibility" --stack swiftui
python3 .baynex/harness/skills/baynex-dev/ui-review/scripts/search.py --list
```

（スキル本体ディレクトリを直接参照する構成では、パスの先頭を該当 `baynex-dev/ui-review/scripts/search.py` に読み替える。）

## 3. UI/UX 専門家の 7 観点

1. **起動 / 初期表示（Setup & First Paint）**
   - 初期描画が意図通りに表示されるか。致命的なレイアウト崩れ・欠損・初期エラーがないか。
2. **インタラクション / 状態（Interaction & States）**
   - 主要操作（ボタン・メニュー・モーダル・フォーム・タブ等）が期待通り動くか。
   - hover / active / focus / disabled の違いが分かり、破壊的操作に適切な確認/保護があるか。
   - **ローディング・空状態・エラー状態**が空白や無反応にならず、安全に再試行できるか。
3. **レスポンシブ / レイアウト（Responsiveness）**
   - 対象デバイスの代表幅（例: Web は 375 / 768 / 1024 / 1440px、モバイルは小画面〜大画面・SafeArea）で意図しない横スクロール・見切れ・重なりがないか。
   - モバイルのタップ領域が概ね 44×44px 以上確保されているか。
4. **視覚品質（Visual Polish）**
   - 余白リズム・整列・文字階層・角丸/枠線/色が既存のデザインシステム・トークンと整合しているか。
   - 役割のない装飾や視覚ノイズが増えていないか。
5. **アクセシビリティ（WCAG 2.1 AA）**
   - キーボードのみで操作でき、フォーカスリングが視認でき、順序が自然でフォーカストラップがないか。
   - 見出し階層・ランドマーク・フォームラベル・アイコンボタンの accessible name・意味のある画像の `alt` が揃っているか。
   - 文字コントラスト（本文 ≥ 4.5:1、大文字・UI 部品 ≥ 3:1）および `prefers-reduced-motion` に配慮しているか。
6. **エッジケース / 堅牢性（Edge Cases）**
   - 長文・日本語の折返し・0 件データ・遅延通信・不正入力でもレイアウトや操作が破綻しないか。
7. **コンソール / 健全性（Console & Health）**
   - コンソールエラー/警告、失敗したネットワーク要求、404 アセット、明らかなレイアウトシフトや不要再描画がないか。

## 4. 緩いフィードバック方針（判定と対応）

レビュー指摘は「壊れている・使いにくい」と「単なる好みの差」を明確に分け、以下の基準で扱う：

| 重要度 | 意味 | 対応方針 |
| --- | --- | --- |
| **Blocker** | 操作不能・表示崩壊・WCAG AA 重大違反 | 実装側で修正し、再確認してから PR へ進む |
| **High** | 主要導線の顕著な UX 欠陥・状態欠落・安全でない再試行 | 実装側で修正し、再確認してから PR へ進む |
| **Medium** | 明確に改善効果がある磨き込み | 実装側で取捨選択し、採用／見送りの要点を PR 本文へ残す |
| **Nit** | 細部の提案（接頭辞 `Nit:`） | 実装側で取捨選択し、必要なら PR 本文へ簡潔に残す |
| **良い点** | 維持すべき設計・UX 判断 | PR 本文や記録に残し、後続変更で壊さない |

## 5. 専門家サブエージェントへの依頼テンプレート

```markdown
あなたはシニアプロダクトデザイン／UI・UX レビュアーです。実装コードを書いた当事者とは独立した視点で、以下の UI 変更を 7 観点（起動/表示、インタラクション/状態、レスポンシブ、視覚品質、アクセシビリティ WCAG 2.1 AA、エッジケース、コンソール/健全性）でレビューしてください。

- ルール:
  1. すべての指摘は「観測した事実 → なぜ問題か → 改善案」の順で簡潔に書く。
  2. 推測で不具合を作らない。未確認の画面・環境は未確認と明記する。
  3. 既存のデザインシステムや方針を尊重し、好みの差だけで Blocker/High を付けない。
  4. 必要に応じて `ui-review/scripts/search.py --domain ux` や `--stack <stack>` を参照する。

- 出力形式:
  ## UI/UX Self-Review — <対象画面/機能>
  **確認状況:** <実ブラウザ / シミュレータ / 静的差分のみ> · 確認幅: <例: 375 / 1440>
  ### Blockers
  ### High
  ### Medium
  ### Nitpicks
  ### What's working
```

## 6. PR 本文への残し方（簡潔に 3〜5 行）

- 実施した確認手段（実ブラウザ / シミュレータ / 静的差分）
- 修正した `Blocker` / `High` の要点（なければ「該当なし」）
- `Medium` / `Nit` の採用・見送り要点（ある場合のみ）
