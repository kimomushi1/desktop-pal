// 人型モデル（MMD / VRM 共通）の関節・表情コントローラ（軽量版）
// 歩く・ジャンプ・ウィンドウのふちに座る・落ちる・まばたき だけを扱う。
//
// adapter:
//   bone(key)        … 'upper' 'lower' 'neck' 'head' 'armL' 'armR' 'elbowL' 'elbowR'
//                      'legL' 'legR' 'kneeL' 'kneeR' 'ankleL' 'ankleR' 'tailL' 'tailR' 'tie' を返す（なければ null）
//   rot(b, x, y, z)  … ボーンに回転を入れる（モデルの向きの違いはここで吸収）
//   face(key, v)     … 'blink' 'smile' を 0〜1 で
//   root             … モデル全体（ワールド座標の計算用）
import * as THREE from 'three';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const approach = (cur, target, rate, dt) => cur + (target - cur) * Math.min(1, dt * rate);

export function createHumanRig(A, kind) {
  const B = {};
  for (const k of ['upper', 'lower', 'neck', 'head', 'armL', 'armR', 'elbowL', 'elbowR', 'legL', 'legR', 'kneeL', 'kneeR', 'ankleL', 'ankleR', 'tailL', 'tailR', 'tie']) B[k] = A.bone(k) || null;
  const rot = (b, x, y, z) => b && A.rot(b, x, y, z);

  // 腕を体の横へ下ろす角度（モデルの腕の傾き＝T ポーズ / A ポーズから求める）
  const ARM_DOWN = (() => {
    if (!B.armL || !B.elbowL) return -1.2;
    A.root.updateMatrixWorld(true);
    const a = B.armL.getWorldPosition(new THREE.Vector3());
    const e = B.elbowL.getWorldPosition(new THREE.Vector3());
    const dx = Math.hypot(e.x - a.x, e.z - a.z), dy = a.y - e.y;
    if (dx < 1e-6) return -1.2;
    const below = Math.atan2(dy, dx); // 水平から下への角度
    return clamp(-(Math.PI / 2 - below) - 0.02, -1.48, -0.3);
  })();

  const LOCO = new Set(['idle', 'wander', 'toPlat']);
  const P = {
    lean: 0, twist: 0, sway: 0,
    thighL: 0, thighR: 0, kneeL: 0.05, kneeR: 0.05, ankleL: 0, ankleR: 0, spreadL: 0, spreadR: 0,
    armL: 0, armR: 0, swingL: 0, swingR: 0, elbowL: 0.25, elbowR: 0.25,
    crouch: 0, bob: 0, sitDrop: 0,
  };
  let walkPhase = 0;
  let walkAmt = 0;
  let blinkT = 2 + Math.random() * 3;
  let blinkPhase = -1;
  const face = { blink: 0, smile: 0 };
  const spring = { z: 0, vz: 0, x: 0, vx: 0 };
  let lastHop = 0;

  function crouchPose(T, k) {
    T.thighL += -0.75 * k; T.thighR += -0.75 * k;
    T.kneeL += 1.5 * k; T.kneeR += 1.5 * k;
    T.ankleL += -0.75 * k; T.ankleR += -0.75 * k;
    T.lean += 0.25 * k;
    T.crouch = Math.max(T.crouch, k);
  }

  // ふちに腰かける動き（キーフレーム）
  const K = {
    stand: { thigh: 0, knee: 0.05, ankle: 0, lean: 0, arm: 0.05, swing: 0, elbow: 0.25, drop: 0 },
    crouchLight: { thigh: -0.55, knee: 1.1, ankle: -0.55, lean: 0.2, arm: 0.15, swing: -0.4, elbow: 0.4, drop: 0.11 },
    edge: { thigh: -1.45, knee: 1.4, ankle: 0.15, lean: 0.05, arm: 0.15, swing: -0.35, elbow: 0.5, drop: 0.42 },
  };
  const SEQ = [['stand', 0], ['crouchLight', 0.35], ['edge', 0.45]];
  const TOTAL = SEQ.reduce((a, k) => a + k[1], 0);
  const sm = (x) => x * x * (3 - 2 * x);
  function seatPose(time) {
    let acc = 0;
    for (let i = 1; i < SEQ.length; i++) {
      const [name, dur] = SEQ[i];
      if (time <= acc + dur || i === SEQ.length - 1) {
        const f = sm(clamp((time - acc) / dur, 0, 1));
        const a = K[SEQ[i - 1][0]], b = K[name];
        const o = {};
        for (const key of Object.keys(a)) o[key] = a[key] + (b[key] - a[key]) * f;
        return o;
      }
      acc += dur;
    }
    return K.edge;
  }
  const seat = { on: false, dir: 0, t: 0 }; // dir: 1=座っていく, 0=座っている, -1=立ち上がる

  return {
    kind,
    isBusy: () => seat.dir !== 0,
    sizeMul: 1.45,
    speed: { wander: 0.42 },
    jumpDur: 0.62,
    apply(j, c) {
      const { dt, t, mode } = c;
      const T = {
        lean: 0, twist: 0, sway: Math.sin(t * 0.6) * 0.02,
        thighL: 0, thighR: 0, kneeL: 0.05, kneeR: 0.05, ankleL: 0, ankleR: 0, spreadL: 0.03, spreadR: 0.03,
        armL: 0.05 + Math.sin(t * 1.1) * 0.02, armR: 0.05 + Math.sin(t * 1.1 + 1) * 0.02,
        swingL: 0, swingR: 0, elbowL: 0.25, elbowR: 0.25,
        crouch: 0, bob: 0, sitDrop: 0,
      };
      let rate = 10;

      // ---- 歩く ----
      const walking = LOCO.has(mode) && c.speed > 6 && !c.air;
      walkAmt = approach(walkAmt, walking ? 1 : 0, 6, dt);
      if (walkAmt > 0.01) {
        const brisk = clamp(c.speed / 260, 0, 1);
        const stride = 0.3 + 0.25 * brisk;
        walkPhase += ((c.speed * dt) / (stride * c.size)) * Math.PI;
        const ph = walkPhase;
        const amp = (0.32 + 0.18 * brisk) * walkAmt;
        const sL = Math.sin(ph);
        T.thighL = -amp * sL;
        T.thighR = amp * sL;
        const flex = (x) => Math.max(0, Math.sin(x + Math.PI * 0.35));
        T.kneeL = 0.06 + walkAmt * (0.08 + (0.38 + 0.22 * brisk) * flex(ph) * (Math.cos(ph) > -0.2 ? 1 : 0.3));
        T.kneeR = 0.06 + walkAmt * (0.08 + (0.38 + 0.22 * brisk) * flex(ph + Math.PI) * (Math.cos(ph + Math.PI) > -0.2 ? 1 : 0.3));
        T.ankleL = -(T.thighL + T.kneeL) * 0.8;
        T.ankleR = -(T.thighR + T.kneeR) * 0.8;
        T.swingL = amp * 0.9 * sL;
        T.swingR = -amp * 0.9 * sL;
        T.elbowL = 0.3 + 0.35 * brisk + 0.25 * Math.max(0, -sL) * walkAmt;
        T.elbowR = 0.3 + 0.35 * brisk + 0.25 * Math.max(0, sL) * walkAmt;
        T.twist = 0.08 * sL * walkAmt;
        T.sway = 0.03 * Math.sin(ph) * walkAmt;
        T.bob = -0.012 * Math.abs(Math.sin(ph)) * walkAmt;
        rate = 30;
      }

      // ---- ジャンプ（その場）: 溜め → 腕を振り上げて跳ぶ ----
      if (c.jumpP >= 0 && !c.air) {
        const p = c.jumpP;
        if (p < 0.25) {
          const k = Math.sin((p / 0.25) * Math.PI * 0.5) * 0.55;
          crouchPose(T, k);
          T.swingL = T.swingR = (0.6 * k) / 0.55;
          T.armL = T.armR = 0.02;
          T.elbowL = T.elbowR = 0.2;
        } else {
          const q = (p - 0.25) / 0.75;
          T.swingL = T.swingR = -1.25 * Math.sin(Math.min(1, q * 2.2) * Math.PI * 0.5) * (1 - 0.5 * Math.max(0, q - 0.5) * 2);
          T.armL = T.armR = 0.1;
          T.elbowL = T.elbowR = 0.3;
          const tuck = Math.sin(q * Math.PI);
          T.thighL += -0.35 * tuck; T.thighR += -0.25 * tuck;
          T.kneeL += 0.7 * tuck; T.kneeR += 0.55 * tuck;
          T.ankleL += 0.3 * tuck; T.ankleR += 0.3 * tuck;
        }
        rate = 30;
      }
      // ---- 空中（落ちている・飛び乗っている） ----
      if (c.air) {
        const fall = c.vy < 0 ? 1 : 0.5;
        T.armL = T.armR = 0.35 + 0.25 * fall; T.swingL = T.swingR = -0.35; T.elbowL = T.elbowR = 0.35;
        T.thighL = -0.45; T.thighR = -0.2; T.kneeL = 0.9; T.kneeR = 0.6; T.ankleL = T.ankleR = 0.3;
        T.lean = 0.05;
        rate = 14;
      }
      // ---- ウィンドウへ飛び乗る ----
      if (c.jumpupE >= 0) {
        const e = c.jumpupE;
        if (e < 0.18) crouchPose(T, Math.sin((e / 0.18) * Math.PI * 0.5) * 0.6);
        else if (e < 0.85) {
          T.armL = T.armR = 0.15; T.swingL = T.swingR = -1.3; T.elbowL = T.elbowR = 0.3;
          T.thighL = -0.7; T.thighR = -0.4; T.kneeL = 1.1; T.kneeR = 0.8;
        }
        rate = 25;
      }
      // ---- 着地: ひざで受け止める ----
      if (c.landT >= 0 && c.landT < 0.3) {
        const k = Math.sin((c.landT / 0.3) * Math.PI) * 0.6;
        crouchPose(T, k);
        T.swingL = T.swingR = -0.4 * k; T.armL = T.armR = 0.3 * k + 0.05;
        rate = 35;
      }

      // ---- ふちに座る・立つ ----
      const want = mode === 'sit';
      if (c.air && seat.on) { seat.on = false; seat.dir = 0; }
      if (want && !seat.on) { seat.on = true; seat.dir = 1; seat.t = 0; }
      else if (!want && seat.on && seat.dir !== -1) { if (seat.dir === 0) seat.t = TOTAL; seat.dir = -1; }
      if (seat.on) {
        if (seat.dir === 1) { seat.t += dt; if (seat.t >= TOTAL) { seat.t = TOTAL; seat.dir = 0; } }
        else if (seat.dir === -1) { seat.t -= dt * 1.25; if (seat.t <= 0) { seat.on = false; seat.dir = 0; } }
      }
      if (seat.on) {
        const q = seatPose(seat.t);
        T.thighL = T.thighR = q.thigh;
        T.kneeL = T.kneeR = q.knee;
        T.ankleL = T.ankleR = q.ankle;
        T.lean = q.lean;
        T.armL = T.armR = q.arm;
        T.swingL = T.swingR = q.swing;
        T.elbowL = T.elbowR = q.elbow;
        T.sitDrop = q.drop;
        T.spreadL = T.spreadR = 0.03;
        if (seat.dir === 0) {
          // 脚をぶらぶら
          T.kneeL += Math.sin(t * 2.2) * 0.3;
          T.kneeR += Math.sin(t * 2.2 + Math.PI) * 0.3;
        }
        rate = 25;
      }

      for (const key of Object.keys(P)) P[key] = approach(P[key], T[key], key === 'crouch' || key === 'bob' ? 30 : key === 'sitDrop' ? 25 : rate, dt);

      rot(B.lower, 0, -P.twist, P.sway);
      rot(B.upper, P.lean, P.twist * 1.6, -P.sway * 0.5);
      rot(B.neck, j.neckX * 0.5, j.neckY * 0.5, j.neckZ * 0.5);
      rot(B.head, j.neckX * 0.5, j.neckY * 0.5, j.neckZ * 0.5);
      rot(B.armL, P.swingL, 0, ARM_DOWN + P.armL * 1.35);
      rot(B.armR, P.swingR, 0, -(ARM_DOWN + P.armR * 1.35));
      rot(B.elbowL, 0, -P.elbowL, 0);
      rot(B.elbowR, 0, P.elbowR, 0);
      rot(B.legL, P.thighL, 0, P.spreadL);
      rot(B.legR, P.thighR, 0, -P.spreadR);
      rot(B.kneeL, P.kneeL, 0, 0);
      rot(B.kneeR, P.kneeR, 0, 0);
      rot(B.ankleL, P.ankleL, 0, -P.spreadL);
      rot(B.ankleR, P.ankleR, 0, P.spreadR);

      // ---- 髪（MMD のツインテールなど物理まかせのボーン）のゆれ ----
      if (B.tailL || B.tailR || B.tie) {
        const hopV = (c.hop - lastHop) / Math.max(dt, 1e-3);
        lastHop = c.hop;
        const k = 60, damp = 7;
        spring.vz += (-c.vx * 0.0012 - spring.z) * k * dt - spring.vz * damp * dt;
        spring.z += spring.vz * dt;
        spring.vx += (clamp(hopV * 0.0009, -0.6, 0.6) + walkAmt * 0.05 * Math.sin(walkPhase * 2) - spring.x) * k * dt - spring.vx * damp * dt;
        spring.x += spring.vx * dt;
        const zz = clamp(spring.z, -0.9, 0.9);
        const xx = clamp(spring.x, -0.8, 0.8);
        rot(B.tailL, xx, 0, zz);
        rot(B.tailR, xx, 0, zz);
        rot(B.tie, xx * 0.5, 0, zz * 0.4);
      }

      // ---- 表情: まばたき・座っているときは少しにっこり ----
      let blink = 0;
      blinkT -= dt;
      if (blinkT <= 0 && blinkPhase < 0) { blinkPhase = 0; blinkT = 2.5 + Math.random() * 4; }
      if (blinkPhase >= 0) {
        blinkPhase += dt / 0.16;
        blink = Math.sin(Math.min(1, blinkPhase) * Math.PI);
        if (blinkPhase >= 1) blinkPhase = -1;
      }
      face.blink = approach(face.blink, blink, 40, dt);
      face.smile = approach(face.smile, mode === 'sit' ? 0.3 : 0, 6, dt);
      A.face('blink', clamp(face.blink, 0, 1));
      A.face('smile', clamp(face.smile, 0, 1));

      return -0.17 * P.crouch + P.bob - P.sitDrop;
    },
  };
}

