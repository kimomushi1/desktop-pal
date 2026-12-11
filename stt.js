// 声で話しかける（押している間だけ録音 → whisper.cpp で文字にする）
// 必要なもの: brew install whisper-cpp と、assets/whisper/ の音声認識モデル（npm run setup:mic で入る）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

function findBin() {
  const names = ['whisper-cli', 'whisper-cpp'];
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
    for (const n of names) if (fs.existsSync(path.join(dir, n))) return path.join(dir, n);
  }
  for (const n of names) {
    try {
      const p = execFileSync('/bin/sh', ['-lc', `command -v ${n}`], { encoding: 'utf8' }).trim();
      if (p) return p;
    } catch {}
  }
  return null;
}

function findModel(appDir) {
  const dir = path.join(appDir, 'assets', 'whisper');
  try {
    const files = fs.readdirSync(dir).filter((f) => /^ggml-.*\.bin$/.test(f));
    // 大きいモデルを優先
    files.sort((a, b) => fs.statSync(path.join(dir, b)).size - fs.statSync(path.join(dir, a)).size);
    return files[0] ? path.join(dir, files[0]) : null;
  } catch {
    return null;
  }
}

// よくある聞き間違い（無音のときに出てくる決まり文句）
const HALLUCINATION = /ご視聴ありがとうございました|チャンネル登録|字幕|^\(.*\)$|^［.*］$|^\[.*\]$/;

function createStt({ appDir }) {
  const bin = findBin();
  const model = findModel(appDir);
  const info = { enabled: !!(bin && model), reason: '' };
  if (!bin) info.reason = 'whisper.cpp がありません（brew install whisper-cpp）';
  else if (!model) info.reason = '音声認識モデルがありません（npm run setup:mic）';
  let n = 0;

  async function transcribe(wav) {
    if (!info.enabled) return { text: '', error: info.reason };
    const file = path.join(os.tmpdir(), `desktop-pal-stt-${process.pid}-${n++ % 3}.wav`);
    fs.writeFileSync(file, Buffer.from(wav));
    const args = ['-m', model, '-l', 'ja', '-f', file, '-nt', '-np', '-t', '4', '--prompt', 'こんにちは、ミク。今日の天気は？'];
    try {
      const out = await new Promise((resolve, reject) => {
        const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let so = '', se = '';
        p.stdout.on('data', (d) => (so += d));
        p.stderr.on('data', (d) => (se += d));
        const timer = setTimeout(() => p.kill(), 20000);
        p.on('error', reject);
        p.on('exit', (code) => {
          clearTimeout(timer);
          code === 0 ? resolve(so) : reject(new Error(se.trim().split('\n').pop() || 'exit ' + code));
        });
      });
      let text = out.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
      if (HALLUCINATION.test(text)) text = '';
      return { text };
    } catch (e) {
      console.log('音声認識に失敗しました:', e.message);
      return { text: '', error: e.message };
    } finally {
      fs.unlink(file, () => {});
    }
  }
  return { info, transcribe };
}

module.exports = { createStt };
