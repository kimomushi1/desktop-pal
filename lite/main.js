// Desktop Pal Lite（Mac / Windows）
// MMD（.pmx / .pmd）か VRM（.vrm）のキャラが、デスクトップを歩いてウィンドウに乗ったり座ったりするだけの軽量版
const { app, BrowserWindow, screen, ipcMain, Tray, Menu, nativeImage, protocol, net, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const MODEL_RE = /\.(pmx|pmd|vrm)$/i;

// ---------------- 設定 ----------------
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');
const settings = { size: 130, ride: true, quality: 'light', model: '' };
function loadSettings() {
  try {
    Object.assign(settings, JSON.parse(fs.readFileSync(settingsPath(), 'utf8')));
  } catch {}
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(settings, null, 2));
  } catch {}
}

// ---------------- モデルを探す ----------------
// models フォルダ: アプリの横（Mac は .app の横、Windows は .exe の横）。開発中はこのフォルダの models
function appDir() {
  if (!app.isPackaged) return __dirname;
  if (IS_MAC) return path.resolve(path.dirname(process.execPath), '..', '..', '..'); // xxx.app の外
  return path.dirname(process.execPath);
}
function modelDirs() {
  return [path.join(appDir(), 'models'), path.join(app.getPath('userData'), 'models')];
}
function findModelIn(dir, depth = 2) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && MODEL_RE.test(e.name)) return path.join(dir, e.name);
  if (depth <= 0) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const r = findModelIn(path.join(dir, e.name), depth - 1);
    if (r) return r;
  }
  return null;
}
// models フォルダの中のキャラ一覧: サブフォルダ 1 つ = 1 キャラ（直下のファイルもそれぞれ 1 キャラ）
function listModels() {
  const out = [];
  const seen = new Set();
  for (const dir of modelDirs()) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      let file = null;
      if (e.isFile() && MODEL_RE.test(e.name)) file = full;
      else if (e.isDirectory()) file = findModelIn(full);
      if (!file || seen.has(file)) continue;
      seen.add(file);
      out.push({ name: e.isDirectory() ? e.name : path.parse(e.name).name, file });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}
function currentModel() {
  if (settings.model && fs.existsSync(settings.model)) return settings.model;
  const list = listModels();
  return list.length ? list[0].file : null;
}
const modelName = (file) => {
  const hit = listModels().find((m) => m.file === file);
  return hit ? hit.name : path.parse(file).name;
};

