// The host page and the model's scene live in separate origins. The iframe is
// the Main Stage viewport, so even viewport-relative scene elements are clipped.
import fs from 'node:fs';

const sceneUrl = 'https://video.invalid/scenes/scene.html';
const stageSdkSource = fs.readFileSync(new URL('./stage-sdk.js', import.meta.url), 'utf8');
const topHeight = 56;
const subtitleHeight = 112;
export const creditHold = 3;

export function buildTimelinePayload(fps, beats) {
  const normalizedBeats = (beats || []).map(beat => {
    const start = Number.isFinite(beat?.start) ? beat.start : 0;
    const duration = Number.isFinite(beat?.duration)
      ? beat.duration
      : (Number.isFinite(beat?.end) ? Math.max(0, beat.end - start) : 0);
    const end = Number.isFinite(beat?.end) ? beat.end : start + duration;
    const audioStart = Number.isFinite(beat?.audioStart)
      ? beat.audioStart
      : (Number.isFinite(beat?.subtitle?.start) ? beat.subtitle.start : 0);
    const audioDuration = Number.isFinite(beat?.audioDuration)
      ? beat.audioDuration
      : (Number.isFinite(beat?.subtitle?.end) ? Math.max(0, beat.subtitle.end - audioStart) : 0);
    return {
      id: beat.id,
      beatId: beat.beatId || beat.id,
      start,
      end,
      duration,
      audioStart,
      audioDuration,
      words: Array.isArray(beat.words) ? beat.words : [],
      subtitle: beat.subtitle || null,
    };
  });
  const totalDuration = normalizedBeats.length ? normalizedBeats[normalizedBeats.length - 1].end : 0;
  return { fps, totalDuration, beats: normalizedBeats };
}

export function isGlobalTimePlan(plan) {
  return Boolean(plan && (plan.role === 'prepared_film' || plan.timeMode === 'global'));
}

export function managedStageLayout(video, { topBar = false, tailCard = true } = {}) {
  return {
    width: video.width,
    height: video.height - subtitleHeight - (topBar ? topHeight : 0),
    top: topBar ? topHeight : 0,
    topBar,
    tailCard,
  };
}

export function creditTitles(sections) {
  const sources = new Set();
  for (const { facts = [] } of sections) for (const fact of facts) {
    const titles = [...fact.matchAll(/(?:来源|出处|参见|见|据)\s*[：:]?\s*《([^》]+)》/gu)];
    for (const [, title] of titles) sources.add(title);
    if (titles.length) continue;
    for (const [, host] of fact.matchAll(/https?:\/\/([a-z0-9.-]+)/giu)) sources.add(host);
  }
  return [...sources];
}

async function seekScene(stage, t) {
  await window.seek(t);
  const visible = element => element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const bounds = stage.getBoundingClientRect();
  const right = Math.min(window.innerWidth, bounds.right), bottom = Math.min(window.innerHeight, bounds.bottom);
  const left = Math.max(0, bounds.left), top = Math.max(0, bounds.top);
  const protectedText = [...document.querySelectorAll('[data-protected-text]')].filter(visible);
  const rectangles = protectedText.map(element => {
    const rect = element.getBoundingClientRect();
    if (rect.left < left || rect.top < top || rect.right > right || rect.bottom > bottom) {
      throw new Error(`保护文本越出主舞台：${element.dataset.protectedText || element.textContent.trim().slice(0, 40)}`);
    }
    return rect;
  });
  for (const [index, a] of rectangles.entries()) for (const b of rectangles.slice(index + 1)) {
    if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) throw new Error('主舞台保护文本相互重叠');
  }
}

function activeShot(stage) {
  const bounds = stage.getBoundingClientRect();
  const active = [stage, ...stage.querySelectorAll('[data-shot-id]')]
    .filter(element => {
      if (!element.dataset.shotId || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const rect = element.getBoundingClientRect();
      return Math.min(rect.right, bounds.right, window.innerWidth) > Math.max(rect.left, bounds.left, 0)
        && Math.min(rect.bottom, bounds.bottom, window.innerHeight) > Math.max(rect.top, bounds.top, 0);
    })
    .map(element => element.dataset.shotId);
  return active.length === 1 ? active[0] : null;
}

function updateShell(root, { title, caption, credit }) {
  const top = root.querySelector('header');
  const footer = root.querySelector('footer');
  const main = root.querySelector('iframe');
  if (top) top.firstElementChild.textContent = title;
  footer.firstElementChild.textContent = credit || caption;
  footer.classList.toggle('credit', Boolean(credit));
  const outer = root.getBoundingClientRect();
  const slots = [top, main, footer].filter(Boolean).map(element => element.getBoundingClientRect());
  for (const [index, slot] of slots.entries()) {
    if (slot.top < outer.top || slot.bottom > outer.bottom || slot.left < outer.left || slot.right > outer.right) throw new Error('宿主槽位越出画布');
    if (index > 0 && slots[index - 1].bottom > slot.top) throw new Error('宿主槽位相互重叠');
  }
  for (const slot of [top, footer].filter(Boolean)) {
    const text = slot.firstElementChild;
    const bounds = slot.getBoundingClientRect(), rect = text.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom || rect.left < bounds.left || rect.right > bounds.right || text.scrollHeight > text.clientHeight || (slot === footer && text.scrollWidth > text.clientWidth)) {
      throw new Error(`宿主文字超出保护槽位：${text.textContent.slice(0, 40)}`);
    }
  }
}

