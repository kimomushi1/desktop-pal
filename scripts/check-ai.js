// おしゃべり機能の自動チェック（Electron なしで動く）
// 使い方: npm run check:ai              … すぐチェック
//         npm run check:ai -- --wait    … モデルのダウンロードが終わるまで待ってからチェック
//         --model=qwen3.5:2b でモデル指定
// 結果は test-results/ai-check.md に書き出す（終わったらミクの声でお知らせ）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createAi } = require('../ai');
const { createVoice } = require('../voice');

const ROOT = path.join(__dirname, '..');
const argVal = (n) => {
  const a = process.argv.find((x) => x.startsWith(`--${n}=`));
  return a ? a.slice(n.length + 3) : null;
};
const MODEL = argVal('model') || 'qwen3.5:4b';
const WAIT = process.argv.includes('--wait');
const OLLAMA = 'http://127.0.0.1:11434';
const OUT_DIR = path.join(ROOT, 'test-results');
fs.mkdirSync(OUT_DIR, { recursive: true });
const OUT = path.join(OUT_DIR, 'ai-check.md');

const lines = [];
const log = (s = '') => {
  console.log(s);
  lines.push(s);
  fs.writeFileSync(OUT, lines.join('\n') + '\n');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ms = (t0) => ((Date.now() - t0) / 1000).toFixed(1) + '秒';

async function getJson(url) {
  const r = await fetch(url);
  return r.json();
}

async function waitForModel() {
  let said = 0;
  for (;;) {
    try {
      const tags = await getJson(OLLAMA + '/api/tags');
      const names = (tags.models || []).map((m) => m.name);
      if (names.some((n) => n === MODEL || n === MODEL + ':latest')) return true;
      if (!WAIT) {
        log(`- ❌ モデル ${MODEL} がまだありません（入っているモデル: ${names.join(', ') || 'なし'}）`);
        return false;
      }
      if (Date.now() - said > 60000) {
        console.log(`  …${MODEL} のダウンロード待ち（${new Date().toLocaleTimeString()}）`);
        said = Date.now();
      }
    } catch {
      if (!WAIT) {
        log('- ❌ Ollama につながりません（brew services start ollama か、Ollama アプリを起動）');
        return false;
      }
      if (Date.now() - said > 60000) {
        console.log('  …Ollama の起動待ち');
        said = Date.now();
      }
    }
    await sleep(15000);
  }
}

(async () => {
  log(`# おしゃべりチェック ${new Date().toLocaleString('ja-JP')}`);
  log('');
  log(`- Mac: ${os.release()} / メモリ ${(os.totalmem() / 2 ** 30).toFixed(0)}GB / Node ${process.version}`);
  log(`- モデル: ${MODEL}`);
  log('');
  log('## 1. Ollama とモデル');
  if (WAIT) console.log(`モデル ${MODEL} が使えるようになるまで待ちます（Ctrl+C でやめる）`);
  const ok = await waitForModel();
  if (ok) log(`- ✅ ${MODEL} あり`);

  log('');
  log('## 2. 天気（Open-Meteo）');
  const tmpUser = fs.mkdtempSync(path.join(os.tmpdir(), 'pal-check-'));
  const ai = createAi({ enabled: ok, model: MODEL, appDir: ROOT, userDataDir: tmpUser });
  try {
    const t0 = Date.now();
    const w = await ai.weatherText();
    log(/見つから|取得できな/.test(w) ? `- ❌ ${ms(t0)}` : `- ✅ ${ms(t0)}`);
    log('```');
    log(w);
    log('```');
  } catch (e) {
    log(`- ❌ 天気を取れません: ${e.message}`);
  }

  log('');
  log('## 3. 声（Open JTalk）');
  const charaDir = path.join(ROOT, 'assets', 'mmd', 'miku');
  const voice = createVoice({ appDir: ROOT, charaDir });
  log(voice.info.enabled ? `- ✅ ${voice.info.htsvoice}` : `- ❌ ${voice.info.reason}`);
  const speak = async (text, file) => {
    if (!voice.info.enabled) return;
    const wav = await voice.synth(text);
    if (!wav) return;
    const p = path.join(OUT_DIR, file);
    fs.writeFileSync(p, Buffer.from(wav));
    try {
      execFileSync('afplay', [p]);
    } catch {}
  };

  if (ok) {
    log('');
    log('## 4. 会話');
    const ctx = { name: 'miku', doing: 'ぼーっとしている', aff: 50, battery: '80%' };
    const qs = ['こんにちは！', '今日の天気は？', '傘いる？', '大阪の天気は？', '好きな食べ物は？', '今日はつかれたよ…', '1たす1は？', 'さっき何の話してたっけ？'];
    let first = true;
    for (const q of qs) {
      const t0 = Date.now();
      const a = await ai.reply(q, ctx);
      log(`- **マスター**: ${q}`);
      log(`  - **キャラ**（${ms(t0)}${first ? '・読み込み込み' : ''}）: ${a || '（返事なし: ' + ai.info.error + '）'}`);
      first = false;
    }
    log('');
    log('## 5. 自分から話しかける（ひとこと）');
    for (const c of [{ withWeather: true, topic: '朝のあいさつと、今日の天気（傘がいるかなど）をひとこと' }, {}, { doing: 'お散歩中' }, { doing: '音楽に合わせて踊っている' }]) {
      const t0 = Date.now();
      const a = await ai.chatter({ ...ctx, ...c });
      log(`- （${ms(t0)}）${a || '（なし: ' + ai.info.error + '）'}`);
    }
    try {
      const ps = await getJson(OLLAMA + '/api/ps');
      const m = (ps.models || [])[0];
      if (m) log(`\n- 使用メモリ: 約 ${(m.size / 2 ** 30).toFixed(1)}GB（${m.size_vram ? 'GPU ' + (m.size_vram / 2 ** 30).toFixed(1) + 'GB' : 'CPU'}）`);
    } catch {}
    await speak('テスト、おわったよ！ マスター、結果を見てね。', 'done.wav');
  } else {
    await speak('モデルがまだ使えないみたい。', 'done.wav');
  }
  log('');
  log('（おわり）');
  console.log(`\n結果: ${OUT}`);
})();
