// 音楽のビート（BPM と拍の位置）を推定する
// 低音の立ち上がり（スペクトルの増え方）を拾い、自己相関でテンポ、くし形の照合で拍の位置を求める。

const ENV_RATE = 100; // 立ち上がりの強さを 1 秒あたり何回記録するか
const ENV_SECONDS = 8; // テンポ推定に使う長さ

export function createBeatTracker() {
  let ctx = null;
  let analyser = null;
  let freq = null;
  let prevMag = null;
  let timeBuf = null;
  let source = null;
  let stream = null;

  const env = new Float32Array(ENV_RATE * ENV_SECONDS); // 立ち上がりの強さ（リングバッファ）
  let envPos = 0;
  let envTime = 0; // 最後に記録した時刻（秒）
  let accFlux = 0;
  let accN = 0;

  const state = {
    active: false, // 音を取れている
    playing: false, // 音楽が流れていると判断した
    bpm: 0,
    period: 0.5,
    beatTime: 0, // 拍が来た時刻（秒）
    beat: 0, // 拍の通し番号
    phase: 0, // 0〜1（0 が拍の瞬間）
    energy: 0, // 0〜1 の音量感
    confidence: 0,
    error: '',
  };
  let loudSince = 0;
  let quietSince = 0;
  let lastTempoAt = 0;
  let lastBeatIndexTime = 0;

  async function attachStream(s) {
    stream = s;
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    source = ctx.createMediaStreamSource(stream);
    connect(source);
  }

  // テスト用: 任意の AudioNode をつなぐ
  function attachNode(audioCtx, node) {
    ctx = audioCtx;
    connect(node);
  }

  function connect(node) {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    node.connect(analyser); // 出力にはつながない（音は鳴らさない）
    freq = new Float32Array(analyser.frequencyBinCount);
    prevMag = new Float32Array(analyser.frequencyBinCount);
    timeBuf = new Float32Array(analyser.fftSize);
    state.active = true;
  }

  function stop() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (ctx && ctx.close && source) ctx.close().catch(() => {});
    ctx = null;
    analyser = null;
    state.active = false;
    state.playing = false;
  }

  // テンポ推定（自己相関）
  function estimateTempo(now) {
    const n = env.length;
    // 時系列順に並べ直して平均を引く
    const x = new Float32Array(n);
    let mean = 0;
    for (let i = 0; i < n; i++) {
      x[i] = env[(envPos + i) % n];
      mean += x[i];
    }
    mean /= n;
    let energy0 = 0;
    for (let i = 0; i < n; i++) {
      x[i] = Math.max(0, x[i] - mean);
      energy0 += x[i] * x[i];
    }
    if (energy0 <= 1e-9) return;

    const minLag = Math.floor((60 / 185) * ENV_RATE);
    const maxLag = Math.ceil((60 / 68) * ENV_RATE);
    const ac = new Float32Array(maxLag + 2);
    for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
      let s = 0;
      for (let i = lag; i < n; i++) s += x[i] * x[i - lag];
      ac[lag] = s / (n - lag);
    }
    // 120 BPM 付近を好む（倍・半分の取り違えを減らす）
    let best = -1;
    let bestScore = -Infinity;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const bpm = (60 * ENV_RATE) / lag;
      const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
      // 倍の周期の山も足して強める
      const harm = lag * 2 <= maxLag + 1 ? ac[lag * 2] * 0.5 : 0;
      const score = (ac[lag] + harm) * prior;
      if (score > bestScore) {
        bestScore = score;
        best = lag;
      }
    }
    if (best < 0) return;
    // 放物線で山の頂点を細かく求める
    const y0 = ac[best - 1], y1 = ac[best], y2 = ac[best + 1];
    const denom = y0 - 2 * y1 + y2;
    const shift = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
    const lagF = best + shift;
    const period = lagF / ENV_RATE;
    state.confidence = Math.max(0, Math.min(1, (ac[best] / (energy0 / n)) * 1.5));

    // 拍の位置: くし形を当てて、強い立ち上がりに重なるずれを探す
    const steps = Math.max(8, Math.round(period * ENV_RATE));
    let bestOff = 0;
    let bestSum = -Infinity;
    for (let off = 0; off < steps; off++) {
      let s = 0;
      for (let k = 0; k < 12; k++) {
        const idx = n - 1 - off - Math.round(k * period * ENV_RATE);
        if (idx < 0) break;
        s += x[idx] + 0.5 * (x[idx - 1] || 0) + 0.5 * (x[idx + 1] || 0);
      }
      if (s > bestSum) {
        bestSum = s;
        bestOff = off;
      }
    }
    const measuredBeat = now - bestOff / ENV_RATE;

    // 急に変わらないよう、なめらかに合わせる
    if (!state.bpm || Math.abs(60 / period - state.bpm) > 6) {
      state.period = period;
      state.beatTime = measuredBeat;
    } else {
      state.period += (period - state.period) * 0.3;
      // 予測している拍との差（-半拍〜+半拍）を少しずつ詰める
      let d = (measuredBeat - state.beatTime) / state.period;
      d -= Math.round(d);
      state.beatTime += d * state.period * 0.35;
    }
    state.bpm = 60 / state.period;
  }

  // 毎フレーム呼ぶ
  function update() {
    if (!analyser) return state;
    const now = ctx.currentTime;

    analyser.getFloatTimeDomainData(timeBuf);
    let rms = 0;
    for (let i = 0; i < timeBuf.length; i++) rms += timeBuf[i] * timeBuf[i];
    rms = Math.sqrt(rms / timeBuf.length);
    const db = 20 * Math.log10(rms + 1e-9);
    state.energy += (Math.max(0, Math.min(1, (db + 50) / 40)) - state.energy) * 0.2;

    // 低〜中音域の立ち上がり（増えた分だけ足す）
    analyser.getFloatFrequencyData(freq);
    const binHz = ctx.sampleRate / analyser.fftSize;
    const hi = Math.min(freq.length, Math.floor(2500 / binHz));
    let flux = 0;
    for (let i = 1; i < hi; i++) {
      const mag = Math.pow(10, freq[i] / 20);
      const w = i * binHz < 200 ? 2.0 : 1.0; // キック（低音）を重視
      const d = Math.log1p(1000 * mag) - Math.log1p(1000 * prevMag[i]);
      if (d > 0) flux += d * w;
      prevMag[i] = mag;
    }
    accFlux += flux;
    accN++;

    // 一定間隔でリングバッファに記録
    if (!envTime) envTime = now;
    while (now - envTime >= 1 / ENV_RATE) {
      envTime += 1 / ENV_RATE;
      env[envPos] = accN ? accFlux / accN : 0;
      envPos = (envPos + 1) % env.length;
      accFlux = 0;
      accN = 0;
    }

    // 音楽が流れているか
    if (db > -48) {
      if (!loudSince) loudSince = now;
      quietSince = 0;
    } else {
      if (!quietSince) quietSince = now;
      loudSince = 0;
    }
    if (now - lastTempoAt > 0.5) {
      lastTempoAt = now;
      estimateTempo(now);
    }
    if (!state.playing && loudSince && now - loudSince > 2.5 && state.confidence > 0.12) state.playing = true;
    if (state.playing && quietSince && now - quietSince > 2.5) state.playing = false;

    // 今の拍の位置
    if (state.period > 0) {
      const k = Math.floor((now - state.beatTime) / state.period);
      state.phase = (now - state.beatTime) / state.period - k;
      const beatAt = state.beatTime + k * state.period;
      if (beatAt > lastBeatIndexTime + state.period * 0.5) {
        lastBeatIndexTime = beatAt;
        state.beat++;
      }
    }
    return state;
  }

  return { state, update, stop, attachStream, attachNode };
}

// Electron でシステムの音（なければマイク）を取る
export async function openAudioInput(kind) {
  if (kind === 'mic') {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  }
  const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  s.getVideoTracks().forEach((t) => {
    t.stop();
    s.removeTrack(t);
  });
  if (!s.getAudioTracks().length) throw new Error('システムの音を取れませんでした');
  return s;
}
