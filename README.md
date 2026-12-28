# movie-editer-studio

movie-editer の AI が作ったカットと字幕を人がフレーム単位で直し、Premiere のプロジェクトを作る依頼を出す Mac のアプリです。アプリの名前は「ME Studio」です（ビューアの「ME Viewer」に揃えた。前の名前は「movie-editer studio」。リポジトリ名とダウンロードのファイル名は前のまま）。

## 主な機能

- **メニューバーに常駐**し、movie-editer の `shorts serve --watch`（studio の API・Premiere のパネルの依頼・ビューアからの依頼）を動かし続ける。画面を閉じても止めない
  - ログイン時に画面を出さずに起動する（メニューの「ログイン時に起動する」）。すでに常駐しているときにアプリケーションの一覧・Dock から開くと、その画面を出す
  - serve が落ちたら起動し直す（1 分に 4 回落ちたら止めて知らせる）。movie-editer を `git pull` した後は、画面・メニューの「serve を再起動」で新しいコードになる
  - 常駐している間は Mac をスリープさせない（画面は消える。メニューの「Mac をスリープさせない」で切り替え）。外出先からビューアで頼んだ依頼も受け取れる
  - 依頼（トピック・カット・学習など）が終わったら通知を出す
  - 元動画・出力のある外付けのドライブ（`/Volumes/…`）がまだつながっていなければ、つながるまで待ってから serve を起動する（5 分たってもつながらなければ知らせる）
- **本体を別に動かし、つなぐだけにもできる**（「設定」の「本体（serve）」で「つなぐだけ」を選ぶ。ほかの Mac の URL ならいつもこれになる）
  - 本体（movie-editer の serve）は、1 台の Mac に `shorts setup service` で常駐させる。studio は起動せず、その様子（つながっているか・どの Mac か・外付けのドライブを待っているか・処理中の依頼）を見る
  - studio を終了・更新しても本体は止まらない。この Mac のスリープも止めない
  - つながらなくなったらメニューバーに「未接続」と出し、つながったら一覧を読み直す
  - ほかの Mac の本体なら、依頼が終わった通知はこの Mac にも出す（本体の通知は本体の Mac にしか出ないため）。同じ Mac の本体なら、本体の通知に任せる
  - 「serve を再起動」は、合言葉を付けて本体に頼む（依頼の処理中は断られる）。同じ Mac の本体なら合言葉（`~/.config/shorts/update-key`）をアプリが読む。ほかの Mac の本体なら「設定」の「合言葉」に入れる（アプリの設定フォルダの `service.json` に、自分だけが読める形で置く）
  - 本体とデータの形の版が合わなければ、どちらを更新すればよいかを出す
  - 素材のフォルダを変える・作ったショートを Premiere で開くのは、本体のある Mac でする
- **起動のたびに環境を確かめ、足りないものは「準備」の画面で直す**（Mac）
  - studio 自身が Homebrew・git・Python 3.12・Node.js・movie-editer のフォルダを、movie-editer があればその `shorts doctor --json` を確かめる
  - 必須が足りなければ serve を起動せず「準備」の画面を出す（ログイン時の起動でも）。項目ごとのボタンで直す：Homebrew で入れる・movie-editer を `~/Developer/movie-editer` に入れる・`shorts setup <項目>`・フォルダやファイルを選ぶ・手でやること（Homebrew の導入・GitHub と Claude Code のログイン・フルディスクアクセスなど）のやり方
  - 起動の少し後と 1 日 1 回、裏で詳しく確かめ（Firestore・`git fetch`）、movie-editer などに更新があればメニューバーと通知で知らせる。「準備」の「更新する」で `shorts setup update` して serve を起動し直す
  - studio 自身も、同じときに Releases の「最新版」の `latest.json` を読み、新しい版があれば「準備」に「studio（このアプリ）」の項目を出して知らせる。「更新する」を押したときだけ、署名を確かめてから入れ、serve を止めてアプリを起動し直す（勝手には入れない。Mac だけ）
  - 設定できている元動画のフォルダ・出力フォルダ・Firebase の鍵も「変える」で選び直せる。出力フォルダは、いまの中身を新しい所に写してから変える（前のものは消さない。新しい所が空のまま変えると、ビューアから動画が消えてしまうため）
  - メニューバーの「準備・確認…」からいつでも開ける
  - 終わらせるのはメニューの「終了」か ⌘Q（依頼の処理中なら聞く）。ターミナルで起動した serve がすでに動いていれば、それを使う
