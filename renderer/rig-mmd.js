// MMD（PMX）の人型モデル用の関節・表情コントローラ
// app.js が計算した共通のポーズ（首・腕・脚の値）を、人型のボーンと表情モーフに当てはめる。
import * as THREE from 'three';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const approach = (cur, target, rate, dt) => cur + (target - cur) * Math.min(1, dt * rate);

// 物理演算で動く前提の「親のない」髪などのボーンを、頭や腰にくっつける
function reparentLooseBones(mesh) {
  const bones = mesh.skeleton.bones;
  const byName = (n) => bones.find((b) => b.name === n);
  const head = byName('頭');
  const lower = byName('下半身');
  mesh.updateMatrixWorld(true);
  const wp = new THREE.Vector3();
  // 頭の高さの 85% より上なら頭へ（モデルの大きさに合わせる）
  const headY = head ? head.getWorldPosition(new THREE.Vector3()).y : 17;
  const limit = headY * 0.85;
  for (const b of bones) {
    if (b === bones[0] || b.parent === null || b.parent.isBone) continue; // 親があるものはそのまま
    b.getWorldPosition(wp);
    const target = wp.y > limit ? head : lower;
    if (target) target.attach(b);
  }
  mesh.updateMatrixWorld(true);
}

// VRM の正規化ボーン（MMD のボーン名 → VRM の名前）
const VRM_BONES = {
  上半身: 'spine', 上半身2: 'chest', 首: 'neck', 頭: 'head',
  左腕: 'leftUpperArm', 右腕: 'rightUpperArm', 左ひじ: 'leftLowerArm', 右ひじ: 'rightLowerArm', 左手首: 'leftHand', 右手首: 'rightHand',
  左足: 'leftUpperLeg', 右足: 'rightUpperLeg', 左ひざ: 'leftLowerLeg', 右ひざ: 'rightLowerLeg', 左足首: 'leftFoot', 右足首: 'rightFoot',
};
// 表情（MMD のモーフ名 → VRM の表情名）
const VRM_FACE = {
  まばたき: 'blink', 笑い: 'happy', にこ: 'happy', あ: 'aa', い: 'ih', う: 'ou', お: 'oh', にっこり: 'happy',
  見開き: 'surprised', 困る: 'sad', おこ: 'angry', ウィンク: 'blinkLeft', ジト目: 'relaxed',
};

