// 声で話しかけるための音声認識モデルをダウンロードする（約 190MB、最初の 1 回だけ）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const NAME = process.argv[2] || 'ggml-small-q5_1.bin';
const URL = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${NAME}`;
const dir = path.join(__dirname, '..', 'assets', 'whisper');
const out = path.join(dir, NAME);

(async () => {
  let hasBin = false;
  for (const n of ['whisper-cli', 'whisper-cpp']) {
    try {
      execFileSync('/bin/sh', ['-lc', `command -v ${n}`]);
      hasBin = true;
    } catch {}
  }
  if (!hasBin) console.log('⚠️ whisper.cpp がまだありません。先に: brew install whisper-cpp');

  if (fs.existsSync(out) && fs.statSync(out).size > 1e7) {
    console.log(`もう入っています: ${out}`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  console.log(`ダウンロード中: ${NAME}`);
  const r = await fetch(URL);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const total = Number(r.headers.get('content-length')) || 0;
  const tmp = out + '.part';
  const f = fs.createWriteStream(tmp);
  let got = 0, lastPct = -1;
  for await (const chunk of r.body) {
    f.write(chunk);
    got += chunk.length;
    const pct = total ? Math.floor((got / total) * 100) : 0;
    if (pct !== lastPct && pct % 5 === 0) {
      lastPct = pct;
      process.stdout.write(`\r  ${pct}%（${(got / 1e6).toFixed(0)}MB）`);
    }
  }
  await new Promise((res) => f.end(res));
  fs.renameSync(tmp, out);
  console.log(`\nできました: ${out}`);
})().catch((e) => {
  console.error('ダウンロードに失敗しました:', e.message);
  process.exit(1);
});
