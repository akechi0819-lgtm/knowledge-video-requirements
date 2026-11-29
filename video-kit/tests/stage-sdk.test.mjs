import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const sdkPath = fileURLToPath(new URL('../WORK/modules/video/stage-sdk.js', import.meta.url));
const sdkSource = fs.readFileSync(sdkPath, 'utf8');

function loadSdk(globals = {}) {
  const sandbox = {
    Math,
    Number,
    String,
    Array,
    Object,
    WeakMap,
    Infinity,
    NaN,
    ...globals,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(sdkSource, sandbox, { filename: 'stage-sdk.js' });
  return sandbox.JJStage;
}

test('stage-sdk.js stays lightweight (<30KB) and free of nondeterministic APIs', () => {
  const bytes = Buffer.byteLength(sdkSource, 'utf8');
  assert.ok(bytes > 2000 && bytes <= 30 * 1024, `expected <= 30KB, got ${bytes} bytes`);
  for (const forbidden of [/\brequestAnimationFrame\b/, /\bsetTimeout\b/, /\bsetInterval\b/, /\bDate\.now\b/, /\bMath\.random\b/, /https?:\/\/(?!www\.w3\.org\/2000\/svg)/]) {
    assert.doesNotMatch(sdkSource, forbidden, `stage-sdk.js must not contain ${forbidden}`);
  }
});

test('math, easing, and hash01 are pure deterministic functions', () => {
  const S = loadSdk();
  assert.equal(S.clamp(-2, 0, 1), 0);
  assert.equal(S.clamp(5, 0, 1), 1);
  assert.equal(S.clamp(0.4, 0, 1), 0.4);
  assert.equal(S.lerp(10, 20, 0.25), 12.5);
  assert.equal(S.invLerp(10, 20, 15), 0.5);
  assert.equal(S.invLerp(10, 20, 25), 1.5);
  assert.equal(S.remap(15, 10, 20, 100, 200), 150);
  assert.equal(S.remap(30, 10, 20, 100, 200), 200);
  assert.equal(S.remap(30, 10, 20, 100, 200, false), 300);

  assert.equal(S.smoothstep(0.5), 0.5);
  assert.equal(S.smoothstep(10, 20, 15), 0.5);
  assert.equal(S.smoothstep(10, 20, 10), 0);
  assert.equal(S.smoothstep(10, 20, 20), 1);

  assert.equal(S.easeOutCubic(0), 0);
  assert.equal(S.easeOutCubic(1), 1);
  assert.equal(S.easeInOutCubic(0.5), 0.5);
  assert.ok(S.easeOutBack(0.7) > 1, 'easeOutBack overshoots 1 before settling');
  assert.equal(S.easeOutBack(1), 1);
  assert.equal(S.easeInOutQuint(0.5), 0.5);

  const vals = Array.from({ length: 50 }, (_, i) => S.hash01(i, 42));
  const valsAgain = Array.from({ length: 50 }, (_, i) => S.hash01(i, 42));
  assert.deepEqual(vals, valsAgain);
  assert.ok(vals.every(v => v >= 0 && v < 1));
  assert.ok(new Set(vals).size >= 48, 'hash01 should distribute values cleanly');
  assert.notEqual(S.hash01(0, 1), S.hash01(0, 2));
});

test('spring and springTrack are closed-form, smooth, and seek-order independent', () => {
  const S = loadSdk();
  assert.equal(S.spring(0, 1), 0);
  assert.equal(S.spring(1, 1), 0);
  // Underdamped default (stiffness=180, damping=20, mass=1 => zeta ~ 0.745) overshoots gently and settles to 1
  const samples = Array.from({ length: 60 }, (_, i) => S.spring(1 + i * 0.02, 1));
  assert.ok(Math.max(...samples) > 1.01, 'underdamped spring should exhibit natural overshoot');
  assert.ok(Math.abs(S.spring(4, 1) - 1) < 1e-4, 'spring should settle cleanly to 1');

  // Critically damped and overdamped never overshoot 1
  const crit = Array.from({ length: 60 }, (_, i) => S.spring(i * 0.03, 0, { stiffness: 100, damping: 20, mass: 1 }));
  assert.ok(Math.max(...crit) <= 1 + 1e-9);
  const over = Array.from({ length: 60 }, (_, i) => S.spring(i * 0.03, 0, { stiffness: 100, damping: 40, mass: 1 }));
  assert.ok(Math.max(...over) <= 1 + 1e-9);

  // springTrack superposition: mid-flight retargeting has no discontinuity
  const track = [
    { t: 0, value: 0 },
    { t: 1, value: 100, stiffness: 140, damping: 18 },
    { t: 1.2, value: -50, stiffness: 140, damping: 18 },
    { t: 3, value: 200 },
  ];
  const before = S.springTrack(1.1999, track);
  const at = S.springTrack(1.2, track);
  const after = S.springTrack(1.2001, track);
  assert.ok(Math.abs(at - before) < 0.05 && Math.abs(after - at) < 0.05, 'springTrack must be C1 continuous at retarget');

  // Seek-order independence (forward vs reverse vs random)
  const times = [0, 0.5, 1.05, 1.35, 2.2, 3.1, 5.0];
  const forward = times.map(t => S.springTrack(t, track));
  const reverse = [...times].reverse().map(t => S.springTrack(t, track)).reverse();
  assert.deepEqual(forward, reverse);
});

test('createCamera interpolates zoom in log space, aligns worldToScreen, and never sets will-change', () => {
  const S = loadSdk({ __PLAN__: { stage: { width: 1280, height: 608 } } });
  const cam = S.createCamera([
    { t: 0, x: 0, y: 0, zoom: 1 },
    { t: 1, x: 200, y: -100, zoom: 6, stiffness: 100, damping: 20 },
  ]);

  // Find t where spring(t, 1, {100, 20, 1}) is close to 0.5
  let midT = 1;
  let bestErr = Infinity;
  for (let dt = 0.01; dt <= 1; dt += 0.0005) {
    const p = S.spring(1 + dt, 1, { stiffness: 100, damping: 20, mass: 1 });
    const err = Math.abs(p - 0.5);
    if (err < bestErr) { bestErr = err; midT = 1 + dt; }
  }
  const mid = cam.state(midT);
  const expectedLogMidZoom = Math.sqrt(6); // exp(0.5 * ln(6)) ~ 2.4495 (linear would be 3.5)
  assert.ok(Math.abs(mid.zoom - expectedLogMidZoom) < 0.02, `expected log-space zoom ~${expectedLogMidZoom}, got ${mid.zoom}`);

  // Settled state
  const end = cam.state(5);
  assert.ok(Math.abs(end.x - 200) < 1e-3);
  assert.ok(Math.abs(end.y - (-100)) < 1e-3);
  assert.ok(Math.abs(end.zoom - 6) < 1e-3);

  // worldToScreen maps camera focus (200, -100) to exact stage center (640, 304)
  const center = cam.worldToScreen(200, -100, 5);
  assert.ok(Math.abs(center.x - 640) < 1e-2);
  assert.ok(Math.abs(center.y - 304) < 1e-2);
  const back = cam.screenToWorld(center.x, center.y, 5);
  assert.ok(Math.abs(back.x - 200) < 1e-2);
  assert.ok(Math.abs(back.y - (-100)) < 1e-2);

  // apply on HTML element never sets willChange
  const htmlEl = { tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', style: {} };
  cam.apply(htmlEl, 5, { width: 1280, height: 608 });
  assert.equal(htmlEl.style.willChange, undefined);
  assert.equal(htmlEl.style.transformOrigin, '0 0');
  assert.match(htmlEl.style.transform, /^translate\(-560\.0000px, 904\.0000px\) scale\(6\.000000\)$/);

  // apply on SVG <g> sets transform attribute
  const attrs = new Map();
  const svgG = {
    tagName: 'g',
    namespaceURI: 'http://www.w3.org/2000/svg',
    getAttribute: k => attrs.get(k),
    setAttribute: (k, v) => attrs.set(k, v),
  };
  cam.apply(svgG, 5, { width: 1280, height: 608 });
  assert.equal(attrs.get('transform'), 'translate(640.0000 304.0000) scale(6.000000) translate(-200.0000 100.0000)');

  // Drift option stays pure and deterministic
  const driftCam = S.createCamera([{ t: 0, x: 0, y: 0, zoom: 1 }], { drift: true });
  assert.deepEqual(driftCam.state(1.75), driftCam.state(1.75));
  assert.notDeepEqual(driftCam.state(0.5), driftCam.state(2.5));
});

test('stagger, strokeReveal, swapOpacity, and timeline helpers work deterministically', () => {
  const timeline = {
    fps: 30,
    totalDuration: 9,
    beats: [
      {
        id: 'S01', beatId: 'B01', start: 0, end: 3, duration: 3, audioStart: 0.35, audioDuration: 2.1,
        words: [
          { text: '首先', offset: 0, duration: 0.4 },
          { text: '聚焦', offset: 0.5, duration: 0.5 },
          { text: '核心机制', offset: 1.1, duration: 0.8 },
        ],
        subtitle: { text: '首先聚焦核心机制', start: 0.35, end: 2.45 },
      },
      {
        id: 'S02', beatId: 'B02', start: 3, end: 6, duration: 3, audioStart: 0.35, audioDuration: 2.0,
        words: [],
        subtitle: { text: '深入内部拆解流程', start: 0.35, end: 2.35 },
      },
      {
        id: 'S03', beatId: 'B03', start: 6, end: 9, duration: 3, audioStart: 0.35, audioDuration: 2.0,
        words: [],
        subtitle: { text: '总结全局规律', start: 0.35, end: 2.35 },
      },
    ],
  };
  const S = loadSdk({ __TIMELINE__: timeline, __PLAN__: timeline.beats[0] });

  // stagger
  assert.equal(S.stagger(1.0, 1.0, 0, 0.1, 0.5), 0);
  assert.equal(S.stagger(1.25, 1.0, 0, 0.1, 0.5), 0.5);
  assert.ok(Math.abs(S.stagger(1.35, 1.0, 1, 0.1, 0.5) - 0.5) < 1e-9);
  assert.equal(S.stagger(2.0, 1.0, 1, 0.1, 0.5), 1);

  // strokeReveal caches getTotalLength
  let calls = 0;
  const pathEl = {
    tagName: 'path',
    getAttribute: k => (k === 'd' ? 'M0 0 L100 0' : null),
    getTotalLength: () => { calls++; return 100; },
    style: {},
  };
  S.strokeReveal(pathEl, 0.25);
  S.strokeReveal(pathEl, 0.75);
  assert.equal(calls, 1, 'getTotalLength should be cached for unchanged path');
  assert.equal(pathEl.style.strokeDasharray, '100.000');
  assert.equal(pathEl.style.strokeDashoffset, '25.000');

  // swapOpacity prevents overlap across adjacent windows [0, 3] and [3, 6]
  assert.equal(S.swapOpacity(0, 0, 3, 0.2), 0);
  assert.equal(S.swapOpacity(1.5, 0, 3, 0.2), 1);
  assert.equal(S.swapOpacity(3.0, 0, 3, 0.2), 0);
  assert.equal(S.swapOpacity(3.0, 3, 6, 0.2), 0);
  for (let t = 2.5; t <= 3.5; t += 0.02) {
    const a = S.swapOpacity(t, 0, 3, 0.16);
    const b = S.swapOpacity(t, 3, 6, 0.16);
    assert.ok(!(a > 0 && b > 0), `adjacent swapOpacity windows overlapped at t=${t}: a=${a}, b=${b}`);
  }

  // beatAt / beatProgress / wordTime / syncShotId
  assert.equal(S.beatAt(0).beatId, 'B01');
  assert.equal(S.beatAt(2.99).beatId, 'B01');
  assert.equal(S.beatAt(3.0).beatId, 'B02');
  assert.equal(S.beatAt(6.0).beatId, 'B03');
  assert.equal(S.beatAt(9.5).beatId, 'B03');

  assert.equal(S.beatProgress(4.5, 'S02'), 0.5);
  assert.equal(S.beatProgress(4.5, 'B02'), 0.5);
  assert.equal(S.beatProgress(4.5), 0.5);

  // wordTime with word timings
  assert.ok(Math.abs(S.wordTime('B01', '聚焦') - (0 + 0.35 + 0.5)) < 1e-6);
  // wordTime fallback without word timings (subtitle proportional estimate)
  const fallbackT = S.wordTime('B02', '拆解');
  assert.ok(fallbackT > 3.35 && fallbackT < 5.35, `expected proportional subtitle time, got ${fallbackT}`);
  assert.equal(S.wordTime('B02', '不存在的词'), null);

  // syncShotId
  const stageEl = { dataset: {} };
  assert.equal(S.syncShotId(stageEl, 1.0), 'B01');
  assert.equal(stageEl.dataset.shotId, 'B01');
  assert.equal(S.syncShotId(stageEl, 3.0), 'B02');
  assert.equal(stageEl.dataset.shotId, 'B02');
  assert.equal(S.syncShotId(stageEl, 7.2), 'B03');
  assert.equal(stageEl.dataset.shotId, 'B03');
  // Reverse seek matches
  assert.equal(S.syncShotId(stageEl, 1.0), 'B01');
  assert.equal(stageEl.dataset.shotId, 'B01');
});
