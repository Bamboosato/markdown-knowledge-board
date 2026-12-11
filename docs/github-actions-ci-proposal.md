# GitHub Actions・依存関係監査の導入案

確認日: 2026-10-06（日本時間）

状態: 承認済みの導入案に沿って実装・検証済み。文書整合PR #48とは分離し、[PR #49](https://github.com/Bamboosato/markdown-knowledge-board/pull/49)でworkflow、監査script、依存更新、証跡設定を追加した。mainへの反映後は3ジョブを必須checkとして運用する。

## 1. 結論

`tennis-organizing-app`のCIと同じく、main向けPRとmainへのpushで、再現可能な依存インストール、lint、型チェック、unit、依存脆弱性監査、build、ブラウザ検証を行う構成を採用する。

Markdown Knowledge Boardでは、Chromiumの対象スモークとPWA専用検証を分ける。現在の依存関係には監査検出があるため、依存更新と回帰検証を行ってから、監査成功をマージ条件へ設定する。既知の検出を通すためだけの包括的な例外は設けない。

## 2. 現状と導入前の課題

- `.github/workflows/`は未設定。PR #48のチェックはVercel buildとPreview Commentsであり、専用の依存脆弱性監査はない。
- `package-lock.json`はversion 3。ローカル確認環境はWindows、Node.js 24.13.0、npm 11.6.2。
- `npm run build`は`tsc -b && vite build`。`tsconfig.json`はapp、api、nodeの3設定を参照するため、既存buildでfrontendとAPIの型を確認できる。
- `npm run test:unit`、通常Playwright、PWA専用Playwright、PWA build verifierが既にある。
- 通常E2Eはdevelopment serverとAPI mockを使用する。PWAは別のproduction-preview serverを使用し、worker／複数versionの状態を制御する。

### 2.1 依存監査の実測

次のコマンドを読み取り調査として実行した。依存インストールや自動修正は行っていない。

```bash
npm audit --omit=dev --json
npm audit --json
```

| 範囲 | low | moderate | high | critical | 合計 | 終了コード |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 本番依存 | 2 | 5 | 4 | 0 | 11 | 1 |
| 全依存（開発依存を含む） | 2 | 7 | 6 | 0 | 15 | 1 |

これは2026-10-06のnpm registry監査によるパッケージ単位の検出集計であり、15件の独立したadvisoryや実アプリでの悪用成立を意味しない。全依存には本番依存の11件を含む。

照合commit: `c13aec5a0ec0e4820c947e4b331bb866cb2d897f`。

lockfile SHA-256: `107e9dcde8b7444afd146a22505c57c5600e96248b0fc5dd9d7e4a9fb889145d`。

主要な検出対象は`js-yaml`、`mermaid`、`dompurify`、`@xmldom/xmldom`、`katex`、`markdown-it`、`vitest`と推移依存。npmの修正候補には、Marp Core 4系から5系へのmajor更新も含まれる。まず互換範囲の更新を確認し、残る検出について親依存の更新か限定的なoverrideを検討する。major更新やoverrideは型・描画・出力・offline回帰を伴わせる。`npm audit fix --force`でまとめて更新する運用は採用しない。

## 3. CIとテストの設計観点

ケース詳細化の前に次の観点を固定する。最優先はデータ消失・未保存編集の暗黙破棄を防ぐこと、次に脆弱性監査の誤通過と復元不能を防ぐこと。

| 分類 | 観点 | 検証意図 |
| --- | --- | --- |
| 機能 | ローカル保存、Import／Export、Mermaid、Slides、暗号化・復元、PWA | ライブラリ更新後も既存機能が利用できること |
| 非機能 | 再現可能なinstall、監査応答、Linux／Windows差、offline、性能、競合 | 環境や通信障害で誤通過せず、非同期更新で編集を失わないこと |
| データ | lockfile、JSON／frontmatter、画像・SVG、passphrase、IndexedDB | 不正データ、形式差、部分成功・部分反映を扱えること |
| UI | Import選択、結果・エラー、描画fallback、印刷、install／update | 表示だけの成功を保存・復元成功と混同しないこと |