- **ホームはビューア（movie-editer-viewer）と同じ画面**（ビューアのコードと見た目をそのまま使う。データは Firestore でなく serve の `/api/viewer/*`・`/api/sources`・`/api/jobs` から。前の serve では「準備」で movie-editer を更新するよう出す）
  - 一覧：元動画（フォルダごと。「トピックを作る」）・出力一覧・学習。動画名で動画のページへ
  - 動画のページ：トピック（チェックして「カットを作る」、微調整したものは「学習させる」）・カット・学習・依頼。カットのあるトピックとカットのカードの「開く」で編集画面へ（Premiere への書き出し・ショート作りもそこから）
  - 依頼はビューアから出したものも出る。待ちの依頼は「取り消す」。処理中は 3 秒、ほかは 10 秒ごとに見て、終わったら（と 30 秒ごとに）読み直す。上の「準備」で準備の画面、「設定」で設定の画面（接続・再生のやり方・つまみの音・素材のフォルダ。一覧と入れ替わり、「一覧へ」か Esc で戻る）
- 元動画を見ながら、ショート（外した所を飛ばす）と元動画（そのまま。トピックの範囲（カット前の区間の前後 30 秒まで）の終わりで止まる）の 2 通りで再生する。ショートは編集ソフトと同じく区間の切れ目で止まらずにつなぐ（音はトピックの区間の音声を先に読んで切れ目ぴったりに並べて鳴らし、映像は 2 つの動画を入れ替える。音声は serve の `/audio` から。前の serve には無いので、そのときは動画の音で再生する。音声を読めなかったときは読み直し、それでも読めなければ次に再生したときに読み直す。読み終わる前に再生したときは、読めた所から音が出る。音の出力が動かないとき（出力の機器が変わった・スリープから戻った後など）は作り直す）
- 動画編集ソフトのようなタイムライン（目盛り・字幕・映像・音声の波形）で、区間と字幕の長さをドラッグで変える
- 区間と字幕の分割・削除、字幕の文字の直し・分ける・つなぐ・足す
- 再生中・フレーム送りで、字幕の一覧の選択がいまの位置の字幕に付いていく
- 直したカットと字幕を `topic_XX/edit.json` の新しい版として保存する（movie-editer-schema の形を確かめてから）
- 「ショートを作る」で、縦型レイアウト・字幕・BGM・効果音・画像・画面の文字を付けたショートを Premiere のプロジェクト（.prproj）として作る

## 入れ方