// モデルとテクスチャを renderer に渡す専用 URL（palasset://model/…）。モデルのフォルダの中だけ読める
protocol.registerSchemesAsPrivileged([{ scheme: 'palasset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
let modelRoot = null;
function registerModelProtocol() {
  protocol.handle('palasset', (req) => {
    if (!modelRoot) return new Response('no model', { status: 404 });
    const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '');
    const file = path.resolve(modelRoot, rel);
    if (!file.startsWith(modelRoot + path.sep)) return new Response('forbidden', { status: 403 });
    if (!fs.existsSync(file)) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}
ipcMain.handle('model-info', () => {
  const file = currentModel();
  if (!file) return null;
  modelRoot = path.dirname(file);
  const kind = /\.vrm$/i.test(file) ? 'vrm' : 'mmd';
  const url = 'palasset://model/' + path.basename(file).split('/').map(encodeURIComponent).join('/');
  return { kind, url, name: modelName(file) };
});

// ---------------- 全画面の透明ウィンドウ ----------------
let win = null;
let tray = null;
let display = null;
let overlay = { x: 0, y: 0, width: 0, height: 0 };

function createWindow() {
  display = screen.getPrimaryDisplay();
  const wa = display.workArea;
  win = new BrowserWindow({
    x: wa.x, y: wa.y, width: wa.width, height: wa.height,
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
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, IS_MAC ? 'floating' : 'screen-saver');
  if (IS_MAC) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(true); // クリックはすべて下のアプリへ
  win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.showInactive());
  win.webContents.on('did-finish-load', sendSettings);
  const upd = () => { overlay = win.getContentBounds(); sendSettings(); };
  win.on('move', upd);
  win.on('resize', upd);
  overlay = win.getContentBounds();
}

function fitToDisplay() {
  if (!win || win.isDestroyed()) return;
  display = screen.getPrimaryDisplay();
  const wa = display.workArea;
  win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  overlay = win.getContentBounds();
  sendSettings();
}

function sendSettings() {
  if (!win || win.isDestroyed()) return;
  overlay = win.getContentBounds();
  win.webContents.send('settings', { ...settings, width: overlay.width, height: overlay.height });
}

function sendWindows(list) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('windows', list.map(([id, x, y, w, h]) => ({ id, x: x - overlay.x, y: y - overlay.y, w, h })));
}

// ---------------- ほかのアプリのウィンドウ位置を見張る ----------------
let helper = null;
let quitting = false;

// Mac: 標準の JavaScript for Automation（追加の許可は不要）
function macScript() {
  return `
ObjC.import('CoreGraphics');
var PID = ${process.pid};
var lastW = '';
while (true) {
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
  } catch (e) { console.log('X ' + e); delay(2); }
  delay(0.12);
}`;
}

// Windows: PowerShell から Win32 API を呼ぶ（座標は物理ピクセル → main で DIP に直す）
function winScript() {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PalWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  public static string List(uint self) {
    StringBuilder sb = new StringBuilder("[");
    bool first = true;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true; // ツールウィンドウ
      if (GetWindowTextLength(h) == 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == self) return true;
      int cloaked = 0;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true; // 別の仮想デスクトップなど
      StringBuilder cls = new StringBuilder(64); GetClassName(h, cls, 64);
      string c = cls.ToString();
      if (c == "Progman" || c == "WorkerW" || c == "Shell_TrayWnd" || c == "Shell_SecondaryTrayWnd") return true;
      RECT r;
      if (DwmGetWindowAttribute(h, 9, out r, 16) != 0) GetWindowRect(h, out r); // 見えている枠
      int w = r.R - r.L, ht = r.B - r.T;
      if (w < 120 || ht < 60) return true;
      if (!first) sb.Append(',');
      first = false;
      sb.Append('[').Append(h.ToInt64()).Append(',').Append(r.L).Append(',').Append(r.T).Append(',').Append(w).Append(',').Append(ht).Append(']');
      return true;
    }, IntPtr.Zero);
    return sb.Append(']').ToString();
  }
}
"@
[void][PalWin]::SetThreadDpiAwarenessContext([IntPtr](-4))
$last = ''
while ($true) {
  try {
    $s = [PalWin]::List(${process.pid})
    if ($s -ne $last) { [Console]::Out.WriteLine('W ' + $s); [Console]::Out.Flush(); $last = $s }
  } catch { [Console]::Out.WriteLine('X ' + $_); [Console]::Out.Flush(); Start-Sleep -Seconds 2 }
  Start-Sleep -Milliseconds 120
}`;
}

function startWindowWatcher() {
  if (IS_MAC) {
    helper = spawn('osascript', ['-l', 'JavaScript', '-e', macScript()]);
  } else if (IS_WIN) {
    // スクリプトを書き出して PowerShell で動かす
    const ps1 = path.join(app.getPath('userData'), 'window-watcher.ps1');
    try {
      fs.mkdirSync(path.dirname(ps1), { recursive: true });
      fs.writeFileSync(ps1, '\ufeff' + winScript(), 'utf8');
    } catch (e) {
      console.error('window watcher:', e.message);
      return;
    }
    helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true });
  } else {
    return;
  }
  let buf = '';
  const onData = (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line.startsWith('W ')) {
        try {
          let list = JSON.parse(line.slice(2));
          if (IS_WIN) {
            // 物理ピクセル → DIP
            list = list.map(([id, x, y, w, h]) => {
              const r = screen.screenToDipRect(null, { x, y, width: w, height: h });
              return [id, r.x, r.y, r.width, r.height];
            });
          }
          sendWindows(list);
        } catch {}
      } else if (line.startsWith('X ')) {
        console.error('window watcher:', line.slice(2));
      }
    }
  };
  helper.stdout.on('data', onData);
  helper.stderr.on('data', onData); // JXA の console.log は stderr
  helper.on('exit', () => {
    helper = null;
    if (!quitting) setTimeout(startWindowWatcher, 3000);
  });
}

// ---------------- メニュー ----------------
function trayIcon() {
  if (IS_MAC) {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
    icon.setTemplateImage(true);
    return icon;
  }
  return nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
}

function chooseModel(file) {
  settings.model = file;
  saveSettings();
  buildMenu();
  if (win && !win.isDestroyed()) win.reload();
}

async function pickModelFile() {
  const r = await dialog.showOpenDialog({
    title: 'キャラのモデルを選ぶ',
    properties: ['openFile'],
    filters: [{ name: 'MMD / VRM', extensions: ['pmx', 'pmd', 'vrm'] }],
  });
  if (!r.canceled && r.filePaths[0]) chooseModel(r.filePaths[0]);
}

function openModelsFolder() {
  for (const dir of modelDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      shell.openPath(dir);
      return;
    } catch {}
  }
}

function buildMenu() {
  const cur = currentModel();
  const list = listModels();
  const size = (label, px) => ({ label, type: 'radio', checked: settings.size === px, click: () => { settings.size = px; saveSettings(); sendSettings(); } });
  const template = [
    { label: cur ? `Desktop Pal Lite：${modelName(cur)}` : 'Desktop Pal Lite：キャラがいません', enabled: false },
    { type: 'separator' },
    {
      label: 'キャラ',
      submenu: [
        ...(list.length ? list.map((m) => ({ label: m.name, type: 'radio', checked: m.file === cur, click: () => m.file !== cur && chooseModel(m.file) })) : [{ label: '（models フォルダが空です）', enabled: false }]),
        { type: 'separator' },
        { label: 'ファイルから選ぶ…', click: pickModelFile },
        { label: 'models フォルダを開く', click: openModelsFolder },
      ],
    },
    { label: '大きさ', submenu: [size('小', 90), size('中', 130), size('大', 180), size('特大', 240)] },
    { label: 'ウィンドウに乗る', type: 'checkbox', checked: settings.ride, click: (i) => { settings.ride = i.checked; saveSettings(); sendSettings(); } },
    {
      label: '動き',
      submenu: [
        { label: '軽さ優先', type: 'radio', checked: settings.quality !== 'smooth', click: () => { settings.quality = 'light'; saveSettings(); sendSettings(); } },
        { label: 'なめらか（高画質）', type: 'radio', checked: settings.quality === 'smooth', click: () => { settings.quality = 'smooth'; saveSettings(); sendSettings(); } },
      ],
    },
    {
      label: 'ログイン時に起動',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }),
    },
    { type: 'separator' },
    { label: '終了', role: 'quit' },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
  tray.setToolTip(cur ? `Desktop Pal Lite（${modelName(cur)}）` : 'Desktop Pal Lite');
}

// ---------------- 起動 ----------------
app.whenReady().then(async () => {
  loadSettings();
  if (IS_MAC && app.dock) app.dock.hide();
  registerModelProtocol();
  createWindow();
  tray = new Tray(trayIcon());
  if (IS_WIN) tray.on('click', () => tray.popUpContextMenu());
  buildMenu();
  startWindowWatcher();
  screen.on('display-metrics-changed', fitToDisplay);
  screen.on('display-added', fitToDisplay);
  screen.on('display-removed', fitToDisplay);

  if (!currentModel()) {
    const r = await dialog.showMessageBox({
      type: 'info',
      message: 'キャラのモデルがまだありません',
      detail: 'models フォルダに MMD（.pmx / .pmd）か VRM（.vrm）のモデルをフォルダごと入れてください。\nメニューバー（Windows はタスクバー右下）のアイコンからも選べます。',
      buttons: ['models フォルダを開く', 'ファイルから選ぶ…', 'あとで'],
    });
    if (r.response === 0) openModelsFolder();
    if (r.response === 1) pickModelFile();
  }
});

app.on('second-instance', () => {
  if (tray) tray.popUpContextMenu();
});
app.on('before-quit', () => {
  quitting = true;
  if (helper) helper.kill();
});
app.on('window-all-closed', () => {});