| 区分 | 監査policyの必須ケース | UI・データ検証の例 |
| --- | --- | --- |
| 正常系 | 本番・全依存とも有効な応答で検出0なら成功 | Import保存成功、図・Slides描画、PWA offline再起動 |
| 異常系 | 検出あり、network失敗、timeout、空／不正JSON、npm実行異常は失敗 | 保存失敗、誤passphrase、画像未解決、renderer失敗 |
| 境界値 | 例外期限の直前／一致／直後、severity変更、対象version変更 | 容量上限、空Draft、部分Import成功 |
| 状態遷移 | dev依存がruntimeへ移行、例外へ別advisory追加、修正後の0件 | 遅延Import中の編集・保存・Revert・ノート往復、PWA更新 |

フレークは状態初期化不足、server再利用、待機不足、port衝突、worker／cache状態の持越しを先に疑う。再試行は原因分類・証跡取得を補助するもので、恒常的な失敗を許容する仕組みにはしない。

## 4. 推奨workflow構成

### 4.1 共通設定

- イベントは`pull_request`（base main）、`push`（main）、`workflow_dispatch`。初期案では自動スケジュールを追加しない。
- `permissions: contents: read`とし、PRのコードを本番秘密情報付きで実行しない。checkoutは`persist-credentials: false`とする。
- `ubuntu-latest`、Node.js 24、npm cacheを使用し、`npm ci`でlockfileとの不一致を検出する。Node／npmの実versionをログへ記録する。npm majorを監査policyの対応範囲として固定・検証する。
- Checkout／setup-node／upload-artifactは導入時に互換性を確認したリリースを選び、commit SHAで固定する。参照元tennisのmajorタグを無条件に流用しない。
- PR単位のconcurrencyで古い実行をcancelし、同じPRの新しい結果を評価する。
- 必須checkが出なくなるworkflow全体のpaths-ignoreは初期導入では使わない。
- 本番OAuth・Google Picker・Drive書き込み・実Gist操作はCIで実行しない。unitのAPI stubとE2Eのmockで既存の境界・ローカル保全を確認する。

最小権限とイベントの扱いは[GitHub workflow構文](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)と[イベントのセキュリティ説明](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)に従う。

### 4.2 Verifyジョブ

実行順は`npm ci` → lint → unit → 監査policyのunit → 依存監査 → 型チェック付きbuildとする。依存監査で失敗しても監査JSONと判定理由は`if: always()`で保存する。

| ステップ | コマンド／実装 | 備考 |
| --- | --- | --- |
| Install | `npm ci` | lockfileに従う。自動更新しない |
| Lint | `npm run lint` | 既存scriptを使用 |
| Unit | `npm run test:unit` | DB、frontmatter、暗号化、API境界、Google Drive mockを含む |
| Policy tests | `npm run test:security`（新設案） | node:testで監査の成功・失敗・期限・依存区分を検証 |
| Audit | `npm run audit:security`（新設案） | 本番と全依存を別々に取得・判定・保存 |
| Type/build | `npm run build` | `tsc -b`でapp／api／nodeを検査してVite build |
| Evidence | `.security-audit/*.json`をArtifactへ保存 | 失敗時も取得可能にする |

### 4.3 Browser smokeジョブ

`npm ci`、Chromium導入、対象スモーク14件を`--project=chromium --workers=1`で実行する。Verify成功後に開始し、別runnerと専用browser contextで実行する。各ケースのIndexedDB準備／初期化とAPI mockを使い、`CI=true`により既存serverを再利用しない。

