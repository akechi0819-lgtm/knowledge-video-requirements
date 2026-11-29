// Single-browser multi-frame sampling and 2x2 PNG contact sheet composer
// for inspecting intra-beat motion and cross-beat transition continuity.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installSceneRoutes } from './isolated-page.mjs';
import { openManagedStage } from './managed-stage.mjs';

const DEFAULT_BEAT_FRACTIONS = [0.12, 0.38, 0.65, 0.90];
const TRANSITION_WINDOW_SEC = 0.35;

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function findBeatIndex(beats, ref) {
  if (typeof ref !== 'string' || !ref.trim()) return -1;
  const target = ref.trim();
  return beats.findIndex(b => b && (b.id === target || b.beatId === target));
}

function sanitizeFilePart(value) {
  return String(value || 'sample').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'sample';
}

export function buildMotionSamples({ mode, beats, fps = 30, id, times, fromId, toId }) {
  if (!Array.isArray(beats) || beats.length === 0) {
    throw new Error('缺少有效时间轴 beats');
  }
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const frameStep = 1 / safeFps;

  if (mode === 'beat') {
    const idx = findBeatIndex(beats, id);
    if (idx < 0) throw new Error(`段号不存在：${id}`);
    const beat = beats[idx];
    const start = Number.isFinite(beat.start) ? beat.start : 0;
    const duration = Number.isFinite(beat.duration) ? beat.duration : Math.max(0, (beat.end ?? 0) - start);
    const maxLocal = beat.frames > 0 ? Math.max(0, (beat.frames - 1) / safeFps) : Math.max(0, duration - frameStep);

    let localTimes;
    if (Array.isArray(times) && times.length > 0) {
      if (times.length > 4) throw new Error('times 最多支持 4 个采样时间点');
      localTimes = times.map(value => {
        if (!Number.isFinite(value) || value < 0 || value > duration + 1e-6) {
          throw new Error(`采样时间无效：${value}（段时长 ${duration.toFixed(3)}s）`);
        }
        return Math.min(value, maxLocal);
      });
    } else {
      localTimes = DEFAULT_BEAT_FRACTIONS.map(fraction => Math.min(Number((fraction * duration).toFixed(4)), maxLocal));
    }

    const samples = localTimes.map((localT, i) => ({
      index: i,
      beat,
      beatId: beat.beatId || beat.id,
      id: beat.id,
      localT: Number(localT.toFixed(4)),
      globalT: Number((start + localT).toFixed(4)),
    }));
    return {
      mode: 'beat',
      samples,
      fileStem: `motion-beat-${sanitizeFilePart(beat.id)}`,
      headerTitle: `Beat Motion Check · ${beat.beatId || beat.id} (${beat.id})`,
    };
  }

  if (mode === 'transition') {
    const fromIdx = findBeatIndex(beats, fromId);
    const toIdx = findBeatIndex(beats, toId);
    if (fromIdx < 0) throw new Error(`起始段号不存在：${fromId}`);
    if (toIdx < 0) throw new Error(`目标段号不存在：${toId}`);
    if (toIdx !== fromIdx + 1) {
      throw new Error(`transition 预览仅支持相邻段落，当前 ${fromId} -> ${toId} 不相邻`);
    }
    const fromBeat = beats[fromIdx];
    const toBeat = beats[toIdx];
    const fromStart = Number.isFinite(fromBeat.start) ? fromBeat.start : 0;
    const boundary = Number.isFinite(fromBeat.end) ? fromBeat.end : fromStart + fromBeat.duration;
    const toStart = Number.isFinite(toBeat.start) ? toBeat.start : boundary;
    const toEnd = Number.isFinite(toBeat.end) ? toBeat.end : toStart + toBeat.duration;

    const g1 = Math.max(fromStart, boundary - TRANSITION_WINDOW_SEC);
    const g2 = Math.max(fromStart, boundary - frameStep);
    const g3 = toStart;
    const g4 = Math.min(Math.max(toStart, toEnd - frameStep), boundary + TRANSITION_WINDOW_SEC);

    const points = [
      { beat: fromBeat, globalT: g1, tag: 'boundary -0.35s' },
      { beat: fromBeat, globalT: g2, tag: 'boundary -1f' },
      { beat: toBeat, globalT: g3, tag: 'boundary +0f' },
      { beat: toBeat, globalT: g4, tag: 'boundary +0.35s' },
    ];

    const samples = points.map((pt, i) => {
      const bStart = Number.isFinite(pt.beat.start) ? pt.beat.start : 0;
      const localT = Math.max(0, pt.globalT - bStart);
      return {
        index: i,
        beat: pt.beat,
        beatId: pt.beat.beatId || pt.beat.id,
        id: pt.beat.id,
        localT: Number(localT.toFixed(4)),
        globalT: Number(pt.globalT.toFixed(4)),
        tag: pt.tag,
      };
    });

    return {
      mode: 'transition',
      boundary: Number(boundary.toFixed(4)),
      samples,
      fileStem: `motion-transition-${sanitizeFilePart(fromBeat.id)}-to-${sanitizeFilePart(toBeat.id)}`,
      headerTitle: `Transition Continuity · ${fromBeat.beatId || fromBeat.id} -> ${toBeat.beatId || toBeat.id} @ ${boundary.toFixed(2)}s`,
    };
  }

  throw new Error(`不支持的 preview_motion 模式：${mode}（仅支持 beat 或 transition）`);
}

