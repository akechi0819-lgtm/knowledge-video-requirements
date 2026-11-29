/*
 * JJStage (stage-sdk.js) — Deterministic offline motion runtime for Jiangjie continuous films.
 * Every animation primitive is a pure closed-form function of time `t` with zero mutable frame
 * state, zero timers or animation loops, and CSS transitions/animations disabled globally.
 */
(function initJJStage(globalScope) {
  'use strict';

  const RESET_STYLE_ID = 'jj-stage-deterministic-reset';
  const RESET_CSS = [
    '*, *::before, *::after {',
    '  transition: none !important;',
    '  animation: none !important;',
    '  scroll-behavior: auto !important;',
    '}',
  ].join('\n');

  function installDeterministicReset(doc) {
    const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
    if (!targetDoc) return false;
    if (targetDoc.getElementById && targetDoc.getElementById(RESET_STYLE_ID)) return true;
    const parent = targetDoc.head || targetDoc.documentElement;
    if (!parent || typeof targetDoc.createElement !== 'function') return false;
    const styleEl = targetDoc.createElement('style');
    styleEl.id = RESET_STYLE_ID;
    styleEl.textContent = RESET_CSS;
    parent.appendChild(styleEl);
    return true;
  }

  // ---- Basic Math & Easing ----

  function clamp(value, min = 0, max = 1) {
    if (!Number.isFinite(value)) return min;
    if (min > max) {
      const tmp = min;
      min = max;
      max = tmp;
    }
    return value < min ? min : value > max ? max : value;
  }

  function lerp(a, b, p) {
    return a + (b - a) * p;
  }

  function invLerp(a, b, value) {
    if (b === a) return value >= b ? 1 : 0;
    return (value - a) / (b - a);
  }

  function remap(value, inMin, inMax, outMin, outMax, shouldClamp = true) {
    const raw = invLerp(inMin, inMax, value);
    const p = shouldClamp ? clamp(raw, 0, 1) : raw;
    return lerp(outMin, outMax, p);
  }

  function smoothstep(edge0, edge1, x) {
    let p;
    if (arguments.length === 1) {
      p = clamp(edge0, 0, 1);
    } else {
      p = clamp(invLerp(edge0, edge1, x), 0, 1);
    }
    return p * p * (3 - 2 * p);
  }

  function easeOutCubic(p) {
    const c = clamp(p, 0, 1);
    const inv = 1 - c;
    return 1 - inv * inv * inv;
  }

  function easeInOutCubic(p) {
    const c = clamp(p, 0, 1);
    return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
  }

  function easeOutBack(p, overshoot = 1.70158) {
    const c = clamp(p, 0, 1);
    const c1 = Number.isFinite(overshoot) ? overshoot : 1.70158;
    const c3 = c1 + 1;
    const d = c - 1;
    return 1 + c3 * d * d * d + c1 * d * d;
  }

  function easeInOutQuint(p) {
    const c = clamp(p, 0, 1);
    return c < 0.5 ? 16 * c * c * c * c * c : 1 - Math.pow(-2 * c + 2, 5) / 2;
  }

  function hash01(index, seed = 0) {
    const i = Math.floor(Number(index) || 0) | 0;
    const s = Math.floor(Number(seed) || 0) | 0;
    let h = (Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(s + 0x85ebca6b, 0xc2b2ae35)) >>> 0;
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d) >>> 0;
    h ^= h >>> 15;
    h = Math.imul(h, 0x846ca68b) >>> 0;
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  // ---- Closed-Form Physics Spring ----

  function spring(t, t0, options = {}) {
    const dt = t - t0;
    if (!Number.isFinite(dt) || dt <= 0) return 0;

    const stiffness = Number.isFinite(options?.stiffness) ? options.stiffness : 180;
    const damping = Number.isFinite(options?.damping) ? options.damping : 20;
    const mass = Number.isFinite(options?.mass) ? options.mass : 1;

    if (stiffness <= 0 || mass <= 0) return 1;

    const omega0 = Math.sqrt(stiffness / mass);
    const zeta = Math.max(0, damping) / (2 * Math.sqrt(stiffness * mass));

    if (zeta < 1 - 1e-6) {
      // Underdamped harmonic oscillator (natural overshoot & settle)
      const decayArg = zeta * omega0 * dt;
      if (decayArg > 22) return 1;
      const decay = Math.exp(-decayArg);
      const omegaD = omega0 * Math.sqrt(1 - zeta * zeta);
      const val = 1 - decay * (Math.cos(omegaD * dt) + (zeta * omega0 / omegaD) * Math.sin(omegaD * dt));
      return Math.abs(1 - val) < 1e-9 ? 1 : val;
    }

    if (Math.abs(zeta - 1) <= 1e-6) {
      // Critically damped
      const decayArg = omega0 * dt;
      if (decayArg > 25) return 1;
      const decay = Math.exp(-decayArg);
      const val = 1 - decay * (1 + omega0 * dt);
      return Math.abs(1 - val) < 1e-9 ? 1 : val;
    }

    // Overdamped
    const gamma = omega0 * Math.sqrt(zeta * zeta - 1);
    const r1 = -zeta * omega0 + gamma;
    const r2 = -zeta * omega0 - gamma;
    if (-r1 * dt > 25) return 1;
    const e1 = Math.exp(r1 * dt);
    const e2 = -r2 * dt > 40 ? 0 : Math.exp(r2 * dt);
    const val = 1 - (r2 * e1 - r1 * e2) / (r2 - r1);
    return Math.abs(1 - val) < 1e-9 ? 1 : val;
  }

  function normalizeTrackKeyframes(keyframes, defaultConfig) {
    if (!Array.isArray(keyframes) || keyframes.length === 0) return [];
    const baseStiffness = Number.isFinite(defaultConfig?.stiffness) ? defaultConfig.stiffness : 180;
    const baseDamping = Number.isFinite(defaultConfig?.damping) ? defaultConfig.damping : 20;
    const baseMass = Number.isFinite(defaultConfig?.mass) ? defaultConfig.mass : 1;

    return keyframes
      .map((kf, order) => ({
        t: Number.isFinite(kf?.t) ? kf.t : 0,
        value: Number.isFinite(kf?.value) ? kf.value : (Number.isFinite(kf?.v) ? kf.v : 0),
        stiffness: Number.isFinite(kf?.stiffness) ? kf.stiffness : baseStiffness,
        damping: Number.isFinite(kf?.damping) ? kf.damping : baseDamping,
        mass: Number.isFinite(kf?.mass) ? kf.mass : baseMass,
        order,
      }))
      .sort((a, b) => (a.t !== b.t ? a.t - b.t : a.order - b.order));
  }

  function springTrack(t, keyframes, defaultConfig) {
    const sorted = normalizeTrackKeyframes(keyframes, defaultConfig);
    if (sorted.length === 0) return 0;
    let value = sorted[0].value;
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      const delta = curr.value - prev.value;
      if (delta === 0) continue;
      if (t <= curr.t) continue;
      value += delta * spring(t, curr.t, curr);
    }
    return value;
  }

  // ---- Log-Space Virtual Camera ----

  function defaultStageSize(options) {
    const planStage = globalScope.__PLAN__?.stage;
    const styleVideo = globalScope.STYLE?.video;
    const width = Number.isFinite(options?.width) ? options.width : (planStage?.width || styleVideo?.width || 1280);
    const height = Number.isFinite(options?.height) ? options.height : (planStage?.height || styleVideo?.height || 608);
    return { width, height };
  }

  function normalizeDrift(drift) {
    if (!drift) return null;
    if (drift === true) {
      return { x: 4, y: 3, zoom: 0.008, period: 7, phase: 0 };
    }
    return {
      x: Number.isFinite(drift.x) ? drift.x : 4,
      y: Number.isFinite(drift.y) ? drift.y : 3,
      zoom: Number.isFinite(drift.zoom) ? drift.zoom : 0.008,
      period: Number.isFinite(drift.period) && drift.period > 0 ? drift.period : 7,
      phase: Number.isFinite(drift.phase) ? drift.phase : 0,
    };
  }

  function createCamera(keyframes = [], options = {}) {
    const baseCfg = {
      stiffness: Number.isFinite(options?.stiffness) ? options.stiffness : 140,
      damping: Number.isFinite(options?.damping) ? options.damping : 22,
      mass: Number.isFinite(options?.mass) ? options.mass : 1,
    };
    const drift = normalizeDrift(options?.drift);

    const raw = Array.isArray(keyframes) && keyframes.length
      ? keyframes
      : [{ t: 0, x: 0, y: 0, zoom: 1 }];

    const sorted = raw
      .map((kf, order) => {
        const rawZoom = Number.isFinite(kf?.zoom) ? kf.zoom : (Number.isFinite(kf?.z) ? kf.z : 1);
        const safeZoom = Math.max(1e-4, rawZoom);
        return {
          t: Number.isFinite(kf?.t) ? kf.t : 0,
          x: Number.isFinite(kf?.x) ? kf.x : 0,
          y: Number.isFinite(kf?.y) ? kf.y : 0,
          logZoom: Math.log(safeZoom),
          stiffness: Number.isFinite(kf?.stiffness) ? kf.stiffness : baseCfg.stiffness,
          damping: Number.isFinite(kf?.damping) ? kf.damping : baseCfg.damping,
          mass: Number.isFinite(kf?.mass) ? kf.mass : baseCfg.mass,
          order,
        };
      })
      .sort((a, b) => (a.t !== b.t ? a.t - b.t : a.order - b.order));

    const xTrack = sorted.map(k => ({ t: k.t, value: k.x, stiffness: k.stiffness, damping: k.damping, mass: k.mass }));
    const yTrack = sorted.map(k => ({ t: k.t, value: k.y, stiffness: k.stiffness, damping: k.damping, mass: k.mass }));
    const zTrack = sorted.map(k => ({ t: k.t, value: k.logZoom, stiffness: k.stiffness, damping: k.damping, mass: k.mass }));

    function state(t) {
      const time = Number.isFinite(t) ? t : 0;
      let x = springTrack(time, xTrack, baseCfg);
      let y = springTrack(time, yTrack, baseCfg);
      let logZoom = springTrack(time, zTrack, baseCfg);

      if (drift) {
        const w = (Math.PI * 2) / drift.period;
        const p = drift.phase;
        x += Math.sin(time * w + p) * drift.x;
        y += Math.cos(time * w * 0.73 + p + 0.7) * drift.y;
        logZoom += Math.sin(time * w * 0.5 + p + 1.4) * drift.zoom;
      }

      return { x, y, zoom: Math.exp(logZoom) };
    }

    function worldToScreen(wx, wy, t, sizeOpts) {
      const s = state(t);
      const { width, height } = defaultStageSize(sizeOpts);
      return {
        x: width / 2 + (wx - s.x) * s.zoom,
        y: height / 2 + (wy - s.y) * s.zoom,
        zoom: s.zoom,
      };
    }

    function screenToWorld(sx, sy, t, sizeOpts) {
      const s = state(t);
      const { width, height } = defaultStageSize(sizeOpts);
      return {
        x: s.x + (sx - width / 2) / s.zoom,
        y: s.y + (sy - height / 2) / s.zoom,
        zoom: s.zoom,
      };
    }

    function apply(worldEl, t, sizeOpts) {
      const s = state(t);
      if (!worldEl) return s;
      const { width, height } = defaultStageSize(sizeOpts);
      const cx = width / 2;
      const cy = height / 2;

      const isSvg = worldEl.namespaceURI === 'http://www.w3.org/2000/svg' &&
        String(worldEl.tagName || '').toLowerCase() !== 'svg';

      if (isSvg && typeof worldEl.setAttribute === 'function') {
        const tf = `translate(${cx.toFixed(4)} ${cy.toFixed(4)}) scale(${s.zoom.toFixed(6)}) translate(${(-s.x).toFixed(4)} ${(-s.y).toFixed(4)})`;
        if (worldEl.getAttribute('transform') !== tf) {
          worldEl.setAttribute('transform', tf);
        }
      } else if (worldEl.style) {
        // Deliberately do NOT set `will-change` on zoomed elements to prevent blurry bitmap text scaling.
        const tx = cx - s.x * s.zoom;
        const ty = cy - s.y * s.zoom;
        const tf = `translate(${tx.toFixed(4)}px, ${ty.toFixed(4)}px) scale(${s.zoom.toFixed(6)})`;
        if (worldEl.style.transformOrigin !== '0px 0px' && worldEl.style.transformOrigin !== '0 0') {
          worldEl.style.transformOrigin = '0 0';
        }
        if (worldEl.style.transform !== tf) {
          worldEl.style.transform = tf;
        }
      }
      return s;
    }

    return { state, apply, worldToScreen, screenToWorld };
  }

  // ---- Choreography Primitives ----

  function stagger(t, start, index, step = 0.06, duration = 0.45) {
    const t0 = start + index * step;
    if (!Number.isFinite(duration) || duration <= 0) {
      return t >= t0 ? 1 : 0;
    }
    return clamp((t - t0) / duration, 0, 1);
  }

  const strokeLengthCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

  function measureStrokeLength(el) {
    if (!el || typeof el.getTotalLength !== 'function') return 0;
    const key = typeof el.getAttribute === 'function'
      ? `${el.tagName || ''}|${el.getAttribute('d') || ''}|${el.getAttribute('points') || ''}|${el.getAttribute('x1') || ''}|${el.getAttribute('y1') || ''}|${el.getAttribute('x2') || ''}|${el.getAttribute('y2') || ''}|${el.getAttribute('r') || ''}|${el.getAttribute('rx') || ''}|${el.getAttribute('ry') || ''}|${el.getAttribute('width') || ''}|${el.getAttribute('height') || ''}`
      : '';
    if (strokeLengthCache) {
      const cached = strokeLengthCache.get(el);
      if (cached && cached.key === key) return cached.length;
    }
    const length = Number(el.getTotalLength()) || 0;
    if (strokeLengthCache) {
      strokeLengthCache.set(el, { key, length });
    }
    return length;
  }

  function strokeReveal(el, progress) {
    const p = clamp(progress, 0, 1);
    if (!el) return p;
    const len = measureStrokeLength(el);
    if (len <= 0) return p;
    const dashArray = len.toFixed(3);
    const dashOffset = (len * (1 - p)).toFixed(3);
    if (el.style) {
      if (el.style.strokeDasharray !== dashArray) el.style.strokeDasharray = dashArray;
      if (el.style.strokeDashoffset !== dashOffset) el.style.strokeDashoffset = dashOffset;
    } else if (typeof el.setAttribute === 'function') {
      el.setAttribute('stroke-dasharray', dashArray);
      el.setAttribute('stroke-dashoffset', dashOffset);
    }
    return p;
  }

  function swapOpacity(t, tIn, tOut = Infinity, fade = 0.16) {
    const start = Number.isFinite(tIn) ? tIn : 0;
    const end = Number.isFinite(tOut) ? tOut : Infinity;
    if (end <= start) return 0;
    const span = end - start;
    const effectiveFade = Number.isFinite(fade) && fade > 0 ? Math.min(fade, span / 2) : 0;

    if (effectiveFade === 0) {
      return t >= start && t < end ? 1 : 0;
    }
    if (t <= start || t >= end) return 0;

    const fadeIn = smoothstep(clamp((t - start) / effectiveFade, 0, 1));
    const fadeOut = Number.isFinite(end) ? smoothstep(clamp((end - t) / effectiveFade, 0, 1)) : 1;
    return Math.min(fadeIn, fadeOut);
  }

  // ---- Timeline Helpers ----

  function getTimelineBeats() {
    const tl = globalScope.__TIMELINE__;
    if (tl && Array.isArray(tl.beats) && tl.beats.length > 0) {
      return tl.beats;
    }
    const plan = globalScope.__PLAN__;
    if (plan) return [plan];
    return [];
  }

  function findBeat(idOrBeatId) {
    if (idOrBeatId == null) return null;
    const target = String(idOrBeatId);
    const beats = getTimelineBeats();
    return beats.find(b => b && (b.id === target || b.beatId === target)) || null;
  }

  function beatAt(t) {
    const beats = getTimelineBeats();
    if (!beats.length) return null;
    const time = Number.isFinite(t) ? t : 0;
    const eps = 1e-6;
    if (time < (beats[0].start ?? 0) - eps) return beats[0];
    for (let i = 0; i < beats.length; i++) {
      const b = beats[i];
      const start = Number.isFinite(b.start) ? b.start : 0;
      const end = Number.isFinite(b.end) ? b.end : start + (Number.isFinite(b.duration) ? b.duration : 0);
      if (time >= start - eps && time < end - eps) {
        return b;
      }
    }
    return beats[beats.length - 1];
  }

  function beatProgress(t, idOrBeatId) {
    const beat = idOrBeatId != null ? findBeat(idOrBeatId) : beatAt(t);
    if (!beat) return 0;
    const start = Number.isFinite(beat.start) ? beat.start : 0;
    const duration = Number.isFinite(beat.duration)
      ? beat.duration
      : (Number.isFinite(beat.end) ? beat.end - start : 0);
    if (duration <= 0) return 0;
    return clamp((t - start) / duration, 0, 1);
  }

  function wordTime(idOrBeatId, substring) {
    if (typeof substring !== 'string' || !substring) return null;
    const beat = findBeat(idOrBeatId);
    if (!beat) return null;

    const beatStart = Number.isFinite(beat.start) ? beat.start : 0;
    const audioStart = Number.isFinite(beat.audioStart)
      ? beat.audioStart
      : (Number.isFinite(beat.subtitle?.start) ? beat.subtitle.start : 0);
    const narrationStart = beatStart + audioStart;

    const words = Array.isArray(beat.words) ? beat.words : [];
    if (words.length > 0) {
      let joined = '';
      const spans = [];
      for (const w of words) {
        const text = typeof w?.text === 'string' ? w.text : '';
        if (!text || !Number.isFinite(w?.offset)) continue;
        const startIdx = joined.length;
        joined += text;
        spans.push({
          startIdx,
          endIdx: joined.length,
          offset: w.offset,
          duration: Number.isFinite(w.duration) ? w.duration : 0,
        });
      }
      const matchIdx = joined.indexOf(substring);
      if (matchIdx >= 0) {
        const span = spans.find(s => matchIdx >= s.startIdx && matchIdx < s.endIdx);
        if (span) {
          const len = span.endIdx - span.startIdx;
          const frac = len > 0 ? (matchIdx - span.startIdx) / len : 0;
          return narrationStart + span.offset + frac * span.duration;
        }
      }
      // Retry ignoring whitespace differences
      const compactTarget = substring.replace(/\s+/g, '');
      if (compactTarget) {
        let compact = '';
        const compactSpans = [];
        for (const w of words) {
          const text = typeof w?.text === 'string' ? w.text.replace(/\s+/g, '') : '';
          if (!text || !Number.isFinite(w?.offset)) continue;
          const startIdx = compact.length;
          compact += text;
          compactSpans.push({
            startIdx,
            endIdx: compact.length,
            offset: w.offset,
            duration: Number.isFinite(w.duration) ? w.duration : 0,
          });
        }
        const cIdx = compact.indexOf(compactTarget);
        if (cIdx >= 0) {
          const span = compactSpans.find(s => cIdx >= s.startIdx && cIdx < s.endIdx);
          if (span) {
            const len = span.endIdx - span.startIdx;
            const frac = len > 0 ? (cIdx - span.startIdx) / len : 0;
            return narrationStart + span.offset + frac * span.duration;
          }
        }
      }
    }

    // Fallback: proportional estimate within beat.subtitle.text when word timings are absent
    const subtitleText = typeof beat.subtitle?.text === 'string' ? beat.subtitle.text : '';
    if (subtitleText) {
      const idx = subtitleText.indexOf(substring);
      if (idx >= 0) {
        const audioDuration = Number.isFinite(beat.audioDuration)
          ? beat.audioDuration
          : (Number.isFinite(beat.subtitle?.end) ? Math.max(0, beat.subtitle.end - audioStart) : 0);
        return narrationStart + (idx / subtitleText.length) * audioDuration;
      }
    }

    return null;
  }

  function syncShotId(stageEl, t) {
    const beat = beatAt(t);
    const shotId = beat?.beatId || beat?.id || globalScope.__PLAN__?.beatId || null;
    if (stageEl && shotId) {
      if (stageEl.dataset) {
        if (stageEl.dataset.shotId !== shotId) stageEl.dataset.shotId = shotId;
      } else if (typeof stageEl.setAttribute === 'function') {
        if (stageEl.getAttribute('data-shot-id') !== shotId) {
          stageEl.setAttribute('data-shot-id', shotId);
        }
      }
    }
    return shotId;
  }

  const JJStage = Object.freeze({
    version: '1.0.0',
    // Math & Easing
    clamp,
    lerp,
    invLerp,
    remap,
    smoothstep,
    easeOutCubic,
    easeInOutCubic,
    easeOutBack,
    easeInOutQuint,
    hash01,
    // Closed-form physics springs
    spring,
    springTrack,
    // Log-space virtual camera
    createCamera,
    // Motion choreography & timeline
    stagger,
    strokeReveal,
    swapOpacity,
    beatAt,
    beatProgress,
    wordTime,
    syncShotId,
    installDeterministicReset,
  });

  globalScope.JJStage = JJStage;

  // Automatically disable CSS transitions/animations in browser contexts
  if (typeof document !== 'undefined') {
    if (!installDeterministicReset(document) && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', () => installDeterministicReset(document), { once: true });
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
