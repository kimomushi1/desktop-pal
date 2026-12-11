# Desktop Pal

Desktop Palは、デスクトップを歩き回り、開いているウィンドウのふちに飛び乗る3Dキャラクターです。通常版ではカーソルや画面の動きに反応し、音楽に合わせて踊ります。Lite版では歩行とウィンドウ上での動きに機能を絞っています。

| | 通常版 | Lite版 |
| --- | --- | --- |
| 対象OS | macOS。システム音の取得はmacOS 13以降 | macOS Appleシリコン、Windows 10／11（64bit） |
| キャラクター | 標準の丸いGLB、MMD（PMX／PMD）、VRM 0.x／1.0 | 持ち込みのMMD（PMX／PMD）、VRM 0.x／1.0 |
| 主な操作 | カーソルへの反応、つつく・つかむ、複数キャラの交流、ダンス、ローカルAIとの会話 | 歩く・飛び乗る・座る、キャラの切り替え、ログイン時に起動 |

ソースコードと通常版の標準キャラクターを含むリポジトリです。モデルの作者が再配布を許可していないMMD・VRM・音声データは含めていません。詳しい動作、保存先、開発時の確認項目は [仕様書](SPECIFICATION.md) を参照してください。

## ソースを取得する

[Node.jsのLTS版](https://nodejs.org/) をインストールしたあと、リポジトリをcloneします。全ソースは `desktop-pal-source.zip` に入っているため、展開してから依存関係を入れます。

```bash
git clone https://github.com/kimomushi1/desktop-pal.git
cd desktop-pal
unzip -o desktop-pal-source.zip
npm install
```

Windows PowerShellでは、cloneしたフォルダで次を実行します。

```powershell
Expand-Archive -LiteralPath .\desktop-pal-source.zip -DestinationPath .\ -Force
npm.cmd install
```

Node.jsにはnpmも含まれています。MMD・VRMモデルを別途用意しなくても、通常版は同梱の標準キャラクターで起動できます。

## 通常版を起動する

リポジトリのルートで実行します。

```bash
npm install
npm run build:renderer
npm start
```

`npm start` は `assets/character.glb` の丸いキャラで起動します。終了や大きさの変更はメニューバーのアイコンから行えます。

| 操作 | 動作 |
| --- | --- |
| カーソルを近づける | びっくりして逃げます。普段はクリックが下のアプリに届きます。 |
| Caps Lockをオンにする | 触れるモードになります。キャラをクリックするとつつけて、ドラッグするとつかめます。メニューからも切り替えられます。 |
| 「今すぐウィンドウに乗る」 | 上に立つ余白があり、手前のウィンドウに隠れていないふちに向かいます。「乗れるふちを表示（確認用）」で候補を確認できます。 |
| 触れるモードでFinderのファイルをドロップする | 「ファイルを食べる」がオンなら、キャラがファイルを運んでゴミ箱に移します。運んでいる途中につつくかつかむと取り消せます。 |
| 別のターミナルでもう1体を起動する | 同じMac上で、キャラ同士がおしゃべりしたり、おにごっこをしたりします。 |

### 画面の動きと音楽への反応

画面の動きやシステム音を取得するには、macOSの「システム設定 → プライバシーとセキュリティ → 画面とシステムオーディオ録画」で、許可を求められた起動元（ターミナルなど）を許可します。許可後は起動元を終了して開き直します。自律歩行やカーソルから逃げる動作は画面収録を許可しなくても利用できます。

システム音が取れない場合は、メニューの「音の聞き方 → マイク」に切り替えるか、`npm run start:mic` で起動します。マイクを使うときは別途マイクの許可が必要です。

## MMD・VRMモデルを使う

通常版では、モデルとテクスチャをキャラごとのフォルダに入れます。フォルダ名が起動時の指定名になります。

```text
assets/
  mmd/
    my-mmd/
      character.pmx
      tex/
  vrm/
    my-vrm/
      character.vrm
```

```bash
npm run mmd -- my-mmd
npm run vrm -- my-vrm
npm start -- --pmx="/path/to/character.pmx"
npm start -- --vrm="/path/to/character.vrm"
```

`npm run mmd` と `npm run vrm` は、名前を省略するとそれぞれ一覧の先頭を選びます。VRMは `assets/vrm/` にファイルを直接置くこともできます。モデル、テクスチャ、音声モデルは各作者の利用条件に従い、再配布許可のあるものだけを公開してください。

## 通常版で会話する

[Ollama](https://ollama.com/) をインストールしてバックグラウンドで起動し、会話モデルを取得します。

```bash
ollama pull qwen3.5:4b
npm run start:ai
npm run vrm:ai -- my-vrm
```

文字で話しかけるには `Control + Option + T` かメニューの「話しかける…」を使います。起動ログに登録できたショートカットが表示されます。別のモデルを使う場合は `--ai-model=<Ollamaのモデル名>` を渡します。

- **マイクで話しかける**。whisper.cppをインストールし、`npm run setup:mic` で認識モデルを取得します。AIモードで起動し、`Control + Option` を押しながら話して、離すと認識が始まります。
- **キャラの返事を音声で聞く**。Open JTalkと日本語辞書を用意し、キャラのモデルファイルと同じフォルダに `.htsvoice` を置きます。声の有無にかかわらず、返事は吹き出しに表示されます。
- **天気を聞く**。「今日の天気は？」などと話しかけるとOpen-Meteoから予報を取得します。場所の初期値は東京で、メニューの「天気の場所」から変更できます。

## Lite版を起動・ビルドする

### Windowsでソースから起動する

1. Windows 10／11（x64）に [Node.jsのLTS版](https://nodejs.org/) をインストールします。npmはNode.jsと一緒に入ります。
2. ソース一式を展開し、`lite` フォルダがあるプロジェクトのルートでPowerShellを開きます。初回の依存関係の取得にはインターネット接続が必要です。
3. 以下を実行します。`node --version` と `npm.cmd --version` で、それぞれバージョンが表示されることを確認します。

```powershell
node --version
npm.cmd --version
Set-Location .\lite
npm.cmd install
npm.cmd run build:renderer
New-Item -ItemType Directory -Path .\models -Force | Out-Null
```

4. `.vrm`、`.pmx`、`.pmd` のいずれかを `lite\models\` に置き、同じPowerShellで `npm.cmd start` を実行します。MMDはテクスチャを含めてフォルダごとコピーしてください。
5. タスクバー右下の通知領域から「Desktop Pal Lite」を開きます。キャラが出ないときは「キャラ → ファイルから選ぶ…」でモデルを指定します。歩き回らせるだけなら「ウィンドウに乗る」をオフにできます。

### Windowsでビルド済みアプリを起動する

配布ZIPを入手済みの場合は、フォルダごと展開して `models\` にモデルを置き、隣の `Desktop Pal Lite.exe` をダブルクリックします。この手順はNode.jsやnpmのセットアップを省略できます。

### macOSでソースから起動する

```bash
cd lite
npm install
npm run build:renderer
npm start
```

Lite版はMMDまたはVRMモデルを使います。`lite/models/` に自分のモデルを置くか、初回起動時の案内からファイルを選んでください。MMDはテクスチャを含めてフォルダごと置きます。配布版では、`.app` と同じ階層にある `models/` を使えます。

### 配布パッケージを作成する

| コマンド（`lite/` で実行） | 出力先 |
| --- | --- |
| `npm run dist -- mac` | `lite/dist/Desktop Pal Lite (Mac)/` |
| `npm.cmd run dist -- win`（WindowsのPowerShell） | `lite/dist/Desktop Pal Lite (Windows)/` |
| `npm run dist` | 上記の両方 |

配布パッケージには手順書とモデルを置くためのフォルダが入ります。パッケージング前に `npm run build:renderer`（WindowsのPowerShellでは `npm.cmd run build:renderer`）を実行してください。

## 開発時の確認

- 通常版のルートで `npm test` を実行すると画面差分検出の単体テストが走ります。
- 通常版のルートで `npm run check:ai` を実行すると、Ollamaへの接続や会話などを確認し、結果を `test-results/ai-check.md` に保存します。
- Rendererを変更したら、該当する版のディレクトリで `npm run build:renderer` を実行します。Electronが読み込むのは生成された `renderer/bundle.js` です。
