import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MMDLoader } from 'three/addons/loaders/MMDLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { createMmdRig, fitSpringsToScale } from './rig-mmd.js';
import { createBeatTracker, openAudioInput } from './music.js';

// Electron 上では preload から window.pal が渡される。
// ブラウザで直接開いた場合はマウスでカーソル、クリックで「画面の動き」を代用する（動作確認用）。
const api = window.pal || null;
const DEBUG = new URLSearchParams(location.search).has('debug');

const settings = { quality: 'light', voice: true, watchMotion: true, avoidCursor: true, size: 130, ridePlatforms: true, eatFiles: true, dock: 'bottom', dance: true, audioSource: 'system', soloPlay: true, battery: true };
let W = window.innerWidth;
let H = window.innerHeight;

// ---------------- three.js の準備 ----------------
const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
renderer.setClearColor(0x000000, 0);
// 軽さ優先のときは等倍で描く（Retina の 2 倍で描くと全画面ぶんの描画が 4 倍になる）
const pixelRatioFor = () => (settings.quality === 'smooth' ? Math.min(window.devicePixelRatio || 1, 2) : 1);
renderer.setPixelRatio(pixelRatioFor());
renderer.setSize(W, H);
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

// 1単位 = 1px の正投影カメラ（y は下向きを正にしたいので、配置時に -y を使う）
const camera = new THREE.OrthographicCamera(0, W, 0, -H, -3000, 3000);
camera.position.z = 1000;

const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0xffe3ee, 2.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(0.4, 1, 1.2);
scene.add(sun);

// 階層: root(位置) → hop(跳ね) → lean(傾き) → squash(伸び縮み) → sizeG(大きさ) → view(少し上から見る) → yaw(向き) → model
const root = new THREE.Group();
const hopG = new THREE.Group();
const leanG = new THREE.Group();
const squashG = new THREE.Group();
const sizeG = new THREE.Group();
const viewG = new THREE.Group();
const yawG = new THREE.Group();
root.add(hopG);
hopG.add(leanG);
leanG.add(squashG);
squashG.add(sizeG);
sizeG.add(viewG);
viewG.add(yawG);
viewG.rotation.x = 0.16;
scene.add(root);

// 足元の丸い影
function makeShadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(0,0,0,0.32)');
  grad.addColorStop(0.6, 'rgba(0,0,0,0.12)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const shadow = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.MeshBasicMaterial({ map: makeShadowTexture(), transparent: true, depthWrite: false })
);
shadow.position.z = -1500;
scene.add(shadow);

let modelReady = false;
let rig = null; // モデルごとの関節・表情の動かし方

// ---- 丸いキャラ（GLB・5関節）の動かし方 ----
function createGlbRig(model) {
  const bones = {};
  for (const name of ['Neck', 'Arm_L', 'Arm_R', 'Leg_L', 'Leg_R']) bones[name] = model.getObjectByName(name) || null;
  const ok = !!bones.Neck;
  return {
    kind: 'glb',
    sizeMul: 1,
    sitDrop: 0.13,
    bubbleHeight: 1.08,
    hit(p, x, feet, s, grow) {
      if (Math.hypot(p.x - x, p.y - (feet - s * 0.64)) < s * 0.4 * grow) return true;
      return Math.abs(p.x - x) < s * 0.3 * grow && p.y < feet + s * 0.1 * (grow - 1) && p.y > feet - s * 0.45;
    },
    hands() {
      if (!ok) return null;
      // 腕の先（手）の位置
      return [bones.Arm_L.localToWorld(new THREE.Vector3(0.19, -0.07, 0)), bones.Arm_R.localToWorld(new THREE.Vector3(-0.19, -0.07, 0))];
    },
    apply(j) {
      if (!ok) return;
      bones.Neck.rotation.set(j.neckX, j.neckY, j.neckZ);
      bones.Arm_L.rotation.set(j.armSwing, 0, j.armL);
      bones.Arm_R.rotation.set(-j.armSwing, 0, -j.armR);
      bones.Leg_L.rotation.set(j.legL, 0, 0);
      bones.Leg_R.rotation.set(j.legR, 0, 0);
    },
  };
}

// 一瞬で大きく位置が変わったら（画面の切り替えなど）、揺れものを落ち着かせる
const _lastRoot = { x: null, y: null };
function resetSpringsOnJump() {
  const x = root.position.x, y = root.position.y;
  if (_lastRoot.x !== null && Math.hypot(x - _lastRoot.x, y - _lastRoot.y) > S() * 0.8 && vrm.springBoneManager) vrm.springBoneManager.reset();
  _lastRoot.x = x;
  _lastRoot.y = y;
}
let modelScale = 1; // モデルの単位 → 高さ 1 にする倍率
// 足元を原点・高さ1に正規化して表示に加える
function addModel(obj) {
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  const h = box.max.y - box.min.y || 1;
  const holder = new THREE.Group();
  holder.add(obj);
  obj.position.set(-(box.min.x + box.max.x) / 2, -box.min.y, -(box.min.z + box.max.z) / 2);
  holder.scale.setScalar(1 / h);
  modelScale = 1 / h;
  yawG.add(holder);
}

// どのモデルを使うか: Electron では main プロセスに聞く。ブラウザでは ?model=mmd&pmx=URL
async function getModelInfo() {
  if (api && api.getModelInfo) return api.getModelInfo();
  const q = new URLSearchParams(location.search);
  if (q.get('model') === 'mmd') return { kind: 'mmd', url: q.get('pmx') };
  if (q.get('model') === 'vrm') return { kind: 'vrm', url: q.get('vrm') };
  return { kind: 'glb' };
}

async function loadGlb() {
  let buf;
  if (api && api.loadModel) {
    const u8 = await api.loadModel();
    buf = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  } else {
    buf = await (await fetch('../assets/character.glb')).arrayBuffer();
  }
  const gltf = await new Promise((res, rej) => new GLTFLoader().parse(buf, '', res, rej));
  const model = gltf.scene;
  model.traverse((o) => {
    if (o.isMesh && o.material) {
      o.material.metalness = 0; // ねんど風のマットな質感に
      o.material.roughness = 0.9;
    }
  });
  addModel(model);
  rig = createGlbRig(model);
}

// VRM（0.x / 1.0）: 揺れもの・表情は VRM のしくみで動かし、体の動きは MMD と同じ人型の動きを使う
let vrm = null;
async function loadVrm(url) {
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await loader.loadAsync(url);
  vrm = gltf.userData.vrm;
  if (!vrm) throw new Error('VRM ではありません');
  VRMUtils.removeUnnecessaryVertices(gltf.scene);
  VRMUtils.combineSkeletons(gltf.scene);
  vrm.scene.traverse((o) => { o.frustumCulled = false; });
  if (vrm.meta && vrm.meta.metaVersion === '0') VRMUtils.rotateVRM0(vrm); // 正面を向かせる
  if (vrm.lookAt) vrm.lookAt.autoUpdate = false;
  rig = createMmdRig(null, vrm);
  vrm.update(0);
  addModel(vrm.scene);
}

async function loadMmd(url) {
  const mesh = await new MMDLoader().loadAsync(url);
  mesh.frustumCulled = false;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  rig = createMmdRig(mesh);
  addModel(mesh);
  // テクスチャが見つからなかった材質は、色だけで描く（透明になってしまうのを防ぐ）
  setTimeout(() => {
    let missing = 0;
    for (const m of mats) {
      for (const key of ['map', 'matcap']) {
        const tex = m[key];
        if (tex && (!tex.image || tex.image.width <= 1)) {
          m[key] = null;
          if (key === 'map') missing++;
          m.needsUpdate = true;
        }
      }
    }
    if (missing) console.warn(`[pal] テクスチャが ${missing} 個見つかりません。PMX と同じフォルダに tex / s / toon などのフォルダごと置いてください`);
  }, 2500);
}

let charaLabel = '';
getModelInfo()
  .then((info) => {
    charaLabel = (info && info.name) || '';
    if (info && info.kind === 'vrm' && info.url) return loadVrm(info.url);
    return info && info.kind === 'mmd' && info.url ? loadMmd(info.url) : loadGlb();
  })
  .then(() => {
    modelReady = true;
    console.log('[pal] model loaded', rig && rig.kind);
    initBattery();
    startMusic();
  })
  .catch((err) => {
    console.error('モデルの読み込みに失敗しました', err);
    if (!rig) loadGlb().then(() => (modelReady = true)); // 失敗したら丸いキャラで動かす
  });

// ---------------- 吹き出し ----------------
const bubble = document.getElementById('bubble');
let bubbleTimer = null;
let talkUntil = 0; // 口をぱくぱくさせる時間（performance.now 基準, ms）
function say(text, ms = 1000, opt = {}) {
  talkUntil = opt.silent ? 0 : performance.now() + Math.min(ms, 250 + [...text].length * 110);
  bubble.textContent = text;
  bubble.classList.add('show');
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => bubble.classList.remove('show'), ms);
  if (!opt.silent) speak(text);
}

// ---------------- 声（声のあるキャラだけ） ----------------
const voice = { enabled: false, ctx: null, analyser: null, buf: null, playing: false, level: 0, lastAt: 0 };
if (api && api.getVoiceInfo) {
  api.getVoiceInfo().then((v) => (voice.enabled = !!(v && v.enabled))).catch(() => {});
}
// 読み上げ用に整える（読めない記号・寝息は声にしない）
function speakable(text) {
  if (/^[zZｚＺ]+/.test(text)) return '';
  let s = text
    .replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}♪♡❤]/gu, '')
    .replace(/[〜～]/g, 'ー')
    .replace(/…+/g, '、')
    .replace(/[！!]+/g, '！')
    .replace(/[？?]+/g, '？')
    .trim();
  if (!/[ぁ-んァ-ヶ一-龠ーa-zA-Z0-9]/.test(s)) return '';
  return s;
}
async function speak(text) {
  if (!voice.enabled || settings.voice === false || !api || !api.tts) return;
  const s = speakable(text);
  if (!s || voice.playing) return;
  const now = performance.now();
  if (now - voice.lastAt < 800) return;
  voice.lastAt = now;
  voice.playing = true;
  try {
    const data = await api.tts(s);
    if (!data) return;
    if (!voice.ctx) {
      voice.ctx = new AudioContext();
      voice.analyser = voice.ctx.createAnalyser();
      voice.analyser.fftSize = 1024;
      voice.buf = new Float32Array(voice.analyser.fftSize);
      voice.analyser.connect(voice.ctx.destination);
    }
    if (voice.ctx.state === 'suspended') await voice.ctx.resume().catch(() => {});
    const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const audio = await voice.ctx.decodeAudioData(ab);
    const src = voice.ctx.createBufferSource();
    src.buffer = audio;
    src.connect(voice.analyser);
    const durMs = audio.duration * 1000;
    // 吹き出しは声が終わるまで出しておく
    clearTimeout(bubbleTimer);
    bubbleTimer = setTimeout(() => bubble.classList.remove('show'), durMs + 600);
    talkUntil = 0;
    await new Promise((resolve) => {
      src.onended = resolve;
      src.start();
    });
  } catch (e) {
    console.log('voice', e);
  } finally {
    voice.playing = false;
    voice.level = 0;
  }
}
// 今の声の大きさ（0〜1）。口の開きに使う
function voiceLevel() {
  if (!voice.playing || !voice.analyser) return -1;
  voice.analyser.getFloatTimeDomainData(voice.buf);
  let r = 0;
  for (let i = 0; i < voice.buf.length; i++) r += voice.buf[i] * voice.buf[i];
  r = Math.sqrt(r / voice.buf.length);
  voice.level = Math.min(1, r * 5);
  return voice.level;
}
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

// デバッグ用: 検出した動きの位置に印を出す
let debugDot = null;
if (DEBUG) {
  debugDot = document.createElement('div');
  Object.assign(debugDot.style, {
    position: 'absolute', width: '16px', height: '16px', marginLeft: '-8px', marginTop: '-8px',
    borderRadius: '50%', border: '3px solid #0a0', pointerEvents: 'none', opacity: '0',
    transition: 'opacity .4s',
  });
  document.body.appendChild(debugDot);
}

// ---------------- 状態 ----------------
const st = {
  x: W / 2,
  y: H * 0.75, // 足元の位置（ウィンドウに乗っているときはそのウィンドウの上端）
  vx: 0,
  vy: 0,
  mode: 'idle',
  modeT: 0,
  modeDur: 2,
  target: null,
  lookAt: null,
  hopPhase: 0,
  moveF: 0, // 0=止まっている, 1=移動中
  jumpT: -1, // ぴょんと跳ねる演出の経過時間
  yaw: 0,
  fleeDir: { x: 1, y: 0 },
  lastCurious: -99,
  lift: 0, // 地面からの高さ(px)。持ち上げ・落下に使う
  liftV: 0,
  landT: -1, // 着地でつぶれる演出の経過時間
  hopNow: 0,
  arc: 0, // ウィンドウに飛び乗るときの放物線
  plat: null, // 乗っているウィンドウ { id, relX }
  platGoal: null, // 飛び乗る予定のウィンドウ { id, relX }
  jump: null,
  eat: null, // 食べたファイル { paths }
  bob: 0, // タイピングに合わせた小さな揺れ
  tiltT: -1, // ⌘Z で首をかしげる演出
  sleepDeep: false,
  feedHover: false,
  press: null, // 下敷きにしているウィンドウ
  squish: 1,
  squishNow: 1,
  splatT: -1,
  kickT: -1,
};
const cursor = { x: -99999, y: -99999, on: false, lastMove: 0 };
const bored = []; // しばらく見て飽きた場所 {x, y, until}
let t = 0;

// 保存しておく状態（なつき度など）
const saved = { aff: 30, lastGreet: '', lastEvening: '' };
let saveTimer = null;
function saveSoon() {
  if (!api || !api.saveState) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api.saveState({ ...saved }), 1500);
}

const S = () => settings.size * (rig ? rig.sizeMul : 1);
const affF = () => saved.aff / 100; // 0〜1
const fleeR = () => (S() * 1.3 + 90) * (1.2 - affF() * 0.45); // なつくほど逃げ始める距離が短い
const calmR = () => fleeR() * 1.5;
const hourNow = () => new Date().getHours();
const isLateNight = () => { const h = hourNow(); return h >= 1 && h < 5; };
const isNight = () => { const h = hourNow(); return h >= 22 || h < 1; };
const speedMul = () => (isLateNight() ? 0.55 : isNight() ? 0.75 : 1) * (typeof lowBattery === 'function' && lowBattery() ? 0.7 : 1);
const SPEED = {
  // 人型モデルは「おとなしく歩く」速さ（rig.speed に体の高さあたりの速さを持つ）
  wander: () => (rig && rig.speed ? S() * rig.speed.wander : 60 + S() * 0.3) * speedMul(),
  curious: () => (rig && rig.speed ? S() * rig.speed.curious : 150 + S() * 0.5) * speedMul(),
  flee: () => (rig && rig.speed ? S() * rig.speed.flee : 420 + S() * 1.2),
  carry: () => (rig && rig.speed ? S() * rig.speed.carry : 260 + S() * 0.8),
};

const bounds = () => ({
  minX: S() * 0.6,
  maxX: W - S() * 0.6,
  minY: S() * 1.25,
  maxY: H - 6,
});
const center = () => ({ x: st.x, y: st.y - st.lift - S() * 0.5 });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const approach = (cur, target, rate, dt) => cur + (target - cur) * Math.min(1, dt * rate);