選定対象は次のとおり。`@ci-smoke`を付けた14件を`playwright.ci.config.ts`で選択する。custom reporterが14件すべての成功を要求し、0件・部分選択・skip・flakyを成功扱いにしない。`--list`では件数だけを検査し、実行結果とは区別する。

- Import: drop／picker × Edit／Previewの4件、最初の保存成功を選ぶ1件。
- Import競合: 遅延read中のedit／save／revert／select round tripの4件、空Draft・未確定タグの保護1件。
- Mermaid描画・code切替1件、Marp描画・frontmatter出力1件。
- Preview全体印刷1件、offlineのローカル操作・明示Retry1件。

対象ファイルは`markdown-import-current-note.spec.ts`、`mermaid-preview.spec.ts`、`marp-slides.spec.ts`、`preview-pdf.spec.ts`、`phase2-production-readiness.spec.ts`。

選定tagと`npm run test:e2e:smoke`で対象を固定した。件数を変更するときは、観点とreporterの期待件数を一緒に更新する。

### 4.4 PWAジョブ

別runnerで`npm ci`、`npm run build:pwa:test`、`npm run verify:pwa`、Chromium導入、`npm run test:e2e:pwa`を順に実行する。既存PWA configはworkers 1、fullyParallel false、server再利用なし。production-preview fixtureは各ケース開始時に配信versionを初期化する。

offline再起動、API非cache、install Help、dirty更新・保存失敗・複数tabなどの既存11件を対象にする。通常buildの`dist`と同じrunnerで競合させない。PWA config側でbuildを再実行する点は初回に実行時間を計測し、共通化の必要性を判断する。

Browser smoke／PWAには失敗時のtrace・screenshotとHTML reportを保存する。`trace: on-first-retry`だけでは初回失敗時のtraceを残せないため、対象設定では`retain-on-failure`を採用した。件数summaryに実施対象、skipと理由、未実施範囲、OS／Node versionを記録し、browser versionはジョブの環境ログで記録する。

## 5. 監査判定と例外

