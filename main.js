const {
  app,
  BrowserWindow,
  screen,
  desktopCapturer,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  systemPreferences,
  shell,
  powerMonitor,
  protocol,
  net,
  session,
  globalShortcut,
} = require('electron');

// システムの音（スピーカーから出ている音）を取れるようにする（macOS 13 以降）
// --no-system-audio を付けて起動すると、この仕組みを使わずマイクで音を聞く
const NO_SYSTEM_AUDIO = process.argv.includes('--no-system-audio');
if (!NO_SYSTEM_AUDIO) {
  app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
}
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const { pathToFileURL } = require('url');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { MotionDetector } = require('./motion');
const { createVoice } = require('./voice');
const { createAi } = require('./ai');
const { createStt } = require('./stt');

// ---- 設定 ----
const settings = {
  watchMotion: true, // 画面の動きに反応する
  avoidCursor: true, // カーソルから逃げる
  size: 130, // キャラの高さ(px)
  ridePlatforms: true, // ウィンドウの上に乗る
  eatFiles: true, // 触れるモード中、ファイルをドロップすると食べてゴミ箱へ
  showPlatforms: false, // 確認用: 見つけたウィンドウと乗れるふちを表示
  dance: true, // 音楽に合わせて踊る
  audioSource: NO_SYSTEM_AUDIO ? 'mic' : 'system', // 'system'（システムの音） / 'mic'（マイク）
  soloPlay: true, // ひとり遊び（ボール・なわとび・おえかき）
  battery: true, // バッテリーの残量・充電に反応する
  voice: true, // 声を出す（声のあるキャラだけ）
  chatter: true, // 自分から話しかける（--ai のときだけ）
  quality: 'light', // 'light'（軽さ優先: 30fps・等倍解像度・動きの確認 1.5 秒ごと） / 'smooth'（なめらか: 60fps・高解像度）
};
let audioStatus = '';
// ---- 使うモデル（npm run start:mmd で MMD の人型モデル） ----
// 例: electron . --model=mmd            → assets/mmd/ の中の .pmx / .pmd を自動で探す
//     electron . --model=mmd --pmx=/path/to/model.pmx
const argVal = (name) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
// 起動時の引数のうち「--」で始まらないもの（例: npm run mmd -- miku の miku）
const plainArgs = process.argv.slice(process.defaultApp ? 2 : 1).filter((a) => !a.startsWith('-') && a !== '.');
const CHARA_ARG = argVal('chara') || plainArgs[0] || null;
// --model=vrm（npm run vrm）なら assets/vrm/、それ以外でキャラ名などの指定があれば assets/mmd/
const MODEL_KIND = argVal('model') === 'vrm' || argVal('vrm') ? 'vrm' : argVal('model') === 'mmd' || CHARA_ARG || argVal('pmx') ? 'mmd' : 'glb';
const MMD_ROOT = path.join(__dirname, 'assets', 'mmd');
const ROOTS = { mmd: MMD_ROOT, vrm: path.join(__dirname, 'assets', 'vrm') };
const EXT = { mmd: /\.(pmx|pmd)$/i, vrm: /\.vrm$/i };
function findModel(dir, re) {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && re.test(e.name)) return p;
    }
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(path.join(dir, e.name)).isDirectory())) {
        const found = findModel(path.join(dir, e.name), re);
        if (found) return found;
      }
    }
  } catch (_) {}
  return null;
}
// assets/mmd/・assets/vrm/ の中のフォルダ1つ = キャラ1人（フォルダ名で呼び分ける）。.vrm はファイルを直接置いてもOK
function listCharas(kind) {
  const out = [];
  const root = ROOTS[kind];
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(root, e.name);
      const isDir = e.isDirectory() || (e.isSymbolicLink() && fs.statSync(full).isDirectory());
      if (isDir) {
        const file = findModel(full, EXT[kind]);
        if (file) out.push({ name: e.name, file, kind });
      } else if (EXT[kind].test(e.name)) {
        out.push({ name: path.parse(e.name).name, file: full, kind });
      }
    }
  } catch (_) {}
  out.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  return out;
}
const listMmdCharas = () => listCharas('mmd');
function pickChara(kind, name) {
  const list = listCharas(kind);
  if (!list.length) return null;
  if (!name) return list[0];
  const n = name.normalize('NFC').toLowerCase();
  return (
    list.find((c) => c.name.normalize('NFC').toLowerCase() === n) ||
    list.find((c) => c.name.normalize('NFC').toLowerCase().includes(n)) || // 名前の一部でもOK
    null
  );
}
let pmxPath = null; // 使うモデルのファイル（.pmx / .pmd / .vrm）
let charaName = null;
if (MODEL_KIND !== 'glb') {
  const kind = MODEL_KIND;
  const label = kind === 'vrm' ? 'VRM' : 'MMD';
  const given = argVal(kind === 'vrm' ? 'vrm' : 'pmx');
  if (given) {
    pmxPath = path.resolve(given);
    charaName = path.basename(path.dirname(pmxPath));
  } else {
    const c = pickChara(kind, CHARA_ARG);
    if (!c && CHARA_ARG) {
      const names = listCharas(kind).map((x) => x.name);
      console.error(`「${CHARA_ARG}」というキャラが assets/${kind}/ にありません。` + (names.length ? `使えるのは: ${names.join(', ')}` : ''));
    }
    const chosen = c || (CHARA_ARG ? null : pickChara(kind, null));
    if (chosen) {
      pmxPath = chosen.file;
      charaName = chosen.name;
    }
  }
  if (!pmxPath || !fs.existsSync(pmxPath)) {
    console.error(`${label} のモデルが見つかりません。assets/${kind}/<キャラ名>/ にモデルを置いてください。丸いキャラで起動します。`);
    pmxPath = null;
    charaName = null;
  } else {
    console.log(`${label} キャラ「${charaName}」で起動します（${path.basename(pmxPath)}）`);
  }
}
const modelKindOf = (file) => (/\.vrm$/i.test(file) ? 'vrm' : 'mmd');