// 割り込まれたくない状態（逃げる・興味を持つ、などで中断しない）
const BUSY = new Set(['talk', 'held', 'drop', 'jumpup', 'eat', 'carry', 'toss', 'poked', 'sulk', 'pressed', 'pop']);

function setMode(mode, dur = 0) {
  const was = st.mode;
  st.mode = mode;
  st.modeT = 0;
  st.modeDur = dur;
  if (mode === 'sit' && was !== 'sit') st.sitYaw = rig && rig.kind !== 'glb' ? (Math.random() < 0.5 ? -0.55 : 0.55) : 0; // 人型は少しななめに腰かける（ももが見えるように）
  if (mode === 'sleep' && was !== 'sleep') st.nap = false;
  if (mode === 'sleep' && was !== 'sleep') st.sleepPose = Math.random() < 0.5 ? 'seiza' : 'hug'; // 正座か体育座り
  // 交流中に別のこと（逃げる・持たれる など）を始めたら、相手に「おわり」を伝える
  if (social.partner && SOCIAL.has(was) && !SOCIAL.has(mode)) endSocial(true);
}

// ---------------- なつき度 ----------------
const affRate = {}; // 同じ理由で何度も増減しないように
function addAff(d, key = '', every = 0, heart = true) {
  if (key && every && affRate[key] && t - affRate[key] < every) return;
  if (key) affRate[key] = t;
  const before = saved.aff;
  saved.aff = clamp(saved.aff + d, 0, 100);
  if (Math.floor(saved.aff / 20) > Math.floor(before / 20)) say('♥♥', 1400); // 段階が上がった
  else if (d >= 3 && heart) say('♥', 900);
  if (api && api.reportAffection) api.reportAffection(Math.round(saved.aff));
  saveSoon();
}

// ---------------- ウィンドウに乗る ----------------
let wins = []; // 手前から奥の順 [{id, x, y, w, h}]（このウィンドウの座標）
let winById = new Map();
let segments = []; // 乗れる上端の区間 [{id, y, x0, x1}]

function subtract(parts, a, b) {
  const out = [];
  for (const [p0, p1] of parts) {
    if (b <= p0 || a >= p1) { out.push([p0, p1]); continue; }
    if (a > p0) out.push([p0, a]);
    if (b < p1) out.push([b, p1]);
  }
  return out;
}

function computeSegments() {
  const segs = [];
  const minLen = S() * 0.9;
  wins.forEach((w, i) => {
    const top = w.y;
    if (top < S() * 1.15 || top > H - 20) return; // 上に立つ余白がない／画面外
    let parts = [[Math.max(w.x, 0), Math.min(w.x + w.w, W)]];
    for (let j = 0; j < i; j++) {
      const o = wins[j];
      // 手前のウィンドウに上端が隠れている部分は乗れない
      if (top >= o.y - 2 && top <= o.y + o.h) parts = subtract(parts, o.x, o.x + o.w);
    }
    for (const [x0, x1] of parts) if (x1 - x0 >= minLen) segs.push({ id: w.id, y: top, x0, x1 });
  });
  segments = segs;
  reportPlatInfo();
}

function setWindows(list) {
  // 前回の位置と比べて「いま動かされているウィンドウ」を覚えておく（下敷き判定用）
  for (const w of list) {
    const old = winById.get(w.id);
    w.prevBottom = old ? old.y + old.h : w.y + w.h;
    w.seenBottom = old ? (old.seenBottom ?? w.prevBottom) : w.y + w.h; // 前のフレームで見た下のふち
    w.movedAt = old && (old.x !== w.x || old.y !== w.y || old.h !== w.h) ? t : old ? old.movedAt : -99;
  }
  wins = list;
  winById = new Map(list.map((w) => [w.id, w]));
  computeSegments();
}

// ---------------- 下敷き（ウィンドウにぎゅっと潰される） ----------------
// 動かしているウィンドウの下のふちが、上から頭に乗ってきたら潰れる
function checkPressed() {
  if (['held', 'jumpup', 'pressed', 'pop'].includes(st.mode)) return;
  const headTop = st.y - st.lift - S() * 0.95;
  for (const w of wins) {
    const bottom = w.y + w.h;
    const before = w.seenBottom ?? w.prevBottom;
    w.seenBottom = bottom;
    if (st.plat && st.plat.id === w.id) continue;
    if (t - w.movedAt > 0.5) continue;
    if (st.x < w.x - S() * 0.25 || st.x > w.x + w.w + S() * 0.25) continue;
    if (before <= headTop + 8 && bottom > headTop + 8 && w.y < headTop) {
      st.press = { id: w.id, since: t, escapeDir: st.x < w.x + w.w / 2 ? -1 : 1 };
      cancelEat();
      if (st.plat) st.plat = null;
      st.lift = 0;
      st.liftV = 0;
      st.vx = st.vy = 0;
      setMode('pressed');
      say(pick(['ぐえっ', 'むぎゅっ', 'ぎゃっ']), 900);
      addAff(-1, 'press', 5, false);
      return;
    }
  }
}

function pressAmount() {
  // 1 = つぶれていない、0.2 = ぺしゃんこ
  const w = st.press && winById.get(st.press.id);
  if (!w) return null;
  if (st.x < w.x - S() * 0.25 || st.x > w.x + w.w + S() * 0.25) return null;
  const bottom = w.y + w.h;
  const free = st.y - bottom; // 足元からウィンドウの下のふちまで
  if (free >= S() * 0.97) return null; // もう頭に乗っていない
  return clamp(free / S(), 0.2, 1);
}

// ---- 確認用: 見つけたウィンドウと「乗れるふち」を画面に描く ----
const dbgCanvas = document.createElement('canvas');
Object.assign(dbgCanvas.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none' });
document.body.appendChild(dbgCanvas);
let lastPlatInfo = '';
function drawPlatformDebug() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (dbgCanvas.width !== W * dpr || dbgCanvas.height !== H * dpr) {
    dbgCanvas.width = W * dpr;
    dbgCanvas.height = H * dpr;
    dbgCanvas.style.width = W + 'px';
    dbgCanvas.style.height = H + 'px';
  }
  const g = dbgCanvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  if (!settings.showPlatforms) return;
  g.lineWidth = 1;
  g.strokeStyle = 'rgba(80,140,255,0.8)';
  g.setLineDash([6, 4]);
  for (const w of wins) g.strokeRect(w.x + 0.5, w.y + 0.5, w.w, w.h);
  g.setLineDash([]);
  g.lineWidth = 5;
  g.lineCap = 'round';
  for (const sg of segments) {
    const on = st.plat && st.plat.id === sg.id;
    g.strokeStyle = on ? 'rgba(255,60,140,0.95)' : 'rgba(255,120,180,0.75)';
    g.beginPath();
    g.moveTo(sg.x0 + 3, sg.y);
    g.lineTo(sg.x1 - 3, sg.y);
    g.stroke();
  }
  g.font = '600 13px -apple-system, sans-serif';
  g.fillStyle = 'rgba(30,30,30,0.85)';
  g.fillText(`ウィンドウ ${wins.length}個 / 乗れるふち ${segments.length}本 / 状態: ${st.mode}${st.plat ? '（乗っている）' : ''}`, 12, H - 14);
}
function reportPlatInfo() {
  const info = `${wins.length},${segments.length}`;
  if (info !== lastPlatInfo && api && api.reportPlatforms) {
    lastPlatInfo = info;
    api.reportPlatforms({ windows: wins.length, segments: segments.length });
  }
}

function segAt(id, x) {
  const m = S() * 0.15;
  return segments.find((s) => s.id === id && x >= s.x0 + m && x <= s.x1 - m) || null;
}

// ウィンドウから落ちる（またはジャンプして降りる）
function fallOff(hopUp = 0) {
  if (!st.plat) return;
  st.plat = null;
  const b = bounds();
  const newY = clamp(st.y + S() * 0.7, b.minY, b.maxY);
  st.lift += newY - st.y;
  st.y = newY;
  st.liftV = hopUp;
  if (['sit', 'listen', 'sleep', 'wander'].includes(st.mode)) setMode('idle', rand(1, 2));
}

// 乗っているウィンドウが動いたらついていく。なくなったら落ちる
function updatePlatform() {
  if (!st.plat) return;
  const w = winById.get(st.plat.id);
  if (!w) return fallOff();
  st.x = w.x + st.plat.relX;
  st.y = w.y;
  if (!segAt(st.plat.id, st.x)) fallOff();
}

function landOnSegment(seg, feetY) {
  st.plat = { id: seg.id, relX: st.x - winById.get(seg.id).x };
  st.lift = Math.max(0, seg.y - feetY);
  st.y = seg.y;
}

// ---------------- 入力: カーソル・画面の動き ----------------
function onCursor(p) {
  if (Math.abs(p.x - cursor.x) + Math.abs(p.y - cursor.y) > 2) cursor.lastMove = t;
  cursor.x = p.x;
  cursor.y = p.y;
  cursor.on = p.onDisplay !== false;
}

let lastMotionAt = -99; // 画面が最後に動いた時刻
function onMotion(m) {
  lastMotionAt = t;
  if (!settings.watchMotion || !modelReady) return;
  if (DEBUG && debugDot) {
    debugDot.style.left = m.x + 'px';
    debugDot.style.top = m.y + 'px';
    debugDot.style.opacity = '1';
    setTimeout(() => (debugDot.style.opacity = '0'), 400);
  }
  if (BUSY.has(st.mode) || SOCIAL.has(st.mode) || PLAY.has(st.mode) || ['flee', 'sleep', 'yawn', 'listen', 'toPlat', 'dance', 'charge', 'unplug', 'hungry'].includes(st.mode)) return;
  const now = t;
  for (let i = bored.length - 1; i >= 0; i--) if (bored[i].until < now) bored.splice(i, 1);
  if (bored.some((b) => dist(b, m) < 160)) return;
  if (cursor.on && dist(m, cursor) < fleeR()) return;

  // ウィンドウの上にいるときは、その場から眺めるだけ
  if (st.plat) {
    st.lookAt = { x: m.x, y: m.y };
    if (st.mode !== 'sit') setMode('watch', rand(3, 6));
    return;
  }

  if ((st.mode === 'watch' || st.mode === 'curious') && st.lookAt && dist(st.lookAt, m) < 160) {
    st.lookAt = { x: m.x, y: m.y };
    if (st.mode === 'watch') st.modeDur = Math.min(st.modeDur + 0.8, 10);
    return;
  }
  if (now - st.lastCurious < 2.5) return;

  let dx = st.x - m.x;
  let dy = st.y - S() * 0.5 - m.y;
  const len = Math.hypot(dx, dy) || 1;
  const off = S() * 0.9 + 40;
  const b = bounds();
  const target = {
    x: clamp(m.x + (dx / len) * off, b.minX, b.maxX),
    y: clamp(m.y + (dy / len) * off + S() * 0.5, b.minY, b.maxY),
  };
  if (cursor.on && dist({ x: target.x, y: target.y - S() * 0.5 }, cursor) < calmR()) return;

  st.target = target;
  st.lookAt = { x: m.x, y: m.y };
  st.lastCurious = now;
  setMode('curious');
  say('?', 900);
}

// ---------------- 触れるモード（CapsLock） ----------------
const touch = {
  on: false,
  hover: false,
  held: false,
  pending: false, // 押したが、まだ「クリック」か「つかむ」か決まっていない
  pressAt: null,
  pressT: 0,
  grabOff: { x: 0, y: 0 },
  curV: { x: 0, y: 0 },
  pokes: [],
  clickable: false,
  mouseDown: false, // OS 全体でのマウスボタン状態（ファイルのドラッグ検出用）
  calmHold: 0,
  rough: 0,
};

function setTouchMode(on) {
  if (on === touch.on) return;
  touch.on = on;
  if (on) {
    if (st.mode === 'flee') setMode('idle', 1);
    if (st.mode !== 'sleep') say('👋', 900);
  } else {
    if (touch.held) release();
    touch.pending = false;
    st.feedHover = false;
  }
  syncClickable();
}

// キャラの見た目の範囲にカーソルがあるか（頭の円＋体の四角）。ファイルを運んでいそうなときは広めに
function hitTest(p) {
  const s = S();
  const grow = touch.mouseDown && !touch.held && !touch.pending && settings.eatFiles ? 1.6 : 1;
  const feet = st.y - st.lift - st.hopNow;
  const h = Math.min(1, st.squishNow);
  return !!rig && rig.hit(p, st.x, feet, s * h, grow);
}

function syncClickable() {
  const want = touch.on && (touch.held || touch.pending || touch.hover || st.feedHover);
  document.body.style.cursor = !touch.on ? '' : touch.held ? 'grabbing' : touch.hover ? 'grab' : '';
  if (want === touch.clickable) return;
  touch.clickable = want;
  if (api && api.setClickable) api.setClickable(want);
}

function cancelEat() {
  if (!st.eat) return;
  st.eat = null;
  say('ぺっ', 900);
}

function wakeUp(text = 'はっ！') {
  st.sleepDeep = false;
  st.jumpT = 0;
  say(text, 1000);
  setMode('idle', rand(1, 2));
}

function startGrab() {
  touch.pending = false;
  touch.held = true;
  touch.calmHold = 0;
  touch.rough = 0;
  cancelEat();
  st.plat = null;
  st.press = null;
  touch.grabOff = { x: st.x - cursor.x, y: st.y - st.lift - st.hopNow - cursor.y };
  touch.curV = { x: 0, y: 0 };
  st.jumpT = -1;
  const wasSleeping = st.mode === 'sleep';
  setMode('held');
  if (wasSleeping) say('むにゃ…！？', 1100);
  else if (saved.aff < 20) say(pick(['やめて！', 'はなして！']), 1000);
  else say(pick(['わわっ', 'わっ！', 'はなして〜']), 900);
  syncClickable();
}

function release() {
  touch.held = false;
  st.liftV = 0;
  const v = touch.curV;
  const m = Math.hypot(v.x, v.y);
  const k = m > 1400 ? 1400 / m : 1;
  st.vx = v.x * 0.6 * k;
  st.vy = v.y * 0.6 * k;
  st.thrown = m > 1300;
  if (st.thrown) addAff(-4, 'throw', 2);

  // 足元の真下にウィンドウの上端があれば、そこに着地する
  const feet = st.y - st.lift;
  if (settings.ridePlatforms) {
    let best = null;
    for (const s of segments) {
      if (st.x < s.x0 + S() * 0.2 || st.x > s.x1 - S() * 0.2) continue;
      if (s.y < feet - 25 || s.y > feet + 220) continue;
      if (!best || s.y < best.y) best = s;
    }
    if (best) {
      landOnSegment(best, feet);
      st.vx = st.vy = 0;
    }
  }
  setMode('drop');
  syncClickable();
}

function poke() {
  touch.pokes = touch.pokes.filter((x) => t - x < 2.5);
  touch.pokes.push(t);
  if (st.mode === 'pressed') { say(pick(['たすけて〜', 'おもい〜']), 900); return; }
  if (st.eat) { cancelEat(); setMode('idle', 1); return; }
  if (st.mode === 'sleep') { wakeUp(st.sleepDeep ? 'むにゃ…' : 'はっ！'); return; }
  if (touch.pokes.length >= 4) {
    touch.pokes = [];
    say('💢', 1300);
    addAff(-3, 'spam', 3);
    setMode('sulk', 2.5);
    return;
  }
  if (saved.aff < 20 && Math.random() < 0.5) {
    say('💢', 1000);
    setMode('sulk', 1.5);
    return;
  }
  const r = Math.random();
  if (r < 0.35) { say('！', 700); st.jumpT = 0; }
  else if (r < 0.65) say('♪', 900);
  else if (r < 0.85) say(saved.aff >= 60 ? 'えへへ♥' : 'えへへ', 1000);
  else say('？', 800);
  addAff(1, 'poke', 4, false);
  setMode('poked', 0.9);
}