export async function openManagedStage(context, style, plan, timeline = null) {
  const page = await context.newPage();
  const { width, height, topBar } = plan.stage;
  const sceneStyle = { ...style, video: { ...style.video, width, height } };
  const timelinePayload = timeline?.beats?.length
    ? buildTimelinePayload(timeline.fps ?? style.video.fps, timeline.beats)
    : buildTimelinePayload(style.video.fps, [plan]);
  const fullBeats = Array.isArray(timeline?.fullBeats) && timeline.fullBeats.length
    ? timeline.fullBeats
    : Array.isArray(timeline?.beats) && timeline.beats.length
      ? timeline.beats
      : [plan];
  const globalTime = isGlobalTimePlan(plan);

  await page.addInitScript(([s, p, tl, origin]) => {
    if (location.href !== origin) return;
    window.STYLE = s;
    window.__PLAN__ = p;
    window.__TIMELINE__ = tl;
    window.RTCPeerConnection = undefined;
    window.webkitRTCPeerConnection = undefined;
  }, [sceneStyle, plan, timelinePayload, sceneUrl]);
  await page.addInitScript(`(function(origin){if(location.href!==origin)return;\n${stageSdkSource}\n})(${JSON.stringify(sceneUrl)});`);

  await page.setContent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
    html,body{margin:0;width:100%;height:100%;overflow:hidden}
    #host-frame{width:${style.video.width}px;height:${style.video.height}px;display:flex;flex-direction:column;overflow:hidden;background:#fff}
    iframe{display:block;flex:none;width:${width}px;height:${height}px;border:0;overflow:hidden;background:#fff}
    header,footer{flex:none;box-sizing:border-box;overflow:hidden;background:#17191f;color:#f9fafb;display:grid;align-items:center;padding:0 40px;font-family:system-ui,sans-serif}
    header{height:${topHeight}px;font-size:22px;font-weight:600}
    header span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    footer{height:${subtitleHeight}px;text-align:center;font-size:30px;line-height:1.3;font-weight:600}
    footer span{white-space:pre-wrap;overflow-wrap:anywhere}
    footer.credit{font-size:23px;font-weight:400}
    </style><div id="host-frame">${topBar ? '<header><span></span></header>' : ''}
    <iframe title="主舞台" src="${sceneUrl}" sandbox="allow-scripts allow-same-origin" scrolling="no"></iframe>
    <footer><span></span></footer></div>`);
  const scene = page.frame({ url: sceneUrl });
  if (!scene) throw new Error('未加载主舞台镜头页面');
  await scene.waitForFunction('typeof window.seek === "function" && !!window.__PLAN__ && !!window.STYLE && !!window.__TIMELINE__ && !!window.JJStage');
  await scene.evaluate(() => { window.JJStage?.installDeterministicReset?.(document); });
  const stage = scene.locator('#stage');
  const view = page.locator('#host-frame');

  function findBeatForGlobal(t) {
    const eps = 1e-6;
    for (const beat of fullBeats) {
      const start = beat.start ?? 0;
      const end = beat.end ?? (start + (beat.duration ?? 0));
      if (t >= start - eps && t < end - eps) return beat;
    }
    return fullBeats[fullBeats.length - 1] || plan;
  }

  async function seekWithBeat(activePlan, localT, sceneTime) {
    const captions = activePlan.captions || [];
    const credits = activePlan.credits || [];
    const caption = captions.find(cue => localT >= cue.start && localT < cue.end)?.text || '';
    const credit = credits.find(cue => localT >= cue.start && localT < cue.end)?.text || '';
    try {
      await Promise.all([
        stage.evaluate(seekScene, sceneTime),
        view.evaluate(updateShell, { title: activePlan.title || activePlan.id || '', caption, credit }),
      ]);
    } catch (error) {
      throw new Error(`[${activePlan.beatId || activePlan.id}] ${localT.toFixed(3)}s：${error.message}`);
    }
  }

  return {
    view,
    page,
    scene,
    stage,
    async seek(t, overridePlan = plan) {
      const activePlan = overridePlan || plan;
      const sceneTime = globalTime ? (activePlan.start ?? 0) + t : t;
      await seekWithBeat(activePlan, t, sceneTime);
    },
    async seekGlobal(globalT, overridePlan = null) {
      const activePlan = overridePlan || findBeatForGlobal(globalT);
      const localT = Math.max(0, globalT - (activePlan.start ?? 0));
      const sceneTime = globalTime ? globalT : localT;
      await seekWithBeat(activePlan, localT, sceneTime);
      return { beat: activePlan, globalT, localT };
    },
    shotId: () => stage.evaluate(activeShot),
    caption: () => view.locator('footer span').textContent(),
  };
}