// 別のキャラで起動し直す
function relaunchAs(name, kind = 'mmd') {
  const extra = process.argv.slice(process.defaultApp ? 2 : 1).filter((a) => a.startsWith('--') && !/^--(chara|model|pmx|vrm)=/.test(a));
  const args = [...(process.defaultApp ? [process.argv[1]] : []), ...extra, ...(name ? [`--model=${kind}`, `--chara=${name}`] : [])];
  if (process.env.PAL_WRAPPER) {
    // scripts/run.js から起動したときは、run.js に起動し直してもらう（ログの絞り込みを続けるため）
    process.stdout.write('__PAL_RELAUNCH__ ' + JSON.stringify(args.slice(process.defaultApp ? 1 : 0)) + '\n');
    app.exit(75);
    return;
  }
  app.relaunch({ args });
  app.exit(0);
}
// MMD のモデルとテクスチャを renderer に渡すための専用 URL（palasset://model/…）
protocol.registerSchemesAsPrivileged([
  { scheme: 'palasset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);
function registerModelProtocol() {
  if (!pmxPath) return;
  const root = path.dirname(pmxPath);
  protocol.handle('palasset', (req) => {
    const u = new URL(req.url);
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep) && file !== root) return new Response('forbidden', { status: 403 });
    if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}
// 声（キャラのフォルダに .htsvoice があるときだけ）
const voice = createVoice({ appDir: __dirname, charaDir: pmxPath ? path.dirname(pmxPath) : null });
if (voice.info.htsvoice) console.log(voice.info.enabled ? `声: ${voice.info.htsvoice}` : `声: ${voice.info.reason}`);
ipcMain.handle('voice-info', () => voice.info);
ipcMain.handle('tts', (_e, text) => (settings.voice ? voice.synth(String(text).slice(0, 200)) : null));

// おしゃべり（--ai を付けて起動したときだけ。モデルは --ai-model=… で変更）
const AI_ON = process.argv.includes('--ai');
const AI_MODEL = argVal('ai-model') || 'qwen3.5:4b';
const ai = createAi({ enabled: AI_ON, model: AI_MODEL, appDir: __dirname, userDataDir: app.getPath('userData') });
// 話しかけるショートカット。--ai-key=Control+Alt+K のように変えられる。
// 使えなかったら（ほかのアプリが使っていたら）次の候補を試す
const AI_KEYS = [argVal('ai-key'), 'Control+Alt+T', 'Control+Alt+Shift+T', 'Control+Alt+M'].filter(Boolean);
let AI_KEY = null;
const keyLabel = (k) => k.replace('Control', 'control').replace('Alt', 'option').replace('Shift', 'shift').replace('Command', 'command').replace(/\+/g, ' + ');
ipcMain.handle('ai-info', () => ai.info);
ipcMain.handle('ai-reply', (_e, text, ctx) => ai.reply(String(text).slice(0, 300), ctx || {}));
const stt = createStt({ appDir: __dirname });
ipcMain.handle('stt-info', () => stt.info);
ipcMain.handle('stt', (_e, wav) => stt.transcribe(wav));
ipcMain.handle('ai-peer-line', (_e, o) => ai.peerLine(o || {}));
ipcMain.handle('ai-chatter', (_e, ctx) => (settings.chatter ? ai.chatter(ctx || {}) : null));

// 話しかける入力欄（キャラの頭の上に出る小さなウィンドウ）
let chatWin = null;
let chatMode = 'talk'; // 'talk' | 'city'
function openChatInput(mode = 'talk') {
  chatMode = mode;
  if (chatWin && !chatWin.isDestroyed()) {
    chatWin.webContents.send('chat-mode', mode, ai.info.city);
    chatWin.show();
    chatWin.focus();
    return;
  }
  const w = 320, h = 46;
  const r = charRect || { x: overlay.width / 2, y: overlay.height / 2, w: 0, h: 0 };
  let x = Math.round(overlay.x + r.x + r.w / 2 - w / 2);
  let y = Math.round(overlay.y + r.y - h - 40);
  const wa = (display || screen.getPrimaryDisplay()).workArea;
  x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - w - 8, x));
  y = Math.max(wa.y + 8, Math.min(wa.y + wa.height - h - 8, y));
  chatWin = new BrowserWindow({
    x, y, width: w, height: h,
    frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true,
    hasShadow: false, show: false, fullscreenable: false,
    webPreferences: { preload: path.join(__dirname, 'chat-preload.js'), contextIsolation: true },
  });
  chatWin.setAlwaysOnTop(true, 'screen-saver');
  chatWin.loadFile(path.join(__dirname, 'renderer', 'chat.html'));
  chatWin.once('ready-to-show', () => {
    chatWin.webContents.send('chat-mode', mode, ai.info.city);
    chatWin.show();
    chatWin.focus();
    app.focus({ steal: true });
  });
  chatWin.on('blur', () => chatWin && !chatWin.isDestroyed() && chatWin.close());
  chatWin.on('closed', () => (chatWin = null));
}
ipcMain.on('chat-submit', (_e, text) => {
  if (chatWin && !chatWin.isDestroyed()) chatWin.close();
  text = String(text || '').trim();
  if (!text) return;
  if (chatMode === 'city') {
    ai.setCity(text);
    if (win && !win.isDestroyed()) win.webContents.send('user-chat', `${text}の天気はどう？`);
    if (tray) buildMenu();
    return;
  }
  if (win && !win.isDestroyed()) win.webContents.send('user-chat', text);
});
ipcMain.on('chat-cancel', () => chatWin && !chatWin.isDestroyed() && chatWin.close());

ipcMain.handle('model-info', () =>
  pmxPath
    ? { kind: modelKindOf(pmxPath), name: charaName, url: 'palasset://model/' + encodeURIComponent(path.basename(pmxPath)) }
    : { kind: 'glb', name: argVal('name') || 'ピンク' }
);

const platInfo = { windows: -1, segments: 0, error: '' };
const CURSOR_INTERVAL_MS = 16; // カーソル位置の送信間隔
const MOTION_INTERVAL_MS = 500; // 画面キャプチャの間隔
const THUMB_WIDTH = 240; // 動き検出用キャプチャの横幅(px)

let win = null;
let tray = null;
let display = null;
let charRect = null; // キャラの位置(ウィンドウ座標)。動き検出から除外する
let motionBusy = false;

// ---- 触れるモード（CapsLock中はカーソルから逃げず、クリック・つかんで移動ができる）----
const input = { caps: false, mouseDown: false, helperOk: false };
let touchManual = false; // メニューから手動でオンにした場合
let clickable = false;
let inputHelper = null;
const touchMode = () => input.caps || touchManual;
const detector = new MotionDetector();

function screenPermission() {
  if (process.platform !== 'darwin') return 'granted';
  return systemPreferences.getMediaAccessStatus('screen');
}

// オーバーレイ（このウィンドウ）の実際の位置。macOS が指定どおりに置かないことがあるので、
// 「作業領域」ではなく実際の位置を使って、画面の座標とキャラの座標を変換する
let overlay = { x: 0, y: 0, width: 0, height: 0 };
function updateOverlayBounds() {
  if (!win || win.isDestroyed()) return;
  overlay = win.getContentBounds();
}

function createWindow() {
  display = screen.getPrimaryDisplay();
  const wa = display.workArea;

  win = new BrowserWindow({
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: wa.height,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    enableLargerThanScreen: true,
    acceptFirstMouse: true, // 非アクティブでも1回目のクリックを受け取る
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true); // クリックはすべて下のアプリへ
  win.setContentProtection(true); // 自分自身をスクリーンキャプチャに写さない
  // 指定した位置に置き直して、実際の位置を記録する
  win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  updateOverlayBounds();
  win.on('move', () => { updateOverlayBounds(); sendSettings(); });
  win.on('resize', () => { updateOverlayBounds(); sendSettings(); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.webContents.on('did-finish-load', () => {
    sendSettings();
  });
}

function sendInput() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('input', { touch: touchMode(), mouseDown: input.mouseDown });
}

function setClickable(v) {
  v = !!v && touchMode();
  if (v === clickable || !win || win.isDestroyed()) return;
  clickable = v;
  win.setIgnoreMouseEvents(!v); // キャラの上にいるときだけクリックを受け取る
}

// macOS 標準の JavaScript for Automation で次を監視する（追加の許可は不要）
//  I c,b : CapsLock / マウスボタンの状態（変化したとき）
//  K / E / Z : キーを押した / Enter / ⌘Z（キーの中身は読まず、押された事実だけ）
//  W [...] : 画面上のウィンドウの位置（変化したとき）
function helperScript() {
  return `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
var PID = ${process.pid};
var last = '', lastW = '', n = 0;
var keysOk = true, winsOk = true;
var lastKeyS = 0, enterDown = false, zDown = false;
var pttSince = 0, ptt = 0, pttBlock = false;
try { lastKeyS = $.CGEventSourceSecondsSinceLastEventType(0, 10); } catch (e) { keysOk = false; console.log('X keys ' + e); }
while (true) {
  var f = $.NSEvent.modifierFlags;
  var caps = (f & 65536) ? 1 : 0;
  var b = ($.NSEvent.pressedMouseButtons & 1) ? 1 : 0;
  var s = caps + ',' + b;
  if (s !== last) { last = s; console.log('I ' + s); }
  if (keysOk) {
    try {
      var ks = $.CGEventSourceSecondsSinceLastEventType(0, 10);
      var typed = ks < lastKeyS;
      if (typed) console.log('K');
      lastKeyS = ks;
      // 声で話しかける: control + option を押している間（ほかのキーを押したらやめる）
      var co = (f & 262144) && (f & 524288) && !(f & 131072) && !(f & 1048576);
      if (co) {
        if (typed) { pttBlock = true; if (ptt) { ptt = 0; console.log('PC'); } }
        if (!pttSince) pttSince = Date.now();
        if (!ptt && !pttBlock && Date.now() - pttSince > 350) { ptt = 1; console.log('P1'); }
      } else {
        pttSince = 0; pttBlock = false;
        if (ptt) { ptt = 0; console.log('P0'); }
      }
      var en = $.CGEventSourceKeyState(0, 36) || $.CGEventSourceKeyState(0, 76);
      if (en && !enterDown) console.log('E');
      enterDown = !!en;
      var z = $.CGEventSourceKeyState(0, 6) && (f & 1048576);
      if (z && !zDown) console.log('Z');
      zDown = !!z;
    } catch (e) { keysOk = false; console.log('X keys ' + e); }
  }
  if (winsOk && (n++ % 5) === 0) {
    try {
      var arr = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0)));
      var out = [];
      for (var i = 0; i < arr.length; i++) {
        var w = arr[i];
        if (w.kCGWindowLayer !== 0 || w.kCGWindowOwnerPID === PID) continue;
        if (w.kCGWindowAlpha !== undefined && w.kCGWindowAlpha < 0.05) continue;
        var r = w.kCGWindowBounds;
        if (!r || r.Width < 120 || r.Height < 60) continue;
        out.push([w.kCGWindowNumber, Math.round(r.X), Math.round(r.Y), Math.round(r.Width), Math.round(r.Height)]);
      }
      var js = JSON.stringify(out);
      if (js !== lastW) { lastW = js; console.log('W ' + js); }
    } catch (e) { winsOk = false; console.log('X wins ' + e); }
  }
  delay(0.02);
}`;
}

function startInputHelper() {
  if (process.platform !== 'darwin') return;
  inputHelper = spawn('osascript', ['-l', 'JavaScript', '-e', helperScript()]);
  let buf = '';
  const onData = (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line === 'P1' || line === 'P0' || line === 'PC') {
        if (AI_ON && win && !win.isDestroyed()) win.webContents.send('ptt', line === 'P1' ? 'start' : line === 'P0' ? 'stop' : 'cancel');
        continue;
      }
      if (line === 'K' || line === 'E' || line === 'Z') {
        if (win && !win.isDestroyed()) win.webContents.send('key', line);
        continue;
      }
      if (line.startsWith('W ')) {
        try {
          updateOverlayBounds();
          const list = JSON.parse(line.slice(2)).map(([id, x, y, w, h]) => ({ id, x: x - overlay.x, y: y - overlay.y, w, h }));
          if (win && !win.isDestroyed()) win.webContents.send('windows', list);
        } catch (_) {}
        continue;
      }
      if (line.startsWith('X ')) {
        console.error('helper:', line.slice(2));
        if (line.startsWith('X wins')) {
          platInfo.error = line.slice(7);
          if (tray) buildMenu();
        }
        continue;
      }
      const m = /^I ([01]),([01])$/.exec(line);
      if (!m) continue;
      input.helperOk = true;
      const wasTouch = touchMode();
      input.caps = m[1] === '1';
      input.mouseDown = m[2] === '1';
      if (wasTouch !== touchMode()) {
        if (!touchMode()) setClickable(false);
        buildMenu();
      }
      sendInput();
    }
  };
  inputHelper.stdout.on('data', onData);
  inputHelper.stderr.on('data', onData); // JXA の console.log は stderr に出る
  inputHelper.on('exit', (code) => {
    inputHelper = null;
    if (!app.isQuitting) {
      console.error('input helper exited:', code);
      setTimeout(startInputHelper, 3000);
    }
  });
}

function sendSettings() {
  if (!win) return;
  const b = display.bounds;
  const wa = display.workArea;
  const dock = wa.x > b.x ? 'left' : wa.x + wa.width < b.x + b.width ? 'right' : 'bottom';
  win.webContents.send('settings', {
    ...settings,
    dock,
    width: overlay.width || display.workArea.width,
    height: overlay.height || display.workArea.height,
    permission: screenPermission(),
  });
}

// ---- カーソル位置 ----
function startCursorLoop() {
  setInterval(() => {
    if (!win || win.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const b = display.bounds;
    const onDisplay = p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
    win.webContents.send('cursor', {
      x: p.x - overlay.x,
      y: p.y - overlay.y,
      onDisplay,
    });
  }, CURSOR_INTERVAL_MS);
}

// ---- 画面の動き検出 ----
async function sampleMotion() {
  if (motionBusy || !settings.watchMotion || !win || win.isDestroyed()) return;
  if (screenPermission() !== 'granted') return;
  motionBusy = true;
  try {
    const b = display.bounds;
    const thumbH = Math.round((THUMB_WIDTH * b.height) / b.width);
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: THUMB_WIDTH, height: thumbH },
    });
    const src = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
    if (!src || src.thumbnail.isEmpty()) return;

    const size = src.thumbnail.getSize();
    const bmp = src.thumbnail.toBitmap(); // BGRA
    const sx = size.width / b.width; // 画面座標 → サムネイル座標
    const sy = size.height / b.height;
    const offX = overlay.x - b.x; // ウィンドウ座標 → 画面(ディスプレイ)座標
    const offY = overlay.y - b.y;

    const masks = [];
    if (charRect) {
      // setContentProtection が効かない環境でも自分の動きに反応しないよう除外
      const m = 40;
      masks.push({
        x: (charRect.x + offX - m) * sx,
        y: (charRect.y + offY - m) * sy,
        w: (charRect.w + m * 2) * sx,
        h: (charRect.h + m * 2) * sy,
      });
    }
    // ほかのキャラの動きには反応しない
    for (const r of peerRects) {
      masks.push({ x: (r.x + offX - 30) * sx, y: (r.y + offY - 30) * sy, w: (r.w + 60) * sx, h: (r.h + 60) * sy });
    }
    // カーソル付近のホバー表示などには反応しない
    const c = screen.getCursorScreenPoint();
    const cr = 120;
    masks.push({ x: (c.x - b.x - cr) * sx, y: (c.y - b.y - cr) * sy, w: cr * 2 * sx, h: cr * 2 * sy });

    const hit = detector.process(bmp, size.width, size.height, masks);
    if (hit) {
      win.webContents.send('motion', {
        x: hit.x / sx - offX,
        y: hit.y / sy - offY,
        score: hit.score,
      });
    }
  } catch (e) {
    console.error('motion sample failed:', e.message);
  } finally {
    motionBusy = false;
  }
}