function endPress() {
  if (touch.held) release();
  else if (touch.pending) poke();
  touch.pending = false;
  syncClickable();
}

window.addEventListener('pointerdown', (e) => {
  if (!touch.on || touch.held) return;
  const p = { x: e.clientX, y: e.clientY };
  if (!hitTest(p)) return;
  touch.pending = true;
  touch.pressAt = p;
  touch.pressT = t;
  syncClickable();
});
window.addEventListener('pointerup', endPress);

// ---------------- ファイルを食べてゴミ箱へ（触れるモード中） ----------------
// ドロップしたファイルでページが開いてしまわないよう、既定動作は常に止める
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  const isFiles = e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const over = touch.on && settings.eatFiles && isFiles && hitTest({ x: e.clientX, y: e.clientY });
  if (e.dataTransfer) e.dataTransfer.dropEffect = over ? 'move' : 'none';
  if (over !== st.feedHover) {
    st.feedHover = over;
    if (over) say(saved.aff >= 60 ? 'たべていいの？' : 'たべる？', 1200);
    syncClickable();
  }
});
window.addEventListener('dragleave', () => {
  st.feedHover = false;
  syncClickable();
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const wasOver = st.feedHover;
  st.feedHover = false;
  syncClickable();
  if (!wasOver || !touch.on || !settings.eatFiles) return;
  const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
  const paths = files.map((f) => (api && api.getPathForFile ? api.getPathForFile(f) : f.name)).filter(Boolean);
  if (paths.length) startEat(paths);
});

function startEat(paths) {
  if (st.plat) fallOff();
  if (st.mode === 'sleep') st.sleepDeep = false;
  st.eat = { paths };
  st.vx = st.vy = 0;
  setMode('eat', 1.4);
  say(paths.length > 1 ? `もぐもぐ…(${paths.length}こ)` : 'もぐもぐ…', 1300);
}

function trashPoint() {
  const b = bounds();
  return { x: settings.dock === 'left' ? b.minX : b.maxX, y: b.maxY };
}

async function tossFiles() {
  const eat = st.eat;
  st.eat = null;
  if (!eat) return;
  let ok = eat.paths.length;
  if (api && api.trash) {
    try { ok = await api.trash(eat.paths); } catch (_) { ok = 0; }
  }
  if (ok > 0) {
    say(ok > 1 ? `${ok}こ すてたよ！` : 'すてたよ！', 1400);
    addAff(3, 'feed', 2);
  } else {
    say('すてられなかった…', 1400);
  }
}

// ---------------- キーボード・放置・時間帯 ----------------
const typing = { times: [], active: false, streakStart: 0, lastKey: -99, lastPraise: -9999 };
let userIdle = 0; // 秒
let activeSec = 0;

function onKey(kind) {
  if (st.mode === 'sleep') return; // 起きるかどうかは放置時間で判断
  if (kind === 'K') {
    typing.times.push(t);
    if (t - typing.lastKey > 4) typing.streakStart = t;
    typing.lastKey = t;
    st.bob = 1;
  } else if (kind === 'E') {
    if (!BUSY.has(st.mode)) {
      st.jumpT = 0;
      if (Math.random() < 0.3) say(pick(['えいっ', 'ぽちっ', '！']), 700);
    }
  } else if (kind === 'Z') {
    st.tiltT = 0;
    if (Math.random() < 0.5) say(pick(['？', 'もどす？', 'あれ？']), 900);
  }
}

function onIdle(sec) {
  const wasIdle = userIdle;
  userIdle = sec;
  if (sec < 60) activeSec += 1;
  if (activeSec >= 15 * 60) { activeSec = 0; addAff(1, '', 0, false); } // 一緒にいる時間
  // あいさつ
  const h = hourNow();
  const today = new Date().toDateString();
  if (sec < 5 && wasIdle >= 0 && modelReady && !BUSY.has(st.mode) && st.mode !== 'sleep') {
    if (h >= 5 && h < 11 && saved.lastGreet !== today) {
      saved.lastGreet = today;
      say('おはよ！', 1600);
      if (ai.enabled) setTimeout(() => aiSay(() => api.aiChatter(aiCtx({ withWeather: true, topic: '朝のあいさつと、今日の天気（傘がいるかなど）をひとこと' }))), 2500);
      st.jumpT = 0;
      addAff(1, '', 0, false);
    } else if (h >= 18 && h < 22 && saved.lastEvening !== today) {
      saved.lastEvening = today;
      say('おつかれ〜', 1600);
      saveSoon();
    }
  }
}


// ---------------- おしゃべり（--ai で起動したときだけ） ----------------
const ai = { enabled: false, thinking: false, nextChatAt: 0, lastChatDay: '' };
const DOING = {
  idle: 'ぼーっとしている', wander: 'お散歩中', curious: '画面の動きが気になっている', watch: '画面をながめている',
  sit: 'ウィンドウのふちに座っている', listen: 'マスターのタイピングを聞いている', sleep: 'うたた寝中', dance: '音楽に合わせて踊っている',
  ball: 'ボールで遊んでいる', rope: 'なわとびをしている', draw: 'お絵描きをしている', hungry: 'おなかがすいている',
  charge: '充電してもらってうれしい', approach: 'マスターのカーソルに近づいている', talk: 'マスターとお話し中',
};
function aiCtx(extra = {}) {
  return {
    name: charaLabel,
    doing: DOING[st.mode] || '',
    aff: saved.aff,
    battery: batt.level != null ? `${batt.level}%${batt.charging ? '（充電中）' : ''}` : '',
    idleMin: Math.floor(userIdle / 60),
    ...extra,
  };
}
const talkMs = (text) => Math.max(2600, [...text].length * 190 + 1200);
function scheduleChatter(first = false) {
  // 3〜8 分おきくらいに、自分から話しかける
  ai.nextChatAt = performance.now() + (first ? rand(60, 120) : rand(180, 480)) * 1000;
}
async function aiSay(fn) {
  if (!ai.enabled || ai.thinking) return false;
  ai.thinking = true;
  try {
    const out = await fn();
    if (out) say(out, talkMs(out));
    return !!out;
  } finally {
    ai.thinking = false;
  }
}
// マスターに話しかけられた
async function onUserChat(text, opt = {}) {
  if (!modelReady) return;
  if (!ai.enabled) { say('（--ai を付けて起動してね）', 2500); return; }
  if (st.mode === 'sleep') { wakeUp('ん…？'); }
  if (!BUSY.has(st.mode) && !SOCIAL.has(st.mode)) {
    st.vx = 0;
    setMode('talk', 30);
  }
  say(opt.echo ? `「${text}」` : '…', 30000, { silent: true }); // 考え中（声で話しかけたときは聞き取った言葉を出す）
  const ok = await aiSay(() => api.aiReply(text, aiCtx()));
  if (!ok) say('…あれ？ うまく考えられないや', 2500);
  if (st.mode === 'talk') setMode('talk', 4); // 少し余韻を残してから戻る
  addAff(0.5, '', 0, false);
  scheduleChatter();
}
// ---------------- 声で話しかける（control + option を押している間だけ録音） ----------------
const ptt = { on: false, stream: null, ctx: null, node: null, chunks: [], rate: 16000, enabled: false, reason: '' };
if (api && api.getSttInfo) api.getSttInfo().then((i) => { ptt.enabled = !!(i && i.enabled); ptt.reason = (i && i.reason) || ''; }).catch(() => {});
async function pttStart() {
  if (ptt.on || !modelReady) return;
  if (!ai.enabled) return;
  if (!ptt.enabled) { say(ptt.reason ? '（' + ptt.reason + '）' : '（声はまだ聞けないよ）', 3000, { silent: true }); return; }
  ptt.on = true;
  ptt.chunks = [];
  if (st.mode === 'sleep') wakeUp('ん…？');
  if (!BUSY.has(st.mode) && !SOCIAL.has(st.mode)) { st.vx = 0; setMode('talk', 60); }
  say('きいてるよ…', 60000, { silent: true });
  try {
    ptt.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    if (!ptt.on) { ptt.stream.getTracks().forEach((t) => t.stop()); return; } // すぐ離した
    ptt.ctx = new AudioContext({ sampleRate: 16000 });
    ptt.rate = ptt.ctx.sampleRate;
    const src = ptt.ctx.createMediaStreamSource(ptt.stream);
    ptt.node = ptt.ctx.createScriptProcessor(4096, 1, 1);
    ptt.node.onaudioprocess = (e) => { if (ptt.on) ptt.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))); };
    src.connect(ptt.node);
    ptt.node.connect(ptt.ctx.destination);
  } catch (e) {
    ptt.on = false;
    say('マイクが使えないみたい…', 2500, { silent: true });
  }
}
function pttRelease() {
  ptt.on = false;
  if (ptt.node) ptt.node.disconnect();
  if (ptt.stream) ptt.stream.getTracks().forEach((t) => t.stop());
  if (ptt.ctx) ptt.ctx.close().catch(() => {});
  ptt.node = ptt.stream = ptt.ctx = null;
}
function encodeWav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  return new Uint8Array(buf);
}
async function pttStop(cancel = false) {
  if (!ptt.on) return;
  const rate = ptt.rate;
  pttRelease();
  const n = ptt.chunks.reduce((a, c) => a + c.length, 0);
  const all = new Float32Array(n);
  let o = 0;
  for (const c of ptt.chunks) { all.set(c, o); o += c.length; }
  ptt.chunks = [];
  let rms = 0;
  for (let i = 0; i < n; i++) rms += all[i] * all[i];
  rms = Math.sqrt(rms / Math.max(1, n));
  if (cancel || n < rate * 0.4 || rms < 0.004) {
    say(cancel ? 'あれ？' : '…？', 1000, { silent: true });
    if (st.mode === 'talk') setMode('talk', 1.5);
    return;
  }
  say('ふむふむ…', 20000, { silent: true });
  const r = await api.stt(encodeWav(all, rate)).catch(() => ({ text: '' }));
  const text = (r && r.text || '').trim();
  if (!text) {
    say('ごめん、ききとれなかった…', 2200);
    if (st.mode === 'talk') setMode('talk', 2.5);
    return;
  }
  onUserChat(text, { echo: true });
}
if (api && api.onPtt) api.onPtt((s) => (s === 'start' ? pttStart() : pttStop(s === 'cancel')));

// 自分から話しかける
const CHATTER_OK = new Set(['idle', 'wander', 'watch', 'sit', 'curious']);
setInterval(() => {
  if (!ai.enabled || !modelReady || ai.thinking || settings.chatter === false) return;
  if (performance.now() < ai.nextChatAt) return;
  if (!CHATTER_OK.has(st.mode) || touch.held || userIdle > 600) { ai.nextChatAt = performance.now() + 20000; return; }
  const today = new Date().toDateString();
  const firstToday = ai.lastChatDay !== today;
  ai.lastChatDay = today;
  scheduleChatter();
  aiSay(() => api.aiChatter(aiCtx({ withWeather: firstToday || Math.random() < 0.25 })));
}, 3000);
if (api && api.getAiInfo) {
  api.getAiInfo().then((info) => {
    ai.enabled = !!(info && info.enabled);
    if (ai.enabled) scheduleChatter(true);
  }).catch(() => {});
  api.onUserChat(onUserChat);
}

// ---------------- 外部からの入力をつなぐ ----------------
if (api) {
  api.onCursor(onCursor);
  if (api.onInput) {
    api.onInput((s) => {
      touch.mouseDown = !!s.mouseDown;
      setTouchMode(!!s.touch);
      if (!s.mouseDown && (touch.held || touch.pending)) endPress(); // ウィンドウ外で離した場合
    });
  }
  if (api.onKey) api.onKey(onKey);
  if (api.onIdle) api.onIdle(onIdle);
  if (api.onWindows) api.onWindows(setWindows);
  if (api.onPeers) api.onPeers(onPeers);
  if (api.onPeerEvent) api.onPeerEvent(onPeerEvent);
  if (api.getPeerId) api.getPeerId().then((id) => (myPeerId = id)).catch(() => {});
  api.onMotion(onMotion);
  api.onReset(() => {
    st.plat = null;
    st.lift = 0;
    st.x = W / 2;
    st.y = H * 0.75;
    st.vx = st.vy = 0;
    setMode('idle', 1);
  });
  if (api.onRidePlatform) {
    api.onRidePlatform(() => {
      if (st.plat) { say('もう のってるよ', 1000); return; }
      if (BUSY.has(st.mode)) return;
      if (!tryGoToPlatform(true)) say(wins.length ? 'のれるところがない…' : 'ウィンドウがみえない…', 1400);
      else say('いってくる！', 900);
    });
  }
  api.onSettings((s) => {
    const prevAudio = settings.audioSource, prevDance = settings.dance;
    Object.assign(settings, s);
    if (modelReady && (settings.audioSource !== prevAudio || (settings.dance && !prevDance))) startMusic();
    if (!settings.dance && music.state.active) music.stop();
    if (s.width && s.height) resize(s.width, s.height);
    if (renderer.getPixelRatio() !== pixelRatioFor()) {
      renderer.setPixelRatio(pixelRatioFor());
      renderer.setSize(W, H);
    }
    computeSegments();
  });
  if (api.loadState) {
    api.loadState().then((s) => {
      if (s && typeof s === 'object') Object.assign(saved, s);
      if (api.reportAffection) api.reportAffection(Math.round(saved.aff));
    }).catch(() => {});
  }
} else {
  window.addEventListener('mousemove', (e) => onCursor({ x: e.clientX, y: e.clientY, onDisplay: true }));
  window.addEventListener('mouseleave', () => (cursor.on = false));
  window.addEventListener('click', (e) => { if (!touch.on) onMotion({ x: e.clientX, y: e.clientY, score: 50 }); });
  window.addEventListener('keydown', (e) => setTouchMode(e.getModifierState('CapsLock')));
  window.addEventListener('keyup', (e) => setTouchMode(e.getModifierState('CapsLock')));
}
// 動作確認用フック
window.__startInviteForTest = (plan) => { social.lastEnd = -999; return startInvite(plan); };
window.__fun = { get music() { return music; }, get dance() { return dance; }, get ball() { return ball; }, get rope() { return rope; }, get art() { return art; }, get batt() { return batt; }, onBattery: (...a) => onBattery(...a), startBall: () => startBall(), startRope: () => startRope(), startDraw: () => startDraw(), attachMusicNode: (c, n) => music.attachNode(c, n) };
window.__pal = { get voice() { return voice; }, say, chat: (t) => onUserChat(t), get ai() { return ai; }, get rig() { return rig; }, onPeers, onPeerEvent, get social() { return social; }, get peers() { return peers; }, setPeerId: (id) => (myPeerId = id), get yawG() { return yawG; }, st, settings, saved, cursor, touch, onCursor, onMotion, setTouchMode, hitTest, setWindows, onKey, onIdle, startEat, get segments() { return segments; } };