GitHub の Releases の「[最新版](https://github.com/keigo-hisazumi/movie-editer-studio/releases/tag/latest)」からダウンロードします。main にマージするたびに自動で置き直すので、いつも同じリンクで最新のアプリが取れます（GitHub にログインした状態で開きます）。

- Mac（Apple シリコン）：[movie-editer-studio-mac.zip](https://github.com/keigo-hisazumi/movie-editer-studio/releases/download/latest/movie-editer-studio-mac.zip)

1 回展開するとアプリが出てきます（Safari では自動で展開されます）。署名していないので、初回は右クリック ▸ 開くで開きます。Windows 版は使わないので書き出していません。

一度入れた後（自動更新の入った版から）は、ダウンロードし直さなくても「準備」の画面の「更新する」で新しい版に上げられます。版は `tauri.conf.json` の「メジャー.マイナー」と書き出しの CI の実行番号（例 `0.2.123`）。更新ファイルは更新用の鍵で署名していて（公開鍵は `tauri.conf.json` の `plugins.updater.pubkey`、秘密鍵は GitHub の Secrets `TAURI_SIGNING_PRIVATE_KEY`・`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）、アプリは署名の合わないものを入れません。

名前を「ME Studio」に変えたときのこと：

- 「更新する」で上げると、アプリの中身は新しくなるが、`/Applications` のファイルの名前は前の「movie-editer studio」のまま（メニューバー・Dock・通知・ウィンドウの名前は「ME Studio」になる）。そのまま使ってよい。Finder で名前を変えてもよく、変えた後に一度開けば、ログイン時の起動も新しい場所に直る
- ログイン時の起動は、起動のたびに `~/Library/LaunchAgents/ME Studio.plist` に書き直す。前の名前の `movie-editer studio.plist` があれば消して移す
- 記録の場所は `~/Library/Logs/ME Studio.log`・`~/Library/Logs/ME Studio/serve.log` に変わる（前の記録は前の名前のフォルダに残る）
- 設定（WebView の保存）とアプリの ID（`identifier`）は変えていないので、設定は残り、フルディスクアクセスなどの許可も名前を変えたことでは外れない
- zip で入れ直すときは、前の「movie-editer studio」を終了してゴミ箱に入れてから入れる（2 つ入れると両方が常駐してしまう）

## 使い方

1. movie-editer でトピックのカットを作る（`/cut`。波形も作られる）。アプリは元動画（`topic_XX/cut.json` の場所）をそのまま再生する
2. アプリを開き、つなぐ serve を設定する
   - 新しい Mac：アプリを `/Applications` に入れて開くと「準備」の画面が出る。上から順に直す（「足りないものをすべて直す」で自動で直せるものをまとめて直す）
   - Mac（movie-editer と同じ PC）：「movie-editer のフォルダ」を選ぶ。アプリが serve を起動して見張り続ける（ターミナルで起動した serve が動いていればそれを使う）。serve の出力は `~/Library/Logs/ME Studio/serve.log`（メニューの「serve の記録を開く」）
   - Mac に本体を常駐させるとき：メニューの「終了」で studio を終わらせてから、movie-editer のフォルダで `.venv/bin/python -m shorts setup service` を実行する。studio を開き、「設定」の「本体（serve）」を「つなぐだけ」にして「つなぐ」を押す（URL は `http://127.0.0.1:8765` のまま）
   - 別の Mac：本体を常駐させた Mac の URL（例 `http://<名前>.local:8765`。`setup service` の終わりに出る）を、「準備」の画面の「つなぐ」か「設定」の「serve の URL」に入れる。movie-editer・Homebrew などは要らない。初めてのとき、macOS がローカルネットワークを使う許可を聞く
   - studio が本体を動かす形に戻すとき：`shorts setup service --remove` で常駐を外し、「設定」の「本体（serve）」を「この Mac の studio が動かす」にする
3. トピックをダブルクリックで開いて直し、保存する（`topic_XX/edit.json` の新しい版になる。前の版は `topic_XX/edits/` に残る。ほかで保存されていたら保存せずに知らせる）
4. 直し終わったら「ショートを作る」を押す（movie-editer の `shorts short <動画パス> <トピックID>` と同じ。効果音・画像を Claude Code に決めてもらうときは serve の依頼になり、終わるのを待つ。Premiere を開き、movie-editer-premiere のパネルを入れておく）

## 動画が再生できないとき

アプリは OS の WebView（Safari と同じ WebKit）の `<video>` で再生します。

- 元動画の再生・コマ送りが重いときは、movie-editer で確認用の動画（H.264・30fps・高さ 960）を作る。あればアプリはそちらを使う

  ```bash
  .venv/bin/python -m shorts proxy <動画パス>
  ```

- アプリだけで再生できるかは、ターミナルで次を実行すると確かめられる（結果はいまのフォルダの `self-check.log` にも書く）

  ```bash
  "/Applications/ME Studio.app/Contents/MacOS/"* --self-check <動画>
  ```

  （「更新する」で ME Studio に上げたアプリは `/Applications/movie-editer studio.app` のままなので、その名前で）

- 一覧からトピックを開けないなど思わぬエラーは、理由を画面に出し、記録にも書く（`~/Library/Logs/ME Studio.log`。画面に場所が出る）

## 操作

再生は「ショート」（外した所を飛ばす）と「元動画」（そのまま）の 2 通りです。

- 共通：`Space` 再生・停止（字幕の文字の入力中以外。日本語入力がオンでも効く）、`←` `→` 1 フレーム（`Shift` で 10 フレーム）、`Return` タイムラインの頭へ、`B` いまの位置で区間と字幕を分割、`Shift` + `Z` タイムラインの全体を表示、`Tab` ショートと元動画の切り替え、`Ctrl`（`⌘`）+ `Z` 取り消し、`Ctrl`（`⌘`）+ `S` 保存（メモは聞かない）
- タイムライン（目盛り・字幕・映像・音声の波形）：位置を動かすのは上の目盛りのクリック・ドラッグだけ。字幕・映像・音声の行をドラッグすると、囲んだ範囲の字幕・映像のクリップをまとめて選び（白い枠。`Shift`・`⌘` を押しながらなら今の選択に足し、クリックで足す・外す）、`Delete` でまとめて消せる（取り消し 1 回で戻る。残す区間は全部は消せない。`Esc` で選ぶのをやめる）。クリップをクリックするとそのクリップだけを選び（字幕なら一覧でも選ぶ）、何も無い所をクリックすると選ぶのをやめる。字幕・映像・音声のクリップの端をドラッグすると長さを変えられる（カーソルが頭は [、終わりは ] になる。隣り合う境目では、マウスがある側のクリップを動かす。映像・音声は残す区間。ショートの表示では後ろが詰まる。字幕をほかの字幕に重ねると、重なった方の字幕の重なる所が削られ、すっぽり重なった字幕は消える）。字幕のクリップをダブルクリックすると、右上の一覧でその字幕の文字を直し始める。ホイールで横にスクロール、`T`（拡大）・`R`（縮小）・`Ctrl`（`⌘`）+ ホイール・右下のつまみで拡大・縮小（ホイールの向きは一般のソフトと逆）、「全体」で全体を表示
- 区間：`[` `]` でいまの区間の頭・終わりをいまの位置に
- 右上の字幕の一覧：文字はいつも入力欄に出ていて、クリック 1 回でその字幕を選んでその場で文字を直せる（選んでいない字幕なら位置をその字幕の頭へ動かし、選んである字幕なら位置は動かさない。入力欄の外（時刻・文字数）のクリックは選ぶだけ。`Return` で確定（日本語入力の変換を確定する `Return` は文字の確定だけで、直し終えるのは次の `Return`）、`Esc` で直す前に戻す。9 文字を超えると文字数が色付きになる）。`I` `O` 選んだ字幕（無ければいま出ている字幕）の頭・終わりをいまの位置に、`/`・「分ける」いまの位置で分ける（文字は直していた欄のカーソルの位置、無ければ長さの比で分ける。カーソルの位置があっていまの位置が字幕の頭か外なら、時刻もカーソルの位置の文字数の比で分ける）、`N` いまの位置に 1 秒の字幕を足す、`Delete` 選んだ字幕を消す、「次とつなぐ」。`H`・「冒頭に置く」選んだ字幕（無ければいま出ている字幕）を冒頭に置く一言にする（ショートを作るとき、その一言を元の場所から外してショートの頭に置く。edit.json の `hook`。トピックに 1 つで、隣の字幕で押すと広げ、印の字幕でもう一度押すと外す。タイムラインで字幕を 2 つ以上選んで押すと、いちばん前の字幕からいちばん後ろの字幕までをまとめて印にする（印は 1 つの範囲なので、間の字幕も入る。同じ範囲でもう一度押すと外す）。印の所は一覧の左とタイムラインに橙で出る。ショートの表示で頭から再生すると、でき上がるショートと同じくその一言から流れる。カットでその一言を外すと印も外れる）。再生中・フレーム送り・タイムラインのクリックで位置が動くと、選んだ字幕（一覧の選択とタイムラインの字幕の枠）がいまの位置の字幕に付いていき、一覧はその行が真ん中に来るようにスクロールする（字幕の無い所では前の字幕のまま。字幕の文字を入力している間は動かさない）
- 動画の上に、いま出ている字幕を重ねて出す（ショートの表示では外した所の字幕は出さない）
- 字幕は元動画のフレームで持つので、あとでカットを直しても元の発話に付いたまま。字幕だけを直して保存した版は `step: captions`、カットも直した版は `step: cut`
- 「ショートを作る」：いまのカットと字幕から、serve が movie-editer の `short` と同じショート（`<動画名>_topic_XX_short_Edit.xml`（縦型レイアウト・BGM・効果音・画像・画面の文字）・`edit.srt`）を `topic_XX/` に作り直し（字幕は Premiere で編集できる字幕トラックにし、画面の文字は自分で一度作った型のプロジェクト `output/_premiere/overlay.prproj` のシーケンスを重ねる（見出し1行目は Premiere で直す）。保存していない変更は先に保存する。BGM・効果音・画像は `cuts.yaml` のそのトピックの項目で、効果音・画像がまだ無ければ serve が Claude Code に決めてもらう。そのときは数分かかる）、Premiere の拡張パネル（[movie-editer-premiere](https://github.com/keigo-hisazumi/movie-editer-premiere)）がそこから Premiere のプロジェクト `<動画名>_topic_XX_short_rNNNN.prproj` を作るのを最長 60 秒待って結果を知らせる。ショートが作成済みならボタンは「ショートを開く」（作った `_short_rNNNN.prproj` を Premiere で開く。Mac だけ）と赤い「ショートを作り直す」の 2 つになり、作り直すは確かめてから作り直す（前に作ったショートのプロジェクトは、同じ版のものも serve が消す。Premiere で仕上げた分も消えるので、残したいときは別の名前で保存しておく）。Premiere が開いていなければ、次に開いたときに作られる（movie-editer の serve がショートの API（`POST /api/v/<動画名>/t/<ID>/short`）を持っている必要がある）

## 技術スタック

- Tauri（WKWebView）
- Rust（serve への HTTP・serve の起動と停止・記録・self-check）
- TypeScript・Vite（画面。フレームワークは使わない）
- Ajv（movie-editer-schema の EditDoc の検査。ビルドのときに検査の関数を作る）
- Vitest・jsdom（テスト）
- GitHub Actions・GitHub Releases（Mac のアプリの書き出しと配布）

## 開発

### 必要な環境

- Node.js 22
- Rust（stable）
- Tauri の前提（Mac は Xcode の Command Line Tools。CI の Lint・テストは Linux で `libwebkit2gtk-4.1-dev` など）

### コマンド

```bash
npm ci
npm run tauri dev       # アプリを開発用に起動する（画面は書き換えるとすぐ反映）
npm run tauri build     # アプリを書き出す
npm test                # 画面のテスト（Vitest）
npm run type-check      # 型チェック
npm run build           # 画面だけをビルドする
cd src-tauri && cargo test && cargo clippy --all-targets   # アプリ側のテストと Lint
```

## ディレクトリ構成

```text
src/
  main.ts            一覧と編集画面の切り替え・閉じる前の確かめ・思わぬエラーの記録
  selfcheck.ts       --self-check（書き出したアプリで動画を再生できるか）
  editor/editor.ts   編集画面（再生・字幕の一覧・キー・保存・書き出し）
  editor/track.ts    下のタイムライン（canvas）
  editor/player.ts   動画の再生（<video> を 2 つ入れ替える・音は Web Audio で区間の順に鳴らす）
  lib/plan.ts        再生の並び（区間を再生する順に）
  lib/timeline.ts    区間と字幕のフレームの計算（movie-editer の shorts/edit.py と同じ数え方）
  lib/api.ts         serve の API
  lib/native.ts      Rust 側に頼むこと
  ui/home.ts         ホーム（設定（接続・再生）・常駐の様子と、ビューアと同じ一覧）
  ui/prepare.ts      「準備」の画面（起動時の確かめの項目と直すボタン）
  ui/pages.ts        ビューアと同じ一覧・動画のページ（movie-editer-viewer の描画を使う）と、依頼を出す・取り消す・開く
  ui/scope-css.ts    ビューアの style.css をホームの中だけに効かせる
src-tauri/
  src/lib.rs         serve への HTTP・メニューバー・画面を隠す・終わる・通知・記録・self-check の入口
  src/serve.rs       serve の起動と停止・出力の記録（serve.log）
  src/service.rs     常駐：serve の見張り（落ちたら起動し直す・/api/status・依頼が終わったか）と設定（service.json）。つなぐだけのときは本体を見るだけ
  src/power.rs       常駐している間 Mac をスリープさせない（IOPMAssertion）
  src/setup.rs       起動時の確かめ（Homebrew など・shorts doctor）と直し（brew・clone・shorts setup）・外付けのドライブ待ち
  src/selfcheck.rs   self-check の HTTP サーバー（Range 対応）
  tauri.conf.json    アプリの設定（ウィンドウ・CSP・書き出し）
  Info.plist         書き出すときに足す Mac の設定（ローカルネットワークを使う理由・LAN の中の http）
tests/               画面のテスト（serve と再生は偽物に差し替える）
tests/data/          self-check で再生する動画
```

## デプロイ

- `.github/workflows/build.yml` が main への push のたびに Mac（Apple シリコン）の .app を書き出し、`--self-check` で動画を再生できるか確かめる（PR では待ち時間を減らすため書き出さない。`build.yml` 自身を変える PR だけは書き出す。PR のブランチで書き出したいときは Actions の「Build」の「Run workflow」で動かす）
- GitHub 側の Mac 不足で書き出しが始まらずに失敗したときは、`.github/workflows/mac-runner-retry.yml` が 5 分・15 分・30 分の間隔で最大 3 回まで自動でやり直す（ビルドの失敗や取り消しはやり直さない。3 回やり直しても始まらなければ「Mac Runner Retry」が失敗になる）
- main への push（マージ）のときは、Releases の「最新版」（タグ `latest`）の `movie-editer-studio-mac.zip` を置き直す（前に置いていた `movie-editer-studio-windows.zip` は消す）

## 開発ルール

[`AGENTS.md`](./AGENTS.md)（正本）を参照してください。

## ライセンス

MIT