// ---- メニューバーのアイコン ----
let hearts = 1;
function buildMenu() {
  const perm = screenPermission();
  const sizeItem = (label, px) => ({
    label,
    type: 'radio',
    checked: settings.size === px,
    click: () => {
      settings.size = px;
      sendSettings();
    },
  });
  const template = [
    { label: pmxPath ? `Desktop Pal：${charaName}` : 'Desktop Pal：まるいキャラ', enabled: false },
    {
      label: 'キャラを切り替える',
      submenu: [
        { label: 'まるいキャラ', type: 'radio', checked: !pmxPath, click: () => pmxPath && relaunchAs(null) },
        ...[...listCharas('mmd'), ...listCharas('vrm')].map((c) => ({
          label: c.kind === 'vrm' ? `${c.name}（VRM）` : c.name,
          type: 'radio',
          checked: !!pmxPath && c.file === pmxPath,
          click: () => c.file !== pmxPath && relaunchAs(c.name, c.kind),
        })),
      ],
    },
    { label: `なつき度 ${'♥'.repeat(hearts)}${'♡'.repeat(5 - hearts)}`, enabled: false },
    { type: 'separator' },
    {
      label: '画面の動きに反応する',
      type: 'checkbox',
      checked: settings.watchMotion,
      click: (item) => {
        settings.watchMotion = item.checked;
        detector.reset();
        sendSettings();
      },
    },
    {
      label: 'カーソルから逃げる',
      type: 'checkbox',
      checked: settings.avoidCursor,
      click: (item) => {
        settings.avoidCursor = item.checked;
        sendSettings();
      },
    },
    {
      label:
        platInfo.error
          ? '⚠️ ウィンドウの位置を取得できません'
          : platInfo.windows < 0
            ? 'ウィンドウを探しています…'
            : `見つけたウィンドウ ${platInfo.windows}個 / 乗れるふち ${platInfo.segments}本`,
      enabled: false,
    },
    { label: '今すぐウィンドウに乗る', click: () => win && win.webContents.send('ride-platform') },
    {
      label: '乗れるふちを表示（確認用）',
      type: 'checkbox',
      checked: settings.showPlatforms,
      click: (item) => {
        settings.showPlatforms = item.checked;
        sendSettings();
      },
    },
    {
      label: '音楽に合わせて踊る',
      type: 'checkbox',
      checked: settings.dance,
      click: (item) => {
        settings.dance = item.checked;
        sendSettings();
      },
    },
    {
      label: '音の聞き方',
      submenu: [
        { label: NO_SYSTEM_AUDIO ? 'システムの音（--no-system-audio で起動中のため使えません）' : 'システムの音（おすすめ）', type: 'radio', enabled: !NO_SYSTEM_AUDIO, checked: settings.audioSource === 'system', click: () => { settings.audioSource = 'system'; sendSettings(); } },
        { label: 'マイク', type: 'radio', checked: settings.audioSource === 'mic', click: () => { settings.audioSource = 'mic'; sendSettings(); } },
      ],
    },
    ...(audioStatus === 'error'
      ? [{ label: '⚠️ 音を取れません（「音の聞き方」をマイクにすると使えるかも）', enabled: false }]
      : []),
    ...(voice.info.htsvoice
      ? [
          {
            label: voice.info.enabled ? '声を出す' : `声を出す（${voice.info.reason}）`,
            type: 'checkbox',
            enabled: voice.info.enabled,
            checked: settings.voice && voice.info.enabled,
            click: (item) => {
              settings.voice = item.checked;
              sendSettings();
            },
          },
        ]
      : []),
    ...(AI_ON
      ? [
          { type: 'separator' },
          {
            label: ai.info.status === 'error' ? `⚠️ おしゃべり: ${ai.info.error}` : `おしゃべり: ${AI_MODEL}`,
            enabled: false,
          },
          { label: AI_KEY ? `話しかける…（${keyLabel(AI_KEY)}）` : '話しかける…', click: () => openChatInput('talk') },
          {
            label: '自分から話しかける',
            type: 'checkbox',
            checked: settings.chatter,
            click: (item) => {
              settings.chatter = item.checked;
              sendSettings();
            },
          },
          {
            label: stt.info.enabled ? '声で話しかける: control + option を押している間' : `声で話しかける: ${stt.info.reason}`,
            enabled: false,
          },
          { label: `天気の場所：${ai.info.city}…`, click: () => openChatInput('city') },
          { type: 'separator' },
        ]
      : []),
    {
      label: 'ひとり遊び（ボール・なわとび・おえかき）',
      type: 'checkbox',
      checked: settings.soloPlay,
      click: (item) => {
        settings.soloPlay = item.checked;
        sendSettings();
      },
    },
    {
      label: 'バッテリーに反応する',
      type: 'checkbox',
      checked: settings.battery,
      click: (item) => {
        settings.battery = item.checked;
        sendSettings();
      },
    },
    { type: 'separator' },
    {
      label: 'ウィンドウの上に乗る',
      type: 'checkbox',
      checked: settings.ridePlatforms,
      click: (item) => {
        settings.ridePlatforms = item.checked;
        sendSettings();
      },
    },
    {
      label: 'ファイルを食べる（触れるモード中）',
      type: 'checkbox',
      checked: settings.eatFiles,
      click: (item) => {
        settings.eatFiles = item.checked;
        sendSettings();
      },
    },
    {
      label: '大きさ',
      submenu: [sizeItem('小', 90), sizeItem('中', 130), sizeItem('大', 180)],
    },
    {
      label: '動き',
      submenu: [
        { label: '軽さ優先（30fps）', type: 'radio', checked: settings.quality !== 'smooth', click: () => { settings.quality = 'light'; sendSettings(); } },
        { label: 'なめらか（60fps・高画質）', type: 'radio', checked: settings.quality === 'smooth', click: () => { settings.quality = 'smooth'; sendSettings(); } },
      ],
    },
    {
      label: input.caps ? '触れるモード（CapsLock オン中）' : '触れるモード（CapsLock でも切替）',
      type: 'checkbox',
      checked: touchMode(),
      click: (item) => {
        touchManual = item.checked;
        if (!touchMode()) setClickable(false);
        buildMenu();
        sendInput();
      },
    },
    { label: '真ん中に戻す', click: () => win && win.webContents.send('reset') },
    { type: 'separator' },
    ...(perm !== 'granted'
      ? [
          { label: '⚠️ 画面収録の許可がありません', enabled: false },
          {
            label: '画面収録の設定を開く…',
            click: () =>
              shell.openExternal(
                'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
              ),
          },
          { type: 'separator' },
        ]
      : []),
    { label: '終了', role: 'quit' },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip(pmxPath ? `Desktop Pal（${charaName}）` : 'Desktop Pal');
  buildMenu();
  // 許可状態が変わったらメニューを更新
  setInterval(() => {
    const before = tray._lastPerm;
    const now = screenPermission();
    if (before !== now) {
      tray._lastPerm = now;
      buildMenu();
      sendSettings();
    }
  }, 3000);
}

ipcMain.handle('load-model', () =>
  require('fs').readFileSync(path.join(__dirname, 'assets', 'character.glb'))
);

ipcMain.on('set-clickable', (_e, v) => setClickable(v));

// なつき度などの保存
// なつき度などはキャラごとに別々に保存する
const statePath = () => {
  if (!pmxPath) return path.join(app.getPath('userData'), 'state.json');
  const safe = (charaName || 'mmd').replace(/[\\/:*?"<>|]/g, '_');
  const p = path.join(app.getPath('userData'), `state-${modelKindOf(pmxPath)}-${safe}.json`);
  // 以前の保存ファイル（キャラ名なし）があれば引き継ぐ
  const old = path.join(app.getPath('userData'), 'state-mmd.json');
  if (!fs.existsSync(p) && fs.existsSync(old)) try { fs.copyFileSync(old, p); } catch (_) {}
  return p;
};
ipcMain.handle('load-state', () => {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch (_) {
    return {};
  }
});
ipcMain.on('save-state', (_e, obj) => {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify(obj));
  } catch (e) {
    console.error('save-state failed:', e.message);
  }
});
// ---------------- ほかのキャラ（別に起動した Desktop Pal）との連絡 ----------------
// 同じ Mac で動いている Desktop Pal どうしが、一時フォルダの小さな JSON で位置と合図をやりとりする
const PEER_DIR = path.join(os.tmpdir(), 'desktop-pal-peers');
const MY_ID = String(process.pid);
const myFile = path.join(PEER_DIR, MY_ID + '.json');
let myPeerState = null;
const outbox = []; // 送った合図（数秒間だけ残す）
const seenEvents = new Set();
let peerRects = [];
let eventSeq = 0;

function writePeerFile() {
  if (!myPeerState) return;
  const now = Date.now();
  while (outbox.length && now - outbox[0].ts > 5000) outbox.shift();
  try {
    fs.mkdirSync(PEER_DIR, { recursive: true });
    const tmp = myFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ id: MY_ID, ts: now, state: myPeerState, events: outbox }));
    fs.renameSync(tmp, myFile);
  } catch (_) {}
}