function resize(w, h) {
  W = w;
  H = h;
  camera.right = W;
  camera.bottom = -H;
  camera.updateProjectionMatrix();
  renderer.setSize(W, H);
  if (!st.plat) {
    const b = bounds();
    st.x = clamp(st.x, b.minX, b.maxX);
    st.y = clamp(st.y, b.minY, b.maxY);
  }
}
window.addEventListener('resize', () => resize(window.innerWidth, window.innerHeight));


// ---------------- ほかのキャラとの交流（別に起動した Desktop Pal） ----------------
const SOCIAL = new Set(['inviting', 'visit', 'waitGuest', 'chat', 'cuddle', 'chase', 'evade', 'tagFreeze']);
let myPeerId = null;
let peers = new Map(); // id → { x, y, size, mode, kind, social, plat }
const knownPeers = new Set();
const social = { partner: null, role: null, plan: null, sid: null, startAt: 0, said: new Set(), convo: 0, lastEnd: -99, it: null, tagEnd: 0, nextHeart: 0 };

// 会話のネタ（交互にしゃべる。最初は誘った側）
const CONVOS = [
  ['ねえねえ', 'なあに？', 'いい天気だね', '画面の中だけどね', 'たしかに…'],
  ['なにしてたの？', 'ぼーっとしてた', 'わたしも〜', 'いっしょにぼーっとしよ'],
  ['おなかすいた〜', 'さっきファイル食べてなかった？', 'あれはおやつ', '……'],
  ['カーソルこわくない？', 'ちょっとこわい', 'だよね〜', 'でもたまにやさしいよ'],
  ['ご主人、がんばってるね', 'うん、えらいね', 'おうえんしよ', 'ふれー ふれー！'],
  ['しりとりしよ！', 'いいよ、りんご', 'ごりら', 'らっぱ', 'ぱんだ', 'だ…だ…', 'まけ〜'],
  ['ねえ', 'ん？', 'なんでもない', 'えー？ なにそれ〜'],
  ['ウィンドウの上って高いね', 'こわくないの？', 'ちょっとだけ', 'こんど いっしょに乗ろ'],
];
const NIGHT_CONVOS = [
  ['ねむい…', 'もう夜だね', 'おやすみ…', 'おやすみ〜'],
  ['ご主人まだ起きてる', 'はやく寝たほうがいいのにね', 'ねー', 'ふぁ〜'],
];
const convoList = () => (isNight() || isLateNight() ? NIGHT_CONVOS.concat(CONVOS.slice(0, 3)) : CONVOS);

// LLM のおしゃべりの話題（誘った側が選ぶ）
function llmTopics() {
  const h = hourNow();
  const base = ['好きな歌や音楽', 'マスター（パソコンの持ち主）ががんばっていること', '画面の中の暮らし', '好きな食べ物', 'カーソルのこと', '今日なにをしていたか', 'いっしょにやってみたい遊び', 'ウィンドウの上に乗ること'];
  if (h >= 22 || h < 5) base.push('もう夜おそいこと', '眠いこと');
  else if (h < 10) base.push('朝のこと');
  return base;
}
const peerHead = (p) => ({ x: p.x, y: p.y - (p.lift || 0) - p.size * 0.8 });
const peerCenter = (p) => ({ x: p.x, y: p.y - (p.lift || 0) - p.size * 0.5 });
const PEER_BUSY = new Set(['held', 'drop', 'jumpup', 'eat', 'carry', 'toss', 'pressed', 'pop', 'sleep', 'flee', 'sulk', 'dance', 'ball', 'rope', 'draw', 'drawDone', 'charge', 'unplug', 'hungry', ...SOCIAL]);
const peerAvailable = (p) => p && !PEER_BUSY.has(p.mode) && !p.social && !p.plat;

function peerSend(to, type, data = {}) {
  if (api && api.sendPeerEvent) api.sendPeerEvent({ to, type, sid: social.sid, ...data });
}

function onPeers(list) {
  peers = new Map(list.map((p) => [p.id, p]));
  for (const p of list) {
    if (knownPeers.has(p.id)) continue;
    knownPeers.add(p.id);
    // はじめて見かけたら、気づいてそっちを見る
    if (modelReady && !BUSY.has(st.mode) && !SOCIAL.has(st.mode) && st.mode !== 'sleep' && st.mode !== 'flee') {
      say(pick(['あ、だれかいる！', 'おともだち？', 'やっほー！']), 1400);
      st.lookAt = peerHead(p);
      if (['idle', 'wander'].includes(st.mode)) setMode('watch', 2.5);
    }
  }
  if (social.partner && !peers.has(social.partner)) endSocial(false, 'あれ？ いなくなっちゃった');
}

function endSocial(notify, text = null, bye = true) {
  const partner = social.partner;
  if (!partner) return;
  if (notify) peerSend(partner, 'end', { bye });
  social.partner = null;
  social.role = null;
  social.plan = null;
  social.lastEnd = t;
  if (text) say(text, 1300);
  if (SOCIAL.has(st.mode)) {
    st.lookAt = null;
    setMode('idle', rand(1.5, 3));
  }
}

function startInvite(forcedPlan = null) {
  if (!peers.size || st.plat || social.partner || touch.held) return false;
  if (t - social.lastEnd < 20) return false;
  const cands = [...peers.values()].filter(peerAvailable);
  if (!cands.length) return false;
  cands.sort((a, b) => dist(a, st) - dist(b, st));
  const p = cands[0];
  const plans = ['chat', 'chat', 'cuddle', 'tag'];
  if (isNight() || isLateNight()) plans.push('cuddle', 'chat');
  social.plan = forcedPlan || pick(plans);
  social.partner = p.id;
  social.role = 'host';
  social.sid = `${myPeerId}-${Date.now()}`;
  setMode('inviting', 2.5);
  peerSend(p.id, 'invite', { plan: social.plan });
  st.lookAt = peerHead(p);
  say(pick(['ねえねえ！', 'あそぼ〜', 'ちょっといい？']), 1000);
  return true;
}

function beginPlan(startAt, extra = {}) {
  social.startAt = startAt;
  social.said = new Set();
  social.nextHeart = Date.now() + 1500;
  if (social.plan === 'chat') {
    social.convo = extra.convo || 0;
    social.llm = !!extra.llm && ai.enabled;
    social.topic = extra.topic || '';
    social.maxTurns = extra.maxTurns || 6;
    social.lines = [];
    social.turn = 0;
    social.myTurn = social.llm && social.role === 'host'; // 最初は誘った側から
    social.thinking = false;
    social.sayAt = startAt;
    social.lastLineAt = Date.now();
    social.endAt = 0;
    setMode('chat');
  } else if (social.plan === 'cuddle') {
    setMode('cuddle');
    say(social.role === 'host' ? 'えへへ' : 'ぽかぽか〜', 1200);
  } else if (social.plan === 'tag') {
    social.it = extra.it;
    social.tagEnd = startAt + 18000;
    social.noTagUntil = startAt + 1600; // おには少し待ってから追いかける
    const chaser = social.it === myPeerId;
    setMode(chaser ? 'chase' : 'evade');
    say(chaser ? 'おにごっこ！ まてまて〜' : 'にげろ〜！', 1300);
  }
}

function onPeerEvent(ev) {
  const p = peers.get(ev.from);
  switch (ev.type) {
    case 'invite': {
      if (social.partner === ev.from && social.sid === ev.sid) return; // 同じ誘いが二度届いた
      if (social.partner === ev.from && social.role === 'host' && st.mode === 'inviting') {
        // おたがいに同時に誘った: ID の小さい方が誘う側になる
        if (Number(myPeerId) < Number(ev.from)) return;
      } else if (social.partner || BUSY.has(st.mode) || st.mode === 'sleep' || st.mode === 'flee' || touch.held || !p) {
        peerSend(ev.from, 'decline', { sid: ev.sid });
        return;
      }
      social.partner = ev.from;
      social.role = 'guest';
      social.plan = ev.plan;
      social.sid = ev.sid;
      peerSend(ev.from, 'accept');
      if (st.plat) fallOff(220); // ウィンドウの上にいたら降りる
      st.lookAt = peerHead(p);
      setMode('waitGuest', 14);
      say(pick(['なあに？', 'あそぶ？', 'いいよ〜']), 1000);
      break;
    }
    case 'accept': {
      if (ev.sid !== social.sid || social.role !== 'host') return;
      if (social.plan === 'tag') {
        const startAt = Date.now() + 600;
        peerSend(social.partner, 'start', { startAt, it: myPeerId });
        beginPlan(startAt, { it: myPeerId });
      } else {
        setMode('visit');
      }
      break;
    }
    case 'decline':
      if (ev.sid === social.sid && st.mode === 'inviting') endSocial(false, pick(['そっか…', 'また今度ね']));
      break;
    case 'start':
      if (ev.sid !== social.sid) return;
      beginPlan(ev.startAt, ev);
      break;
    case 'tagged':
      if (ev.sid !== social.sid) return;
      social.it = ev.it;
      if (ev.it === myPeerId) social.noTagUntil = Date.now() + 2600; // タッチされた側は、相手が逃げる時間をあげる
      setMode('tagFreeze', 1.2);
      say(ev.it === myPeerId ? 'うわー！ まてー！' : 'きゃー！', 900);
      break;
    case 'line': {
      // 相手がしゃべった（LLM のおしゃべり）
      if (ev.sid !== social.sid || !social.llm || st.mode !== 'chat') return;
      social.lines.push({ me: false, text: ev.text });
      social.turn = ev.turn + 1;
      social.lastLineAt = Date.now();
      if (Math.random() < 0.6) st.tiltT = 0; // 聞きながら首をかしげる
      if (ev.last || social.turn >= social.maxTurns) {
        // 相手がさよならを言った
        social.endAt = Date.now() + talkMs(ev.text) + 400;
      } else {
        social.myTurn = true;
        social.sayAt = Date.now() + talkMs(ev.text) * 0.85; // 相手が言い終わるころに返す
      }
      break;
    }
    case 'end':
      if (ev.sid !== social.sid || !social.partner) return;
      endSocial(false, ev.bye ? pick(['またね〜', 'うん、またね！', 'たのしかった！']) : null);
      break;
    default:
      break;
  }
}

// 交流中の動き（update から呼ぶ）。desired 速度を返す（なければ null）
function updateSocial(dt) {
  const p = social.partner && peers.get(social.partner);
  if (SOCIAL.has(st.mode) && !p) { endSocial(false); return null; }
  if (!p) return null;
  st.lookAt = peerHead(p);
  const now = Date.now();
  const sizeSum = S() + p.size;
  switch (st.mode) {
    case 'inviting':
      if (st.modeT > st.modeDur) endSocial(false, '…むし？');
      return { x: 0, y: 0 };
    case 'waitGuest':
      if (st.modeT > st.modeDur) endSocial(true);
      return { x: 0, y: 0 };
    case 'visit': {
      // 相手のとなりへ歩いていく
      const b = bounds();
      let dir = Math.sign(st.x - p.x) || 1;
      const gap = sizeSum * (social.plan === 'cuddle' ? 0.27 : 0.36);
      let gx = p.x + dir * gap;
      if (gx < b.minX || gx > b.maxX) { dir = -dir; gx = p.x + dir * gap; }
      const goal = { x: clamp(gx, b.minX, b.maxX), y: clamp(p.y, b.minY, b.maxY) };
      const dx = goal.x - st.x, dy = goal.y - st.y;
      const d = Math.hypot(dx, dy);
      if (d < 10) {
        const startAt = now + 400;
        const convo = Math.floor(Math.random() * convoList().length);
        // 両方とも LLM が使えるなら、セリフをその場で考えておしゃべりする
        const llm = social.plan === 'chat' && ai.enabled && !!p.ai;
        const extra = llm
          ? { convo, llm: true, topic: pick(llmTopics()), maxTurns: 5 + Math.floor(Math.random() * 4) }
          : { convo };
        peerSend(social.partner, 'start', { startAt, ...extra });
        beginPlan(startAt, extra);
        return { x: 0, y: 0 };
      }
      if (st.modeT > 15) { endSocial(true); return null; }
      const sp = Math.min(SPEED.curious(), d * 3);
      return { x: (dx / d) * sp, y: (dy / d) * sp };
    }
    case 'chat': {
      if (social.llm) {
        // 強制さよなら: 相手が言い終わったあと／長すぎる／返事が来ない
        if (social.endAt && now > social.endAt) { endSocial(social.role === 'host', null, false); return { x: 0, y: 0 }; }
        if (!social.endAt && now - social.startAt > 110000) { endSocial(true, pick(['あ、そろそろいかなきゃ。またね！', 'じゃあ、またね！'])); return { x: 0, y: 0 }; }
        if (!social.endAt && now - social.lastLineAt > 25000 && !social.thinking) { endSocial(true, 'またね〜'); return { x: 0, y: 0 }; }
        if (social.myTurn && !social.thinking && now >= social.sayAt) {
          social.thinking = true;
          const sid = social.sid;
          const turn = social.turn;
          const partnerName = (p.name || 'おともだち');
          api.aiPeerLine({ myName: charaLabel || 'わたし', partnerName, lines: social.lines.slice(-6), topic: social.topic, turn, maxTurns: social.maxTurns })
            .then((text) => {
              social.thinking = false;
              if (social.sid !== sid || st.mode !== 'chat') return;
              if (!text) { endSocial(true, 'あ、えっと…またね！'); return; }
              const last = turn >= social.maxTurns - 1;
              social.myTurn = false;
              social.lines.push({ me: true, text });
              social.turn = turn + 1;
              social.lastLineAt = Date.now();
              say(text, talkMs(text));
              peerSend(social.partner, 'line', { text, turn, last });
              if (last) social.endAt = Date.now() + talkMs(text) + 600;
            })
            .catch(() => { social.thinking = false; endSocial(true, 'またね！'); });
        }
        return { x: 0, y: 0 };
      }
      const lines = convoList()[social.convo % convoList().length];
      const el = now - social.startAt;
      const STEP = 2300;
      for (let i = 0; i < lines.length; i++) {
        if (el < i * STEP || social.said.has(i)) continue;
        social.said.add(i);
        const mine = (i % 2 === 0) === (social.role === 'host');
        if (mine) say(lines[i], 2000);
        else if (Math.random() < 0.6) st.tiltT = 0; // 相手の話を聞いて首をかしげる
      }
      if (social.role === 'host' && el > lines.length * STEP + 600) endSocial(true, pick(['またね〜', 'じゃあね！']));
      if (el > lines.length * STEP + 5000) endSocial(false);
      return { x: 0, y: 0 };
    }
    case 'cuddle': {
      if (now > social.nextHeart) {
        social.nextHeart = now + rand(2200, 3800);
        if (Math.random() < 0.6) say(pick(['♥', '♪', 'えへへ', 'ぬくぬく']), 1000);
      }
      if (social.role === 'host' && now - social.startAt > 9500) endSocial(true, pick(['えへへ、またね', 'しあわせ〜']));
      if (now - social.startAt > 14000) endSocial(false);
      return { x: 0, y: 0 };
    }
    case 'chase': {
      if (social.role === 'host' && now > social.tagEnd) { endSocial(true, 'たのしかった！'); return null; }
      const pc = { x: p.x, y: p.y };
      const dx = pc.x - st.x, dy = pc.y - st.y;
      const d = Math.hypot(dx, dy) || 1;
      if (now < social.noTagUntil) {
        // かぞえてから追いかける
        const left = Math.ceil((social.noTagUntil - now) / 1000);
        if (left !== social.lastCount) { social.lastCount = left; say(['', 'いーち', 'にーい', 'さーん'][Math.min(3, left)] || '', 700); }
        return { x: 0, y: 0 };
      }
      if (d < sizeSum * 0.22) {
        social.it = social.partner;
        peerSend(social.partner, 'tagged', { it: social.partner });
        setMode('tagFreeze', 1.2);
        say('タッチ！', 900);
        return { x: 0, y: 0 };
      }
      const sp = SPEED.curious() * 1.3;
      return { x: (dx / d) * sp, y: (dy / d) * sp };
    }
    case 'evade': {
      if (social.role === 'host' && now > social.tagEnd) { endSocial(true, 'たのしかった！'); return null; }
      const d = chooseFleeDir(peerCenter(p));
      const sp = SPEED.curious() * 1.15;
      return { x: d.x * sp, y: d.y * sp };
    }
    case 'tagFreeze':
      if (social.role === 'host' && now > social.tagEnd) { endSocial(true, 'たのしかった！'); return null; }
      if (st.modeT > st.modeDur) setMode(social.it === myPeerId ? 'chase' : 'evade');
      return { x: 0, y: 0 };
    default:
      return null;
  }
}


