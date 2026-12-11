const assert = require('assert');
const { MotionDetector } = require('../motion');
const W = 240, H = 150;
const frame = (fn) => { const b = Buffer.alloc(W*H*4); for (let y=0;y<H;y++) for (let x=0;x<W;x++){ const v=fn(x,y); const p=(y*W+x)*4; b[p]=b[p+1]=b[p+2]=v; b[p+3]=255;} return b; };
const d = new MotionDetector();
const bg = frame(() => 40);
assert.strictEqual(d.process(bg, W, H), null, 'first frame');
assert.strictEqual(d.process(bg, W, H), null, 'no change');
// 動く四角 (x 150-170, y 40-60)
const box = frame((x,y) => (x>=150&&x<170&&y>=40&&y<60) ? 220 : 40);
const hit = d.process(box, W, H);
assert(hit && Math.abs(hit.x-160)<10 && Math.abs(hit.y-50)<10, 'detect box '+JSON.stringify(hit));
// マスクすると無視
d.process(bg, W, H);
assert.strictEqual(d.process(box, W, H, [{x:140,y:30,w:40,h:40}]), null, 'masked');
// 画面全体の切り替わりは無視
d.process(bg, W, H);
assert.strictEqual(d.process(frame(() => 200), W, H), null, 'scene change');
// 小さすぎる変化は無視
d.process(bg, W, H);
assert.strictEqual(d.process(frame((x,y)=> (x===10&&y===10)?255:40), W, H), null, 'tiny');
console.log('motion tests passed');
