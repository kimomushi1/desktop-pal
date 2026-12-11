// Desktop Pal Lite: デスクトップを自由に歩いて、ウィンドウに乗ったり座ったりするだけの軽量版
import * as THREE from 'three';
import { MMDLoader } from 'three/examples/jsm/loaders/MMDLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { createHumanRig, mmdAdapter, vrmAdapter, fitSpringsToScale } from './rig-human.js';

const api = window.pal || null;
const settings = { size: 130, ride: true, quality: 'light' };
let W = window.innerWidth;
let H = window.innerHeight;

// ---------------- three.js ----------------
const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
renderer.setClearColor(0x000000, 0);
const pixelRatioFor = () => (settings.quality === 'smooth' ? Math.min(window.devicePixelRatio || 1, 2) : 1);
renderer.setPixelRatio(pixelRatioFor());
renderer.setSize(W, H);
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);

// 1単位 = 1px の正投影カメラ
const camera = new THREE.OrthographicCamera(0, W, 0, -H, -3000, 3000);
camera.position.z = 1000;
const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0xffeef4, 2.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(0.4, 1, 1.2);
scene.add(sun);

// root(位置) → hop(上下) → sizeG(大きさ) → view(少し上から見る) → yaw(向き) → model
const root = new THREE.Group();
const hopG = new THREE.Group();
const sizeG = new THREE.Group();
const viewG = new THREE.Group();
const yawG = new THREE.Group();
root.add(hopG);
hopG.add(sizeG);
sizeG.add(viewG);
viewG.add(yawG);
viewG.rotation.x = 0.16;
scene.add(root);

// 足元の影
const shadow = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grad.addColorStop(0, 'rgba(0,0,0,0.3)');
  grad.addColorStop(0.6, 'rgba(0,0,0,0.1)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
  m.position.z = -1500;
  scene.add(m);
  return m;
})();

// ---------------- モデル ----------------
let rig = null;
let vrm = null;
let modelReady = false;

// 一瞬で大きく位置が変わったら（画面の切り替えなど）、揺れものを落ち着かせる
const _lastRoot = { x: null, y: null };
function resetSpringsOnJump() {
  const x = root.position.x, y = root.position.y;
  if (_lastRoot.x !== null && Math.hypot(x - _lastRoot.x, y - _lastRoot.y) > S() * 0.8 && vrm.springBoneManager) vrm.springBoneManager.reset();
  _lastRoot.x = x;
  _lastRoot.y = y;
}
let modelScale = 1; // モデルの単位 → 高さ 1 にする倍率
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

async function loadMmd(url) {
  const mesh = await new MMDLoader().loadAsync(url);
  mesh.frustumCulled = false;
  rig = createHumanRig(mmdAdapter(mesh), 'mmd');
  addModel(mesh);
  // テクスチャが見つからない材質は色だけで描く
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  setTimeout(() => {
    for (const m of mats) {
      for (const key of ['map', 'matcap']) {
        const tex = m[key];
        if (tex && (!tex.image || tex.image.width <= 1)) { m[key] = null; m.needsUpdate = true; }
      }
    }
  }, 2500);
}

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
  rig = createHumanRig(vrmAdapter(vrm), 'vrm');
  vrm.update(0);
  addModel(vrm.scene);
}

async function loadModel() {
  const info = api && api.getModelInfo ? await api.getModelInfo() : Object.fromEntries(new URLSearchParams(location.search));
  if (!info || !info.url) return;
  if (info.kind === 'vrm') await loadVrm(info.url);
  else await loadMmd(info.url);
  modelReady = true;
}
loadModel().catch((e) => console.error('モデルを読み込めませんでした', e));

// ---------------- 状態 ----------------
const st = {
  x: W / 2, y: H - 8, vx: 0, vy: 0,
  mode: 'idle', modeT: 0, modeDur: 2,
  target: null, yaw: 0, moveF: 0,
  lift: 0, liftV: 0, landT: -1, arc: 0,
  plat: null, platGoal: null, jump: null, sitYaw: 0,
};
let t = 0;
const S = () => settings.size * (rig ? rig.sizeMul : 1);
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const approach = (cur, target, rate, dt) => cur + (target - cur) * Math.min(1, dt * rate);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const bounds = () => ({ minX: S() * 0.6, maxX: W - S() * 0.6, minY: S() * 1.25, maxY: H - 6 });
const shortestAngle = (from, to) => {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
};
const wanderSpeed = () => S() * rig.speed.wander;

function setMode(mode, dur = 0) {
  st.mode = mode;
  st.modeT = 0;
  st.modeDur = dur;
  if (mode === 'sit') st.sitYaw = Math.random() < 0.5 ? -0.55 : 0.55; // 少しななめに腰かける
}

