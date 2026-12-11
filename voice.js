// キャラの声（Open JTalk + .htsvoice）
// キャラのフォルダ（assets/mmd/<名前>/）に .htsvoice があれば、そのキャラはしゃべる。
// 必要なもの: Open JTalk（Mac なら `brew install open-jtalk`）
// 声の調整は同じフォルダの voice.json で: { "speed": 1.0, "pitch": 0, "volume": 0, "alpha": null }
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function findHtsvoice(dir) {
  if (!dir) return null;
  const walk = (d, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) if (e.isFile() && /\.htsvoice$/i.test(e.name)) return path.join(d, e.name);
    if (depth <= 0) return null;
    for (const e of entries) if (e.isDirectory()) {
      const r = walk(path.join(d, e.name), depth - 1);
      if (r) return r;
    }
    return null;
  };
  return walk(dir, 2);
}

function findOpenJtalk() {
  const cands = ['/opt/homebrew/bin/open_jtalk', '/usr/local/bin/open_jtalk', '/usr/bin/open_jtalk'];
  for (const c of cands) if (exists(c)) return c;
  try {
    const p = execFileSync('/bin/sh', ['-lc', 'command -v open_jtalk'], { encoding: 'utf8' }).trim();
    if (p) return p;
  } catch {}
  return null;
}

function findDic(appDir, bin) {
  const cands = [
    path.join(appDir, 'assets', 'voice', 'dic'),
    '/opt/homebrew/opt/open-jtalk/dic',
    '/usr/local/opt/open-jtalk/dic',
    '/var/lib/mecab/dic/open-jtalk/naist-jdic',
    '/usr/share/open_jtalk/dic',
  ];
  if (bin) {
    // brew の Cellar の中（…/open-jtalk/<版>/dic）
    try {
      const real = fs.realpathSync(bin);
      cands.push(path.join(path.dirname(path.dirname(real)), 'dic'));
    } catch {}
  }
  if (process.env.OPEN_JTALK_DIC) cands.unshift(process.env.OPEN_JTALK_DIC);
  for (const c of cands) if (exists(path.join(c, 'sys.dic'))) return c;
  return null;
}

function createVoice({ appDir, charaDir }) {
  const htsvoice = findHtsvoice(charaDir);
  const info = { enabled: false, reason: '', htsvoice: htsvoice ? path.basename(htsvoice) : '' };
  if (!htsvoice) {
    info.reason = 'このキャラには声（.htsvoice）がありません';
    return { info, synth: async () => null };
  }
  const bin = findOpenJtalk();
  const dic = findDic(appDir, bin);
  if (!bin) info.reason = 'Open JTalk が見つかりません（ターミナルで brew install open-jtalk）';
  else if (!dic) info.reason = 'Open JTalk の辞書が見つかりません';
  else info.enabled = true;

  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(path.dirname(htsvoice), 'voice.json'), 'utf8'));
  } catch {}

  let busy = false;
  let n = 0;
  async function synth(text) {
    if (!info.enabled || busy) return null;
    busy = true;
    const out = path.join(os.tmpdir(), `desktop-pal-voice-${process.pid}-${n++ % 4}.wav`);
    const args = ['-x', dic, '-m', htsvoice, '-ow', out];
    if (cfg.speed) args.push('-r', String(cfg.speed));
    if (cfg.pitch) args.push('-fm', String(cfg.pitch));
    if (cfg.volume) args.push('-g', String(cfg.volume));
    if (cfg.alpha) args.push('-a', String(cfg.alpha));
    try {
      await new Promise((resolve, reject) => {
        const p = spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
        let err = '';
        p.stderr.on('data', (d) => (err += d));
        const timer = setTimeout(() => p.kill(), 8000);
        p.on('error', reject);
        p.on('exit', (code) => {
          clearTimeout(timer);
          code === 0 ? resolve() : reject(new Error(err || 'open_jtalk exit ' + code));
        });
        p.stdin.end(text + '\n');
      });
      const buf = fs.readFileSync(out);
      fs.unlink(out, () => {});
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (e) {
      console.log('声の合成に失敗しました:', e.message.trim());
      return null;
    } finally {
      busy = false;
    }
  }
  return { info, synth };
}

module.exports = { createVoice };
