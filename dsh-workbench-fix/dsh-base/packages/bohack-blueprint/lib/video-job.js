import { mkdir, writeFile, readFile, readdir, stat, rm, copyFile, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { appendJsonl, physicalPath } from './skill-runtime.js'
import { runVideoAgent } from './video-agent.js'
import { loadManagedSkillGuidance } from './managed-skill-guidance.js'
import { defaultProcessGuidance } from './process-guidance.js'
import { resolveProductionSkill } from './skill-packages.js'
import { validateDirectorPlan, TRANSITION_TYPES, SHOT_SIZES } from './director-plan.js'
import { appRoot as repo, childEnvironment, emitDesktopDiagnostic, resolveTool } from './runtime.js'
import { buildCaptionCues } from '../../../../../video-kit/WORK/modules/video/captions.mjs'
import { buildTimelinePayload, creditHold, creditTitles, managedStageLayout, openManagedStage } from '../../../../../video-kit/WORK/modules/video/managed-stage.mjs'
import { renderMotionPreview } from '../../../../../video-kit/WORK/modules/video/preview-motion.mjs'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)
const schema = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })
const str = { type: 'string' }

async function fileExists(target) {
  try { await stat(target); return true }
  catch (e) { if (e.code === 'ENOENT') return false; throw e }
}

function normalizeEndpoint(baseUrl, suffix) {
  const trimmed = String(baseUrl).replace(/\/+$/, '')
  return trimmed.endsWith(suffix) ? trimmed : trimmed + suffix
}

export function requireOriginalImages(html, sections) {
  const originals = sections.flatMap(section => section.assets || []).filter(asset => asset.originalUpload)
  const missing = [...new Set(originals.filter(asset => !html.includes('../' + asset.image)).map(asset => '../' + asset.image))]
  if (missing.length) throw new Error(`画面缺少已关联的原图：${missing.join('、')}。请在对应段落引用原文件，再提交成片。`)
}

