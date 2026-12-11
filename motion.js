// 画面の「動いている場所」を検出する（低解像度フレームの差分）
// Electron に依存しない純粋な処理なので、単体テストできる。

class MotionDetector {
  constructor(opts = {}) {
    this.cell = opts.cell ?? 8;                    // 差分を集計するマスの大きさ(px, サムネイル上)
    this.pixelThresh = opts.pixelThresh ?? 22;     // この明るさ差以上を「変化した画素」とみなす
    this.minScore = opts.minScore ?? 10;           // 3x3マスの変化画素数がこれ未満なら無視
    this.maxChangedFrac = opts.maxChangedFrac ?? 0.35; // 画面の大半が変わったら（アプリ切替など）無視
    this.prev = null;
    this.w = 0;
    this.h = 0;
  }

  reset() {
    this.prev = null;
  }

  /**
   * @param {Uint8Array|Buffer} bgra  BGRA の生画素
   * @param {number} width
   * @param {number} height
   * @param {Array<{x:number,y:number,w:number,h:number}>} masks 無視する領域(サムネイル座標)
   * @returns {{x:number,y:number,score:number}|null} サムネイル座標
   */
  process(bgra, width, height, masks = []) {
    const n = width * height;
    const luma = new Uint8Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      // BGRA
      luma[i] = (bgra[p + 2] * 77 + bgra[p + 1] * 150 + bgra[p] * 29) >> 8;
    }

    const prev = this.prev;
    const sizeChanged = width !== this.w || height !== this.h;
    this.prev = luma;
    this.w = width;
    this.h = height;
    if (!prev || sizeChanged) return null;

    const cell = this.cell;
    const cols = Math.ceil(width / cell);
    const rows = Math.ceil(height / cell);
    const counts = new Float32Array(cols * rows);

    // マスク対象のマスを事前に計算
    const masked = new Uint8Array(cols * rows);
    for (const m of masks) {
      const c0 = Math.max(0, Math.floor(m.x / cell));
      const c1 = Math.min(cols - 1, Math.floor((m.x + m.w) / cell));
      const r0 = Math.max(0, Math.floor(m.y / cell));
      const r1 = Math.min(rows - 1, Math.floor((m.y + m.h) / cell));
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) masked[r * cols + c] = 1;
    }

    let changedCells = 0;
    for (let y = 0; y < height; y++) {
      const row = (y / cell) | 0;
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const d = luma[i] - prev[i];
        if (d > this.pixelThresh || d < -this.pixelThresh) {
          counts[row * cols + ((x / cell) | 0)]++;
        }
      }
    }
    for (let k = 0; k < counts.length; k++) if (counts[k] > 0) changedCells++;
    if (changedCells / counts.length > this.maxChangedFrac) return null; // 画面全体の切り替わり

    for (let k = 0; k < counts.length; k++) if (masked[k]) counts[k] = 0;

    // 3x3 近傍の合計が最大のマスを探す
    let best = -1;
    let bestScore = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let s = 0;
        for (let dr = -1; dr <= 1; dr++) {
          const rr = r + dr;
          if (rr < 0 || rr >= rows) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const cc = c + dc;
            if (cc < 0 || cc >= cols) continue;
            s += counts[rr * cols + cc];
          }
        }
        if (s > bestScore) {
          bestScore = s;
          best = r * cols + c;
        }
      }
    }
    if (best < 0 || bestScore < this.minScore) return null;

    // 近傍の重心を求める
    const br = (best / cols) | 0;
    const bc = best % cols;
    let sx = 0, sy = 0, sw = 0;
    for (let dr = -1; dr <= 1; dr++) {
      const rr = br + dr;
      if (rr < 0 || rr >= rows) continue;
      for (let dc = -1; dc <= 1; dc++) {
        const cc = bc + dc;
        if (cc < 0 || cc >= cols) continue;
        const v = counts[rr * cols + cc];
        sx += (cc + 0.5) * cell * v;
        sy += (rr + 0.5) * cell * v;
        sw += v;
      }
    }
    return { x: sx / sw, y: sy / sw, score: bestScore };
  }
}

module.exports = { MotionDetector };
