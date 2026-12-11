// 配布用にパッケージする: node scripts/dist.js [mac|win|all]
// できあがり: dist/Desktop Pal Lite (Mac)/  と  dist/Desktop Pal Lite (Windows)/
const path = require('path');
const fs = require('fs');
const { packager } = require('@electron/packager');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist');
const which = process.argv[2] || 'all';
let electronVersion = '33.4.11';
try { electronVersion = require('electron/package.json').version; } catch {}

const README_MODELS = `ここに MMD（.pmx / .pmd）か VRM（.vrm）のモデルを入れてください。

・1 キャラ = 1 フォルダ。フォルダ名がメニューに出る名前になります
    models/
      ミク/
        初音ミク.pmx
        tex/ …（テクスチャはモデルと同じ場所に、フォルダごと）
      アリシア/
        AliciaSolid.vrm
・.vrm はファイルを直接置いても OK です
・モデルの利用規約（再配布・改変・利用範囲など）は、それぞれのモデルの規約に従ってください
`;

const common = {
  dir: ROOT,
  name: 'Desktop Pal Lite',
  appVersion: require('../package.json').version,
  electronVersion,
  asar: true,
  overwrite: true,
  prune: false,
  out: path.join(OUT, '.build'),
  ignore: [/^\/assets\/icon\.(ico|icns)$/, /^\/node_modules/, /^\/models/, /^\/dist/, /^\/scripts/, /^\/renderer\/app\.js$/, /^\/renderer\/rig-human\.js$/, /^\/README/, /^\/package-lock\.json$/],
};

async function build(platform, arch, folder, readme) {
  const [src] = await packager({ ...common, platform, arch, icon: path.join(ROOT, 'assets', 'icon') });
  const dest = path.join(OUT, folder);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.renameSync(src, dest);
  // 不要なファイルを消す
  for (const f of ['LICENSES.chromium.html', 'version']) fs.rmSync(path.join(dest, f), { force: true });
  // Windows: 日本語と英語以外の言語ファイルを消して軽くする
  const loc = path.join(dest, 'locales');
  if (fs.existsSync(loc)) for (const f of fs.readdirSync(loc)) if (!/^(ja|en-US)\.pak$/.test(f)) fs.rmSync(path.join(loc, f));
  fs.mkdirSync(path.join(dest, 'models'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'models', 'ここにモデルを入れる.txt'), README_MODELS);
  fs.writeFileSync(path.join(dest, 'はじめにお読みください.txt'), readme);
  console.log('できました:', dest);
  return dest;
}

const MAC_README = `Desktop Pal Lite（Mac 版 / Apple シリコン M1〜）

デスクトップを自由に歩いて、ウィンドウの上に乗ったり座ったりするキャラクターです。
MMD（.pmx / .pmd）と VRM（.vrm）のモデルに対応しています。

■ はじめかた
1. models フォルダにモデルをフォルダごと入れる（中の説明を見てください）
2. 「はじめに実行.command」をダブルクリック（最初の 1 回だけ）
   ・「開発元を確認できません」と出たら、右クリック →「開く」→「開く」
   ・ネットから落としたアプリを開けるようにする設定をして、Desktop Pal Lite を起動します
3. 2 回目からは「Desktop Pal Lite.app」をダブルクリック

■ 使いかた
・メニューバーのアイコンから: キャラの切り替え / 大きさ / ウィンドウに乗る / ログイン時に起動 / 終了
・キャラはクリックを邪魔しません（キャラの上もそのまま下のアプリをクリックできます）
・models フォルダは「Desktop Pal Lite.app」と同じ場所に置いたままにしてください

■ 動作環境
macOS 12 以降 / Apple シリコン（M1・M2・M3…）
`;

const WIN_README = `Desktop Pal Lite（Windows 版 / 64bit）

デスクトップを自由に歩いて、ウィンドウの上に乗ったり座ったりするキャラクターです。
MMD（.pmx / .pmd）と VRM（.vrm）のモデルに対応しています。

■ はじめかた
1. このフォルダごと好きな場所に置く（zip のままでは動きません。必ず展開してから）
2. models フォルダにモデルをフォルダごと入れる（中の説明を見てください）
3. 「Desktop Pal Lite.exe」をダブルクリック
   ・「Windows によって PC が保護されました」と出たら「詳細情報」→「実行」

■ 使いかた
・タスクバー右下（^ の中）のアイコンをクリックすると: キャラの切り替え / 大きさ / ウィンドウに乗る / ログイン時に起動 / 終了
・キャラはクリックを邪魔しません（キャラの上もそのまま下のアプリをクリックできます）

■ 動作環境
Windows 10 / 11（64bit）
`;

const MAC_FIRST = `#!/bin/bash
# 最初の 1 回だけ: ダウンロードしたアプリを開けるようにして起動する
cd "$(dirname "$0")"
APP="Desktop Pal Lite.app"
xattr -cr "$APP" 2>/dev/null
xattr -cr models 2>/dev/null
codesign --force --deep --sign - "$APP" >/dev/null 2>&1
open "$APP"
echo "Desktop Pal Lite を起動しました。このウィンドウは閉じて大丈夫です。"
`;

(async () => {
  if (which === 'mac' || which === 'all') {
    const dest = await build('darwin', 'arm64', 'Desktop Pal Lite (Mac)', MAC_README);
    // Mac でビルドしたときは、その場で署名（アドホック）しておく
    if (process.platform === 'darwin') {
      try {
        require('child_process').execFileSync('codesign', ['--force', '--deep', '--sign', '-', path.join(dest, 'Desktop Pal Lite.app')]);
      } catch (e) {
        console.log('署名をスキップしました:', e.message);
      }
    }
    const f = path.join(dest, 'はじめに実行.command');
    fs.writeFileSync(f, MAC_FIRST);
    fs.chmodSync(f, 0o755);
  }
  if (which === 'win' || which === 'all') await build('win32', 'x64', 'Desktop Pal Lite (Windows)', WIN_README);
  fs.rmSync(path.join(OUT, '.build'), { recursive: true, force: true });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