function readPeers() {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  const wa = overlay;
  const peers = [];
  const rects = [];
  let files = [];
  try {
    files = fs.readdirSync(PEER_DIR).filter((f) => f.endsWith('.json'));
  } catch (_) {
    return;
  }
  for (const f of files) {
    if (f === MY_ID + '.json') continue;
    let d;
    try {
      d = JSON.parse(fs.readFileSync(path.join(PEER_DIR, f), 'utf8'));
    } catch (_) {
      continue;
    }
    if (!d || now - d.ts > 3000) {
      // 古い（終了した）キャラのファイルは片付ける
      if (d && now - d.ts > 15000) try { fs.unlinkSync(path.join(PEER_DIR, f)); } catch (_) {}
      continue;
    }
    const s = d.state;
    // 画面全体の座標 → このウィンドウの座標
    peers.push({ ...s, id: d.id, x: s.gx - wa.x, y: s.gy - wa.y });
    rects.push({ x: s.gx - wa.x - s.size * 0.7, y: s.gy - wa.y - s.size * 1.5, w: s.size * 1.4, h: s.size * 1.6 });
    for (const ev of d.events || []) {
      const key = d.id + ':' + ev.seq;
      if (seenEvents.has(key)) continue;
      seenEvents.add(key);
      if (ev.to === MY_ID || ev.to === '*') win.webContents.send('peer-event', { ...ev, from: d.id });
    }
  }
  if (seenEvents.size > 2000) seenEvents.clear();
  peerRects = rects;
  win.webContents.send('peers', peers);
}

