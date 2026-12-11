// Electron を起動して、macOS が出す無害なログ（sandbox_extension_issue_file など）を隠す
// 使い方: node scripts/run.js [electron に渡す引数...]
const { spawn } = require('child_process');
const path = require('path');
const electron = require('electron'); // electron の実行ファイルのパス

const NOISE = [
  /sandbox_extension_issue_file failed/,
  /sandbox_extension_consume failed/,
];
const showAll = process.argv.includes('--verbose-log');
const appDir = path.join(__dirname, '..');
let child = null;
let relaunchArgs = null;

function start(extra) {
  relaunchArgs = null;
  child = spawn(electron, [appDir, ...extra], {
    stdio: ['inherit', 'pipe', 'pipe'],
    env: { ...process.env, PAL_WRAPPER: '1' },
  });
  pipeFiltered(child.stdout, process.stdout);
  pipeFiltered(child.stderr, process.stderr);
  child.on('exit', (code, signal) => {
    // キャラ切り替え: 新しい引数で起動し直す
    if (code === 75 && relaunchArgs) return start(relaunchArgs);
    process.exit(code ?? (signal ? 1 : 0));
  });
}

function pipeFiltered(src, dst) {
  let buf = '';
  src.setEncoding('utf8');
  src.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i + 1);
      buf = buf.slice(i + 1);
      if (line.startsWith('__PAL_RELAUNCH__ ')) {
        try { relaunchArgs = JSON.parse(line.slice(17)); } catch {}
        continue;
      }
      if (showAll || !NOISE.some((re) => re.test(line))) dst.write(line);
    }
  });
  src.on('end', () => {
    if (buf && (showAll || !NOISE.some((re) => re.test(buf)))) dst.write(buf);
  });
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => child && child.kill(sig));
}
start(process.argv.slice(2).filter((a) => a !== '--verbose-log'));