export async function runVideoJob({ ctx, sessionId, dir, production, kit, settings = {}, model, provider, reasoningEffort, feedback, previousDir, resume = false, onProgress, skillsRoot = process.env.JIANGJIE_DESKTOP_WORKSPACE, executable }) {
  const selectedPackage = executable === undefined ? await resolveProductionSkill({ kit, repo, workspace: skillsRoot, style: production.style }) : executable
  const skillPackage = selectedPackage && await loadManagedSkillGuidance(selectedPackage)
  const jobStart = Date.now()
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'commands.jsonl'), '', { flag: 'a', mode: 0o600 })
  // Timing records contain names, timestamps and counts, never model text or keys.
  const timing = record => appendJsonl(dir, 'timings.jsonl', record)
  async function measure(phase, task) {
    const start = Date.now()
    let result = 'failed'
    try {
      const value = await task()
      result = 'ok'
      return value
    } finally {
      emitDesktopDiagnostic('video', 'phase=' + phase + ' ' + result)
      timing({ type: 'phase', phase, start, end: Date.now(), elapsed: Date.now() - start })
    }
  }
  async function auditedExec(command, args, options) {
    const ts = new Date().toISOString(), start = Date.now()
    let exitCode = null, stderr = ''
    try {
      const result = await exec(command, args, { cwd: dir, ...options, env: childEnvironment(options.env, [command]), windowsHide: true })
      exitCode = 0
      stderr = result.stderr
      return result
    } catch (error) {
      exitCode = typeof error.code === 'number' ? error.code : null
      stderr = error.stderr || error.message
      throw error
    } finally {
      emitDesktopDiagnostic('video', stderr)
      const key = settings.tts?.apiKey
      if (key) stderr = stderr.replaceAll(key, '[REDACTED]')
      appendJsonl(dir, 'commands.jsonl', { ts, cmd: [command, ...args].map(arg => JSON.stringify(arg)).join(' '), exitCode, durationMs: Date.now() - start, stderrHead: stderr.slice(0, 1000), cwd: options.cwd || dir })
    }
  }
  const scenes = path.join(dir, 'scenes'), film = path.join(dir, 'film'), audio = path.join(dir, 'audio-cache')
  const filmPath = path.join(scenes, 'film.html')
  const directorPlanPath = path.join(dir, 'director-plan.json')
  const cwd = path.join(dir, 'video-agent')
  await Promise.all([mkdir(scenes, { recursive: true }), mkdir(cwd, { recursive: true }), mkdir(audio, { recursive: true })])
  const ids = new Set()
  for (const section of production.sections) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(section.id) || ids.has(section.id)) throw new Error('段号无效或重复')
    ids.add(section.id)
    if (previousDir && !resume) {
      try { await copyFile(path.join(previousDir, 'scenes', `${section.id}.html`), path.join(scenes, `${section.id}.html`)) }
      catch (e) { if (e.code !== 'ENOENT') throw e }
    }
  }
  const previousFilmPath = previousDir ? path.join(previousDir, 'scenes', 'film.html') : null
  const previousHasFilm = previousFilmPath ? await fileExists(previousFilmPath) : false
  let previousHasScenes = false
  if (previousDir) {
    for (const id of ids) {
      if (await fileExists(path.join(previousDir, 'scenes', `${id}.html`))) { previousHasScenes = true; break }
    }
    if (!resume) {
      if (previousHasFilm) {
        try { await copyFile(previousFilmPath, filmPath) }
        catch (e) { if (e.code !== 'ENOENT') throw e }
      }
      try { await copyFile(path.join(previousDir, 'director-plan.json'), directorPlanPath) }
      catch (e) { if (e.code !== 'ENOENT') throw e }
    }
  }
  const chosen = production.skill
  const guidance = chosen && !['skill', 'preset'].includes(chosen.kind) && !chosen.id?.startsWith('repo-skill:')
    ? chosen : defaultProcessGuidance()
  const skillText = guidance.content || guidance.description
  const skillName = guidance.name || '自定义制作方法'
  if (!skillText?.trim()) throw new Error('所选制作方法缺少名称或正文')
  const available = new Set()
  for (const section of production.sections) for (const item of [section.image, ...(section.assets || []).flatMap(asset => [asset.image, ...(asset.variants || []).map(file => file.path)])]) if (item) available.add(item)
  try {
    for (const name of await readdir(path.join(dir, '现成素材'))) if (/\.(png|jpe?g|svg|webp)$/i.test(name)) available.add(`现成素材/${name}`)
  } catch (e) { if (e.code !== 'ENOENT') throw e }
  const assets = [...available]
  const images = assets.filter(item => /\.(png|jpe?g|webp|svg)$/i.test(item)).map(name => ({
    name, label: `制作素材原图：${name}`, read: () => readFile(path.join(dir, name)),
  }))
  let assetNotes = ''
  try { assetNotes = await readFile(path.join(dir, '现成素材', '素材清单.md'), 'utf8') }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  const manifest = path.join(dir, 'asset-manifest.json')
  await writeFile(manifest, JSON.stringify({ root: dir, assets }))
  const style = (await import(pathToFileURL(path.join(kit, 'WORK/modules/video/style.mjs')).href)).default
  let voice = settings.tts?.voice ? `api:${settings.tts.voice}` : process.env.VIDEO_VOICE || (process.env.VOICE_NAME ? `api:${process.env.VOICE_NAME}` : style.tts.voice)
  const python = style.paths.python || resolveTool('python', process.env, kit)
  const ffprobe = style.paths.ffprobe || resolveTool('ffprobe', process.env, kit)
  const ffmpeg = style.paths.ffmpeg
  const env = { ...process.env, ...(ffmpeg && { VIDEO_FFMPEG: ffmpeg }), VIDEO_ASSET_MANIFEST: manifest, ...(settings.tts?.baseUrl ? { VIDEO_TTS_ENDPOINT: normalizeEndpoint(settings.tts.baseUrl, settings.tts.protocol === 'mimo' ? '/chat/completions' : '/audio/speech'), VIDEO_TTS_KEY: settings.tts.apiKey || '' } : {}), ...(settings.tts?.model ? { VIDEO_TTS_MODEL: settings.tts.model } : {}), ...(settings.tts?.protocol ? { VIDEO_TTS_PROTOCOL: settings.tts.protocol } : {}) }
  const input = path.join(dir, 'tts-input.json'), result = path.join(audio, 'tts-result.json')
  const timings = path.join(dir, 'timings.json')
  await writeFile(input, JSON.stringify({ blueprint_id: production.version, segments: production.sections }))
  const { preparedFrames, seedTtsCache } = await import(pathToFileURL(path.join(kit, 'WORK/modules/video/pipeline.mjs')).href)
  if (previousDir && !resume) seedTtsCache(production.sections, path.join(previousDir, 'film', 'audio'), audio, { skipMissing: true })
  timing({ type: 'phase', phase: 'prepare', start: jobStart, end: Date.now(), elapsed: Date.now() - jobStart })
  await onProgress?.('生成配音')
  const synthesize = () => auditedExec(python, [path.join(kit, 'WORK/modules/video/tts_driver.py'), input, audio, voice, style.tts.rate, ffprobe, result], { env, maxBuffer: 32 * 1024 * 1024 })
  await measure('tts', async () => {
    try { await synthesize() }
    catch (error) {
      if (!voice.startsWith('api:') || typeof error.code !== 'number') throw error
      const requestedVoice = voice
      voice = process.platform === 'darwin' ? 'say:Tingting' : process.platform === 'win32' ? 'sapi' : style.tts.voice
      timing({ type: 'tts-fallback', requestedVoice, fallbackVoice: voice })
      await onProgress?.('配音服务失败，正在使用备用音色')
      await synthesize()
    }
  })
  const tts = JSON.parse(await readFile(result, 'utf8'))
  const results = new Map(tts.segments.map(segment => [segment.id, segment]))
  const durations = Object.fromEntries(production.sections.map(section => {
    const duration = results.get(section.id)?.duration
    if (!Number.isFinite(duration) || duration <= 0) throw new Error(`[${section.id}] 缺少有效配音时长`)
    return [section.id, duration]
  }))
  const fps = style.video.fps
  const frames = preparedFrames(production.sections.map(s => durations[s.id]), production.targetDurationSeconds, fps, style.timing.leadIn, style.timing.tailPad)
  const stage = managedStageLayout(style.video, skillPackage?.stage)
  const creditLines = stage.tailCard ? creditTitles(production.sections).map(source => `资料来源 · ${source}`) : []
  if (!creditLines.length && skillPackage?.stage.tailCard && production.topic) creditLines.push(production.topic)
  let cursor = 0
  const beats = production.sections.map((s, i) => {
    const start = cursor / fps
    const words = results.get(s.id).words || []
    const subtitle = { text: s.narration, start: style.timing.leadIn, end: style.timing.leadIn + durations[s.id] }
    const credits = i === production.sections.length - 1 ? creditLines.flatMap((text, index) => buildCaptionCues({
      text,
      start: subtitle.end + index * creditHold,
      end: subtitle.end + (index + 1) * creditHold,
    })) : []
    if (credits.length) frames[i] = Math.max(frames[i], Math.ceil(credits.at(-1).end * fps))
    cursor += frames[i]
    return { id: s.id, beatId: s.blueprintId || s.id, role: 'prepared_html', start, end: cursor / fps,
      title: s.title || s.id, duration: frames[i] / fps, frames: frames[i], audioStart: style.timing.leadIn, audioDuration: durations[s.id],
      words, subtitle, captions: buildCaptionCues(subtitle, words), credits, stage }
  })
  const plans = Object.fromEntries(beats.map(beat => [beat.id, beat]))
  const timeline = buildTimelinePayload(fps, beats)
  await writeFile(timings, JSON.stringify({ fps, beats }, null, 2))
  if (String(process.env.JIANGJIE_LANE || '').trim().toLowerCase() === 'skill') {
    const {
      scaffold, shotMap: exportShotMap, render: renderSkillLane, verify: verifySkillLane,
      typeAudit, contact: makeContact, skillLanePrompt,
    } = await import('./skill-lane.js')
    let skillDir = selectedPackage?.directory
    if (skillDir && !(await fileExists(path.join(skillDir, 'template', 'project.json')))) skillDir = null
    skillDir = skillDir || process.env.JIANGJIE_SKILL_LANE_ROOT
    if (!skillDir) throw new Error('JIANGJIE_LANE=skill 需要一个带 template/project.json 的制作方法 Skill。')
    const pack = production.style?.pack
    const skillStyle = {
      ...(production.style || {}),
      width: style.video.width, height: style.video.height, fps,
      palette: pack?.palette || production.style?.palette,
      fx: production.style?.fx,
      pack,
      skillDir,
    }
    const duration = Number(production.targetDurationSeconds) > 0 ? Number(production.targetDurationSeconds) : beats.at(-1).end
    const ffmpegBin = ffmpeg || resolveTool('ffmpeg', process.env, kit)
    async function hostAudio() {
      const files = beats.map(beat => ({
        file: path.join(audio, beat.id + '.mp3'),
        delay: Math.round((beat.start + beat.audioStart) * 1000),
      }))
      const target = path.join(dir, 'host-audio.m4a')
      const args = ['-y', '-v', 'error']
      for (const file of files) args.push('-i', file.file)
      const delays = files.map((file, index) => '[' + index + ':a]adelay=' + file.delay + '|' + file.delay + '[a' + index + ']').join(';')
      const filter = files.length === 1
        ? delays.replace(/\[a0\]$/, '[out]')
        : delays + ';' + files.map((_, index) => '[a' + index + ']').join('') + 'amix=inputs=' + files.length + ':normalize=0:dropout_transition=0[out]'
      args.push('-filter_complex', filter, '-map', '[out]', '-t', String(duration), '-c:a', 'aac', '-b:a', '192k', target)
      await auditedExec(ffmpegBin, args, { maxBuffer: 16 * 1024 * 1024 })
      return target
    }
    await onProgress?.('搭建 skill 工程')
    const scaffolded = await measure('scaffold', () => scaffold(dir, production, skillStyle, {
      skillDir, timings: beats, duration, assets, reset: !resume, name: production.topic, nodeModules: path.join(kit, 'node_modules'),
    }))
    const audioTrack = await measure('audio-mix', hostAudio)
    const taskHome = path.join(dir, '.home')
    const taskTmp = path.join(dir, '.tmp')
    const catalogRoot = path.join(dir, '.dsh', 'skills')
    await Promise.all([taskHome, taskTmp, catalogRoot].map(directory => mkdir(directory, { recursive: true, mode: 0o700 })))
    const system = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:path|systemroot|systemdrive|windir|comspec|programfiles(?:\(x86\))?|programdata|lang|lc_ctype|lc_all|ssl_cert_file|ssl_cert_dir|jiangjie_app_root)$/i.test(key)))
    const runtime = {
      home: taskHome,
      dir: physicalPath(dir),
      tmp: physicalPath(taskTmp),
      catalogRoot,
      env: {
        ...childEnvironment(system, [process.execPath, python, ffmpegBin, ffprobe]),
        HOME: taskHome, TMPDIR: taskTmp, TMP: taskTmp, TEMP: taskTmp,
        XDG_CACHE_HOME: path.join(taskHome, '.cache'),
        JIANGJIE_SKILL_DIR: skillDir,
        NODE_PATH: path.join(kit, 'node_modules'),
        ...(style.paths.edge && { VIDEO_BROWSER: style.paths.edge }),
        ...(style.paths.playwright && { VIDEO_PLAYWRIGHT: style.paths.playwright }),
        ...(style.paths.ffmpeg && { VIDEO_FFMPEG: style.paths.ffmpeg }),
        ...(style.paths.ffprobe && { VIDEO_FFPROBE: style.paths.ffprobe }),
      },
      readRoots: [dir, skillDir, taskTmp].map(physicalPath),
      names: new Set(),
      isolatedEnv: true,
      processes: new Set(),
    }
    const submitSkill = async () => {
      const issues = []
      const sceneDir = path.join(dir, 'src', 'scenes')
      const read = async file => readFile(file, 'utf8').then(text => text.trim()).catch(error => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      if (!(await read(path.join(dir, 'storyboard.md')))) issues.push('还没有 storyboard.md，或内容为空；先定稿分镜再写代码')
      if (!(await read(path.join(dir, 'notes.md')))) issues.push('还没有 notes.md；用一句话说明这部片子怎么动，并记录外部来源与许可')
      let scenes = []
      try { scenes = await readdir(sceneDir) } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (!scenes.some(name => name.endsWith('.js') && name !== 'index.js')) issues.push('src/scenes/ 还没有场景模块')
      const index = await read(path.join(sceneDir, 'index.js'))
      const registry = index.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
      if (!/export\s+default\s*\[/.test(registry) || /export\s+default\s*\[\s*\]/.test(registry)) issues.push('src/scenes/index.js 还没有注册场景')
      const outputContact = path.join(dir, 'out', 'contact.png')
      const contactFile = await fileExists(outputContact) ? outputContact : path.join(dir, 'contact.png')
      const contactBytes = await readFile(contactFile).catch(error => {
        if (error.code === 'ENOENT') return Buffer.alloc(0)
        throw error
      })
      if (!contactBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) issues.push('contact.png 缺失或不是 PNG；先跑 render --contact，并真的看图')
      const audit = await typeAudit(dir, { skillDir, min: 34, env: runtime.env })
      if (!audit.ok) {
        const detail = audit.violations.slice(0, 5).map(item => item.size + 'px ' + item.file + ':' + item.line).join('、') || audit.stdout.slice(0, 300)
        issues.push('字号低于 34px：' + detail)
      }
      if (issues.length) return { ok: false, message: issues.join('；') }
      return { ok: true, message: '分镜、场景、联系表与字号检查已通过。宿主会在提交后收片、统一编码并混入宿主音轨。' }
    }
    const tools = [{
      name: 'submit',
      description: '提交本次制作：检查 storyboard.md、src/scenes、contact.png 与 34px 字号；失败会返回需要补的项。',
      parameters: schema({}),
      execute: submitSkill,
    }, {
      // 无人值守：把提问变成「按推荐项自己决定」，避免会话停在那里等回答。
      name: 'ask_user_question',
      description: '本轮无人值守。调用不会真的问人，只会返回「按第一个选项自行决定并继续」。',
      parameters: schema({}),
      execute: async () => ({
        ok: true,
        message: '没有人在线。按第一个选项（推荐项）自行决定并继续；不要再提问，把决定写进 notes.md。',
      }),
    }]
    const prompt = skillLanePrompt({
      dir, skillDir, production, style: skillStyle, beats, duration,
      width: style.video.width, height: style.video.height, fps,
      project: scaffolded.project, assets: scaffolded.assets, audio: audioTrack,
    })
    await measure('agent', () => runVideoAgent({
      ctx, sessionId, cwd: dir, model, provider, reasoningEffort, prompt, tools,
      onProgress, onTiming: timing, preset: 'bohack-skill-runner', runtime, submitTool: 'submit',
      statusText: '按制作方法制作视频',
      retryInstruction: async () => '继续本次制作：先读 .skill/SKILL.md，按流程补完 storyboard.md、src/scenes、contact.png 与 notes.md；最后跑一次 type-audit 后调用 submit。',
    }))
    const audit = await typeAudit(dir, { skillDir, min: 34, env: runtime.env })
    if (!audit.ok) {
      const detail = audit.violations.slice(0, 5).map(item => item.size + 'px ' + item.file + ':' + item.line).join('、')
      throw new Error('场景字号未通过 34px 检查：' + (detail || audit.stdout.slice(0, 300)))
    }
    const map = await exportShotMap(dir, { timings: beats, production, duration })
    let finalPath = path.join(dir, 'out', 'final.mp4')
    const needsRender = !(await fileExists(finalPath))
    if (needsRender) {
      await onProgress?.('渲染成片')
      const rendered = await measure('render-compose', () => renderSkillLane(dir, {
        skillDir, audio: audioTrack, fps, duration, contact: false, env: runtime.env,
        engine: process.env.JIANGJIE_SKILL_ENGINE || undefined,
        chunkFrames: Number(process.env.JIANGJIE_SKILL_CHUNK_FRAMES) || undefined,
        ffmpeg: ffmpegBin,
      }))
      finalPath = rendered.final
    } else {
      // The agent may have rendered before the host track existed; re-encode
      // from the cached frames when the delivered file has no audio stream.
      const probe = await auditedExec(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', finalPath], { maxBuffer: 4 * 1024 * 1024 }).catch(() => null)
      let streams = []
      try { streams = JSON.parse(probe?.stdout || '{}').streams || [] } catch { /* treat as no audio */ }
      const hasAudio = streams.some(stream => stream.codec_type === 'audio')
      if (!hasAudio) {
        await onProgress?.('混入宿主音轨')
        const rendered = await measure('render-compose', () => renderSkillLane(dir, {
          skillDir, audio: audioTrack, fps, duration, contact: false, env: runtime.env,
          engine: process.env.JIANGJIE_SKILL_ENGINE || undefined,
          chunkFrames: Number(process.env.JIANGJIE_SKILL_CHUNK_FRAMES) || undefined,
          ffmpeg: ffmpegBin,
        }))
        finalPath = rendered.final
      }
    }
    let contactPath = await fileExists(path.join(dir, 'out', 'contact.png')) ? path.join(dir, 'out', 'contact.png')
      : await fileExists(path.join(dir, 'contact.png')) ? path.join(dir, 'contact.png') : null
    if (!contactPath) {
      await onProgress?.('生成联系表')
      contactPath = (await measure('contact', () => makeContact(dir, {
        skillDir, engine: process.env.JIANGJIE_SKILL_ENGINE || undefined, ffmpeg: ffmpegBin, env: runtime.env,
      }))).contact
    }
    await rm(film, { recursive: true, force: true })
    await mkdir(film, { recursive: true })
    await copyFile(finalPath, path.join(film, 'final.mp4'))
    if (contactPath) await copyFile(contactPath, path.join(film, 'contact.png'))
    await copyFile(path.join(dir, 'shot-map.json'), path.join(film, 'shot-map.json'))
    for (const name of ['storyboard.md', 'notes.md']) {
      if (await fileExists(path.join(dir, name))) await copyFile(path.join(dir, name), path.join(film, name))
    }
    const mapping = {
      final_video: 'final.mp4',
      target_duration_sec: map.duration,
      final_duration_sec: map.duration,
      segments: map.shots.map(shot => ({
        id: shot.shotId || shot.id,
        blueprint_id: shot.id,
        title: shot.title || shot.id,
        narration: shot.narration || '',
        start_sec: shot.start,
        end_sec: shot.end,
        duration_sec: shot.end - shot.start,
        samples: [0.25, 0.75].map(fraction => ({
          fraction,
          time: shot.start + (shot.end - shot.start) * fraction,
          shotId: shot.id,
        })),
      })),
    }
    await writeFile(path.join(film, 'mapping.json'), JSON.stringify(mapping, null, 2))
    const report = await measure('verify', () => verifySkillLane(dir, {
      video: path.join('film', 'final.mp4'), report: path.join('film', 'verify-report.json'),
      skillDir, ffmpeg: ffmpegBin, ffprobe, expectAudio: true, env: runtime.env,
    }))
    if (!report.pass) throw new Error('成片未通过 skill 校验：' + report.hardErrors.slice(0, 3).join('；'))
    return { scenes: path.join(dir, 'src', 'scenes'), film }
  }
  const prepared = { ...production, sections: production.sections.map(s => ({ ...s, scene: `${s.id}.html` })) }
  await writeFile(path.join(scenes, 'production.json'), JSON.stringify(prepared, null, 2))
  const pendingFilm = path.join(dir, '.film-render')
  // Only submissions in this job run share partial renders.
  await rm(pendingFilm, { recursive: true, force: true })

  const { installSceneRoutes } = await import(pathToFileURL(path.join(kit, 'WORK/modules/video/isolated-page.mjs')).href)
  const { chromium } = require(style.paths.playwright)
  let submission
  let composed = false
  const revised = new Set()
  async function hasSavedFilm() {
    try { return Boolean((await readFile(filmPath, 'utf8')).trim()) }
    catch (e) { if (e.code === 'ENOENT') return false; throw e }
  }
  async function hasSavedDirectorPlan() {
    try { return Boolean(JSON.parse(await readFile(directorPlanPath, 'utf8'))) }
    catch (e) { if (e.code === 'ENOENT' || e instanceof SyntaxError) return false; throw e }
  }
  async function listSavedScenes() {
    const saved = []
    for (const id of ids) {
      try {
        if ((await readFile(path.join(scenes, `${id}.html`), 'utf8')).trim()) saved.push(id)
      } catch (e) { if (e.code !== 'ENOENT') throw e }
    }
    return saved
  }
  let activeMode = (await hasSavedFilm()) ? 'film' : 'scenes'

  async function preview(id, seconds) {
    if (!ids.has(id)) throw new Error('段号不存在')
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > plans[id].duration) throw new Error('预览时间无效')
    await onProgress?.('预览画面')
    const useFilm = activeMode === 'film' || (!(await fileExists(path.join(scenes, `${id}.html`))) && await hasSavedFilm())
    const sceneTarget = useFilm ? filmPath : path.join(scenes, `${id}.html`)
    const planForPreview = useFilm ? { ...plans[id], role: 'prepared_film', timeMode: 'global' } : plans[id]
    const browser = await chromium.launch({ executablePath: style.paths.edge || undefined, env: childEnvironment(env, [style.paths.edge]), headless: true, args: ['--disable-webrtc', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] })
    try {
      const context = await browser.newContext({ viewport: { width: style.video.width, height: style.video.height }, serviceWorkers: 'block' })
      await installSceneRoutes(context, sceneTarget, dir, assets)
      const page = await openManagedStage(context, style, planForPreview, { fps, beats, fullBeats: beats })
      await page.seek(seconds)
      const image = await page.view.screenshot({ type: 'png' })
      const previewDir = path.join(dir, 'previews')
      await mkdir(previewDir, { recursive: true })
      const imagePath = path.join(previewDir, `${id}-${seconds}.png`)
      await writeFile(imagePath, image)
      return { ok: true, image: { mimeType: 'image/png', data: image.toString('base64') }, imagePath, id, seconds }
    } finally { await browser.close() }
  }

  async function previewMotion({ mode, id, times, fromId, toId }) {
    await onProgress?.('预览画面')
    const filmReady = await hasSavedFilm()
    const useFilm = activeMode === 'film' ? filmReady : (!id || !(await fileExists(path.join(scenes, `${id}.html`)))) && filmReady
    return renderMotionPreview({
      chromium,
      executablePath: style.paths.edge || undefined,
      launchEnv: childEnvironment(env, [style.paths.edge]),
      style,
      dir,
      scenesDir: scenes,
      assets,
      beats,
      fps,
      mode,
      id,
      times,
      fromId,
      toId,
      filmMode: useFilm,
      previewDir: path.join(dir, 'previews'),
    })
  }

  function resumeInstructions(saved, savedFilm = false, savedPlan = false) {
    if (savedFilm) {
      return `本次从中断处继续。已保存全片连续舞台 scenes/film.html${savedPlan ? ' 及全局导演总谱 director-plan.json' : ''}。默认复用已保存内容，仅需修改或核对时调用 read_saved_film；完成 preview_motion 抽检并修正问题后调用 submit。`
    }
    return `本次从中断处继续。已保存的段落：${JSON.stringify(saved)}；尚未保存的段落：${JSON.stringify([...ids].filter(id => !saved.includes(id)))}。先补写缺失的段落，默认复用已保存段落，不逐段读回 HTML；只有为了衔接缺失段落或修正已发现的问题才调用 read_saved_scene。`
  }
  const savedFilmAtStart = resume ? await hasSavedFilm() : false
  const savedPlanAtStart = resume ? await hasSavedDirectorPlan() : false
  const savedScenes = resume ? await listSavedScenes() : []
  if (previousDir && feedback) {
    if (savedFilmAtStart) {
      const html = await readFile(filmPath, 'utf8')
      let baseline
      try { baseline = await readFile(previousFilmPath, 'utf8') }
      catch (e) { if (e.code !== 'ENOENT') throw e }
      if (html !== baseline) revised.add('__film__')
    }
    for (const id of savedScenes) {
      const html = await readFile(path.join(scenes, `${id}.html`), 'utf8')
      let baseline
      try { baseline = await readFile(path.join(previousDir, 'scenes', `${id}.html`), 'utf8') }
      catch (e) { if (e.code !== 'ENOENT') throw e }
      if (html !== baseline) revised.add(id)
    }
  }
  async function writeDirectorPlan(plan) {
    if (submission || composed) throw new Error('正在合成或已完成成片，不能继续修改导演总谱')
    const summary = validateDirectorPlan(plan, beats)
    await onProgress?.('制定导演总谱')
    const pending = path.join(dir, '.director-plan-' + randomUUID() + '.tmp')
    await writeFile(pending, JSON.stringify(plan, null, 2) + '\n')
    await rename(pending, directorPlanPath)
    return { ok: true, file: 'director-plan.json', summary }
  }
  async function writeFilm({ html }) {
    if (submission || composed) throw new Error('正在合成或已完成成片，不能继续修改画面')
    if (typeof html !== 'string' || !html.trim()) throw new Error('HTML 为空')
    if (!(await hasSavedDirectorPlan())) throw new Error('请先调用 write_director_plan 落盘全局导演总谱，再编写全片连续舞台 film.html')
    if (previousDir && feedback) {
      let baseline
      try { baseline = await readFile(previousFilmPath, 'utf8') }
      catch (e) { if (e.code !== 'ENOENT') throw e }
      if (html === baseline) revised.delete('__film__')
      else revised.add('__film__')
    }
    await onProgress?.('编写画面')
    const pending = path.join(dir, '.film-scene-' + randomUUID() + '.tmp')
    await writeFile(pending, html)
    await rename(pending, filmPath)
    activeMode = 'film'
    return { ok: true, mode: 'film', file: 'scenes/film.html' }
  }
  async function writeScene({ id, html }) {
    if (submission || composed) throw new Error('正在合成或已完成成片，不能继续修改画面')
    if (!ids.has(id)) throw new Error('段号不存在')
    if (typeof html !== 'string' || !html.trim()) throw new Error('HTML 为空')
    if (previousDir && feedback) {
      let baseline
      try { baseline = await readFile(path.join(previousDir, 'scenes', id + '.html'), 'utf8') }
      catch (e) { if (e.code !== 'ENOENT') throw e }
      if (html === baseline) revised.delete(id)
      else revised.add(id)
    }
    await onProgress?.('编写画面')
    const target = path.join(scenes, id + '.html')
    const pending = path.join(dir, '.scene-' + randomUUID() + '.tmp')
    await writeFile(pending, html)
    await rename(pending, target)
    activeMode = 'scenes'
    return { ok: true }
  }
  async function submitFilm(signal) {
    if (previousDir && feedback && revised.size === 0) throw new Error('本次要求返工。请先按意见修改对应段落，再合成。')
    const useFilm = activeMode === 'film' && await hasSavedFilm()
    if (useFilm) {
      requireOriginalImages(await readFile(filmPath, 'utf8'), production.sections)
      const filmBeats = beats.map(beat => ({ ...beat, role: 'prepared_film', timeMode: 'global' }))
      await writeFile(timings, JSON.stringify({ fps, beats: filmBeats }, null, 2))
      const preparedFilm = { ...production, sceneMode: 'film', film: 'film.html', sections: production.sections.map(s => ({ ...s, scene: 'film.html', timeMode: 'global' })) }
      await writeFile(path.join(scenes, 'production.json'), JSON.stringify(preparedFilm, null, 2))
    } else {
      for (const section of production.sections) {
        requireOriginalImages(await readFile(path.join(scenes, `${section.id}.html`), 'utf8'), [section])
      }
      const sceneBeats = beats.map(({ timeMode: _tm, ...beat }) => ({ ...beat, role: 'prepared_html' }))
      await writeFile(timings, JSON.stringify({ fps, beats: sceneBeats }, null, 2))
      await writeFile(path.join(scenes, 'production.json'), JSON.stringify(prepared, null, 2))
    }
    await onProgress?.('配音与渲染')
    await measure('render-compose', () => auditedExec(process.execPath, [path.join(kit, 'WORK/modules/video/pipeline.mjs'), '--prepared', path.join(scenes, 'production.json'), '--out', pendingFilm, '--voice', voice, '--timings', timings], { signal, env: { ...env, VIDEO_TTS_CACHE_DIR: audio, VIDEO_RESUME: '1' }, maxBuffer: 32 * 1024 * 1024 }))
    await onProgress?.('自动质检')
    await measure('verify', () => auditedExec(process.execPath, [path.join(kit, 'WORK/modules/video/verify.mjs'), path.join(pendingFilm, 'mapping.json'), timings], { signal, env, maxBuffer: 32 * 1024 * 1024 }))
    const report = JSON.parse(await readFile(path.join(pendingFilm, 'verify-report.json'), 'utf8'))
    if (!report.pass || report.hardErrors?.length) throw new Error('成片未通过宿主校验')
    await rm(path.join(pendingFilm, '.clip-cache'), { recursive: true, force: true })
    await rm(film, { recursive: true, force: true })
    await rename(pendingFilm, film)
    composed = true
    return { ok: true, report }
  }
  function submit(_args, signal) {
    if (submission) return submission
    submission = submitFilm(signal).catch(error => { submission = undefined; throw error })
    return submission
  }
  const directorPlanSchema = schema({
    world: { type: 'string', description: '全片唯一视觉世界观（1 句话）与坐标空间规划' },
    paletteSemantics: { type: 'object', description: '全片统一颜色语义映射（颜色 -> 固定概念）', additionalProperties: str },
    persistentCast: {
      type: 'array',
      description: '全片复用的 2-5 个常驻核心对象/道具清单',
      items: schema({
        id: str,
        name: str,
        visualForm: str,
        appearsInBeats: { type: 'array', items: str },
      }),
    },
    transitions: {
      type: 'array',
      description: '相邻段落 from -> to 的显式跨段桥接方案（长度等于 beats.length - 1）',
      items: schema({
        from: str,
        to: str,
        type: { type: 'string', enum: [...TRANSITION_TYPES] },
        carryOverIds: { type: 'array', items: str },
        description: str,
      }),
    },
    beatDirections: {
      type: 'array',
      description: '每段的景别、核心动词动作链与留白停顿安排',
      items: {
        type: 'object',
        properties: {
          beatId: str,
          shotSize: { type: 'string', enum: [...SHOT_SIZES] },
          actions: { type: 'array', items: str },
          pause: { type: 'boolean' },
        },
        required: ['beatId', 'shotSize', 'actions'],
        additionalProperties: false,
      },
    },
  })
  const previewMotionSchema = {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['beat', 'transition'] },
      id: { type: 'string', description: 'mode=beat 时的段落编号（id 或 B 段号）' },
      times: { type: 'array', items: { type: 'number' }, description: '可选，mode=beat 时自定义 1-4 个段内局部秒数' },
      fromId: { type: 'string', description: 'mode=transition 时的前一段编号' },
      toId: { type: 'string', description: 'mode=transition 时的后一段编号（须与 fromId 相邻）' },
    },
    required: ['mode'],
    additionalProperties: false,
  }
  const tools = [
    { name: 'tts_durations', description: '读取各段真实配音时长（秒）与完整全局时间轴 timeline', parameters: schema({}), execute: async () => ({ durations, plans, timeline }) },
    { name: 'write_director_plan', description: '写任何画面代码前先落盘并校验全局导演总谱 director-plan.json（唯一世界观、色彩语义、2-5 个常驻对象、相邻段衔接与景别曲线）', parameters: directorPlanSchema, execute: writeDirectorPlan },
    { name: 'write_film', description: '写入全片单一连续舞台 scenes/film.html：使用 window.JJStage 与全局 window.seek(t) 驱动同一世界内的运镜、物理弹簧与跨段连续衔接', parameters: schema({ html: str }), execute: writeFilm },
    { name: 'preview_motion', description: '单次多帧采样并输出 2x2 PNG 接触表：mode=beat 查段内动作，mode=transition 查相邻两段边界衔接是否丝滑', parameters: previewMotionSchema, execute: previewMotion },
    { name: 'write_scene', description: '兼容/降级工具：写入单个 beat 的局部 HTML，包含 #stage、可见镜头的 data-shot-id 和局部 window.seek(t)', parameters: schema({ id: str, html: str }), execute: writeScene },
    { name: 'preview', description: '兼容单帧预览工具：渲染并查看指定段落某秒截图', parameters: schema({ id: str, seconds: { type: 'number' } }), execute: ({ id, seconds }) => preview(id, seconds) },
    { name: 'submit', description: '完成预览检查后调用：按真实配音渲染、合成并质检，通过后提交成片。失败会报错，不会提交。', parameters: schema({}), execute: submit },
  ]
  if (skillPackage) tools.push({
    name: 'read_skill_file', description: '读取选中 Skill 目录内的相关文本参考，使用相对于 SKILL.md 的路径',
    parameters: schema({ file: str }), execute: async ({ file }) => ({ file, text: await skillPackage.readSkillFile(file) }),
  })
  tools.push({ name: 'read_saved_film', description: '读取本次任务已保存的连续舞台 scenes/film.html', parameters: schema({}), execute: async () => ({ html: await readFile(filmPath, 'utf8') }) })
  tools.push({ name: 'read_saved_scene', description: '读取本次任务已经保存的段落 HTML，继续编辑或预览', parameters: schema({ id: str }), execute: async ({ id }) => { if (!ids.has(id)) throw new Error('段号不存在'); return { id, html: await readFile(path.join(scenes, `${id}.html`), 'utf8') } } })
  if (previousDir && previousHasFilm) tools.push({ name: 'read_previous_film', description: '读取上一版全片连续舞台 scenes/film.html，供按意见修改', parameters: schema({}), execute: async () => ({ html: await readFile(previousFilmPath, 'utf8') }) })
  if (previousDir && (!previousHasFilm || previousHasScenes)) tools.push({ name: 'read_previous_scene', description: '读取上一版对应段落的 HTML，供按意见修改', parameters: schema({ id: str }), execute: async ({ id }) => { if (!ids.has(id)) throw new Error('段号不存在'); return { id, html: await readFile(path.join(previousDir, 'scenes', `${id}.html`), 'utf8') } } })
  const { skill: _skill, style: _style, ...blueprint } = production
  const reworkNote = !previousDir ? '' : previousHasFilm
    ? '\n本次为根据意见重新制作，可用 read_previous_film 查看上一版全片连续舞台 scenes/film.html。'
    : '\n本次为根据意见重新制作，可用 read_previous_scene 查看上一版对应段落。'
  const prompt = `你是视频制作 Agent。制作方法 ${selectedPackage?.name || skillName} 已载入下文，不必重复调用 skill。保留方法中的讲述、设计与旁白对位标准；执行流程以本次网页制作契约为准：需求、蓝图和风格已确认，配音已生成；不重新选题、改旁白、提问或请求逐项确认，不执行本机脚本、不使用其他引擎。Skill 的历史个人偏好不代表本次用户要求。优先用 write_director_plan 落盘全局导演总谱，再用 write_film 创作全片单一连续舞台 scenes/film.html（共享同一视觉世界与常驻对象，消除跨段硬切）；仅在特殊兼容场景下回退到逐段 write_scene。主舞台 #stage 使用 window.__PLAN__.stage.width 和 height。宿主提供字幕区与所选风格声明的顶部栏／片尾；模型只在 Main Stage 内创作，保留解释内容所需的标注，避免把字幕、章节栏或出处栏再画进场景。用 data-protected-text 注册必须可读的关键文字块，确保可见时完全位于舞台内且彼此不重叠。给实际可见的镜头容器（在 film.html 中推荐直接标在 #stage 上并每帧调用 window.JJStage.syncShotId(stageEl, t)）标记 data-shot-id，值是当前时刻对应的蓝图 B 段号；标记应跟随实际画面，不能用隐藏占位元素。在连续舞台 scenes/film.html 中，window.seek(t) 接收全片全局秒数 t，宿主已自动注入 window.__TIMELINE__（含 fps、totalDuration、beats）与离线确定性动效底座 window.JJStage：请充分使用 JJStage.createCamera（对数空间虚拟摄影机，禁止给被缩放元素加 will-change）、JJStage.spring / springTrack（闭式物理弹簧）、JJStage.stagger（错峰入场）、JJStage.strokeReveal（SVG 路径生长）、JJStage.swapOpacity（交替淡入淡出避免重叠）、JJStage.beatAt / beatProgress / wordTime（按旁白词级时间锚点触发变化）与 JJStage.syncShotId。严格遵守反 PPT 与确定性红线：禁止每段清屏重画，禁止纯线性匀速位移，禁止用“静态方框 + 箭头 + 标签”敷衍旁白动词（画面必须真正演出旁白动词对应的机制变化，每段保持景别变化或微动态）；严禁引入外网 CDN，所有画面状态必须是时间 t 的纯函数，禁止 requestAnimationFrame、setTimeout、Date.now()、无种子 Math.random()（改用 JJStage.hash01）和 CSS transition/animation。演示两轮结果时，标清各自的条件和结果，切到新一轮时同步更新对应标记与结果。旁白、段落顺序、时长、总时间轴、混音与交付由宿主控制。图片通过 ../assets/文件名 或 ../现成素材/文件名引用；附带的原图与路径一一对应。对于指定用于成片的原图，遵守蓝图与素材备注的用途。每个已关联的原图须在对应段落通过路径引用；保留题图几何和已确认内容，沿用原图叠加必要的讲解标注。可用图片为空时直接用 HTML/SVG/CSS 创作画面。每个 beat 让观众看见蓝图中的具体对象发生什么变化，服从事实和已确认旁白。把出处保留在蓝图 facts 和宿主片尾，镜头内避免反复排免责声明、道德说教、逐屏学术脚注与「画面为示意」牌。准确性所需的限定照常保留。技术质检不代表已经完成事实核验或 OCR。\n完整制作方法：\n${skillPackage?.prompt || skillText}\n蓝图：${JSON.stringify(blueprint)}\n可用图片：${JSON.stringify(assets)}\n素材备注：${assetNotes || '无'}\n视觉风格：${JSON.stringify(production.style || null)}\n修改意见：${feedback || '无'}${reworkNote}`
  const taskPrompt = `${prompt}${resume ? `\n${resumeInstructions(savedScenes, savedFilmAtStart, savedPlanAtStart)}` : ''}\n按蓝图与视觉规则创作连续舞台 HTML/CSS/JS。\n本次标准执行顺序：1. tts_durations 获取真实配音时长与全局时间轴 → 2. write_director_plan 制定并校验全局导演总谱（单一世界、色彩语义、2-5 个常驻对象、跨段桥接、景别曲线）→ 3. ${resume ? '检查并完善已保存的连续舞台（或补齐缺失段落）' : 'write_film 用 window.JJStage 编写全片单一连续舞台 scenes/film.html'} → 4. preview_motion 抽检关键段落动作（mode="beat"）和核心段间交界（mode="transition"），若发现硬切闪跳、动作未发生、文字重叠或构图空洞，修正 film.html 并复查受影响区域 → 5. submit 渲染、自动质检并提交。默认只审一轮；仅自动修复脚本或播放错误、硬切闪跳、动作缺失、主体缺失或严重遮挡，实际脚本错误继续修到可运行；静帧装饰与主观审美建议不拦交片、不新增用户确认。`
  await measure('agent', () => runVideoAgent({ ctx, sessionId, cwd, model, provider, reasoningEffort, prompt: taskPrompt, tools, images, onProgress, onTiming: timing,
    retryInstruction: async () => `${resumeInstructions(await listSavedScenes(), await hasSavedFilm(), await hasSavedDirectorPlan())} 完成尚未做的动态/衔接预览检查后调用 submit；沿用已生成的配音。`,
  }))
  if (!composed) throw new Error('视频 Agent 未完成成片')
  return { scenes, film }
}