// ================= 音楽に合わせて踊る =================
const music = createBeatTracker();
let musicStarting = false;
let musicKind = null;
async function startMusic() {
  if (!api || musicStarting || !settings.dance) return;
  if (music.state.active && musicKind === settings.audioSource) return;
  musicStarting = true;
  if (music.state.active) music.stop();
  try {
    const s = await openAudioInput(settings.audioSource);
    await music.attachStream(s);
    musicKind = settings.audioSource;
    if (api.reportAudio) api.reportAudio('ok');
  } catch (e) {
    console.warn('[pal] 音を取れませんでした', e && e.message);
    if (api.reportAudio) api.reportAudio('error');
  }
  musicStarting = false;
}
// 音の解析は描画とは別に、一定の間隔（約 80 回/秒）で行う
setInterval(() => { if (music.state.active) music.update(); }, 12);
// 踊るときの拍（速い曲は半分の速さでノる）
const dance = { phase: 0, count: 0, energy: 0, bpm: 0, pattern: 0 };
function updateDanceBeat() {
  const m = music.state;
  const half = m.bpm > 145;
  dance.bpm = half ? m.bpm / 2 : m.bpm;
  dance.phase = half ? ((m.beat % 2) + m.phase) / 2 : m.phase;
  dance.count = half ? Math.floor(m.beat / 2) : m.beat;
  dance.energy = m.energy;
  dance.pattern = Math.floor(dance.count / 8) % 5; // 8拍ごとに振り付けを変える
}
const DANCE_OK = new Set(['idle', 'wander', 'watch', 'listen', 'sit', 'approach', 'curious']);

// ================= ひとり遊び =================
const PLAY = new Set(['ball', 'rope', 'draw', 'drawDone']);
// ---- ボール ----
function makeBallTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  const g = c.getContext('2d');
  const cols = ['#ff5a5f', '#ffffff', '#3d8bfd', '#ffd23f', '#ffffff', '#3ccf91'];
  for (let i = 0; i < 6; i++) { g.fillStyle = cols[i]; g.fillRect((i * 256) / 6, 0, 256 / 6 + 1, 128); }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const ball = { active: false, x: 0, y: 0, h: 0, vx: 0, vy: 0, vh: 0, r: 10, fade: 0, mesh: null, shadow: null };
function ensureBallMesh() {
  if (ball.mesh) return;
  ball.mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshStandardMaterial({ map: makeBallTexture(), roughness: 0.5 }));
  ball.shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: makeShadowTexture(), transparent: true, depthWrite: false }));
  scene.add(ball.mesh);
  scene.add(ball.shadow);
}
const faceDir = () => (Math.sin(st.yaw) >= 0 ? 1 : -1);
function startBall() {
  ensureBallMesh();
  ball.r = S() * 0.11;
  ball.x = clamp(st.x + faceDir() * S() * 0.3, ball.r, W - ball.r);
  ball.y = st.y + 4;
  ball.h = S() * 0.75;
  ball.vx = faceDir() * 40; ball.vy = 0; ball.vh = 120;
  ball.active = true;
  ball.fade = 0;
  st.kicks = 0;
  st.playDur = rand(18, 30);
  setMode('ball');
  say(pick(['ぽんっ', 'ボールみっけ！', 'あそぼ〜']), 1000);
}
function updateBall(dt) {
  if (!ball.active) { if (ball.mesh) ball.mesh.visible = ball.shadow.visible = false; return; }
  // 遊び終わったら小さくなって消える
  if (st.mode !== 'ball' && !ball.fade) ball.fade = 0.001;
  if (ball.fade) {
    ball.fade += dt;
    if (ball.fade > 0.5) { ball.active = false; return; }
  }
  ball.vh -= 2200 * dt;
  ball.h += ball.vh * dt;
  if (ball.h < 0) {
    ball.h = 0;
    ball.vh = Math.abs(ball.vh) > 120 ? -ball.vh * 0.55 : 0;
  }
  const fr = ball.h <= 0.5 ? Math.exp(-1.6 * dt) : Math.exp(-0.2 * dt);
  ball.vx *= fr; ball.vy *= fr;
  ball.x += ball.vx * dt; ball.y += ball.vy * dt;
  if (ball.x < ball.r || ball.x > W - ball.r) { ball.x = clamp(ball.x, ball.r, W - ball.r); ball.vx *= -0.7; }
  const top = S() * 0.35, bottom = H - 4;
  if (ball.y < top || ball.y > bottom) { ball.y = clamp(ball.y, top, bottom); ball.vy *= -0.7; }
  const sc = ball.fade ? Math.max(0.01, 1 - ball.fade * 2) : 1;
  const m = ball.mesh;
  m.visible = ball.shadow.visible = true;
  m.scale.setScalar(ball.r * sc);
  // 手前（画面の下）にあるほど前に描く
  m.position.set(ball.x, -(ball.y - ball.h - ball.r * sc), clamp(ball.y - st.y, -S(), S()));
  m.rotation.z -= (ball.vx * dt) / ball.r;
  m.rotation.x += (ball.vy * dt) / ball.r;
  ball.shadow.position.set(ball.x, -ball.y, -1400);
  const sh = 1 - Math.min(0.6, ball.h / (S() * 1.2));
  ball.shadow.scale.set(ball.r * 2.2 * sh * sc, ball.r * 0.7 * sh * sc, 1);
}

// ---- なわとび ----
const rope = { mesh: null, angle: 0, count: 0, failAt: 0, stopped: false, prevCos: 1 };
const ropeMat = new THREE.MeshBasicMaterial({ color: 0xff7eb6 });
function startRope() {
  rope.angle = 0;
  rope.count = 0;
  rope.failAt = Math.floor(rand(8, 30));
  rope.stopped = false;
  rope.prevCos = 1;
  st.playDur = 30;
  setMode('rope');
  say(pick(['なわとび〜', 'とぶよ〜！']), 1000);
}
function removeRope() {
  if (rope.mesh) {
    scene.remove(rope.mesh);
    rope.mesh.geometry.dispose();
    rope.mesh = null;
  }
}
// なわの形を、両手の位置から毎フレーム作り直す
function updateRopeMesh() {
  if (st.mode !== 'rope' || !rig || !rig.hands) { removeRope(); return; }
  scene.updateMatrixWorld(true);
  const hands = rig.hands();
  if (!hands) return;
  const [hl, hr] = hands;
  const axis = hr.clone().sub(hl);
  const len = axis.length() || 1;
  axis.divideScalar(len);
  const down = new THREE.Vector3(0, -1, 0);
  down.sub(axis.clone().multiplyScalar(down.dot(axis))).normalize();
  const side = new THREE.Vector3().crossVectors(axis, down);
  const R = S() * 0.5;
  const dir = down.clone().multiplyScalar(Math.cos(rope.angle)).add(side.multiplyScalar(Math.sin(rope.angle)));
  const pts = [];
  for (let i = 0; i <= 16; i++) {
    const s = i / 16;
    pts.push(hl.clone().lerp(hr, s).add(dir.clone().multiplyScalar(Math.sin(Math.PI * s) * R)));
  }
  const geo = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 32, Math.max(1.2, S() * 0.008), 5, false);
  if (rope.mesh) { rope.mesh.geometry.dispose(); rope.mesh.geometry = geo; }
  else { rope.mesh = new THREE.Mesh(geo, ropeMat); scene.add(rope.mesh); }
}

// ---- おえかき ----
function circle(cx, cy, r, n = 28, a0 = 0, a1 = Math.PI * 2) {
  const pts = [];
  for (let i = 0; i <= n; i++) { const a = a0 + ((a1 - a0) * i) / n; pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]); }
  return pts;
}
const SHAPES = {
  heart: () => {
    const p = [];
    for (let i = 0; i <= 40; i++) { const t = (i / 40) * Math.PI * 2; p.push([(16 * Math.sin(t) ** 3) / 17, -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) / 17]); }
    return [p];
  },
  star: () => {
    const p = [];
    for (let i = 0; i <= 10; i++) { const a = -Math.PI / 2 + (i * Math.PI) / 5; const r = i % 2 ? 0.42 : 1; p.push([Math.cos(a) * r, Math.sin(a) * r]); }
    return [p];
  },
  flower: () => {
    const s = [circle(0, 0, 0.22, 16)];
    for (let k = 0; k < 6; k++) { const a = (k * Math.PI) / 3; s.push(circle(Math.cos(a) * 0.52, Math.sin(a) * 0.52, 0.28, 18)); }
    return s;
  },
  smile: () => [circle(0, 0, 1, 36), circle(-0.35, -0.3, 0.09, 8), circle(0.35, -0.3, 0.09, 8), circle(0, 0.05, 0.55, 14, Math.PI * 0.15, Math.PI * 0.85)],
  sun: () => {
    const s = [circle(0, 0, 0.5, 24)];
    for (let k = 0; k < 8; k++) { const a = (k * Math.PI) / 4; s.push([[Math.cos(a) * 0.68, Math.sin(a) * 0.68], [Math.cos(a) * 1.0, Math.sin(a) * 1.0]]); }
    return s;
  },
  house: () => [[[-0.7, 1], [-0.7, 0], [0.7, 0], [0.7, 1], [-0.7, 1]], [[-0.9, 0.05], [0, -0.8], [0.9, 0.05]], [[-0.15, 1], [-0.15, 0.45], [0.2, 0.45], [0.2, 1]]],
  cat: () => [circle(0, 0.1, 0.8, 30), [[-0.65, -0.35], [-0.55, -0.95], [-0.2, -0.65]], [[0.65, -0.35], [0.55, -0.95], [0.2, -0.65]], circle(-0.3, 0, 0.07, 8), circle(0.3, 0, 0.07, 8), [[-0.9, 0.25], [-0.35, 0.3]], [[0.9, 0.25], [0.35, 0.3]], [[-0.15, 0.35], [0, 0.45], [0.15, 0.35]]],
  spiral: () => { const p = []; for (let i = 0; i <= 60; i++) { const a = i * 0.32; const r = 0.08 + i / 62; p.push([Math.cos(a) * r, Math.sin(a) * r]); } return [p]; },
};
const SHAPE_NAMES = { heart: 'ハート', star: 'ほし', flower: 'おはな', smile: 'にこにこ', sun: 'おひさま', house: 'おうち', cat: 'ねこ', spiral: 'ぐるぐる' };
const CRAYONS = ['#ff4d6d', '#ff9f1c', '#2ec4b6', '#3a86ff', '#8338ec', '#06d6a0', '#ef476f', '#ffd166'];
const art = { canvas: null, g: null, strokes: [], si: 0, pi: 0, penDown: false, last: null, color: '#ff4d6d', name: '', center: null };
function newArtCanvas() {
  const c = document.createElement('canvas');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  c.width = W * dpr; c.height = H * dpr;
  Object.assign(c.style, { position: 'absolute', left: '0', top: '0', width: W + 'px', height: H + 'px', pointerEvents: 'none', opacity: '1', transition: 'opacity 8s ease' });
  document.body.insertBefore(c, renderer.domElement); // キャラの後ろに描く
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  return { c, g };
}
function fadeArt(sec = 8) {
  const c = art.canvas;
  if (!c) return;
  art.canvas = null;
  c.style.transition = `opacity ${sec}s ease`;
  requestAnimationFrame(() => (c.style.opacity = '0'));
  setTimeout(() => c.remove(), sec * 1000 + 300);
}
function startDraw() {
  const keys = Object.keys(SHAPES);
  const key = pick(keys);
  const R = S() * rand(0.8, 1.1);
  const b = bounds();
  const cx = rand(b.minX + R, Math.max(b.minX + R, b.maxX - R));
  const cy = rand(b.minY + R * 0.8, Math.max(b.minY + R * 0.8, b.maxY - R * 0.8));
  art.strokes = SHAPES[key]().map((s) => s.map(([u, v]) => ({ x: cx + u * R, y: cy + v * R * 0.8 })));
  art.si = 0; art.pi = 0; art.penDown = false; art.last = null;
  art.color = pick(CRAYONS);
  art.name = SHAPE_NAMES[key];
  art.center = { x: cx, y: cy };
  const { c, g } = newArtCanvas();
  art.canvas = c; art.g = g;
  setMode('draw');
  say(pick(['おえかきしよ〜', 'なにかこうかな', 'クレヨンだ〜']), 1100);
}
const penPoint = () => ({ x: st.x, y: st.y + 2 });
function crayonLine(a, b) {
  const g = art.g;
  if (!g) return;
  const w = Math.max(2.5, S() * 0.035);
  g.strokeStyle = art.color;
  g.globalAlpha = 0.85; g.lineWidth = w;
  g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
  // クレヨンらしいかすれ
  for (let k = 0; k < 2; k++) {
    const j = () => (Math.random() - 0.5) * w * 0.7;
    g.globalAlpha = 0.3; g.lineWidth = w * 0.45;
    g.beginPath(); g.moveTo(a.x + j(), a.y + j()); g.lineTo(b.x + j(), b.y + j()); g.stroke();
  }
  g.globalAlpha = 1;
}
// おえかき中の移動（desired を返す）
function updateDraw() {
  const stroke = art.strokes[art.si];
  if (!stroke) {
    st.lookAt = art.center;
    say(pick([`できた！ ${art.name}！`, `${art.name}かけた〜`, 'じょうずでしょ？']), 1800);
    setMode('drawDone', 3.5);
    return { x: 0, y: 0 };
  }
  const target = stroke[art.penDown ? art.pi : 0];
  const p = penPoint();
  const dx = target.x - p.x, dy = target.y - p.y;
  const d = Math.hypot(dx, dy);
  if (d < 4) {
    if (!art.penDown) { art.penDown = true; art.pi = 1; art.last = { ...target }; }
    else {
      art.pi++;
      if (art.pi >= stroke.length) { art.penDown = false; art.si++; art.pi = 0; }
    }
    return { x: 0, y: 0 };
  }
  const sp = art.penDown ? S() * 0.55 : SPEED.wander() * 1.4;
  const s = Math.min(sp, d * 8);
  return { x: (dx / d) * s, y: (dy / d) * s };
}
function afterMoveDraw() {
  if (st.mode !== 'draw' || !art.penDown) return;
  const p = penPoint();
  if (art.last && Math.hypot(p.x - art.last.x, p.y - art.last.y) > 1.5) {
    crayonLine(art.last, p);
    art.last = p;
  }
}