// ---- MMD 用のアダプタ ----
export function mmdAdapter(mesh) {
  const bones = mesh.skeleton.bones;
  const byName = (n) => bones.find((b) => b.name === n) || null;
  // 物理演算で動く前提の「親のない」髪などのボーンを、頭や腰にくっつける
  const head = byName('頭');
  const lower = byName('下半身');
  mesh.updateMatrixWorld(true);
  const headY = head ? head.getWorldPosition(new THREE.Vector3()).y : 17;
  const wp = new THREE.Vector3();
  for (const b of bones) {
    if (b === bones[0] || b.parent === null || b.parent.isBone) continue;
    b.getWorldPosition(wp);
    const target = wp.y > headY * 0.85 ? head : lower;
    if (target) target.attach(b);
  }
  mesh.updateMatrixWorld(true);

  const N = {
    upper: '上半身', lower: '下半身', neck: '首', head: '頭',
    armL: '左腕', armR: '右腕', elbowL: '左ひじ', elbowR: '右ひじ',
    legL: '左足', legR: '右足', kneeL: '左ひざ', kneeR: '右ひざ', ankleL: '左足首', ankleR: '右足首',
    tailL: '左髪親', tailR: '右髪親', tie: 'ネクタイ1',
  };
  const dict = mesh.morphTargetDictionary || {};
  const inf = mesh.morphTargetInfluences || [];
  const morph = (...names) => {
    for (const n of names) if (n in dict) return dict[n];
    return -1;
  };
  const M = { blink: morph('まばたき', 'まばたき2'), smile: morph('笑い', 'にこ', 'にこ2') };
  return {
    root: mesh,
    bone: (k) => (N[k] ? byName(N[k]) : null),
    rot: (b, x, y, z) => b.rotation.set(x, y, z),
    face: (k, v) => { if (M[k] >= 0) inf[M[k]] = v; },
  };
}

