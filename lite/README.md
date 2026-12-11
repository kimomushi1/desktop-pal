# Desktop Pal Lite

デスクトップを自由に歩いて、ウィンドウの上に乗ったり座ったりするだけの軽量版です。AI・天気・吹き出し・遊びはありません。

- 対応モデル: MMD（.pmx / .pmd）、VRM（.vrm、0.x / 1.0）
- 対応 OS: macOS（Apple シリコン）、Windows 10 / 11（64bit）

## 配布用のアプリを作る

```bash
npm install
npm run dist          # dist/ に Mac 版と Windows 版の両方
npm run dist -- mac   # Mac 版だけ
npm run dist -- win   # Windows 版だけ
```

`dist/Desktop Pal Lite (Mac)/` と `dist/Desktop Pal Lite (Windows)/` をそれぞれ zip にして配ればそのまま使えます（中に説明書と空の models フォルダが入っています）。

## 開発

```bash
npm install
npm run build:renderer   # renderer/app.js → renderer/bundle.js
npm start                # models/ の中のモデルで起動
```

## しくみ

- 全画面の透明でクリックを通すウィンドウにキャラを描く（three.js、正投影で 1 単位 = 1px）
- ほかのアプリのウィンドウ位置: Mac は JavaScript for Automation（CGWindowList）、Windows は PowerShell から Win32 API（EnumWindows + DWM の枠）
- モデルは `palasset://` という専用 URL で、モデルのフォルダの中だけを読む
- 人型の動き（歩く・飛び乗る・ふちに座る・落ちる・まばたき）は MMD と VRM で共通（renderer/rig-human.js）
- 設定（キャラ・大きさ・ウィンドウに乗る・動き）はユーザーデータのフォルダに保存