function startSoloPlay() {
  if (!settings.soloPlay || st.plat || isLateNight()) return false;
  const r = Math.random();
  if (r < 0.34) startBall();
  else if (r < 0.67) startRope();
  else startDraw();
  return true;
}

// ================= バッテリー =================
const batt = { level: null, charging: null, warned: {}, fullSaid: false };
const lowBattery = () => batt.level != null && batt.level <= 15 && !batt.charging;
async function initBattery() {
  try {
    if (!navigator.getBattery) return;
    const b = await navigator.getBattery();
    const upd = () => onBattery(Math.round(b.level * 100), b.charging, false);
    b.addEventListener('levelchange', upd);
    b.addEventListener('chargingchange', upd);
    onBattery(Math.round(b.level * 100), b.charging, true);
  } catch (_) {}
}
const BATT_BUSY = new Set(['held', 'drop', 'jumpup', 'pressed', 'eat', 'carry', 'toss']);
function onBattery(pct, charging, initial) {
  const prevCharging = batt.charging;
  batt.level = pct;
  batt.charging = charging;
  if (!settings.battery || !modelReady) return;
  const canAct = !BATT_BUSY.has(st.mode);
  if (!initial && prevCharging !== null && charging !== prevCharging) {
    if (charging) {
      batt.warned = {};
      if (st.mode === 'sleep') st.sleepDeep = false;
      if (canAct) { st.wasLow = pct < 30; setMode('charge', 3.4); st.jumpT = 0; }
      say(pct < 30 ? 'わーい！ ごはん！' : pick(['じゅうでん ありがと〜', 'わーい ごはんだ〜']), 1300);
    } else {
      if (canAct) setMode('unplug', 2.4);
      say(pct <= 20 ? 'えっ、まだおなかすいてるのに…' : pick(['ごちそうさま！', 'おでかけ？', 'いってらっしゃい…？', 'よーし、がんばろ！']), 1600);
    }
    return;
  }
  if (charging) {
    if (pct >= 100 && !batt.fullSaid) { batt.fullSaid = true; say('おなかいっぱい！', 1500); }
    return;
  }
  batt.fullSaid = false;
  const lines = { 30: 'ちょっと おなかすいたかも', 20: 'おなかすいた…', 10: 'もうだめ… じゅうでんして…', 5: 'た、たすけて… でんちが…' };
  for (const th of [5, 10, 20, 30]) {
    if (pct <= th && !batt.warned[th]) {
      for (const k of [5, 10, 20, 30]) if (k >= th) batt.warned[k] = true;
      say(lines[th], 2200);
      if (canAct && st.mode !== 'sleep') setMode('hungry', th <= 10 ? 4 : 2.5);
      break;
    }
  }
}

// ---------------- 行動の選び方 ----------------
function pickWanderTarget() {
  const b = bounds();
  for (let i = 0; i < 12; i++) {
    const a = rand(0, Math.PI * 2);
    const r = rand(120, 380);
    const p = { x: clamp(st.x + Math.cos(a) * r, b.minX, b.maxX), y: clamp(st.y + Math.sin(a) * r * 0.6, b.minY, b.maxY) };
    if (!cursor.on || touch.on || dist({ x: p.x, y: p.y - S() * 0.5 }, cursor) > calmR()) return p;
  }
  return null;
}

// 乗れそうなウィンドウを選び、その下まで歩いていく
function tryGoToPlatform(force = false) {
  if (!settings.ridePlatforms || !segments.length) return false;
  const b = bounds();
  const cands = segments.filter((s) => s.y + S() * 0.55 <= b.maxY && s.x1 - s.x0 > S() * 1.2);
  if (!cands.length) return false;
  const seg = pick(cands);
  const x = rand(seg.x0 + S() * 0.5, seg.x1 - S() * 0.5);
  const target = { x: clamp(x, b.minX, b.maxX), y: clamp(seg.y + S() * 0.55, b.minY, b.maxY) };
  if (!force && cursor.on && !touch.on && dist({ x: target.x, y: target.y - S() * 0.5 }, cursor) < calmR()) return false;
  st.target = target;
  st.platGoal = { id: seg.id, relX: target.x - winById.get(seg.id).x };
  setMode('toPlat');
  return true;
}

// うたた寝: ユーザーが PC を使っていても、しばらく寝て自分で起きる
function startNap() {
  setMode('sleep');
  st.nap = true;
  st.sleepDeep = false;
  st.napDur = rand(25, 55);
  say(pick(['ふぁ〜', 'ねむ…', 'ちょっとだけ…']), 1300);
}

function chooseNext() {
  st.lookAt = null;
  const late = isLateNight();
  const night = isNight();
  if (late && Math.random() < 0.35) { setMode('sleep'); st.sleepDeep = true; return; }
  if ((late || night) && Math.random() < 0.25) { setMode('yawn', 1.8); say('ふぁ〜', 1500); return; }

  if (st.plat) {
    const r = Math.random();
    if (r < 0.4) { setMode('sit', rand(6, 15)); return; }
    if (r < 0.75) {
      const w = winById.get(st.plat.id);
      const seg = segAt(st.plat.id, st.x);
      if (w && seg) {
        st.target = { x: rand(seg.x0 + S() * 0.4, seg.x1 - S() * 0.4), y: st.y };
        setMode('wander');
        return;
      }
    }
    say(pick(['よいしょ', 'えいっ']), 800);
    fallOff(260);
    setMode('idle', rand(1, 2));
    return;
  }

  // おなかがすいている（バッテリーが少ない）
  if (lowBattery() && Math.random() < 0.3) { setMode('hungry', 3); say(pick(['おなかすいた…', 'ちからがでない…']), 1500); return; }
  // 画面に動きがないときは、遊ぶのと同じくらいの確率でうたた寝する
  const quiet = t - lastMotionAt > 12;
  const r = Math.random();
  if (quiet && r < 0.14) { startNap(); return; }
  // ひとりで遊ぶ（ボール・なわとび・おえかき）
  if (r >= 0.14 && r < 0.28 && startSoloPlay()) return;

  // ほかのキャラがいたら、ときどき誘って遊ぶ・話す・寄り添う
  if (peers.size && Math.random() < 0.4 && startInvite()) return;

  // なついていると、じっとしているカーソルの近くへ寄ってくる
  const cursorStill = t - cursor.lastMove > 3;
  if (cursor.on && saved.aff >= 60 && cursorStill && Math.random() < 0.3) {
    setMode('approach');
    return;
  }
  if (Math.random() < 0.45 && tryGoToPlatform()) return;
  const p = pickWanderTarget();
  if (p) {
    st.target = p;
    setMode('wander');
  } else setMode('idle', rand(1, 2));
}

// 16方向を試して、カーソルから一番離れられて画面外に出ない方向を選ぶ
function chooseFleeDir(threat = cursor) {
  const c = center();
  const b = bounds();
  const margin = S() * 0.3;
  let best = st.fleeDir;
  let bestScore = -Infinity;
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    const d = { x: Math.cos(a), y: Math.sin(a) };
    let score = 0;
    for (const reach of [110, 260]) {
      const p = { x: c.x + d.x * reach, y: c.y + d.y * reach };
      score += dist(p, threat);
      const fx = p.x, fy = p.y + S() * 0.5;
      const outX = Math.max(0, b.minX + margin - fx, fx - (b.maxX - margin));
      const outY = Math.max(0, b.minY + margin - fy, fy - (b.maxY - margin));
      score -= (outX + outY) * 4;
    }
    score += 60 * (d.x * st.fleeDir.x + d.y * st.fleeDir.y);
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  st.fleeDir = best;
  return best;
}