[npm audit](https://docs.npmjs.com/cli/npm-audit/)のJSONを本番（`--omit=dev`）と全体の2種類取得する。終了コード1は検出ありの正常な監査応答として解析し、npm実行エラー・timeout・不正応答と区別する。いずれもpolicyの最終判定でCIを失敗させる。

- 本番依存: severityにかかわらず検出があれば失敗。
- 全依存: 初期導入は例外なしで、検出があれば失敗。
- 修正版が公開されていない開発依存が残った場合のみ、advisory URL、package、version、依存path、owner、理由、UTC期限を持つ個別例外を検討する。
- 例外はlockfile上でdev限定であることを検証し、critical、本番依存化、別advisory、別version、別path、期限一致・超過を許容しない。
- 監査結果の形式不正や取得失敗を「検出0件」と解釈しない。JSON schemaとmetadataの整合もpolicy unitで固定する。
- CI内でlockfile更新や依存修正は行わず、専用PRで更新と検証を完結させる。

tennisの例外ファイルはこのプロジェクトの依存経路と一致しないためコピーしない。現在検出されている本番依存を例外で通す案も採用しない。

## 6. 変更範囲による追加E2E

| 変更・リスク | 追加する検証範囲 | 選定理由 |
| --- | --- | --- |
| 通常の文書・小規模コード変更 | 基本の14件＋PWA11件 | 全件を既定にせず、重要なデータ経路・offlineを固定確認 |
| js-yaml／frontmatter／Import | Import・Metadata・JSON roundtripの対象unit／E2E | 保存形式と同ID更新、本文置換の差を確認 |
| Mermaid／SVG／DOMPurify | Mermaid・Styled Export・印刷の対象検証 | 図・画像の安全化、fallback、出力への波及を確認 |
| Marp／KaTeXのmajor・override | Slides全対象、出力・offline、関連Chromiumケース | API・theme・描画の互換性を確認 |
| 認証／backup／restore | 既存phase2対象ケースをChromium／Firefox／WebKitで直列実行 | session・Cookie・focus・暗号化・transactionの差を確認 |
| 共通レイアウト・editorの広範囲変更 | 対象範囲から全件へ拡大するかをPRで判断 | 影響に応じて選ぶ。全件の根拠を明記 |

実Google認証、実Gist、OSネイティブPDF保存、Windows IME実機、Android／iPhone launcherは別の手動受入範囲。CI成功だけでこれらの確認を完了にしない。同一実機へ複数scriptを並列実行しない。

## 7. 導入順と完了条件

1. 本番・開発依存の検出を更新で解消し、major／overrideの必要性を個別確認する。対象unit、lint、buildと変更リスクに応じたE2Eを実施する。
2. workflow、`scripts/security-audit.mjs`、policy moduleとunit、package scripts、smoke選定、CI証跡設定を追加する。
3. PRで3ジョブを実行し、install、監査失敗時Artifact、テスト対象件数、PWA fixture状態、Linux動作を確認する。
4. 新規advisory、監査通信障害、不正JSON、例外期限・runtime化の失敗をpolicy unitで再現できることを確認する。
5. 各ジョブのcheck名が安定して出ることを確認後、branch protection／rulesetでVerify、Browser smoke、PWAを必須にする。Vercel deployment成功は別checkとして維持する。

## 8. 実装と検証記録

### 8.1 依存更新

互換範囲の更新でMarp Core 4.4.0、Mermaid 11.17.2、js-yaml 4.3.2、Vitest 4.1.11などへ更新した。残る親依存の固定範囲には次の限定overrideを追加した。

| 親依存 | 子依存の固定 | 理由と回帰観点 |
| --- | --- | --- |
| Marp Core／Mermaid | KaTeX 0.18.2 | [advisory](https://github.com/advisories/GHSA-238p-pmpm-9mq7)の修正版。親の0.17／0.16指定範囲を超えるため、KaTeX数式・trust制限のunitと、SVG-only label・Slidesのbrowser回帰を確認 |
| speech-rule-engine | @xmldom/xmldom 0.9.12 | 親が0.9.10を固定。0.9.12の修正を採用し、MathJax XML経路・Slides・PWAを確認 |

Marp 5は[release candidateと入口API変更](https://github.com/marp-team/marp-core/releases/tag/v5.0.2)を伴うため、今回は4系を維持した。overrideは親が修正版を採用した更新時に除去可否を確認する。CIで自動更新や例外の追加は行わない。

Mermaidは既存の`htmlLabels: false`と`foreignObject`除去を維持する。数式delimiterはSVG内の文字列として表示するため、KaTeXのHTML描画対応を追加したという意味ではない。Slidesの既定MathJax数式はiframe内でも検証する。

### 8.2 実行結果

| 検証 | Windows（Node 24.13.0／npm 11.6.2） | GitHub Actions Linux（Node 24.21.0／npm 11.6.2） |
| --- | --- | --- |
| npm ci、lint、型チェック付きbuild | 成功 | 成功 |
| unit（数式互換性・CI判定を含む） | 236件成功 | 236件成功 |
| 監査policy／CLI（異常時証跡を含む） | 46件成功 | 46件成功 |
| 本番／全依存監査 | 0件／0件、例外なし | 0件／0件、例外なし |
| Chromiumスモーク | 14件成功 | 14件成功 |
| PWA専用E2E | 11件成功 | 11件成功 |
| PWA build verifier | 成功、gzip 2,661,253 bytes | 成功、gzip 2,660,753 bytes |

両環境のChromiumは149.0.7827.55。コード実装commit `00f0eb7f38b646e63a9b5e500bf1e4b1bca7debe`に対する[Linux検証run](https://github.com/Bamboosato/markdown-knowledge-board/actions/runs/37417689583)は3ジョブ成功。依存監査Artifactの4 JSON、本番・全依存0件、Browser smoke／PWAのHTML report・実行件数summaryを実際に取得して確認した。Vercel Previewも成功。

依存更新の追加回帰は、Import・Mermaid・Slides・印刷のChromium 46対象とMetadataの3対象へ限定した。初回は既存Slidesテストの絶対Y比較・Exportの曖昧な選択と、新規テストのMathML前提が失敗した。Slidesは各toolbarからの余白と現行Local export経路へ修正し、Mermaidは既存SVG-only仕様を検証するよう修正して再実行した。Metadataは標準36pxとicon40pxを混同していた古い期待値を修正し、保護キー・重複キー・取消・保存・reloadの対象ケースを再実行して成功した。UI実装は変更していない。

PWA実行中にnpm ciを重ねた最初のローカル結果は検証結果から除外した。最終確認はnpm ci完了後の状態でlint、unit、監査、Chromiumスモーク、PWAを直列実行した。追加のbrowserケースも単一workerで順番に実行した。

E2E範囲は**対象ケースのみ**。全E2E、Firefox／WebKit、Styled Exportの実browser操作、実OAuth／Drive／Gist、OSネイティブ印刷、IME実機、Android／iPhone launcherは未実施。Styled Export関連unitは通常unitに含む。初回失敗時のtrace／screenshot取得はローカルスモークで確認し、監査取得失敗時の両scope・判定証跡は隔離したCLI integrationテストで確認した。GitHubジョブを意図的に失敗させる試験は行っていない。

### 8.3 mainの品質ゲート

workflow反映後に`Verify`、`Browser smoke`、`PWA`をmainの必須checkへ設定する。GitHub ActionsのAppにcheck発行元を限定し、最新mainとの整合を要求する。Vercel deploymentのcheckは継続し、CIの3ジョブとは別に確認する。マージ時はPRの最新headと全check成功を再確認する。

比較元: [tennis CI](https://github.com/Bamboosato/tennis-organizing-app/blob/main/.github/workflows/ci.yml)、[監査script](https://github.com/Bamboosato/tennis-organizing-app/blob/main/scripts/security-audit.mjs)、[監査policy](https://github.com/Bamboosato/tennis-organizing-app/blob/main/scripts/security-audit-policy.mjs)。

## 9. deepmerge の期限付き開発依存例外（2026-10-29）

以下は当時の判断記録。2026-11-12の再評価と現在の期限・解除条件はsection 11を参照。

PR #55 の監査で、本番依存0件、全依存low 4パッケージを確認した。4件は独立した脆弱性ではなく、[GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4)が `vite-plugin-pwa → workbox-build → @rollup/plugin-node-resolve → deepmerge` へ波及した結果。2026-10-29時点でdeepmerge最新4.3.1にも修正がなく、公式のpatched versionは未公開。PWA plugin 2.0.0も同じ依存経路を持つため、無関係なmajor更新や旧版へのdowngradeは行わない。

ユーザー承認に基づき、既存の例外機構にこのadvisoryだけを登録する。ownerはBamboosato。期限は **2026-11-12 00:00:00 UTC（日本時間09:00、約14日）**。期限一致以降は監査を失敗させる。自動延長はせず、期限前に公式修正版を再確認し、更新と回帰検証後に例外を削除する。修正版がなければ継続許容を改めて判断する。

対象はlockfile上でdev限定の次の正確なpath/versionだけ：

| path | version |
| --- | --- |
| `node_modules/deepmerge` | `4.3.1` |
| `node_modules/@rollup/plugin-node-resolve` | `16.0.3` |
| `node_modules/workbox-build` | `7.4.1` |
| `node_modules/vite-plugin-pwa` | `1.3.0` |

これは脆弱性の修正ではない。細工された入力をmergeすると戻り値のprototypeに攻撃者の属性を継承させる可能性があり、開発・ビルド処理の整合性リスクは残る。本番監査0件はこの開発時リスクがないことを意味しない。信頼できない設定や依存入力の安全性を保証したものでもない。

監査のseverity閾値とworkflowは変更しない。既存例外schemaに任意の`severity`一致条件を追加し、この例外は`low`に限定する。既存のseverity未指定例外の挙動は維持する。本番依存、別advisory、対象外package/path/version、devでなくなった依存、critical、期限切れ、監査取得失敗は引き続きブロックする。同じadvisoryでもmoderate/high/criticalへの引き上げは例外対象外とする。実設定を読み込む回帰テストで4パッケージだけの許容、期限境界、別advisory、本番移行、version/path変更、criticalを確認する。

ローカル確認（Linux、Node 24.22.1／npm 11.6.2）：`npm ci`、lint、unit 249件、監査policy/CLI 64件、型チェック付きbuild、PWA build/verifierが成功。本番監査0件、全依存low 4件は上記の明示的な例外として成功（検出0件になったわけではない）。Chromium配布ZIPが不完全でローカルbrowser installに失敗したため、Browser smoke 14件とPWA E2E 11件はPRの正確なcommitに対するGitHub Actionsで別途確認する。実機・実OAuth・OSネイティブPDFは今回の検証範囲外。

## 10. 監査ジョブの分離と期限付き開発依存例外（2026-11-05）

- `Verify` はlint・単体・securityテスト・build、独立した `Dependency audit` はproductionと全依存の監査・証跡保存を担当する。監査ジョブはlockfileを直接監査し、依存パッケージのインストールやライフサイクルスクリプトの実行を必要としない。`PWA` と `Browser smoke` は引き続き `Verify` に依存する。監査取得失敗は成功扱いにしない。
- 本番0件、全依存low 2件・moderate 10件（2026-11-05）のうち、既存のdeepmergeに加え、[minimatch GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) と [glob GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) を別々に期限付きで許容する。moderate 10件は波及先を含むパッケージ数であり、独立した10件の脆弱性ではない。
- 修正済みバージョンはそれぞれminimatch 11.0.1以上、glob 14.0.2以上。調査時のtypescript-estree 8.72.1はminimatch `^10.2.2`、workbox-build 7.4.1はglob `^11.0.1` を要求する。範囲外のメジャー更新やoverrideは今回採用せず、親依存側の対応を待つ。期限は既存deepmerge例外と同じ2026-11-12 00:00 UTC、自動延長しない。
- minimatchは攻撃者が複雑なglobパターンを与えるとCPU・メモリーを過剰に消費し得る。現在のESLint・PWAのパターンはリポジトリで管理され、typescript-estreeの当該利用はproject serviceの `allowDefaultProject` 経由だが、信頼できない設定や入力への拡張・依存元の利用経路変更を安全と保証しない。globは中断後も走査が続く問題で、現行Workboxの `getFileDetails` は同期の `globSync` を使い、AbortSignalによる非同期走査の中断に依存していない。大きなディレクトリや信頼できないビルド入力に由来する負荷は残る。
- 両例外は指定したadvisory・重大度・dev限定のlockfile上の正確なパスとバージョンに限る。同じ親に複数の原因が波及する場合も、各原因とその全依存経路に、それぞれ有効な例外が必要。新たなadvisory、重大度の不整合・上昇、production混入、パスやバージョン変更、期限切れ、監査結果取得失敗は失敗とする。例外は修正ではなく、残存リスクを期限付きで受け入れるもの。
- mainの必須チェックに `Dependency audit` を追加し、既存の `Verify`・`Browser smoke`・`PWA` とGitHub Actions発行元の制限を維持する。PRをマージする前に実際のチェック結果とブランチ保護を確認する。


## 11. glob/minimatchの限定更新とdeepmerge再評価（2026-11-12）

### 限定更新

- `workbox-build` 配下の `glob` を14.0.5、`@typescript-eslint/typescript-estree` 配下の `minimatch` を11.0.8へ限定overrideする。glob側のminimatchも11.0.8となる。既存の他のoverrideは維持する。上流の宣言するmajor範囲外のため、上流が修正版を正式に許容したらoverrideを外し、同じ回帰検証を行う。
- glob/minimatchの古い監査例外は削除する。監査のseverity閾値、取得失敗時の扱い、workflow、productionの拒否方針は変更しない。
- 過去の重複advisoryテストは、2026-11-05時点の例外とlockの対象レコードを固定したfixtureで維持する。fixtureはテスト専用で監査runnerからは読まない。古い許容が新しいlockへ流用できないことも検証する。

### deepmergeの根拠と期限

2026-11-12に一次情報を再確認した。

- [CVE公式レコード](https://github.com/CVEProject/cvelistV5/blob/main/cves/2026/93xxx/CVE-2026-93753.json) はCVE-2026-93753を2026-11-02に **REJECTED** とし、脆弱性を記述していないためと説明している。
- [GitHub advisory](https://github.com/advisories/GHSA-gcqx-w48m-w2h4) は未撤回の **Low**、対象deepmerge `>=4.2.0, <=4.3.1`、公式patched versionなしのまま。npm auditもこのGHSAとその開発依存への波及を報告している。
- [upstreamでの説明](https://github.com/TehShrike/deepmerge/issues/273#issuecomment-6584747954) はCNAによる拒否と、global `Object.prototype` の変更や権限境界の突破を示していない点を説明している。CVEの拒否を、任意の入力や別の利用方法まで安全という保証には拡張しない。

この情報源間の不一致に対し、ユーザー承認に基づき **GHSA-gcqx-w48m-w2h4のみ** を再確認期限付きで扱う。ownerはBamboosato。期限は **2026-12-12 09:00 JST（2026-12-12 00:00:00 UTC）**。期限一致以降は自動的に監査を失敗させ、自動延長しない。依存の修正済み・監査検出0件とは扱わない。

対象はsection 9の4つの正確なdev path/version、すなわち `vite-plugin-pwa@1.3.0 → workbox-build@7.4.1 → @rollup/plugin-node-resolve@16.0.3 → deepmerge@4.3.1` に限る。許容severityはlowのみ。本番混入、別GHSA、対象外package/path/version、severity上昇、監査取得失敗・不正応答は引き続き拒否する。

### 解除・再評価条件

1. GitHubがこのadvisoryを撤回・訂正したとき、または上流の変更により該当の依存経路が解消したときは、この例外を削除し、最新のproduction/full npm auditと回帰検証を実行する。
2. CVE/GHSA/npmの反映に時間差があり警告が残る場合も、別の警告やseverity全体を隠さない。取得した証跡と不一致を示し、必要なら個別に再判断する。
3. 上記が起きなくても期限までに再確認する。継続には改めて明示的な承認が必要。期限を書き換えるだけの自動更新は行わない。

実設定を使うテストで期限の直前・一致・直後、対象外low、別advisory、runtime移行、path/version変更、親依存version変更、severity上昇を確認する。削除したglob/minimatch警告が再登場した場合は波及するWorkbox/PWAも拒否する。

## 12. deepmerge 例外の解除（2026-12-11）

[CVE-2026-93753](https://github.com/CVEProject/cvelistV5/blob/main/cves/2026/93xxx/CVE-2026-93753.json) は11月2日に REJECTED となり、[GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4) も11月16日に撤回された。main の `a9d5ef7` で例外を適用しない npm 監査を再実行し、本番依存・開発依存込みともに0件を確認した。

期限は延長せず、`security-audit-exceptions.json` を空の配列に戻す。PWAのビルド用依存 `deepmerge@4.3.1` とロックファイルは変更しない。過去の例外条件・期限の回帰テストは履歴フィクスチャで維持し、現行設定では同じ報告を許可しないことを検証する。