// ---------------- ウィンドウ（乗れる場所） ----------------
let wins = []; // 手前から奥の順 [{id, x, y, w, h}]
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
    if (top < S() * 1.15 || top > H - 20) return;
    let parts = [[Math.max(w.x, 0), Math.min(w.x + w.w, W)]];
    for (let j = 0; j < i; j++) {
      const o = wins[j];
      if (top >= o.y - 2 && top <= o.y + o.h) parts = subtract(parts, o.x, o.x + o.w); // 手前のウィンドウに隠れている部分
    }
    for (const [x0, x1] of parts) if (x1 - x0 >= minLen) segs.push({ id: w.id, y: top, x0, x1 });
  });
  segments = segs;
}
function setWindows(list) {
  wins = list;
  winById = new Map(list.map((w) => [w.id, w]));
  computeSegments();
}
function segAt(id, x) {
  const m = S() * 0.15;
  return segments.find((s) => s.id === id && x >= s.x0 + m && x <= s.x1 - m) || null;
}
function fallOff(hopUp = 0) {
  if (!st.plat) return;
  st.plat = null;
  const b = bounds();
  const newY = clamp(st.y + S() * 0.7, b.minY, b.maxY);
  st.lift += newY - st.y;
  st.y = newY;
  st.liftV = hopUp;
  if (st.mode === 'sit' || st.mode === 'wander') setMode('idle', rand(1, 2));
}
function updatePlatform() {
  if (!st.plat) return;
  const w = winById.get(st.plat.id);
  if (!w || !settings.ride) return fallOff();
  st.x = w.x + st.plat.relX;
  st.y = w.y;
  if (!segAt(st.plat.id, st.x)) fallOff();
}
function tryGoToPlatform() {
  if (!settings.ride || !segments.length) return false;
  const b = bounds();
  const cands = segments.filter((s) => s.y + S() * 0.55 <= b.maxY && s.x1 - s.x0 > S() * 1.2);
  if (!cands.length) return false;
  const seg = pick(cands);
  const x = rand(seg.x0 + S() * 0.5, seg.x1 - S() * 0.5);
  st.target = { x: clamp(x, b.minX, b.maxX), y: clamp(seg.y + S() * 0.55, b.minY, b.maxY) };
  st.platGoal = { id: seg.id, relX: st.target.x - winById.get(seg.id).x };
  setMode('toPlat');
  return true;
}
function pickWanderTarget() {
  const b = bounds();
  const a = rand(0, Math.PI * 2);
  const r = rand(120, 380);
  return { x: clamp(st.x + Math.cos(a) * r, b.minX, b.maxX), y: clamp(st.y + Math.sin(a) * r * 0.6, b.minY, b.maxY) };
}

function chooseNext() {
  if (st.plat) {
    const r = Math.random();
    if (r < 0.45) { setMode('sit', rand(6, 15)); return; }
    if (r < 0.8) {
      const seg = segAt(st.plat.id, st.x);
      if (seg) {
        st.target = { x: rand(seg.x0 + S() * 0.4, seg.x1 - S() * 0.4), y: st.y };
        setMode('wander');
        return;
      }
    }
    fallOff(260); // ぴょんと飛び降りる
    setMode('idle', rand(1, 2));
    return;
  }
  if (Math.random() < 0.45 && tryGoToPlatform()) return;
  st.target = pickWanderTarget();
  setMode('wander');
}

// ---------------- 毎フレーム ----------------
const jt = { neckX: 0, neckY: 0, neckZ: 0 };