async function composeContactSheet(browser, tiles, { width = 1600, height = 900, title = '' } = {}) {
  const sheetContext = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    serviceWorkers: 'block',
  });
  try {
    const page = await sheetContext.newPage();
    const cards = tiles.map((tile, i) => {
      const badge = `${tile.beatId} | global ${tile.globalT.toFixed(2)}s | local ${tile.localT.toFixed(2)}s${tile.tag ? ` | ${tile.tag}` : ''}`;
      const shotWarn = tile.shotId && tile.shotId !== tile.beatId
        ? `<div class="warn">shotId=${escapeHtml(tile.shotId)} != ${escapeHtml(tile.beatId)}</div>`
        : (!tile.shotId ? `<div class="warn">shotId 缺失或重叠</div>` : '');
      return `<div class="cell">
        <img src="data:image/png;base64,${tile.png.toString('base64')}" alt="frame-${i}">
        <div class="badge">#${i + 1} · ${escapeHtml(badge)}</div>
        ${shotWarn}
      </div>`;
    }).join('\n');

    await page.setContent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:${width}px;height:${height}px;overflow:hidden;background:#0f172a;color:#f8fafc;font-family:"Microsoft YaHei","PingFang SC",system-ui,sans-serif}
      .wrap{width:100%;height:100%;display:flex;flex-direction:column;padding:12px;gap:10px}
      .head{flex:none;height:28px;display:flex;align-items:center;justify-content:space-between;padding:0 6px;font-size:15px;font-weight:600;color:#e2e8f0;letter-spacing:0.2px}
      .grid{flex:1;min-height:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(2,minmax(0,1fr));gap:10px}
      .cell{position:relative;background:#020617;border:1px solid #334155;border-radius:8px;overflow:hidden;display:flex;align-items:center;justify-content:center}
      .cell img{width:100%;height:100%;object-fit:contain;display:block}
      .badge{position:absolute;left:10px;top:10px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.45);color:#f8fafc;padding:4px 10px;border-radius:6px;font-size:13px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums}
      .warn{position:absolute;right:10px;top:10px;background:rgba(220,38,38,0.92);color:#fff;padding:4px 9px;border-radius:6px;font-size:12px;font-weight:700}
    </style><div class="wrap">
      <div class="head"><span>${escapeHtml(title)}</span><span>2×2 Contact Sheet (${width}×${height})</span></div>
      <div class="grid">${cards}</div>
    </div>`);

    await page.evaluate(async () => {
      const imgs = [...document.querySelectorAll('img')];
      await Promise.all(imgs.map(img => (img.complete ? Promise.resolve() : img.decode().catch(() => {}))));
    });
    return await page.screenshot({ type: 'png' });
  } finally {
    await sheetContext.close();
  }
}

export async function renderMotionPreview({
  chromium,
  executablePath,
  launchEnv,
  style,
  dir,
  scenesDir,
  assets = [],
  beats,
  fps,
  mode,
  id,
  times,
  fromId,
  toId,
  filmMode = false,
  previewDir,
  sheetWidth = 1600,
  sheetHeight = 900,
}) {
  const effectiveFps = fps ?? style?.video?.fps ?? 30;
  const planResult = buildMotionSamples({ mode, beats, fps: effectiveFps, id, times, fromId, toId });

  const browser = await chromium.launch({
    executablePath: executablePath || undefined,
    env: launchEnv,
    headless: true,
    args: [
      '--disable-gpu', '--disable-gpu-compositing', '--disable-lcd-text',
      '--num-raster-threads=1', '--disable-threaded-animation',
      '--disable-checker-imaging', '--run-all-compositor-stages-before-draw',
      '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none',
      '--disable-webrtc', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  });

  const contexts = [];
  const tiles = [];
  try {
    const timelineArg = { fps: effectiveFps, beats, fullBeats: beats };
    if (filmMode) {
      const filmHtmlPath = path.join(scenesDir, 'film.html');
      const context = await browser.newContext({
        viewport: { width: style.video.width, height: style.video.height },
        deviceScaleFactor: 1,
        serviceWorkers: 'block',
      });
      contexts.push(context);
      await installSceneRoutes(context, filmHtmlPath, dir, assets);
      const firstBeat = { ...planResult.samples[0].beat, role: 'prepared_film', timeMode: 'global' };
      const stage = await openManagedStage(context, style, firstBeat, timelineArg);

      for (const sample of planResult.samples) {
        await stage.seekGlobal(sample.globalT, sample.beat);
        await stage.view.screenshot();
        const png = await stage.view.screenshot({ type: 'png' });
        const [shotId, caption] = await Promise.all([stage.shotId(), stage.caption()]);
        tiles.push({ ...sample, png, shotId, caption });
      }
    } else {
      const stageCache = new Map();
      for (const sample of planResult.samples) {
        let stage = stageCache.get(sample.id);
        if (!stage) {
          const context = await browser.newContext({
            viewport: { width: style.video.width, height: style.video.height },
            deviceScaleFactor: 1,
            serviceWorkers: 'block',
          });
          contexts.push(context);
          await installSceneRoutes(context, path.join(scenesDir, `${sample.id}.html`), dir, assets);
          stage = await openManagedStage(context, style, sample.beat, timelineArg);
          stageCache.set(sample.id, stage);
        }
        await stage.seek(sample.localT, sample.beat);
        await stage.view.screenshot();
        const png = await stage.view.screenshot({ type: 'png' });
        const [shotId, caption] = await Promise.all([stage.shotId(), stage.caption()]);
        tiles.push({ ...sample, png, shotId, caption });
      }
    }

    const sheetPng = await composeContactSheet(browser, tiles, {
      width: sheetWidth,
      height: sheetHeight,
      title: planResult.headerTitle,
    });
    const outDir = previewDir || path.join(dir, 'previews');
    await mkdir(outDir, { recursive: true });
    const imagePath = path.join(outDir, `${planResult.fileStem}.png`);
    await writeFile(imagePath, sheetPng);

    return {
      ok: true,
      mode: planResult.mode,
      ...(planResult.boundary != null ? { boundary: planResult.boundary } : {}),
      imagePath,
      image: { mimeType: 'image/png', data: sheetPng.toString('base64') },
      frames: tiles.map(t => ({
        id: t.id,
        beatId: t.beatId,
        globalT: t.globalT,
        localT: t.localT,
        ...(t.tag ? { tag: t.tag } : {}),
        shotId: t.shotId,
        caption: t.caption,
      })),
    };
  } finally {
    await Promise.allSettled(contexts.map(ctx => ctx.close()));
    await browser.close();
  }
}