function shortestAngle(from, to) {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

// ---------------- 毎フレームの更新 ----------------
function update(dt) {
  t += dt;
  st.modeT += dt;
  updatePlatform();
  const c = center();
  const dCur = cursor.on ? dist(c, cursor) : Infinity;
  const late = isLateNight();

  // タイピングの状態
  typing.times = typing.times.filter((x) => t - x < 1.2);
  const typingNow = typing.times.length >= 3;
  if (typingNow && ['idle', 'wander', 'watch', 'approach'].includes(st.mode)) setMode('listen');
  if (typingNow && t - typing.streakStart > 120 && t - typing.lastPraise > 600 && !BUSY.has(st.mode)) {
    typing.lastPraise = t;
    say('がんばってるね', 1600);
    addAff(1, '', 0, false);
  }

  // 触れるモード: ホバー判定と「押したまま動かした/長押し」でつかむ
  if (touch.on) {
    const h = cursor.on && hitTest(cursor);
    if (h !== touch.hover) { touch.hover = h; syncClickable(); }
    if (touch.pending && (dist(cursor, touch.pressAt) > 6 || t - touch.pressT > 0.22)) startGrab();
    if (['idle', 'sit'].includes(st.mode) && dCur < 380) st.lookAt = { x: cursor.x, y: cursor.y };
    // なついていると、触れるモードではカーソルのそばに寄ってくる
    if (st.mode === 'idle' && !st.plat && saved.aff >= 40 && dCur > 260 && st.modeT > 1.5 && t - cursor.lastMove > 1.5) setMode('approach');
  } else if (touch.hover) {
    touch.hover = false;
    syncClickable();
  }

  // 放置されたら眠る。深夜はすぐ眠くなる
  if (st.mode !== 'sleep' && !BUSY.has(st.mode) && st.mode !== 'flee' && !touch.held) {
    if (userIdle > 180 || (late && userIdle > 25)) {
      setMode('sleep');
      st.sleepDeep = late;
    }
  }

  // カーソルが近づいたら逃げる（触れるモード中・忙しいときは逃げない）
  checkPressed();
  const canFlee = settings.avoidCursor && !touch.on && !BUSY.has(st.mode) && st.mode !== 'flee';
  if (canFlee && dCur < fleeR()) {
    if (st.mode === 'sleep') {
      if (st.sleepDeep) {
        // ぐっすり寝ているときは起きない
      } else {
        wakeUp('はっ！');
      }
    }
    if (st.mode !== 'sleep') {
      st.jumpT = 0;
      const d0 = { x: c.x - cursor.x, y: c.y - cursor.y };
      const l0 = Math.hypot(d0.x, d0.y) || 1;
      st.fleeDir = { x: d0.x / l0, y: d0.y / l0 };
      setMode('flee');
      say(saved.aff < 20 ? '！！' : '!', 700);
    }
  }

  let desired = { x: 0, y: 0 };
  let accel = 7;
  const moveTo = (target, speed, arriveR = 10) => {
    const dx = target.x - st.x;
    const dy = st.plat ? 0 : target.y - st.y;
    const d = Math.hypot(dx, dy);
    if (d < arriveR) return true;
    const s = Math.min(speed, d * 3);
    desired = { x: (dx / d) * s, y: (dy / d) * s };
    return false;
  };

  // 近くにほかのキャラがいたら、ときどきそっちを見る
  if (st.mode === 'idle' && !st.lookAt && peers.size) {
    for (const p of peers.values()) if (dist(p, st) < 420) { st.lookAt = peerHead(p); break; }
  }
  // 音楽
  if (music.state.active) updateDanceBeat();
  if (settings.dance && music.state.playing && (DANCE_OK.has(st.mode) || (st.mode === 'sleep' && !st.sleepDeep))) {
    if (st.mode === 'sleep') say('♪？', 900);
    else say(pick(['♪', 'この曲すき！', 'おどろ〜']), 1100);
    setMode('dance');
  }
  const socialDesired = SOCIAL.has(st.mode) ? updateSocial(dt) : null;
  if (socialDesired) {
    desired = socialDesired;
    accel = st.mode === 'chase' || st.mode === 'evade' ? 9 : 7;
  }

  switch (st.mode) {
    case 'flee': {
      if (!settings.avoidCursor || touch.on || dCur > calmR()) {
        st.lookAt = cursor.on ? { x: cursor.x, y: cursor.y } : null;
        setMode('idle', rand(1.5, 3));
        break;
      }
      const sp = SPEED.flee() * (saved.aff < 20 ? 1.15 : 1);
      if (st.plat) {
        // ウィンドウの上では端まで走り、追い詰められたら飛び降りる
        const seg = segAt(st.plat.id, st.x);
        const dir = st.x >= cursor.x ? 1 : -1;
        const edge = seg ? (dir > 0 ? seg.x1 - S() * 0.2 : seg.x0 + S() * 0.2) : st.x;
        if (!seg || Math.abs(edge - st.x) < 8) fallOff(320);
        else desired = { x: dir * sp, y: 0 };
      } else {
        const d = chooseFleeDir();
        desired = { x: d.x * sp, y: d.y * sp };
      }
      accel = 12;
      break;
    }
    case 'idle': {
      if (st.modeT > st.modeDur) chooseNext();
      break;
    }
    case 'wander': {
      if (moveTo(st.target, SPEED.wander()) || st.modeT > 8) setMode('idle', rand(2, 6));
      break;
    }
    case 'approach': {
      // カーソルのそばまで行って見上げる（逃げる距離より少し外側で止まる）
      const stopR = touch.on ? 110 : fleeR() + 35;
      if (!cursor.on) { setMode('idle', 1); break; }
      const dx = st.x - cursor.x, dy = st.y - S() * 0.5 - cursor.y;
      const l = Math.hypot(dx, dy) || 1;
      const b = bounds();
      const goal = { x: clamp(cursor.x + (dx / l) * stopR, b.minX, b.maxX), y: clamp(cursor.y + (dy / l) * stopR + S() * 0.5, b.minY, b.maxY) };
      st.lookAt = { x: cursor.x, y: cursor.y };
      if (moveTo(goal, SPEED.wander() * 1.3, 12) || st.modeT > 7) {
        if (Math.random() < 0.6) say(pick(['♪', 'なに？', 'えへ']), 900);
        setMode('watch', rand(2, 4));
      }
      break;
    }
    case 'curious': {
      if (moveTo(st.target, SPEED.curious(), 14) || st.modeT > 6) setMode('watch', rand(3, 6));
      break;
    }
    case 'watch': {
      if (st.modeT > st.modeDur) {
        if (st.lookAt && !touch.on) bored.push({ x: st.lookAt.x, y: st.lookAt.y, until: t + 20 });
        st.lookAt = null;
        setMode('idle', rand(1.5, 4));
      }
      break;
    }
    case 'toPlat': {
      const g = st.platGoal && winById.get(st.platGoal.id);
      if (!g) { setMode('idle', 1); break; }
      const tx = g.x + st.platGoal.relX;
      st.target = { x: tx, y: clamp(g.y + S() * 0.55, bounds().minY, bounds().maxY) };
      if (moveTo(st.target, SPEED.wander() * 1.2, 10) || st.modeT > 10) {
        const seg = segAt(st.platGoal.id, tx);
        if (seg && st.modeT <= 10) {
          st.jump = { y0: st.y, y1: seg.y, x0: st.x, x1: tx, id: seg.id };
          setMode('jumpup', 0.5);
        } else setMode('idle', 1);
      }
      break;
    }
    case 'jumpup': {
      const j = st.jump;
      const e = clamp(st.modeT / st.modeDur, 0, 1);
      const ease = e * e * (3 - 2 * e);
      const w = winById.get(j.id);
      const y1 = w ? w.y : j.y1;
      st.x = j.x0 + (j.x1 - j.x0) * ease;
      st.y = j.y0 + (y1 - j.y0) * ease;
      st.arc = Math.sin(Math.PI * e) * S() * 0.45;
      if (e >= 1) {
        st.arc = 0;
        const seg = w && segAt(j.id, st.x);
        if (seg) {
          st.plat = { id: j.id, relX: st.x - w.x };
          st.y = w.y;
          st.landT = 0;
          say('よっ', 700);
          setMode('idle', rand(1, 2));
        } else {
          st.y = j.y0;
          setMode('idle', 1);
        }
      }
      break;
    }
    case 'sit': {
      if (!st.plat) { setMode('idle', 1); break; }
      if (st.modeT > st.modeDur) setMode('idle', 0.5);
      break;
    }
    case 'listen': {
      // タイピングに合わせて揺れる。止まったら元に戻る
      if (!typingNow && t - typing.lastKey > 2) setMode('idle', rand(1, 3));
      break;
    }
    case 'talk': {
      if (st.modeT > st.modeDur && !ai.thinking) setMode('idle', rand(1, 2));
      break;
    }
    case 'yawn': {
      if (st.modeT > st.modeDur) setMode('idle', rand(1.5, 3));
      break;
    }
    case 'sleep': {
      st.zzzT = (st.modeT < dt * 1.5 ? (st.nap ? 0 : 99) : (st.zzzT || 0) + dt);
      if (st.zzzT > 2.6) { st.zzzT = 0; say(st.sleepDeep ? 'Zzz…' : 'zzz', 2000); }
      const morning = hourNow() >= 5 && hourNow() < 22;
      if (st.nap) {
        // うたた寝は時間がたったら自分で起きる（キー入力などでは起きない）
        if (st.modeT > st.napDur) { st.nap = false; wakeUp(pick(['ふぁ…', 'よくねた！', 'んー…'])); }
      } else if (userIdle < 2 && (!st.sleepDeep || morning)) wakeUp(st.sleepDeep ? 'ふぁ…おはよ' : 'はっ！');
      break;
    }
    case 'poked': {
      if (st.modeT > st.modeDur) setMode('idle', rand(1, 2.5));
      break;
    }
    case 'sulk': {
      if (st.modeT > st.modeDur) {
        st.lookAt = cursor.on ? { x: cursor.x, y: cursor.y } : null;
        setMode('idle', rand(1, 2));
      }
      break;
    }
    case 'held': {
      st.lift = approach(st.lift, S() * 0.35, 10, dt);
      const nx = clamp(cursor.x + touch.grabOff.x, 0, W);
      const ny = clamp(cursor.y + touch.grabOff.y + st.lift, S() * 0.4, H + st.lift);
      const vx = (nx - st.x) / Math.max(dt, 1e-3);
      const vy = (ny - st.y) / Math.max(dt, 1e-3);
      const kk = Math.min(1, dt * 12);
      touch.curV.x += (vx - touch.curV.x) * kk;
      touch.curV.y += (vy - touch.curV.y) * kk;
      st.x = nx;
      st.y = ny;
      st.vx = st.vy = 0;
      // やさしく持っているとなつく／乱暴に振り回すと嫌がる
      const sp = Math.hypot(touch.curV.x, touch.curV.y);
      if (sp < 500) { touch.calmHold += dt; touch.rough = 0; } else touch.calmHold = 0;
      if (sp > 1600) touch.rough += dt;
      if (touch.calmHold > 3) { touch.calmHold = 0; addAff(1, 'hold', 3, false); if (saved.aff >= 50 && Math.random() < 0.5) say('♥', 800); }
      if (touch.rough > 0.5) { touch.rough = 0; say(pick(['うぇ〜', 'めがまわる〜']), 900); addAff(-2, 'rough', 1); }
      break;
    }
    case 'drop': {
      accel = 2.5;
      if (st.lift <= 0 && st.liftV === 0 && st.modeT > 0.05) {
        say(st.thrown ? 'ひどい…' : pick(['ふぅ…', 'びっくりした', 'もう…']), 1200);
        st.thrown = false;
        setMode('idle', rand(1.5, 3));
      }
      break;
    }
    case 'eat': {
      if (!st.eat) { setMode('idle', 1); break; }
      if (st.modeT > st.modeDur) {
        say('すててくる！', 1000);
        setMode('carry');
      }
      break;
    }
    case 'carry': {
      if (!st.eat) { setMode('idle', 1); break; }
      if (moveTo(trashPoint(), SPEED.carry(), 16)) {
        st.jumpT = 0;
        say('ポイッ！', 800);
        setMode('toss', 0.9);
        tossFiles();
      }
      accel = 10;
      break;
    }
    case 'pressed': {
      const a = pressAmount();
      if (a === null) {
        // ウィンドウがどいた → ぷはっ
        st.press = null;
        st.jumpT = 0;
        say(pick(['ぷはっ！', 'ふぅ…たすかった', 'ぷはぁ']), 1100);
        setMode('pop', 0.7);
        break;
      }
      st.squish = a;
      const stuck = t - st.press.since;
      if (stuck > 1.2 && Math.floor(stuck / 2.2) !== Math.floor((stuck - dt) / 2.2)) say(pick(['むぎゅ…', 'おもい〜', 'たすけて〜']), 1200);
      // しばらくすると、横からもぞもぞ抜け出そうとする
      if (stuck > 3) {
        desired = { x: st.press.escapeDir * 45, y: 0 };
        accel = 4;
      }
      break;
    }
    case 'pop': {
      if (st.modeT > st.modeDur) setMode('idle', rand(1, 2));
      break;
    }
    case 'toss': {
      if (st.modeT > st.modeDur) setMode('idle', rand(1.5, 3));
      break;
    }
    case 'dance': {
      if (!settings.dance || !music.state.playing) {
        say(pick(['おしまい？', 'ふぅ〜 たのしかった']), 1200);
        setMode('idle', rand(1.5, 3));
        break;
      }
      // 8拍ごとに、ときどき♪
      if (dance.count !== st.lastDanceBeat) {
        st.lastDanceBeat = dance.count;
        if (dance.count % 8 === 0 && Math.random() < 0.3) say(pick(['♪', '♪♪', 'ノってきた！']), 900);
      }
      break;
    }
    case 'ball': {
      st.lookAt = { x: ball.x, y: ball.y - ball.h };
      if (st.modeT > st.playDur || !ball.active) {
        say(pick(['たのしかった♪', 'ふぅ〜', 'またあそぼ']), 1200);
        setMode('idle', rand(1.5, 3));
        break;
      }
      const bs = Math.hypot(ball.vx, ball.vy);
      if (bs > 70 || ball.h > 3) {
        // 転がっているボールを追いかける
        const tgt = { x: ball.x + ball.vx * 0.3, y: ball.y + ball.vy * 0.3 };
        if (dist(tgt, st) > S() * 0.35) moveTo(tgt, SPEED.curious());
      } else {
        // 止まったら、画面の真ん中寄りへ向けて蹴る
        if (!st.kickDir) {
          const toC = { x: W / 2 - ball.x, y: H * 0.65 - ball.y };
          const a = Math.atan2(toC.y, toC.x) + rand(-1.1, 1.1);
          st.kickDir = { x: Math.cos(a), y: Math.sin(a) * 0.6 };
        }
        const spot = { x: ball.x - st.kickDir.x * S() * 0.2, y: ball.y - st.kickDir.y * S() * 0.2 };
        if (moveTo(spot, SPEED.curious(), 16) || (st.modeT > 2 && dist(st, { x: ball.x, y: ball.y }) < S() * 0.25)) {
          const pw = rand(330, 620);
          ball.vx = st.kickDir.x * pw; ball.vy = st.kickDir.y * pw; ball.vh = rand(120, 420);
          st.kickT = 0;
          st.kickDir = null;
          st.kicks++;
          if (Math.random() < 0.35) say(pick(['えいっ', 'それっ', 'ナイス！']), 700);
        }
      }
      accel = 9;
      break;
    }
    case 'rope': {
      if (rope.stopped) {
        if (st.modeT > st.ropeStopAt + 1.3) {
          say(rope.count >= 20 ? `${rope.count}かい とべた！` : pick(['くやしい〜', 'もういっかい…はまた今度']), 1500);
          setMode('idle', rand(1.5, 3));
        }
        break;
      }
      const period = Math.max(0.55, 0.85 - rope.count * 0.01); // だんだん速く
      rope.angle += (dt * Math.PI * 2) / period;
      const cs = Math.cos(rope.angle);
      // なわが足元を通るたびに数える
      if (rope.prevCos < 0.95 && cs >= 0.95) {
        rope.count++;
        if (rope.count >= rope.failAt) {
          rope.stopped = true;
          st.ropeStopAt = st.modeT;
          st.landT = 0;
          say('あっ！', 900);
        } else if (rope.count <= 3 || rope.count % 5 === 0) say(String(rope.count), 500);
      }
      rope.prevCos = cs;
      break;
    }
    case 'draw': {
      const d = updateDraw();
      desired = d;
      accel = 14;
      break;
    }
    case 'drawDone': {
      st.lookAt = art.center;
      if (st.modeT > st.modeDur) { fadeArt(8); setMode('idle', rand(1.5, 3)); }
      break;
    }
    case 'charge': {
      if (st.modeT > 1.1 && !st.chargeSaid) { st.chargeSaid = true; say('もぐもぐ…', 1200); }
      if (st.modeT > st.modeDur) {
        st.chargeSaid = false;
        if (st.wasLow) say('げんき100ばい！', 1400);
        setMode('idle', rand(1, 2));
      }
      break;
    }
    case 'unplug':
    case 'hungry': {
      if (st.modeT > st.modeDur) setMode('idle', rand(1.5, 3));
      break;
    }
  }
  // 遊びを中断したら片付ける
  if (st.mode !== 'draw' && st.mode !== 'drawDone' && art.canvas) fadeArt(3);

  // 人型が座る・立ち上がる途中は、その場から動かない
  if (rig && rig.isBusy && rig.isBusy() && !['flee', 'held', 'drop', 'pressed', 'jumpup'].includes(st.mode)) desired = { x: 0, y: 0 };

  // ---- 移動 ----
  const held = st.mode === 'held';
  const jumping = st.mode === 'jumpup';
  if (!held && !jumping) {
    const k = Math.min(1, dt * accel);
    st.vx += (desired.x - st.vx) * k;
    st.vy += (desired.y - st.vy) * k;
    if (st.plat) {
      st.vy = 0;
      const seg = segAt(st.plat.id, st.x);
      const w = winById.get(st.plat.id);
      st.x += st.vx * dt;
      if (seg) {
        const lo = seg.x0 + S() * 0.2, hi = seg.x1 - S() * 0.2;
        if (st.x < lo || st.x > hi) { st.x = clamp(st.x, lo, hi); st.vx = 0; }
      }
      if (w) st.plat.relX = st.x - w.x;
    } else {
      st.x += st.vx * dt;
      st.y += st.vy * dt;
      const b = bounds();
      if (st.x < b.minX || st.x > b.maxX) { st.x = clamp(st.x, b.minX, b.maxX); st.vx = 0; }
      if (st.y < b.minY || st.y > b.maxY) { st.y = clamp(st.y, b.minY, b.maxY); st.vy = 0; }
    }
  }

  afterMoveDraw();
  updateBall(dt);

  // ---- 重力（持たれていないときに高さがあれば落ちる）----
  if (!held && (st.lift > 0 || st.liftV > 0)) {
    st.liftV -= 2600 * dt;
    st.lift += st.liftV * dt;
    if (st.lift <= 0) {
      st.lift = 0;
      st.landT = 0;
      if (st.liftV < -1100) st.splatT = 0; // 高いところから落ちると一瞬ぺしゃんこ
      if (st.liftV < -380) st.liftV = -st.liftV * 0.35;
      else st.liftV = 0;
    }
  }

  // ---- 見た目 ----
  const speed = Math.hypot(st.vx, st.vy);
  const airborne = held || st.lift > 0 || jumping;
  const moving = speed > 12 && !airborne ? 1 : 0;
  st.moveF += (moving - st.moveF) * Math.min(1, dt * 8);
  const fleeing = st.mode === 'flee';
  st.hopPhase += dt * (fleeing ? 17 : st.mode === 'carry' ? 14 : 9) * Math.max(st.moveF, 0.15);
  const hs = Math.abs(Math.sin(st.hopPhase));
  let hop = hs * S() * (fleeing ? 0.14 : 0.09) * st.moveF * (rig && rig.hopScale != null ? rig.hopScale : 1);

  if (st.jumpT >= 0) {
    st.jumpT += dt;
    const jd = rig && rig.jumpDur ? rig.jumpDur : 0.32;
    if (st.jumpT < jd) hop += (rig && rig.jumpCurve ? rig.jumpCurve(st.jumpT / jd) : Math.sin((Math.PI * st.jumpT) / jd) * 0.25) * S();
    else {
      st.jumpT = -1;
      if (rig && rig.jumpCurve) st.landT = 0; // 人型は着地でひざを曲げて受け止める
    }
  }
  st.bob = Math.max(0, st.bob - dt * 6);
  hop += st.bob * S() * 0.035;
  if (st.mode === 'sit') hop -= S() * (rig && rig.sitDrop != null ? rig.sitDrop : 0.13); // ふちに腰かけて脚を垂らす
  hop += st.arc;
  // 踊る（丸いキャラは拍に合わせて跳ねる）・なわとび
  if (st.mode === 'dance' && (!rig || rig.kind === 'glb')) hop += Math.sin(dance.phase * Math.PI) * S() * (0.05 + 0.05 * dance.energy);
  if (st.mode === 'rope' && !rope.stopped) hop += Math.pow(Math.max(0, (Math.cos(rope.angle) - 0.3) / 0.7), 0.7) * S() * 0.12;
  if (st.kickT >= 0) { st.kickT += dt; if (st.kickT > 0.45) st.kickT = -1; }

  const land = Math.pow(1 - hs, 6) * st.moveF;
  const sqK = rig && rig.squashScale != null ? rig.squashScale : 1;
  let sy = 1 - (land * 0.14 + 0) * sqK + hs * 0.05 * st.moveF * sqK;
  const breath = st.mode === 'sleep' ? Math.sin(t * 1.3) * 0.045 - 0.05 : Math.sin(t * 2.3) * 0.022;
  sy += breath * (1 - st.moveF) * sqK;
  if (held) sy = 1.06 + Math.sin(t * 20) * 0.03;
  if (st.mode === 'eat') sy *= 1 + Math.sin(st.modeT * 22) * 0.05; // もぐもぐ
  if (st.landT >= 0) {
    st.landT += dt;
    if (st.landT < 0.3) sy *= 1 - 0.22 * sqK * Math.sin((Math.PI * st.landT) / 0.3);
    else st.landT = -1;
  }
  // 下敷き・勢いよく落ちたときのぺしゃんこ
  if (st.mode === 'pressed') {
    st.squishNow = approach(st.squishNow ?? 1, st.squish ?? 1, 25, dt);
  } else if (st.mode === 'pop') {
    const e = st.modeT / st.modeDur;
    st.squishNow = 1 + Math.sin(e * Math.PI * 3) * 0.3 * (1 - e); // びよよん
  } else if (st.splatT >= 0) {
    st.splatT += dt;
    st.squishNow = st.splatT < 0.7 ? 0.35 + 0.65 * Math.pow(st.splatT / 0.7, 2) : 1;
    if (st.splatT >= 0.7) st.splatT = -1;
  } else {
    st.squishNow = approach(st.squishNow ?? 1, 1, 10, dt);
  }
  sy *= st.squishNow;
  hop *= Math.min(1, st.squishNow);
  st.hopNow = hop;
  const sxz = Math.min(1.9, (1 / Math.sqrt(sy)) * (1 + Math.max(0, 1 - st.squishNow) * 0.12)); // つぶれると横に広がる

  // 向き
  let yawTarget = Math.sin(t * 0.4) * 0.15;
  const front = airborne || ['talk', 'poked', 'eat', 'toss', 'listen', 'sleep', 'sit', 'yawn', 'pressed', 'pop', 'dance', 'rope', 'charge', 'hungry'].includes(st.mode) || st.feedHover;
  if (front) {
    yawTarget = held ? Math.sin(t * 3) * 0.12 : Math.sin(t * 0.7) * 0.1;
  } else if (st.mode === 'sulk') {
    yawTarget = Math.PI * 0.85;
  } else if (speed > 25) {
    yawTarget = Math.atan2(st.vx, st.vy);
  } else if (st.lookAt) {
    const lx = st.lookAt.x - c.x;
    const ly = st.lookAt.y - c.y;
    yawTarget = clamp(Math.atan2(lx, Math.max(ly, 0) + 120), -1.3, 1.3);
  }
  if (st.mode === 'sit') yawTarget = st.lookAt ? clamp((st.lookAt.x - c.x) / 300, -0.6, 0.6) : st.sitYaw || 0;
  // 話すときは相手のほうを向く／寄り添うときは正面を向いて少しだけ相手側へ
  const facePartner = ['chat', 'inviting', 'waitGuest', 'tagFreeze'].includes(st.mode) && st.lookAt && speed < 25;
  if (facePartner) yawTarget = clamp(Math.atan2(st.lookAt.x - c.x, Math.max(st.lookAt.y - c.y, 0) + 60), -1.4, 1.4);
  if (st.mode === 'cuddle' && st.lookAt) yawTarget = Math.sign(st.lookAt.x - c.x) * 0.3;
  if (st.mode === 'dance') {
    // 4つめの振り付けはくるっと回る。ほかは拍に合わせて左右に向く
    yawTarget = dance.pattern === 4 && dance.count % 8 < 4 ? ((dance.count % 4) + dance.phase) / 4 * Math.PI * 2 : Math.sin(Math.PI * (dance.count + dance.phase)) * 0.25;
  }
  if (st.mode === 'unplug') yawTarget = Math.sin(st.modeT * 3) * 0.6; // きょろきょろ
  const bodyYawTarget = speed > 25 || front || st.mode === 'sulk' || facePartner || st.mode === 'cuddle' ? yawTarget : yawTarget * 0.5;
  if (st.mode === 'dance' && dance.pattern === 4 && dance.count % 8 < 4) st.yaw = yawTarget; // 回転はそのまま
  else st.yaw += shortestAngle(st.yaw, bodyYawTarget) * Math.min(1, dt * (fleeing ? 14 : 6));
  animateJoints(dt, { fleeing, hs, yawTarget, speed, typingNow });

  // 傾き
  let leanZ = -(st.vx / SPEED.flee()) * 0.3 * (rig && rig.leanScale != null ? rig.leanScale : 1);
  if (st.mode === 'cuddle' && st.lookAt) leanZ = -Math.sign(st.lookAt.x - st.x) * 0.1; // 相手にもたれる
  let leanX = 0;
  if (st.mode === 'watch') leanX = 0.05;
  if (st.mode === 'listen') leanZ += Math.sin(t * 6) * 0.06;
  if (st.mode === 'sleep') leanZ += Math.sin(t * 0.7) * 0.05;
  if (held) {
    leanZ = clamp(touch.curV.x / 900, -0.7, 0.7) + Math.sin(t * 9) * 0.12;
    leanX = clamp(-touch.curV.y / 2500, -0.3, 0.3);
  }

  root.position.set(st.x, -st.y, 0);
  hopG.position.y = hop + st.lift + (st.rigOff || 0) * S();
  leanG.rotation.z += (leanZ - leanG.rotation.z) * Math.min(1, dt * 8);
  leanG.rotation.x += (leanX - leanG.rotation.x) * Math.min(1, dt * 4);
  squashG.scale.set(sxz, sy, sxz);
  sizeG.scale.setScalar(S());
  yawG.rotation.y = st.yaw;

  // 影: 床の上なら足元、ウィンドウの上ならそのふち。座っているときは出さない
  const shrink = 1 - Math.min(0.5, Math.max(0, hop + st.lift) / S());
  shadow.visible = st.mode !== 'sit' && !jumping;
  shadow.position.set(st.x, -st.y, -1500);
  shadow.scale.set(S() * 0.95 * shrink, S() * (st.plat ? 0.14 : 0.24) * shrink, 1);

  bubble.style.left = st.x + 'px';
  bubble.style.top = st.y - S() * (rig ? rig.bubbleHeight : 1.08) * Math.min(1, st.squishNow) - hop - st.lift + 'px';
}

// ---------------- 関節アニメーション ----------------
const jt = { neckY: 0, neckX: 0, neckZ: 0, armL: 0, armR: 0, armSwing: 0, legL: 0, legR: 0 };

function animateJoints(dt, { fleeing, hs, yawTarget, speed, typingNow }) {
  if (!rig) return;
  const mv = st.moveF;
  const phase = st.hopPhase;
  const m = st.mode;

  // 首
  let nY = 0, nX = 0, nZ = Math.sin(t * 0.9) * 0.04;
  if (st.lookAt && speed < 25) {
    nY = clamp(shortestAngle(st.yaw, yawTarget), -0.8, 0.8);
    nX = clamp((st.lookAt.y - center().y) / 400, -0.35, 0.3);
  }
  if (m === 'watch') nZ = Math.sin(t * 1.4) * 0.22;
  if (m === 'curious') nZ = 0.18;
  if (st.jumpT >= 0) nX = -0.35;
  if (mv > 0.1) nX += Math.sin(phase * 2) * 0.06 * mv;
  if (m === 'held') { nZ = Math.sin(t * 15) * 0.28; nX = -0.2; nY = Math.sin(t * 7) * 0.3; }
  if (m === 'poked') nZ = Math.sin(st.modeT * 18) * 0.25 * (1 - st.modeT / 0.9);
  if (m === 'sulk') { nX = 0.3; nZ = 0.1; }
  if (m === 'dance') { const b = 0.5 + 0.5 * Math.cos(dance.phase * Math.PI * 2); nX = 0.12 * b; nZ = 0.18 * Math.sin(Math.PI * (dance.count + dance.phase)); nY = 0; }
  if (m === 'hungry' || (m === 'idle' && lowBattery())) { nX = 0.35; nZ = 0.1; }
  if (m === 'unplug') nY = Math.sin(st.modeT * 3) * 0.5;
  if (m === 'draw') nX = 0.3; // 足元を見る
  if (m === 'listen') { nX = 0.12 + st.bob * 0.15; nZ = Math.sin(t * 6) * 0.1; }
  if (m === 'eat') { nX = Math.sin(st.modeT * 22) * 0.18; nZ = 0; }
  if (m === 'sleep') { nX = 0.45; nZ = 0.2 + Math.sin(t * 0.7) * 0.05; nY = 0; }
  if (m === 'yawn') { nX = -0.4 * Math.sin(Math.min(1, st.modeT / st.modeDur) * Math.PI); }
  if (st.feedHover) { nX = -0.3; nZ = 0; }
  if (m === 'pressed') { nX = 0; nZ = Math.sin(t * 14) * 0.15; nY = 0; }
  if (st.tiltT >= 0) {
    st.tiltT += dt;
    if (st.tiltT < 1.2) nZ = 0.35 * Math.sin(Math.min(1, st.tiltT / 0.25) * Math.PI / 2);
    else st.tiltT = -1;
  }
  jt.neckY = approach(jt.neckY, nY, 6, dt);
  jt.neckX = approach(jt.neckX, nX, m === 'eat' ? 20 : 8, dt);
  jt.neckZ = approach(jt.neckZ, nZ, 5, dt);

  // 腕: Arm_L は z+ で上がる、Arm_R は z- で上がる。x で前後に振る
  let up = Math.sin(t * 1.7) * 0.06;
  let swing = 0;
  if (mv > 0.05) { up = 0.25 + hs * 0.35; swing = Math.sin(phase) * 0.45; }
  if (fleeing) { up = 1.1 + Math.sin(t * 28) * 0.35; swing = Math.sin(t * 22) * 0.3; }
  if (m === 'watch') up = 0.1 + Math.max(0, Math.sin(t * 0.8)) * 0.15;
  let upL = up, upR = up;
  if (m === 'held') {
    upL = 1.0 + Math.sin(t * 26) * 0.6;
    upR = 1.0 + Math.sin(t * 26 + Math.PI) * 0.6;
    swing = Math.sin(t * 19) * 0.5;
  } else if (m === 'drop' || st.lift > 0) {
    upL = upR = 1.2;
  } else if (m === 'poked') {
    upL = upR = 0.7 + Math.sin(st.modeT * 20) * 0.3 * (1 - st.modeT / 0.9);
  } else if (m === 'sulk' || m === 'sleep') {
    upL = upR = -0.15;
  } else if (m === 'carry') {
    upL = upR = 1.3 + Math.sin(phase * 2) * 0.1; // 頭の上にかかげて運ぶ
  } else if (m === 'toss') {
    upL = upR = 1.4 * (1 - Math.min(1, st.modeT / 0.4));
  } else if (m === 'eat') {
    upL = upR = 0.5 + Math.sin(st.modeT * 22) * 0.15;
  } else if (m === 'yawn') {
    upL = upR = 1.4 * Math.sin(Math.min(1, st.modeT / st.modeDur) * Math.PI); // のび〜
  } else if (m === 'listen') {
    upL = 0.15 + st.bob * 0.4;
    upR = 0.15 + st.bob * 0.2;
  } else if (m === 'sit') {
    upL = upR = 0.05;
  }
  if (st.feedHover) { upL = upR = 1.0 + Math.sin(t * 12) * 0.15; }
  if (m === 'pressed') {
    // 手足をのばしてジタバタ
    upL = 1.35 + Math.sin(t * 18) * 0.15;
    upR = 1.35 + Math.sin(t * 18 + 1.3) * 0.15;
  }
  if (m === 'pop') { upL = upR = 1.2; }
  if (m === 'dance') {
    const b = Math.sin(dance.phase * Math.PI);
    const odd = dance.count % 2;
    switch (dance.pattern) {
      case 0: upL = odd ? 1.2 * b : 0.2; upR = odd ? 0.2 : 1.2 * b; break;
      case 1: upL = upR = 1.2 + Math.sin(dance.phase * Math.PI * 2) * 0.25; break;
      case 2: upL = upR = 0.5; swing = Math.sin(Math.PI * (dance.count + dance.phase)) * 0.7; break;
      case 3: upL = odd ? 1.5 : 0.1; upR = odd ? 0.1 : 1.5; break;
      default: upL = upR = 0.9; break;
    }
  }
  if (m === 'rope') { upL = upR = 0.15; swing = -0.2; }
  if (m === 'charge') { if (st.modeT < 1.1) upL = upR = 1.3 + Math.sin(t * 16) * 0.15; else { upL = upR = 0.6 + Math.sin(t * 20) * 0.15; } }
  if (m === 'hungry') { upL = upR = -0.2; }
  if (m === 'draw') { upL = 0.0; upR = 0.4; swing = -0.4; }
  jt.armL = approach(jt.armL, upL, 18, dt);
  jt.armR = approach(jt.armR, upR, 18, dt);
  jt.armSwing = approach(jt.armSwing, swing, 14, dt);

  // 脚: x- で前に出る
  let legL = mv > 0.05 ? Math.sin(phase) * (fleeing ? 0.7 : 0.5) * mv : 0;
  let legR = -legL;
  let rate = 16;
  if (m === 'held') { legL = Math.sin(t * 24) * 0.9; legR = -legL; rate = 30; }
  if (m === 'sit') { legL = -0.35 + Math.sin(t * 2.2) * 0.35; legR = -0.35 + Math.sin(t * 2.2 + Math.PI) * 0.35; } // ぶらぶら
  if (m === 'listen' && typingNow) { legL = Math.sin(t * 8) * 0.12; legR = -legL; }
  if (m === 'pressed') { legL = Math.sin(t * 16) * 0.5; legR = -legL; rate = 25; }
  if (m === 'dance') { legL = (dance.count % 2 ? -0.35 : 0.1) * Math.sin(dance.phase * Math.PI); legR = (dance.count % 2 ? 0.1 : -0.35) * Math.sin(dance.phase * Math.PI); rate = 25; }
  if (st.kickT >= 0) { legR = -1.1 * Math.sin(Math.min(1, st.kickT / 0.45) * Math.PI); rate = 40; } // ボールを蹴る
  jt.legL = approach(jt.legL, legL, rate, dt);
  jt.legR = approach(jt.legR, legR, rate, dt);
  const jd = rig.jumpDur || 0.32;
  st.rigOff = rig.apply(jt, {
    jumpP: st.jumpT >= 0 ? st.jumpT / jd : -1,
    landT: st.landT,
    air: st.lift > 1 || st.arc > 1 || m === 'held',
    jumpupE: m === 'jumpup' ? clamp(st.modeT / st.modeDur, 0, 1) : -1,
    vy: st.liftV,
    size: S(), modeT: st.modeT, modeDur: st.modeDur, feedHover: st.feedHover, sleepPose: st.sleepPose,
    partnerDir: st.lookAt && SOCIAL.has(m) ? Math.sign(st.lookAt.x - st.x) : 0,
    dance, kickT: st.kickT, ropeAngle: rope.angle, ropeStopped: rope.stopped, hungry: m === 'hungry' || lowBattery(),
    dt, t, mode: m, speed, moveF: mv, hop: st.hopNow + st.lift, vx: st.vx, curVx: touch.curV.x,
    talking: performance.now() < talkUntil, voiceLevel: voiceLevel(), aff: saved.aff,
  });
}

// main プロセスへキャラの位置を知らせる（動き検出から自分を除外するため）
setInterval(() => {
  if (!api) return;
  api.reportRect({ x: st.x - S() * 0.7, y: st.y - S() * 1.5 - st.lift, w: S() * 1.4, h: S() * 1.55 + st.lift });
}, 200);

// ほかのキャラに自分の位置と状態を知らせる（10回/秒）
setInterval(() => {
  if (!api || !api.sendPeerState || !modelReady) return;
  api.sendPeerState({ ai: ai.enabled, name: charaLabel, x: st.x, y: st.y, lift: st.lift, size: S(), mode: st.mode, kind: rig ? rig.kind : 'glb', social: !!social.partner, plat: !!st.plat });
}, 100);

let last = performance.now();
// 描く回数を減らす: 軽さ優先なら 30fps、眠っているときは 12fps
function targetFps() {
  if (settings.quality === 'smooth') return st.mode === 'sleep' ? 20 : 60;
  if (st.mode === 'sleep') return 12;
  if (touch.held || st.mode === 'dance' || PLAY.has(st.mode)) return 40;
  return 30;
}
renderer.setAnimationLoop(() => {
  const now = performance.now();
  if (now - last < 1000 / targetFps() - 3) return;
  const dt = Math.min(0.08, (now - last) / 1000);
  last = now;
  if (modelReady) { update(dt); updateRopeMesh(); if (vrm) { fitSpringsToScale(vrm, S() * modelScale); resetSpringsOnJump(); vrm.update(dt); } }
  renderer.render(scene, camera);
  if (settings.showPlatforms || dbgCanvas.width) drawPlatformDebug();
});