ipcMain.on('peer-state', (_e, st) => {
  myPeerState = { ...st, gx: st.x + overlay.x, gy: st.y + overlay.y };
});
ipcMain.on('peer-send', (_e, ev) => {
  outbox.push({ ...ev, seq: ++eventSeq, ts: Date.now() });
  writePeerFile(); // 合図はすぐに書き出す
});
ipcMain.handle('peer-id', () => MY_ID);

ipcMain.on('audio-status', (_e, st) => {
  if (st === audioStatus) return;
  audioStatus = st;
  if (tray) buildMenu();
});

ipcMain.on('platforms', (_e, info) => {
  platInfo.windows = info.windows;
  platInfo.segments = info.segments;
  if (tray) buildMenu();
});

ipcMain.on('affection', (_e, n) => {
  const h = Math.max(0, Math.min(5, Math.round(n / 20)));
  if (h !== hearts && tray) {
    hearts = h;
    buildMenu();
  }
});

// 食べたファイルをゴミ箱へ（完全には消さないので、ゴミ箱から戻せる）
ipcMain.handle('trash', async (_e, paths) => {
  let ok = 0;
  for (const p of Array.isArray(paths) ? paths : []) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || !fs.existsSync(p)) continue;
    if (p.startsWith(__dirname)) continue; // 自分自身のファイルは食べない
    try {
      await shell.trashItem(p);
      ok++;
    } catch (e) {
      console.error('trash failed:', p, e.message);
    }
  }
  return ok;
});