// ---- VRM 用のアダプタ（正規化ボーンを動かす） ----
export function vrmAdapter(vrm) {
  const N = {
    upper: 'spine', neck: 'neck', head: 'head',
    armL: 'leftUpperArm', armR: 'rightUpperArm', elbowL: 'leftLowerArm', elbowR: 'rightLowerArm',
    legL: 'leftUpperLeg', legR: 'rightUpperLeg', kneeL: 'leftLowerLeg', kneeR: 'rightLowerLeg', ankleL: 'leftFoot', ankleR: 'rightFoot',
  };
  // VRM 0.x はモデルが -Z を向いているので、X と Z の回転を反対にする
  const v0 = vrm.meta && vrm.meta.metaVersion === '0';
  const em = vrm.expressionManager;
  const has = (n) => !!(em && em.getExpression(n));
  const F = { blink: has('blink') ? 'blink' : null, smile: has('happy') ? 'happy' : has('joy') ? 'joy' : null };
  return {
    root: vrm.scene,
    bone: (k) => (N[k] ? vrm.humanoid.getNormalizedBoneNode(N[k]) : null),
    rot: v0 ? (b, x, y, z) => b.rotation.set(-x, y, -z) : (b, x, y, z) => b.rotation.set(x, y, z),
    face: (k, v) => { if (F[k]) em.setValue(F[k], v); },
  };
}

// VRM の揺れもの（スプリングボーン）は「1 単位 = 1m」前提で力を計算するので、
// 画面のピクセル単位まで拡大して表示しているときは、力と当たり判定も同じ倍率にそろえる
export function fitSpringsToScale(vrm, k) {
  const m = vrm && vrm.springBoneManager;
  if (!m) return;
  if (m.__palScale === k) return;
  m.__palScale = k;
  for (const j of m.joints) {
    const s = j.settings;
    if (!j.__palBase) j.__palBase = { stiffness: s.stiffness, gravityPower: s.gravityPower, hitRadius: s.hitRadius };
    s.stiffness = j.__palBase.stiffness * k;
    s.gravityPower = j.__palBase.gravityPower * k;
    s.hitRadius = j.__palBase.hitRadius * k;
    for (const g of j.colliderGroups || []) {
      for (const c of g.colliders) {
        const sh = c.shape;
        if (sh && typeof sh.radius === 'number') {
          if (sh.__palBase == null) sh.__palBase = sh.radius;
          sh.radius = sh.__palBase * k;
        }
      }
    }
  }
}