// mesh: MMD のメッシュ。vrm を渡すと VRM のモデルとして動かす（揺れもの・表情は VRM のしくみを使う）
export function createMmdRig(mesh, vrm = null) {
  if (vrm) mesh = vrm.scene;
  else reparentLooseBones(mesh);
  const bone = vrm
    ? (n) => (VRM_BONES[n] ? vrm.humanoid.getNormalizedBoneNode(VRM_BONES[n]) || null : null)
    : (n) => mesh.skeleton.bones.find((b) => b.name === n) || null;
  // VRM 0.x はモデルが -Z を向いているので、X と Z の回転を反対にする
  const flip = !!(vrm && vrm.meta && vrm.meta.metaVersion === '0');
  const R = flip ? (b, x, y, z) => b && b.rotation.set(-x, y, -z) : (b, x, y, z) => b && b.rotation.set(x, y, z);
  const B = {
    upper: bone('上半身'),
    upper2: bone('上半身2'),
    lower: bone('下半身'),
    neck: bone('首'),
    head: bone('頭'),
    armL: bone('左腕'),
    armR: bone('右腕'),
    elbowL: bone('左ひじ'),
    elbowR: bone('右ひじ'),
    wristL: bone('左手首'),
    wristR: bone('右手首'),
    legL: bone('左足'),
    legR: bone('右足'),
    kneeL: bone('左ひざ'),
    kneeR: bone('右ひざ'),
    ankleL: bone('左足首'),
    ankleR: bone('右足首'),
    tailL: bone('左髪親'),
    tailR: bone('右髪親'),
    tie: bone('ネクタイ1'),
    tail: bone('尻尾１') || bone('尻尾1') || bone('しっぽ1'),
  };

  // しっぽの続き（尻尾２〜）
  const tailChain = [];
  if (B.tail) {
    let b = B.tail.children.find((c) => c.isBone);
    while (b && tailChain.length < 30) {
      tailChain.push(b);
      b = b.children.find((c) => c.isBone);
    }
  }
  const TAIL_DROOP = -0.75;
  let tailSeated = 0;
  const _qMesh = new THREE.Quaternion(), _qPar = new THREE.Quaternion(), _m4 = new THREE.Matrix4(), _eTail = new THREE.Euler();

  // 表情モーフ
  const em = vrm && vrm.expressionManager;
  const dict = vrm ? {} : mesh.morphTargetDictionary || {};
  const inf = vrm ? [] : mesh.morphTargetInfluences || [];
  const morph = (...names) => {
    if (em) {
      for (const n of names) if (VRM_FACE[n] && em.getExpression(VRM_FACE[n])) return VRM_FACE[n];
      return -1;
    }
    for (const n of names) if (n in dict) return dict[n];
    return -1;
  };
  const M = {
    blink: morph('まばたき', 'まばたき2'),
    smile: morph('笑い', 'にこ', 'にこ2'),
    a: morph('あ'),
    i: morph('い'),
    u: morph('う'),
    o: morph('お'),
    grin: morph('にっこり', 'にこ2', 'にこ'),
    xx: morph('><', 'はぅ', 'うぎぎ'),
    wide: morph('見開き'),
    trouble: morph('困る'),
    angry: morph('おこ', '怒り', 'うぎぎ'),
    jito: morph('ジト目'),
    blush: morph('赤面'),
    browUp: morph('まゆ上'),
    wink: morph('ウィンク', 'ウィンク2'),
  };
  const face = {}; // 現在値
  for (const k of Object.keys(M)) face[k] = 0;
  let blinkT = 2 + Math.random() * 3;
  let blinkPhase = -1;
  let mouthT = 0;
  let mouthShape = 'a';

  // 髪（ツインテール）のゆれ: ばね
  const spring = { zL: 0, vzL: 0, zR: 0, vzR: 0, x: 0, vx: 0 };
  let lastHop = 0;

  // A ポーズから腕を体の横へ下ろす角度（モデルの腕の傾きから求める）
  const ARM_DOWN = (() => {
    if (!B.armL || !B.elbowL) return -0.95;
    mesh.updateMatrixWorld(true);
    const a = B.armL.getWorldPosition(new THREE.Vector3());
    const e = B.elbowL.getWorldPosition(new THREE.Vector3());
    const dx = Math.hypot(e.x - a.x, e.z - a.z), dy = a.y - e.y;
    if (dx < 1e-4) return -0.95;
    const below = Math.atan2(dy, dx); // 水平から下への角度
    return clamp(-(Math.PI / 2 - below) - 0.02, -1.45, -0.3);
  })();
  const LOCO = new Set(['idle', 'wander', 'flee', 'curious', 'approach', 'toPlat', 'carry', 'watch', 'listen', 'visit', 'chase', 'evade', 'ball', 'draw', 'hungry']);

  // なめらかに追いかける関節の値
  const P = {
    lean: 0, twist: 0, sway: 0,
    thighL: 0, thighR: 0, kneeL: 0.05, kneeR: 0.05, ankleL: 0, ankleR: 0, spreadL: 0, spreadR: 0,
    armL: 0, armR: 0, swingL: 0, swingR: 0, elbowL: 0.25, elbowR: 0.25,
    crouch: 0, bob: 0, sitDrop: 0,
  };
  let walkPhase = 0;
  let walkAmt = 0; // 0=立っている, 1=歩いている

  // しゃがむ（ひざを曲げる）ときの姿勢。k=0〜1
  function crouchPose(T, k) {
    T.thighL += -0.75 * k; T.thighR += -0.75 * k;
    T.kneeL += 1.5 * k; T.kneeR += 1.5 * k;
    T.ankleL += -0.75 * k; T.ankleR += -0.75 * k;
    T.lean += 0.25 * k;
    T.crouch = Math.max(T.crouch, k);
  }

  // ---- 座る・立つの動き（キーフレーム） ----
  // drop: 体を下げる量（体の高さに対する割合）
  const K = {
    stand: { thigh: 0, knee: 0.05, ankle: 0, lean: 0, arm: 0.05, swing: 0, elbow: 0.25, drop: 0 },
    crouch: { thigh: -0.9, knee: 1.8, ankle: -0.9, lean: 0.35, arm: 0.2, swing: -0.6, elbow: 0.4, drop: 0.2 },
    crouchLight: { thigh: -0.55, knee: 1.1, ankle: -0.55, lean: 0.2, arm: 0.15, swing: -0.4, elbow: 0.4, drop: 0.11 },
    kneel: { thigh: -0.15, knee: 1.6, ankle: 1.0, lean: 0.05, arm: 0.1, swing: -0.3, elbow: 0.4, drop: 0.27 },
    seiza: { thigh: -1.5, knee: 2.95, ankle: 1.2, lean: 0.08, arm: 0.02, swing: -0.55, elbow: 0.75, drop: 0.44 },
    sitBack: { thigh: -2.0, knee: 2.3, ankle: -0.3, lean: -0.12, arm: 0.25, swing: 0.55, elbow: 0.1, drop: 0.53 },
    hug: { thigh: -2.3, knee: 2.7, ankle: -0.45, lean: 0.45, arm: 0.12, swing: -1.15, elbow: 1.15, drop: 0.53 },
    edge: { thigh: -1.45, knee: 1.4, ankle: 0.15, lean: 0.05, arm: 0.15, swing: -0.35, elbow: 0.5, drop: 0.42 },
  };
  // [ポーズ, そこまでにかける秒数]
  const SEQ = {
    seiza: [['stand', 0], ['crouch', 0.45], ['kneel', 0.45], ['seiza', 0.6]], // しゃがむ → ひざをつく → かかとに座る
    hug: [['stand', 0], ['crouch', 0.5], ['sitBack', 0.5], ['hug', 0.6]], // しゃがむ → 手をついてお尻をおろす → ひざを抱える
    edge: [['stand', 0], ['crouchLight', 0.35], ['edge', 0.45]], // 少しかがむ → ふちに腰をおろす
  };
  const seat = { kind: null, dir: 0, t: 0 }; // dir: 1=座っていく, 0=座っている, -1=立ち上がる
  const seqTotal = (kind) => SEQ[kind].reduce((a, k) => a + k[1], 0);
  const sm = (x) => x * x * (3 - 2 * x);
  function seatPose(kind, time) {
    const seq = SEQ[kind];
    let acc = 0;
    for (let i = 1; i < seq.length; i++) {
      const [name, dur] = seq[i];
      if (time <= acc + dur || i === seq.length - 1) {
        const f = sm(clamp((time - acc) / dur, 0, 1));
        const a = K[seq[i - 1][0]], b = K[name];
        const o = {};
        for (const key of Object.keys(a)) o[key] = a[key] + (b[key] - a[key]) * f;
        return o;
      }
      acc += dur;
    }
    return K[seq[seq.length - 1][0]];
  }

  return {
    kind: vrm ? 'vrm' : 'mmd',
    // 座る・立ち上がる途中は歩き出さない
    isBusy: () => seat.dir !== 0,
    _debug: () => ({ seat: { ...seat }, sitDrop: P.sitDrop, thighL: P.thighL }),
    hands() {
      if (!B.wristL || !B.wristR) return null;
      const a = new THREE.Vector3(), b = new THREE.Vector3();
      B.wristL.getWorldPosition(a);
      B.wristR.getWorldPosition(b);
      return [a, b];
    },
    sizeMul: 1.45, // 人型は細長いので少し大きめに表示
    sitDrop: 0, // 座るときの高さは rig 側で（座る動きに合わせて）下げる
    bubbleHeight: 1.04,
    // おとなしく歩く速さ（体の高さ ÷ 秒）
    speed: { wander: 0.42, curious: 0.6, flee: 1.15, carry: 0.75 },
    hopScale: 0, // ぴょこぴょこ跳ねない
    leanScale: 0, // 進む方向へ体を傾けない
    squashScale: 0.15, // 伸び縮みはほんの少しだけ
    jumpDur: 0.62,
    // ジャンプの高さ（体の高さに対する割合）。最初の 25% はしゃがんで溜める
    jumpCurve(p) {
      if (p < 0.25) return 0;
      const q = (p - 0.25) / 0.75;
      return Math.sin(q * Math.PI) * 0.16;
    },
    hit(p, x, feet, s, grow) {
      // 頭まわり（ツインテール含む）と体
      if (Math.hypot(p.x - x, p.y - (feet - s * 0.86)) < s * 0.17 * grow) return true;
      return Math.abs(p.x - x) < s * 0.15 * grow && p.y < feet && p.y > feet - s * 0.78;
    },
    apply(j, c) {
      const { dt, t, mode } = c;
      const T = {
        lean: 0.0, twist: 0, sway: Math.sin(t * 0.6) * 0.02,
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
        const brisk = clamp(c.speed / 260, 0, 1); // 速いほど歩幅と腕の振りが大きい
        const stride = 0.3 + 0.25 * brisk; // 一歩の大きさ（体の高さに対する割合）
        walkPhase += (c.speed * dt) / (stride * c.size) * Math.PI;
        const ph = walkPhase;
        const A = (0.32 + 0.18 * brisk) * walkAmt; // ももの振り
        const sL = Math.sin(ph);
        const sR = Math.sin(ph + Math.PI);
        T.thighL = -A * sL; // マイナスで前
        T.thighR = -A * sR;
        // 前に振り出している脚（遊脚）はひざを曲げる
        // 遊脚のひざは振り出しの前半で一番曲がる（後ろへ蹴り上げすぎないよう控えめに）
        const flex = (x) => Math.max(0, Math.sin(x + Math.PI * 0.35));
        T.kneeL = 0.06 + walkAmt * (0.08 + (0.38 + 0.22 * brisk) * flex(ph) * (Math.cos(ph) > -0.2 ? 1 : 0.3));
        T.kneeR = 0.06 + walkAmt * (0.08 + (0.38 + 0.22 * brisk) * flex(ph + Math.PI) * (Math.cos(ph + Math.PI) > -0.2 ? 1 : 0.3));
        // 足の裏を地面と平行に
        T.ankleL = -(T.thighL + T.kneeL) * 0.8;
        T.ankleR = -(T.thighR + T.kneeR) * 0.8;
        // 腕は脚と反対に振る
        T.swingL = A * 0.9 * sL;
        T.swingR = -A * 0.9 * sL;
        T.elbowL = 0.3 + 0.35 * brisk + 0.25 * Math.max(0, -sL) * walkAmt;
        T.elbowR = 0.3 + 0.35 * brisk + 0.25 * Math.max(0, sL) * walkAmt;
        T.lean = 0.0; // 背すじはまっすぐ
        T.twist = 0.08 * sL * walkAmt; // 腰と肩が少しねじれる
        T.sway = 0.03 * Math.sin(ph) * walkAmt;
        T.bob = -0.012 * Math.abs(Math.sin(ph)) * walkAmt; // 脚を開いたときに少し沈む
        rate = 30;
      }

      // ---- モードごとの姿勢 ----
      switch (mode) {
        case 'held':
          // 持ち上げられてジタバタ
          T.armL = 1.1 + Math.sin(t * 16) * 0.35; T.armR = 1.1 + Math.sin(t * 16 + 2) * 0.35;
          T.swingL = Math.sin(t * 12) * 0.4; T.swingR = -T.swingL;
          T.elbowL = 0.7 + Math.sin(t * 16) * 0.3; T.elbowR = 0.7 - Math.sin(t * 16) * 0.3;
          T.thighL = -0.3 + Math.sin(t * 13) * 0.45; T.thighR = -0.3 - Math.sin(t * 13) * 0.45;
          T.kneeL = 0.6 + Math.sin(t * 13 + 1) * 0.4; T.kneeR = 0.6 - Math.sin(t * 13 + 1) * 0.4;
          rate = 25;
          break;
        case 'pressed':
          T.armL = 1.25 + Math.sin(t * 14) * 0.12; T.armR = 1.25 + Math.sin(t * 14 + 1.3) * 0.12;
          T.thighL = -0.2; T.thighR = -0.2; T.kneeL = T.kneeR = 0.3;
          T.spreadL = T.spreadR = 0.45;
          rate = 25;
          break;
        // 座る（ふち・正座・体育座り）は下の「座る・立つ」の流れで動かす
        case 'dance': {
          const d = c.dance;
          const b = 0.5 + 0.5 * Math.cos(d.phase * Math.PI * 2); // 拍の瞬間に 1
          const amp = 0.7 + 0.6 * d.energy;
          const odd = d.count % 2 ? 1 : -1;
          const sw = Math.sin(Math.PI * (d.count + d.phase)); // 2拍で1往復
          crouchPose(T, 0.22 * b * amp); // 拍に合わせてひざでリズムをとる
          T.lean = 0.02;
          T.sway = 0.1 * sw * amp;
          switch (d.pattern) {
            case 0: // 手拍子
              T.armL = T.armR = 0.45; T.swingL = T.swingR = -0.95; T.elbowL = T.elbowR = 0.85 + 0.4 * b * (d.count % 2);
              break;
            case 1: // サイドステップ
              T.spreadL = 0.05 + (odd > 0 ? 0.3 * b : 0); T.spreadR = 0.05 + (odd < 0 ? 0.3 * b : 0);
              T.armL = 0.3 + (odd > 0 ? 0.45 * b : 0); T.armR = 0.3 + (odd < 0 ? 0.45 * b : 0);
              T.swingL = -0.3 * sw; T.swingR = 0.3 * sw; T.elbowL = T.elbowR = 0.6;
              break;
            case 2: // 両手を上げてゆらゆら
              T.armL = T.armR = 1.5; T.elbowL = T.elbowR = 0.3; T.swingL = T.swingR = -0.2 + 0.15 * sw; T.sway = 0.16 * sw;
              break;
            case 3: // 交互に指さし
              if (odd > 0) { T.armR = 1.35; T.swingR = -0.6; T.elbowR = 0.1; T.armL = 0.15; T.swingL = 0.3; T.elbowL = 1.4; }
              else { T.armL = 1.35; T.swingL = -0.6; T.elbowL = 0.1; T.armR = 0.15; T.swingR = 0.3; T.elbowR = 1.4; }
              T.twist = 0.2 * odd;
              break;
            default: // くるっと回る（向きは app 側）
              T.armL = T.armR = 0.75; T.elbowL = T.elbowR = 0.3;
              break;
          }
          rate = 18;
          break;
        }
        case 'rope': {
          // 両手でなわを持って、なわが足元に来たら跳ぶ
          T.armL = T.armR = 0.38; T.swingL = T.swingR = -0.25; T.elbowL = T.elbowR = 0.55;
          const tuck = c.ropeStopped ? 0 : Math.pow(Math.max(0, (Math.cos(c.ropeAngle) - 0.3) / 0.7), 0.7);
          T.thighL = T.thighR = -0.25 * tuck;
          T.kneeL = T.kneeR = 0.1 + 0.6 * tuck;
          T.ankleL = T.ankleR = 0.35 * tuck;
          if (!c.ropeStopped) crouchPose(T, 0.12 * Math.max(0, -Math.cos(c.ropeAngle) - 0.6));
          else T.lean = 0.15;
          rate = 30;
          break;
        }
        case 'draw':
          // クレヨンを持った手を足元へ
          T.armR = 0.25; T.swingR = -0.55; T.elbowR = 0.25;
          break;
        case 'charge':
          if (c.modeT < 1.1) { T.armL = T.armR = 1.5; T.elbowL = T.elbowR = 0.2; } // ばんざい
          else { T.armL = T.armR = 0.35; T.swingL = T.swingR = -0.7; T.elbowL = T.elbowR = 1.7; } // もぐもぐ
          break;
        case 'unplug':
          T.swingL = T.swingR = -0.2; T.elbowL = T.elbowR = 0.9;
          break;
        case 'chat':
          if (c.talking) { T.swingL = -0.25 + Math.sin(t * 5) * 0.1; T.elbowL = 0.9; } // しゃべるとき手ぶり
          break;
        case 'cuddle':
          // 相手側の腕を少し寄せる
          if (c.partnerDir > 0) { T.swingL = -0.2; T.elbowL = 0.5; } else if (c.partnerDir < 0) { T.swingR = -0.2; T.elbowR = 0.5; }
          break;
        case 'carry':
          // 頭の上にかかげて運ぶ
          T.armL = T.armR = 1.55; T.swingL = T.swingR = -0.25; T.elbowL = T.elbowR = 0.9;
          break;
        case 'toss':
          T.armL = T.armR = 1.4 * (1 - Math.min(1, c.modeT / 0.4)) + 0.3; T.swingL = T.swingR = -0.6; T.elbowL = T.elbowR = 0.3;
          break;
        case 'eat':
          T.armL = T.armR = 0.35; T.swingL = T.swingR = -0.7; T.elbowL = T.elbowR = 1.7; // 両手を口元へ
          break;
        case 'yawn': {
          const e = Math.sin(Math.min(1, c.modeT / c.modeDur) * Math.PI);
          T.armL = T.armR = 1.6 * e; T.elbowL = T.elbowR = 0.3 + 0.4 * (1 - e); T.lean = -0.1 * e; // のび〜
          break;
        }
        case 'poked':
          T.armL = T.armR = 0.45 + 0.25 * Math.sin(c.modeT * 18) * (1 - c.modeT / 0.9);
          T.swingL = T.swingR = -0.3; T.elbowL = T.elbowR = 1.0; // びくっと手を胸の前に
          break;
        case 'sulk':
          T.swingL = T.swingR = 0.25; T.elbowL = T.elbowR = 0.2; T.lean = 0.08; // 手を後ろに組んでぷいっ
          break;
        case 'listen':
          if (!walking) { T.swingL = T.swingR = -0.15; T.elbowL = T.elbowR = 0.6; }
          break;
        case 'pop':
          T.armL = T.armR = 0.9; T.elbowL = T.elbowR = 0.3;
          break;
        default:
          break;
      }
      if (c.feedHover) { T.armL = T.armR = 0.7; T.swingL = T.swingR = -0.5; T.elbowL = T.elbowR = 0.4; }

      // ---- ジャンプ: 溜め → 踏み切り（腕を振り上げる）→ 空中（ひざを軽くたたむ）→ 着地で受け止める ----
      if (c.jumpP >= 0 && !c.air) {
        const p = c.jumpP;
        if (p < 0.25) {
          const k = Math.sin((p / 0.25) * Math.PI * 0.5) * 0.55;
          crouchPose(T, k);
          T.swingL = T.swingR = 0.6 * k / 0.55; // 腕を後ろに引く
          T.armL = T.armR = 0.02;
          T.elbowL = T.elbowR = 0.2;
        } else {
          const q = (p - 0.25) / 0.75;
          // 腕を前から上へ振り上げて、下りながら戻す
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
      // 落ちている・飛び乗っている最中
      if (c.air && mode !== 'held') {
        const fall = c.vy < 0 ? 1 : 0.5;
        T.armL = T.armR = 0.35 + 0.25 * fall; T.swingL = T.swingR = -0.35; T.elbowL = T.elbowR = 0.35;
        T.thighL = -0.45; T.thighR = -0.2; T.kneeL = 0.9; T.kneeR = 0.6; T.ankleL = T.ankleR = 0.3;
        T.lean = 0.05;
        rate = 14;
      }
      if (c.jumpupE >= 0) {
        const e = c.jumpupE;
        if (e < 0.18) crouchPose(T, Math.sin((e / 0.18) * Math.PI * 0.5) * 0.6);
        else if (e < 0.85) {
          T.armL = T.armR = 0.15; T.swingL = T.swingR = -1.3; T.elbowL = T.elbowR = 0.3;
          T.thighL = -0.7; T.thighR = -0.4; T.kneeL = 1.1; T.kneeR = 0.8;
        }
        rate = 25;
      }
      // 着地: ひざを曲げて衝撃を受け止め、腕は前へ
      if (c.landT >= 0 && c.landT < 0.3 && mode !== 'held') {
        const k = Math.sin((c.landT / 0.3) * Math.PI) * 0.6;
        crouchPose(T, k);
        T.swingL = T.swingR = -0.4 * k; T.armL = T.armR = 0.3 * k + 0.05;
        rate = 35;
      }

      // おなかがすいて（バッテリーが少なくて）しょんぼり
      if (c.hungry && !walking && (mode === 'hungry' || mode === 'idle')) {
        crouchPose(T, 0.12);
        T.lean = 0.12; T.armL = T.armR = -0.05; T.elbowL = T.elbowR = 0.1; T.swingL = T.swingR = 0.05;
      }
      // ボールを蹴る: 足を後ろに引いてから振り抜く
      if (c.kickT >= 0) {
        const k = c.kickT / 0.45;
        if (k < 0.3) { T.thighR = 0.45 * (k / 0.3); T.kneeR = 1.0 * (k / 0.3); }
        else { const q = (k - 0.3) / 0.7; T.thighR = 0.45 - 1.6 * Math.sin(q * Math.PI * 0.5) * (1 - 0.4 * q); T.kneeR = 1.0 * (1 - q) + 0.1; }
        T.armL = 0.45; T.armR = 0.3; T.swingL = -0.4; T.swingR = 0.4;
        rate = 40;
      }

      // ---- 座る・立つ ----
      const want = mode === 'sleep' ? (c.sleepPose === 'hug' ? 'hug' : 'seiza') : mode === 'sit' ? 'edge' : null;
      const quick = mode === 'flee' || mode === 'held' || mode === 'drop' || mode === 'pressed';
      if (quick && seat.kind) { seat.kind = null; seat.dir = 0; } // 急ぐときはすぐ立つ
      if (want && seat.kind !== want) {
        // 別の座り方 or 新しく座る: 立った状態から座っていく
        seat.kind = want; seat.dir = 1; seat.t = 0;
      } else if (!want && seat.kind && seat.dir !== -1) {
        if (seat.dir === 0) seat.t = seqTotal(seat.kind); // 座りきっていたら最後から、途中なら今の位置から戻る
        seat.dir = -1;
      }
      if (seat.kind) {
        const total = seqTotal(seat.kind);
        if (seat.dir === 1) { seat.t += dt; if (seat.t >= total) { seat.t = total; seat.dir = 0; } }
        else if (seat.dir === -1) { seat.t -= dt * 1.25; if (seat.t <= 0) { seat.kind = null; seat.dir = 0; } }
      }
      if (seat.kind) {
        const q = seatPose(seat.kind, seat.t);
        T.thighL = T.thighR = q.thigh;
        T.kneeL = T.kneeR = q.knee;
        T.ankleL = T.ankleR = q.ankle;
        T.lean = q.lean;
        T.armL = T.armR = q.arm;
        T.swingL = T.swingR = q.swing;
        T.elbowL = T.elbowR = q.elbow;
        T.sitDrop = q.drop;
        T.spreadL = T.spreadR = 0.03;
        // ふちに座りきったら脚をぶらぶら
        if (seat.kind === 'edge' && seat.dir === 0) {
          T.kneeL += Math.sin(t * 2.2) * 0.3;
          T.kneeR += Math.sin(t * 2.2 + Math.PI) * 0.3;
        }
        // ひざをつくときは左右を少しずらす（片ひざずつ）
        if (seat.kind === 'seiza' && seat.dir !== 0) {
          const q2 = seatPose('seiza', clamp(seat.t - 0.12 * seat.dir, 0, seqTotal('seiza')));
          T.thighR = q2.thigh; T.kneeR = q2.knee; T.ankleR = q2.ankle;
        }
        rate = 25;
      }

      // ---- なめらかに反映 ----
      for (const key of Object.keys(P)) P[key] = approach(P[key], T[key], key === 'crouch' || key === 'bob' ? 30 : key === 'sitDrop' ? 25 : rate, dt);

      R(B.lower, 0, -P.twist, P.sway);
      R(B.upper, P.lean, P.twist * 1.6, -P.sway * 0.5);
      R(B.neck, j.neckX * 0.5, j.neckY * 0.5, j.neckZ * 0.5);
      R(B.head, j.neckX * 0.5, j.neckY * 0.5, j.neckZ * 0.5);

      // 腕: armL/armR は「上げ具合」（0=下ろす）。swing はマイナスで前
      R(B.armL, P.swingL, 0, ARM_DOWN + P.armL * 1.35);
      R(B.armR, P.swingR, 0, -(ARM_DOWN + P.armR * 1.35));
      R(B.elbowL, 0, -P.elbowL, 0);
      R(B.elbowR, 0, P.elbowR, 0);

      R(B.legL, P.thighL, 0, P.spreadL);
      R(B.legR, P.thighR, 0, -P.spreadR);
      R(B.kneeL, P.kneeL, 0, 0);
      R(B.kneeR, P.kneeR, 0, 0);
      R(B.ankleL, P.ankleL, 0, -P.spreadL);
      R(B.ankleR, P.ankleR, 0, P.spreadR);

      // ---- ツインテールのゆれ ----
      const hopV = (c.hop - lastHop) / Math.max(dt, 1e-3);
      lastHop = c.hop;
      const drive = -c.vx * 0.0012 + (mode === 'held' ? -c.curVx * 0.0009 : 0);
      const k = 60, damp = 7;
      spring.vzL += (drive - spring.zL) * k * dt - spring.vzL * damp * dt;
      spring.zL += spring.vzL * dt;
      spring.vx += ((clamp(hopV * 0.0009, -0.6, 0.6) + walkAmt * 0.05 * Math.sin(walkPhase * 2)) - spring.x) * k * dt - spring.vx * damp * dt;
      spring.x += spring.vx * dt;
      const zz = clamp(spring.zL, -0.9, 0.9);
      const xx = clamp(spring.x, -0.8, 0.8);
      R(B.tailL, xx, 0, zz + (mode === 'held' ? Math.sin(t * 9) * 0.25 : 0));
      R(B.tailR, xx, 0, zz + (mode === 'held' ? Math.sin(t * 9 + 1) * 0.25 : 0));
      R(B.tie, xx * 0.5, 0, zz * 0.4);
      if (B.tail) {
        // しっぽ: 根元で少し垂らし、先へ向かってゆらゆら
        // 座っていたら床に沿わせる。腰の傾きを打ち消して、見た目の角度で決める
        const seated = tailSeated = clamp(P.crouch * 1.5 + P.sitDrop * 3 + (seat.kind ? 0.7 : 0), 0, 1);
        const droop = TAIL_DROOP * (1 - seated) - 0.2 * seated;
        const par = B.tail.parent;
        par.updateWorldMatrix(true, false);
        mesh.updateWorldMatrix(false, false);
        _qMesh.setFromRotationMatrix(_m4.extractRotation(mesh.matrixWorld)).invert();
        _qPar.setFromRotationMatrix(_m4.extractRotation(par.matrixWorld)).premultiply(_qMesh).invert();
        _eTail.set(droop + xx * 0.6 + Math.sin(t * 1.7) * 0.06, Math.sin(t * 1.1) * 0.2 + zz * 0.5, 0);
        B.tail.quaternion.setFromEuler(_eTail).premultiply(_qPar);
        for (let i = 0; i < tailChain.length; i++) {
          const w = Math.sin(t * 1.6 - i * 0.45);
          tailChain[i].rotation.set(-TAIL_DROOP * 0.09 * (1 - tailSeated) + 0.004 * tailSeated, w * 0.05 + zz * 0.03, 0);
        }
      }

      // ---- 表情 ----
      const target = {};
      for (const key of Object.keys(M)) target[key] = 0;
      switch (mode) {
        case 'poked': target.smile = 0.8; target.blush = 0.5; break;
        case 'approach': case 'pop': target.smile = 0.6; break;
        case 'sulk': target.angry = 0.9; target.jito = 0.6; break;
        case 'flee': target.wide = 0.6; target.trouble = 0.5; break;
        case 'held': target.xx = 1; break;
        case 'pressed': target.xx = 1; target.trouble = 0.6; break;
        case 'drop': target.wide = 0.8; break;
        case 'curious': case 'watch': target.wide = 0.25; target.browUp = 0.4; break;
        case 'eat': target.grin = 0.5; break;
        case 'toss': target.smile = 1; break;
        case 'sleep': target.blink = 1; break;
        case 'yawn': target.blink = 0.7; target.o = 0.8; break;
        case 'listen': target.smile = 0.25; break;
        case 'sit': target.smile = 0.3; break;
        case 'chat': case 'cuddle': target.smile = 0.45; break;
        case 'chase': target.grin = 0.6; break;
        case 'evade': target.smile = 0.5; target.wide = 0.3; break;
        case 'tagFreeze': target.xx = 0.8; break;
        case 'dance': target.smile = 0.7; if (c.dance.pattern === 3 && c.dance.count % 8 === 7) target.wink = 1; break;
        case 'ball': target.grin = 0.4; break;
        case 'rope': if (c.ropeStopped) target.trouble = 0.8; else target.smile = 0.5; break;
        case 'draw': target.smile = 0.35; break;
        case 'charge': target.smile = 1; break;
        case 'unplug': target.wide = 0.4; break;
        case 'hungry': target.trouble = 0.8; target.jito = 0.3; break;
        default: break;
      }
      if (c.aff >= 60 && (mode === 'idle' || mode === 'watch')) target.smile = Math.max(target.smile, 0.3);

      // まばたき
      if (mode !== 'sleep' && mode !== 'held' && mode !== 'pressed') {
        blinkT -= dt;
        if (blinkT <= 0 && blinkPhase < 0) { blinkPhase = 0; blinkT = 2.5 + Math.random() * 4; }
        if (blinkPhase >= 0) {
          blinkPhase += dt / 0.16;
          target.blink = Math.max(target.blink, Math.sin(Math.min(1, blinkPhase) * Math.PI));
          if (blinkPhase >= 1) blinkPhase = -1;
        }
      }

      // しゃべっている（吹き出しが出ている）間は口をぱくぱく
      if (c.voiceLevel >= 0) {
        // 声に合わせて口を動かす（大きさで開き、形はときどき変える）
        mouthT -= dt;
        if (mouthT <= 0) {
          mouthT = 0.09 + Math.random() * 0.07;
          mouthShape = ['a', 'a', 'o', 'i', 'u', 'a'][Math.floor(Math.random() * 6)];
        }
        const open = clamp((c.voiceLevel - 0.05) * 2.2, 0, 1);
        target[mouthShape] = Math.max(target[mouthShape] || 0, open);
      } else if (c.talking && mode !== 'sleep' && mode !== 'yawn') {
        mouthT -= dt;
        if (mouthT <= 0) {
          mouthT = 0.07 + Math.random() * 0.08;
          mouthShape = ['a', 'i', 'u', 'o', 'a', '', 'a'][Math.floor(Math.random() * 7)];
        }
        if (mouthShape) target[mouthShape] = Math.max(target[mouthShape] || 0, 0.8);
      }
      if (mode === 'eat' || (mode === 'charge' && c.modeT >= 1.1)) target.a = 0.4 + Math.sin(t * 22) * 0.4;
      if (c.hungry && mode === 'idle') target.trouble = Math.max(target.trouble || 0, 0.6);

      const ex = {};
      for (const key of Object.keys(M)) {
        if (M[key] === -1) continue;
        const rate = key === 'blink' ? 40 : ['a', 'i', 'u', 'o'].includes(key) ? 30 : 8;
        face[key] = approach(face[key], target[key] || 0, rate, dt);
        if (em) ex[M[key]] = Math.max(ex[M[key]] || 0, clamp(face[key], 0, 1)); // 同じ表情に重なったら大きいほう
        else inf[M[key]] = clamp(face[key], 0, 1);
      }
      if (em) for (const n of Object.keys(ex)) em.setValue(n, ex[n]);
      // しゃがんだ分だけ体を下げる（足が床から浮かないように）＋歩くときの上下動
      return -0.17 * P.crouch + P.bob - P.sitDrop;
    },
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