ipcMain.on('char-rect', (_e, rect) => {
  charRect = rect;
});

app.whenReady().then(async () => {
  registerModelProtocol();
  // getDisplayMedia で「画面＋システムの音」を渡す（画面の映像は renderer 側ですぐ止める）
  if (!NO_SYSTEM_AUDIO) session.defaultSession.setDisplayMediaRequestHandler((_req, callback) => {
    desktopCapturer
      .getSources({ types: ['screen'] })
      .then((sources) => callback({ video: sources[0], audio: 'loopback' }))
      .catch(() => callback({}));
  });
  if (process.platform === 'darwin' && app.dock) app.dock.hide();

  // 初回だけ macOS の「画面収録」許可ダイアログを出すために一度キャプチャを試す
  if (screenPermission() === 'not-determined') {
    try {
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } });
    } catch (_) {}
  }

  createWindow();
  createTray();
  if (AI_ON) {
    for (const k of AI_KEYS) {
      try {
        if (globalShortcut.register(k, () => openChatInput('talk'))) { AI_KEY = k; break; }
      } catch {}
    }
    console.log(AI_KEY ? `文字で話しかける: ${keyLabel(AI_KEY)}` : 'ショートカットを使えませんでした（メニューの「話しかける…」から使えます）');
    console.log(stt.info.enabled ? '声で話しかける: control + option を押している間' : `声で話しかける: 使えません（${stt.info.reason}）`);
    if (stt.info.enabled && process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('microphone') === 'not-determined') {
      systemPreferences.askForMediaAccess('microphone').catch(() => {});
    }
    ai.warmup().then(() => tray && buildMenu());
  }
  startCursorLoop();
  startInputHelper();
  setInterval(writePeerFile, 100);
  setInterval(readPeers, 100);
  // ユーザーが操作していない時間（秒）を1秒ごとに知らせる
  setInterval(() => {
    if (win && !win.isDestroyed()) win.webContents.send('idle', powerMonitor.getSystemIdleTime());
  }, 1000);
  win.webContents.on('did-finish-load', sendInput);
  // 画面の動きの確認。軽さ優先なら間隔をあけ、しばらく操作がないときは休む
  const motionLoop = async () => {
    const idle = powerMonitor.getSystemIdleTime();
    if (idle < 120) await sampleMotion();
    setTimeout(motionLoop, settings.quality === 'smooth' ? MOTION_INTERVAL_MS : 1500);
  };
  motionLoop();

  screen.on('display-metrics-changed', () => {
    display = screen.getPrimaryDisplay();
    const wa = display.workArea;
    win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
    updateOverlayBounds();
    detector.reset();
    sendSettings();
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('before-quit', () => {
  app.isQuitting = true;
  try { fs.unlinkSync(myFile); } catch (_) {}
  if (inputHelper) inputHelper.kill();
});
app.on('window-all-closed', () => app.quit());