function update(dt) {
  t += dt;
  st.modeT += dt;
  updatePlatform();

  let desired = { x: 0, y: 0 };
  const moveTo = (target, speed, arriveR = 10) => {
    const dx = target.x - st.x;
    const dy = st.plat ? 0 : target.y - st.y;
    const d = Math.hypot(dx, dy);
    if (d < arriveR) return true;
    const s = Math.min(speed, d * 3);
    desired = { x: (dx / d) * s, y: (dy / d) * s };
    return false;
  };

  switch (st.mode) {
    case 'idle':
      if (st.modeT > st.modeDur && st.lift <= 0) chooseNext();
      break;
    case 'wander':
      if (moveTo(st.target, wanderSpeed()) || st.modeT > 10) setMode('idle', rand(2, 6));
      break;
    case 'toPlat': {
      const g = st.platGoal && winById.get(st.platGoal.id);
      if (!g) { setMode('idle', 1); break; }
      const tx = g.x + st.platGoal.relX;
      st.target = { x: tx, y: clamp(g.y + S() * 0.55, bounds().minY, bounds().maxY) };
      if (moveTo(st.target, wanderSpeed() * 1.2, 10) || st.modeT > 12) {
        const seg = segAt(st.platGoal.id, tx);
        if (seg && st.modeT <= 12) {
          st.jump = { y0: st.y, y1: seg.y, x0: st.x, x1: tx, id: seg.id };
          setMode('jumpup', 0.6);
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
        if (w && segAt(j.id, st.x)) {
          st.plat = { id: j.id, relX: st.x - w.x };
          st.y = w.y;
          st.landT = 0;
        } else st.y = j.y0;
        setMode('idle', rand(1, 2));
      }
      break;
    }
    case 'sit':
      if (!st.plat) { setMode('idle', 1); break; }
      if (st.modeT > st.modeDur) setMode('idle', 0.6);
      break;
  }

  // 座る・立ち上がる途中はその場で
  if (rig.isBusy() && st.mode !== 'jumpup') desired = { x: 0, y: 0 };

  // ---- 移動 ----
  const jumping = st.mode === 'jumpup';
  if (!jumping) {
    const k = Math.min(1, dt * 7);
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

  // ---- 重力 ----
  if (st.lift > 0 || st.liftV > 0) {
    st.liftV -= 2600 * dt;
    st.lift += st.liftV * dt;
    if (st.lift <= 0) {
      st.lift = 0;
      st.landT = 0;
      st.liftV = st.liftV < -380 ? -st.liftV * 0.25 : 0;
    }
  }
  if (st.landT >= 0) { st.landT += dt; if (st.landT > 0.35) st.landT = -1; }

  // ---- 向き ----
  const speed = Math.hypot(st.vx, st.vy);
  const airborne = st.lift > 0 || jumping;
  st.moveF += ((speed > 12 && !airborne ? 1 : 0) - st.moveF) * Math.min(1, dt * 8);
  let yawTarget = Math.sin(t * 0.4) * 0.15;
  if (airborne) yawTarget = Math.sin(t * 0.7) * 0.1;
  else if (st.mode === 'sit') yawTarget = st.sitYaw;
  else if (speed > 25) yawTarget = Math.atan2(st.vx, st.vy);
  st.yaw += shortestAngle(st.yaw, yawTarget) * Math.min(1, dt * 6);

  // ---- 首 ----
  jt.neckX = approach(jt.neckX, st.moveF > 0.1 ? Math.sin(t * 4) * 0.03 : 0, 8, dt);
  jt.neckY = approach(jt.neckY, st.mode === 'sit' ? -st.sitYaw * 0.6 : 0, 4, dt); // 座ったら画面のほうを見る
  jt.neckZ = approach(jt.neckZ, Math.sin(t * 0.9) * 0.04, 5, dt);

  const rigOff = rig.apply(jt, {
    dt, t, mode: st.mode, speed, size: S(),
    air: st.lift > 1 || st.arc > 1,
    jumpP: -1,
    jumpupE: jumping ? clamp(st.modeT / st.modeDur, 0, 1) : -1,
    landT: st.landT,
    vy: st.liftV, vx: st.vx, hop: st.lift + st.arc,
  });
  if (vrm) {
    fitSpringsToScale(vrm, S() * modelScale);
    resetSpringsOnJump();
    vrm.update(dt);
  }

  root.position.set(st.x, -st.y, 0);
  hopG.position.y = st.arc + st.lift + rigOff * S();
  sizeG.scale.setScalar(S());
  yawG.rotation.y = st.yaw;

  const shrink = 1 - Math.min(0.5, (st.lift + st.arc) / S());
  shadow.visible = st.mode !== 'sit' && !jumping;
  shadow.position.set(st.x, -st.y, -1500);
  shadow.scale.set(S() * 0.6 * shrink, S() * (st.plat ? 0.1 : 0.16) * shrink, 1);
}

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
  computeSegments();
}
window.addEventListener('resize', () => resize(window.innerWidth, window.innerHeight));

// ---------------- main プロセスとのやりとり ----------------
if (api) {
  api.onSettings((s) => {
    Object.assign(settings, s);
    if (renderer.getPixelRatio() !== pixelRatioFor()) {
      renderer.setPixelRatio(pixelRatioFor());
      renderer.setSize(W, H);
    }
    if (s.width && s.height && (s.width !== W || s.height !== H)) resize(s.width, s.height);
    computeSegments();
  });
  api.onWindows(setWindows);
}
window.__lite = { st, setWindows, get segments() { return segments; }, get rig() { return rig; }, settings };

// 描く回数: 軽さ優先なら 30fps、ほとんど動いていないときは 20fps
let last = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now();
  const calm = st.mode === 'sit' || (st.mode === 'idle' && st.moveF < 0.05 && st.lift <= 0);
  const fps = settings.quality === 'smooth' ? 60 : calm ? 20 : 30;
  if (now - last < 1000 / fps - 3) return;
  const dt = Math.min(0.08, (now - last) / 1000);
  last = now;
  if (modelReady) update(dt);
  renderer.render(scene, camera);
});
