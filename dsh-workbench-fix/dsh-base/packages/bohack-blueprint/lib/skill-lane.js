import { mkdir, readFile, writeFile, readdir, stat, rm, copyFile, rename, symlink, readlink, cp } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const exec = promisify(execFile)
const MARKER = '.skill-lane.json'
const DEFAULT_CHUNK = 450
const MIN_FONT = 34

const templatePalette = {
  bg: '#04060c', dim: '#1d4b73', base: '#5eead4', accent: '#22d3ee',
  hot: '#ff2fa0', text: '#e8f7ff',
}
const templateFx = {
  chroma: true, chromaAmount: 2, chromaAlpha: 0.18,
  scanlines: true, scanAlpha: 0.10, scanGap: 3,
  bloom: true, bloomAlpha: 0.45,
  vignette: true,
  grain: true, grainAlpha: 0.45,
}

export function skillLaneEnabled(env = process.env) {
  return String(env.JIANGJIE_LANE || '').trim().toLowerCase() === 'skill'
}

function number(value, fallback) {
  const result = Number(value)
  return Number.isFinite(result) ? result : fallback
}

function clip(text, limit = 2000) {
  const value = String(text || '')
  return value.length <= limit ? value : value.slice(0, limit - 1) + '…'
}

async function readJson(file, empty = null) {
  try { return JSON.parse(await readFile(file, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return empty
    throw error
  }
}

async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '-' + randomUUID() + '.tmp')
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n')
  await rename(temp, file)
}

async function exists(file) {
  try { await stat(file); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

function cleanPalette(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const palette = {}
  for (const [key, color] of Object.entries(value)) {
    if (typeof color !== 'string' || !color.trim()) continue
    palette[key] = color
  }
  return Object.keys(palette).length ? palette : null
}

function stylePack(style) {
  return style?.pack && typeof style.pack === 'object' && !Array.isArray(style.pack) ? style.pack : null
}

function sectionAssets(section) {
  const list = []
  const push = value => {
    if (typeof value === 'string' && value.trim() && !list.includes(value)) list.push(value)
  }
  push(section.image)
  for (const asset of section.assets || []) {
    push(asset?.image || asset?.path || asset?.file)
    for (const variant of asset?.variants || []) push(variant?.path || variant?.file)
  }
  return list
}

function sectionFacts(section) {
  if (Array.isArray(section.facts)) return section.facts.filter(value => typeof value === 'string' && value.trim())
  const raw = section.fields?.['关键事实']
  return typeof raw === 'string' ? raw.split(/[；;\n]/).map(value => value.trim()).filter(Boolean) : []
}

function beatIdFor(section, index, used) {
  const base = section.beatId || section.blueprintId || 'B' + String(index + 1).padStart(2, '0')
  let id = base
  let suffix = 2
  while (used.has(id)) { id = base + '-' + suffix++ }
  used.add(id)
  return id
}

function normalizeBeats(production, timings, duration) {
  const rows = Array.isArray(timings) ? timings : Array.isArray(timings?.beats) ? timings.beats : []
  const byId = new Map()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.id) byId.set(row.id, row)
    if (row.beatId) byId.set(row.beatId, row)
  }
  const used = new Set()
  const sections = production?.sections || []
  const fallbackDuration = number(duration, number(production?.targetDurationSeconds, number(production?.duration, 10)))
  const per = sections.length ? fallbackDuration / sections.length : 0
  let cursor = 0
  return sections.map((section, index) => {
    const timing = byId.get(section.id) || byId.get(section.beatId) || byId.get(section.blueprintId) || rows[index] || {}
    let start = number(timing.start, NaN)
    let end = number(timing.end, NaN)
    if (!Number.isFinite(start)) start = number(section.start, cursor)
    if (!Number.isFinite(end)) end = number(section.end, start + number(section.duration, per))
    if (!Number.isFinite(start)) start = cursor
    if (!Number.isFinite(end) || end <= start) end = start + Math.max(0.1, per)
    cursor = end
    const beatId = beatIdFor(section, index, used)
    return {
      id: section.id,
      beatId,
      title: section.title || beatId,
      narration: section.narration || section.intent || '',
      facts: sectionFacts(section),
      assets: sectionAssets(section),
      start,
      end,
      audioStart: number(timing.audioStart, 0),
      words: Array.isArray(timing.words) ? timing.words : [],
    }
  })
}

function lrcTime(seconds) {
  const safe = Math.max(0, number(seconds, 0))
  const minutes = Math.floor(safe / 60)
  const rest = safe - minutes * 60
  return String(minutes).padStart(2, '0') + ':' + rest.toFixed(2).padStart(5, '0')
}

async function resolveSkillDir(dir, style, opts = {}) {
  const marker = await readJson(path.join(dir, MARKER), {})
  const candidate = opts.skillDir || style?.skillDir || marker.skillDir || process.env.JIANGJIE_SKILL_LANE_ROOT
  if (!candidate) throw new Error('skill lane 需要制作方法目录（SKILL.md 与 template/scripts）。')
  const root = path.resolve(candidate)
  if (!await exists(path.join(root, 'SKILL.md'))) throw new Error('制作方法目录缺少 SKILL.md：' + root)
  if (!await exists(path.join(root, 'template', 'project.json'))) throw new Error('制作方法目录缺少 template/project.json：' + root)
  return root
}

async function copyTemplate(source, target, name) {
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name)
    const to = path.join(target, entry.name)
    if (entry.isDirectory()) { await copyTemplate(from, to, name); continue }
    if (!entry.isFile()) continue
    const bytes = await readFile(from)
    if (bytes.includes(0)) { await copyFile(from, to); continue }
    await writeFile(to, bytes.toString('utf8').split('__NAME__').join(name))
  }
}

async function linkSkill(dir, skillDir) {
  const target = path.join(dir, '.skill')
  try {
    const current = await readlink(target)
    if (path.resolve(path.dirname(target), current) === skillDir) return target
    await rm(target, { recursive: true, force: true })
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') {
      if (error.code !== 'EEXIST') throw error
      return target
    }
  }
  try { await symlink(skillDir, target, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) {
    if (error.code === 'EEXIST') return target
    await cp(skillDir, target, { recursive: true, filter: source => !['.git', 'node_modules', '.venv'].includes(path.basename(source)) })
  }
  return target
}

async function linkNodeModules(dir, source) {
  if (!source || !await exists(source) || await exists(path.join(dir, 'node_modules'))) return
  try { await symlink(path.resolve(source), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir') }
  catch { /* render.mjs also walks up and NODE_PATH remains available */ }
}

async function materializeAssets(dir, sections) {
  await mkdir(path.join(dir, 'assets'), { recursive: true })
  const mapping = new Map()
  async function convert(file) {
    if (typeof file !== 'string' || !file.trim()) return null
    if (mapping.has(file)) return mapping.get(file)
    if (!path.isAbsolute(file)) {
      if (await exists(path.join(dir, file))) { mapping.set(file, file); return file }
      return null
    }
    if (!await exists(file)) return null
    const base = path.basename(file)
    const target = path.join(dir, 'assets', base)
    if (!await exists(target)) await copyFile(file, target)
    const relative = 'assets/' + base
    mapping.set(file, relative)
    return relative
  }
  for (const section of sections) {
    const converted = []
    for (const file of section.assets) {
      const value = await convert(file)
      if (value && !converted.includes(value)) converted.push(value)
    }
    section.assets = converted
  }
  const all = []
  for (const section of sections) for (const file of section.assets) if (!all.includes(file)) all.push(file)
  return all
}

/**
 * Host side of the skill lane: copy the skill template, then write the files the
 * template already knows how to read. The production object stays the only
 * source of sections, narration, facts, assets and timing.
 */
export async function scaffold(dir, production, style, opts = {}) {
  await mkdir(dir, { recursive: true })
  const skillDir = await resolveSkillDir(dir, style, opts)
  const templateDir = opts.templateDir ? path.resolve(opts.templateDir) : path.join(skillDir, 'template')
  const templateProject = await readJson(path.join(templateDir, 'project.json'), {})
  if (opts.reset !== false) await copyTemplate(templateDir, dir, path.basename(dir))
  await linkSkill(dir, skillDir)
  await linkNodeModules(dir, opts.nodeModules)
  if (opts.reset !== false) {
    // The template's demo scenes and storyboard are examples, not the delivery.
    // Remove them so submit cannot mistake placeholders for this film's work.
    await rm(path.join(dir, 'src', 'scenes'), { recursive: true, force: true })
    await rm(path.join(dir, 'storyboard.md'), { force: true })
    await mkdir(path.join(dir, 'src', 'scenes'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'scenes', 'index.js'), [
      '// Scene registry for this film.',
      '// Import one module per scene and list it here; array order is draw order.',
      'export default [];',
      '',
    ].join('\n'))
  }
  const beats = normalizeBeats(production, opts.timings, opts.duration)
  const duration = number(opts.duration, number(production?.targetDurationSeconds, beats.at(-1)?.end || number(templateProject.duration, 10)))
  const pack = stylePack(style)
  const templatePaletteValue = cleanPalette(templateProject.palette) || templatePalette
  // 兜底顺序：风格自身 → 风格 pack → 中性纸墨。
  // 刻意不用 skill 模板里的默认调色板：那份是给 MV 用的深色，落到知识片上会变成霓虹。
  const neutralPalette = { bg: '#F4F1EA', dim: '#9A9284', base: '#2B2B2B', accent: '#B4451F', hot: '#D9480F', text: '#16130F' }
  const palette = cleanPalette(style?.palette) || cleanPalette(pack?.palette) || neutralPalette
  const fx = {
    ...(templateProject.fx || templateFx),
    ...(style?.fx && typeof style.fx === 'object' ? style.fx : {}),
    ...(pack?.fx && typeof pack.fx === 'object' ? pack.fx : {}),
  }
  const name = String(opts.name || production?.topic || production?.title || path.basename(dir)).replace(/[\r\n]/g, ' ').slice(0, 120) || path.basename(dir)
  const width = number(style?.width, number(style?.video?.width, number(templateProject.width, 1280)))
  const height = number(style?.height, number(style?.video?.height, number(templateProject.height, 720)))
  const fps = number(style?.fps, number(style?.video?.fps, number(templateProject.fps, 30)))
  const assets = await materializeAssets(dir, beats)
  const project = {
    name,
    width,
    height,
    fps,
    duration,
    lyrics: 'lyrics.lrc',
    palette,
    fx,
    ...(assets.length ? { assets } : {}),
    ...(style?.id ? { preset: style.id } : {}),
    ...(pack ? { pack } : {}),
  }
  await writeJson(path.join(dir, 'project.json'), project)
  const lyrics = [
    '[ti:' + name + ']',
    '[by:讲界]',
    ...beats.map(section => '[' + lrcTime(section.start + section.audioStart) + ']' + String(section.narration || '').replace(/\s+/g, ' ').trim()),
    '',
  ].join('\n')
  await writeFile(path.join(dir, 'lyrics.lrc'), lyrics)
  const sections = {
    topic: name,
    duration,
    width,
    height,
    fps,
    sections: beats.map(section => ({
      id: section.beatId,
      sourceId: section.id,
      title: section.title,
      narration: section.narration,
      facts: section.facts,
      assets: section.assets,
      start: section.start,
      end: section.end,
      audioStart: section.audioStart,
    })),
  }
  await writeJson(path.join(dir, 'sections.json'), sections)
  await writeJson(path.join(dir, MARKER), {
    lane: 'skill',
    skillDir,
    templateDir,
    createdAt: new Date().toISOString(),
    duration,
    fps,
    width,
    height,
  })
  return {
    ok: true,
    dir,
    skillDir,
    templateDir,
    skillPath: path.join(dir, '.skill', 'SKILL.md'),
    project,
    sections,
    beats,
    duration,
    lyrics,
    assets,
  }
}

function scenesAsShots(scenes) {
  return (Array.isArray(scenes) ? scenes : []).filter(scene => scene && typeof scene === 'object' && Number.isFinite(Number(scene.start)) && Number.isFinite(Number(scene.end))).map((scene, index) => ({
    id: String(scene.beatId || scene.blueprintId || scene.id || 'B' + String(index + 1).padStart(2, '0')),
    shotId: String(scene.id || ''),
    start: Number(scene.start),
    end: Number(scene.end),
  }))
}

/**
 * Export the section-to-seconds map. The project timeline is the source of
 * truth when its scene modules can be loaded; otherwise the host timings (or
 * scaffolded sections.json) are authoritative. No data-shot-id involved.
 */
export async function shotMap(dir, opts = {}) {
  const project = await readJson(path.join(dir, 'project.json'), {})
  let shots = []
  if (Array.isArray(opts.timings) || Array.isArray(opts.timings?.beats)) {
    const production = opts.production || { sections: [] }
    const beats = normalizeBeats(production, opts.timings, opts.duration)
    shots = beats.map(section => ({ id: section.beatId, shotId: section.id, start: section.start, end: section.end, narration: section.narration, title: section.title }))
  }
  if (!shots.length) {
    const sections = await readJson(path.join(dir, 'sections.json'), { sections: [] })
    shots = (sections.sections || []).map(section => ({ id: section.id, shotId: section.sourceId || section.id, start: section.start, end: section.end, narration: section.narration, title: section.title }))
  }
  if (!shots.length) {
    try {
      const module = await import(pathToFileURL(path.join(dir, 'src', 'scenes', 'index.js')).href + '?v=' + Date.now())
      shots = scenesAsShots(module.default)
    } catch { /* browser-only scene modules fall back to host timing */ }
  }
  shots.sort((a, b) => a.start - b.start || a.end - b.end)
  const duration = number(opts.duration, number(project.duration, shots.at(-1)?.end || 0))
  const map = {
    lane: 'skill',
    project: project.name || path.basename(dir),
    fps: number(project.fps, 30),
    duration,
    generatedAt: new Date().toISOString(),
    shots: shots.map((shot, index) => ({
      index,
      id: String(shot.id),
      shotId: shot.shotId || '',
      start: Number(shot.start),
      end: Number(shot.end),
      ...(shot.title && { title: shot.title }),
      ...(shot.narration && { narration: clip(shot.narration, 500) }),
    })),
  }
  await writeJson(path.join(dir, 'shot-map.json'), map)
  return map
}

export function shotAt(map, seconds) {
  const shots = Array.isArray(map?.shots) ? map.shots : []
  const found = shots.find(shot => seconds >= shot.start && seconds < shot.end)
  return found ? found.id : 'gap'
}

function planChunks(totalFrames, requested) {
  const size = Number.isFinite(Number(requested))
    ? Math.max(1, Math.floor(Number(requested)))
    : DEFAULT_CHUNK
  const chunks = []
  for (let start = 0; start < totalFrames; start += size) {
    const end = Math.min(totalFrames, start + size)
    chunks.push({ index: chunks.length, start, end, frames: end - start })
  }
  return chunks
}

export async function countFrames(dir, start = 0, end = Number.MAX_SAFE_INTEGER) {
  let names
  try { names = await readdir(path.join(dir, 'frames')) }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error }
  let count = 0
  for (const name of names) {
    const match = /^f(\d{5})\.(?:jpe?g|png)$/i.exec(name)
    if (!match) continue
    const frame = Number(match[1])
    if (frame >= start && frame < end) count++
  }
  return count
}

async function runRenderScript(dir, skillDir, args, opts = {}) {
  const script = path.join(skillDir, 'scripts', 'render.mjs')
  if (!await exists(script)) throw new Error('制作方法缺少 scripts/render.mjs：' + skillDir)
  const result = await exec(process.execPath, [script, ...args], {
    cwd: dir,
    env: { ...process.env, ...(opts.env || {}) },
    maxBuffer: 64 * 1024 * 1024,
    timeout: number(opts.timeout, 3600000),
    windowsHide: true,
  })
  return result
}

function renderArgs(dir, opts) {
  const args = ['--project=' + dir, '--quiet', '--keep']
  if (opts.engine) args.push('--engine=' + opts.engine)
  if (Number(opts.workers) > 1) args.push('--workers=' + Math.floor(opts.workers))
  if (opts.format) args.push('--format=' + opts.format)
  if (opts.force) args.push('--force')
  return args
}

async function contactSheet(dir, skillDir, opts) {
  const args = renderArgs(dir, opts)
  args.push('--contact', '--out=' + path.join('out', 'contact.png'))
  await runRenderScript(dir, skillDir, args, opts)
  return path.join(dir, 'out', 'contact.png')
}

async function encodeFromFrames({ dir, fps, totalFrames, final, audio, ffmpeg }) {
  let names
  try { names = await readdir(path.join(dir, 'frames')) }
  catch (error) { throw new Error('没有可编码的帧目录：' + error.message) }
  const first = names.find(name => /^f00000\.(?:jpe?g|png)$/i.test(name))
  if (!first) throw new Error('帧目录缺少 f00000 起始帧')
  const ext = path.extname(first)
  const args = ['-y', '-v', 'error', '-framerate', String(fps), '-start_number', '0', '-i', path.join(dir, 'frames', 'f%05d' + ext)]
  if (audio) args.push('-i', audio)
  args.push('-frames:v', String(totalFrames), '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart')
  if (audio) args.push('-c:a', 'aac', '-shortest')
  await mkdir(path.dirname(final), { recursive: true })
  args.push(final)
  await exec(ffmpeg || 'ffmpeg', args, { cwd: dir, maxBuffer: 64 * 1024 * 1024, timeout: 3600000, windowsHide: true })
  return final
}

/**
 * Chunked render: every block goes through the skill's own render.mjs so its
 * frame signatures and scene imports stay authoritative. Each block is counted
 * before the final encode, then the host audio is muxed in. If the skill's
 * encoder fails, the already rendered frames are re-encoded directly with ffmpeg.
 */
export async function render(dir, opts = {}) {
  const marker = await readJson(path.join(dir, MARKER), {})
  const skillDir = await resolveSkillDir(dir, null, { skillDir: opts.skillDir || marker.skillDir })
  const project = await readJson(path.join(dir, 'project.json'), {})
  const fps = number(opts.fps, number(project.fps, 30))
  const duration = number(opts.duration, number(project.duration, 10))
  const totalFrames = Math.max(1, Math.round(duration * fps))
  const chunks = planChunks(totalFrames, opts.chunkFrames)
  const map = await shotMap(dir, opts)
  const final = opts.out ? path.resolve(dir, String(opts.out)) : path.join(dir, 'out', 'final.mp4')
  const contact = path.join(dir, 'out', 'contact.png')
  const audio = opts.audio ? path.resolve(dir, String(opts.audio)) : null
  if (audio && !await exists(audio)) throw new Error('混音音轨不存在：' + audio)
  const plan = {
    lane: 'skill',
    generatedAt: new Date().toISOString(),
    duration,
    fps,
    totalFrames,
    chunkFrames: chunks[0]?.frames || 0,
    chunks,
    outputs: { final, contact, shotMap: path.join(dir, 'shot-map.json') },
    audio,
    engine: opts.engine || 'chrome',
    dryRun: Boolean(opts.dryRun),
  }
  await writeJson(path.join(dir, 'render-plan.json'), plan)
  if (opts.dryRun) return { ok: true, dryRun: true, dir, ...plan, shotMap: map }
  const blocks = path.join(dir, 'out', '.blocks')
  await mkdir(blocks, { recursive: true })
  for (const chunk of chunks) {
    const block = path.join(blocks, 'block-' + String(chunk.index).padStart(3, '0') + '.mp4')
    const args = renderArgs(dir, opts)
    args.push('--start=' + chunk.start, '--end=' + chunk.end, '--out=' + block)
    await runRenderScript(dir, skillDir, args, opts)
    const count = await countFrames(dir, chunk.start, chunk.end)
    if (count !== chunk.frames) throw new Error('分块 ' + chunk.index + ' 帧数不符：期望 ' + chunk.frames + '，实际 ' + count + '（' + chunk.start + '–' + chunk.end + '）')
  }
  const count = await countFrames(dir)
  if (count < totalFrames) throw new Error('总帧数不足：期望 ' + totalFrames + '，实际 ' + count)
  const finalArgs = renderArgs(dir, opts)
  finalArgs.push('--out=' + final)
  if (audio) finalArgs.push('--audio=' + audio)
  let fallback = null
  try {
    await runRenderScript(dir, skillDir, finalArgs, opts)
  } catch (error) {
    fallback = String(error.message || error).slice(0, 400)
    await encodeFromFrames({ dir, fps, totalFrames, final, audio, ffmpeg: opts.ffmpeg })
  }
  let contactPath = contact
  let contactError = null
  if (opts.contact !== false) {
    try { await contactSheet(dir, skillDir, opts) }
    catch (error) { contactError = String(error.message || error).slice(0, 400); contactPath = await exists(contact) ? contact : null }
  }
  return { ok: true, dir, final, contact: contactPath, contactError, fallback, shotMap: map, chunks, totalFrames, plan }
}

export async function typeAudit(dir, opts = {}) {
  const min = number(opts.min, MIN_FONT)
  const scenes = path.join(dir, 'src', 'scenes')
  let script = null
  try {
    const skillDir = opts.skillDir || (await readJson(path.join(dir, MARKER), {})).skillDir
    if (skillDir) script = path.join(skillDir, 'scripts', 'type-audit.mjs')
  } catch { /* fall through to the local audit */ }
  if (script && await exists(script)) {
    try {
      const result = await exec(process.execPath, [script, scenes, String(min)], { cwd: dir, maxBuffer: 8 * 1024 * 1024, timeout: 120000, windowsHide: true })
      return { ok: true, min, stdout: String(result.stdout || ''), violations: [] }
    } catch (error) {
      const output = String((error.stdout || '') + (error.stderr || '') || error.message || '')
      const violations = []
      for (const line of output.split('\n')) {
        const match = /^\s+(\d+(?:\.\d+)?)px\s+(.+?):(\d+)\s*$/.exec(line)
        if (match) violations.push({ size: Number(match[1]), file: match[2], line: Number(match[3]) })
      }
      return { ok: false, min, stdout: output, violations }
    }
  }
  const violations = []
  let names = []
  try { names = await readdir(scenes) } catch (error) { if (error.code !== 'ENOENT') throw error }
  for (const name of names) {
    if (!/\.(?:js|mjs|jsx|tsx|ts)$/.test(name)) continue
    const file = path.join(scenes, name)
    const lines = (await readFile(file, 'utf8')).split('\n')
    lines.forEach((line, index) => {
      const match = /(?:size|fontSize)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)
      if (!match) return
      const size = Number(match[1])
      if (size >= min) return
      const marked = /texture|TEXTURE|肌理|辅助/.test(line) || (lines[index + 1] || '').includes('texture')
      if (!marked) violations.push({ size, file: name, line: index + 1 })
    })
  }
  return { ok: violations.length === 0, min, violations, stdout: 'violations ' + violations.length }
}

async function probeVideo(file, ffprobe) {
  try {
    const result = await exec(ffprobe || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], { maxBuffer: 4 * 1024 * 1024, timeout: 60000, windowsHide: true })
    return JSON.parse(result.stdout)
  } catch (error) { throw new Error('无法读取成片：' + String(error.message || error).slice(0, 300)) }
}

async function frameAt(file, seconds, target, ffmpeg) {
  await mkdir(path.dirname(target), { recursive: true })
  await exec(ffmpeg || 'ffmpeg', ['-y', '-v', 'error', '-ss', String(Math.max(0, seconds)), '-i', file, '-frames:v', '1', target], { maxBuffer: 8 * 1024 * 1024, timeout: 60000, windowsHide: true })
  return exists(target)
}

/**
 * Skill-lane acceptance: shot-map intervals, real frames, black/freeze scan,
 * duration and dual stream, plus the 34px type audit. data-shot-id is not used.
 */
export async function verify(dir, opts = {}) {
  const marker = await readJson(path.join(dir, MARKER), {})
  let map = await readJson(path.join(dir, 'shot-map.json'), null)
  if (!map) map = await shotMap(dir, opts)
  const video = opts.video ? path.resolve(dir, String(opts.video)) : path.join(dir, 'out', 'final.mp4')
  const ffmpeg = opts.ffmpeg || 'ffmpeg'
  const ffprobe = opts.ffprobe || 'ffprobe'
  const expectAudio = opts.expectAudio !== false
  const report = { lane: 'skill', mappingMode: 'mapped', final: path.relative(dir, video) || path.basename(video), totalDuration: null, shots: [], problems: [], hardErrors: [], pass: false }
  const fail = message => report.hardErrors.push(message)
  if (!Array.isArray(map.shots) || !map.shots.length) fail('shot-map 没有镜头区间')
  if (!await exists(video)) {
    fail('成片不存在：' + path.relative(dir, video))
  } else {
    let probe
    try { probe = await probeVideo(video, ffprobe) }
    catch (error) { fail(error.message) }
    if (probe) {
      const streams = Array.isArray(probe.streams) ? probe.streams : []
      const hasVideo = streams.some(stream => stream.codec_type === 'video')
      const hasAudio = streams.some(stream => stream.codec_type === 'audio')
      report.totalDuration = number(probe.format?.duration, null)
      if (!hasVideo) fail('成片没有视频流')
      if (expectAudio && !hasAudio) fail('成片没有音频流（宿主音轨未混入）')
      const duration = number(map.duration, 0)
      if (report.totalDuration === null) fail('无法读取成片时长')
      else if (Math.abs(report.totalDuration - duration) > 0.35) fail('成片时长 ' + report.totalDuration.toFixed(2) + 's 与 shot-map ' + duration.toFixed(2) + 's 不符')
      try {
        const result = await exec(ffmpeg, ['-v', 'info', '-xerror', '-i', video, '-map', '0:v:0', '-vf', 'blackframe=amount=100:threshold=17', '-an', '-f', 'null', '-', '-progress', 'pipe:1', '-nostats'], { maxBuffer: 32 * 1024 * 1024, timeout: 120000, windowsHide: true })
        const black = /frame:(\d+) pblack:100/.exec(String(result.stderr || ''))
        if (black) fail('成片第 ' + black[1] + ' 帧全黑')
      } catch (error) {
        const stderr = String(error.stderr || error.message || '')
        const black = /frame:(\d+) pblack:100/.exec(stderr)
        if (black) fail('成片第 ' + black[1] + ' 帧全黑')
        else report.problems.push('黑帧扫描未完成：' + stderr.slice(0, 200))
      }
      try {
        const result = await exec(ffmpeg, ['-v', 'info', '-i', video, '-vf', 'freezedetect=n=0.002:d=3', '-an', '-f', 'null', '-'], { maxBuffer: 16 * 1024 * 1024, timeout: 120000, windowsHide: true })
        const stderr = String(result.stderr || '')
        const durationMatch = /freeze_duration: ([0-9.]+)/g
        let match
        while ((match = durationMatch.exec(stderr))) {
          const frozen = Number(match[1])
          if (frozen >= 10) fail('成片出现 ' + frozen.toFixed(1) + 's 冻结')
          else report.problems.push('成片出现 ' + frozen.toFixed(1) + 's 静止（可能是长静帧，需人工确认）')
        }
      } catch (error) {
        report.problems.push('冻结帧扫描未完成：' + String(error.message || error).slice(0, 200))
      }
      const checks = path.join(dir, '.verify')
      for (const shot of map.shots || []) {
        const row = { id: shot.id, start: shot.start, end: shot.end, issues: [] }
        if (!Number.isFinite(shot.start) || !Number.isFinite(shot.end) || shot.end <= shot.start) row.issues.push('区间无效')
        if (report.totalDuration !== null && shot.end > report.totalDuration + 0.2) row.issues.push('超出成片时长')
        const times = [shot.start + Math.min(0.1, (shot.end - shot.start) / 4), (shot.start + shot.end) / 2, shot.end - Math.min(0.1, (shot.end - shot.start) / 4)]
        for (const [index, seconds] of times.entries()) {
          if (report.totalDuration !== null && seconds >= report.totalDuration) continue
          const target = path.join(checks, String(shot.id).replace(/[^\w.-]/g, '_') + '-' + index + '.png')
          try { if (!await frameAt(video, seconds, target, ffmpeg)) row.issues.push('第 ' + index + ' 个抽样帧无法解码') }
          catch (error) { row.issues.push('第 ' + index + ' 个抽样帧无法解码') }
        }
        for (const issue of row.issues) fail(shot.id + ': ' + issue)
        report.shots.push(row)
      }
      const ordered = [...(map.shots || [])].sort((a, b) => a.start - b.start)
      let previousEnd = 0
      for (const shot of ordered) {
        if (Math.abs(shot.start - previousEnd) > 0.02 && Math.abs(shot.start) > 0.02) report.problems.push(shot.id + ': 与上一镜之间有空隙或重叠（' + previousEnd.toFixed(2) + ' → ' + shot.start.toFixed(2) + '）')
        previousEnd = shot.end
      }
      if (ordered.length && Math.abs(previousEnd - duration) > 0.35) report.problems.push('镜头结束 ' + previousEnd.toFixed(2) + 's 与总时长 ' + duration.toFixed(2) + 's 不一致')
    }
  }
  const audit = await typeAudit(dir, { skillDir: opts.skillDir || marker.skillDir, min: number(opts.minFont, MIN_FONT) })
  if (!audit.ok) {
    const summary = audit.violations.slice(0, 6).map(item => item.size + 'px ' + item.file + ':' + item.line).join('、')
    fail('字号低于 ' + audit.min + 'px：' + (summary || audit.stdout.slice(0, 300)))
  }
  report.pass = report.hardErrors.length === 0
  const reportFile = opts.report ? path.resolve(dir, String(opts.report)) : path.join(dir, 'verify-report.json')
  await writeJson(reportFile, report)
  return report
}

export function skillLanePrompt({ dir, skillDir, production, style, beats, duration, width, height, fps, project, assets, audio }) {
  const pack = stylePack(style)
  const topic = String(production?.topic || project?.name || path.basename(dir))
  const shotRows = beats.map(section => ({
    id: section.beatId,
    startSeconds: Number(section.start.toFixed(2)),
    endSeconds: Number(section.end.toFixed(2)),
    narration: section.narration,
    facts: section.facts,
    assets: section.assets,
  }))
  const fields = {
    topic,
    durationSeconds: Number(Number(duration).toFixed(2)),
    size: width + 'x' + height,
    fps,
    shots: shotRows,
    style: {
      id: style?.id || project?.preset || null,
      name: style?.name || null,
      palette: pack?.palette || project?.palette || null,
      typeScale: pack?.typeScale || null,
      grid: pack?.grid || null,
      lineWeight: pack?.lineWeight || null,
      motionTendency: pack?.motionTendency || null,
    },
    assets: { available: assets || [], unavailable: '任何未列出的图片或网络素材' },
    audio: audio ? path.relative(dir, audio) : null,
  }
  return [
    '# 任务',
    '做一条 ' + fields.durationSeconds + ' 秒的片子，主题「' + topic + '」，画幅 ' + fields.size + ' @ ' + fps + 'fps，工程目录就是当前目录 ' + dir + '。',
    '',
    '## 必须满足',
    '- 段落与旁白：下面的每一段都要出现在片子里，编号、顺序、旁白和事实都不能少、不能改。',
    '- 时长与画幅：总时长 ' + fields.durationSeconds + 's，' + fields.size + ' @ ' + fps + 'fps；不要改 project.json 里的 duration / width / height / fps。',
    '- 风格：使用下面的风格值和色板；' + (pack ? '字阶、栅格、线宽、动势倾向以给出的值为准。' : '风格没有结构化参数时，按风格名称与描述自行落实。'),
    '- 画面：要读的字不小于字幕字号（' + MIN_FONT + 'px @720p）；每个镜头要能对上它覆盖的段落编号。',
    '- 素材：优先用「可用图」清单里的文件；需要时可以联网检索公有领域或 CC 授权的图与纹理，并在 notes.md 里记下来源与许可；来路不明、版权不清的不要用。',
    '- 禁止：读墙钟、requestAnimationFrame、无种子 Math.random、外网 CDN/资源；所有画面状态必须是虚拟时间 t 的纯函数。',
    '- 无人值守：不要向用户提问；需要选择时按推荐项自行决定，并把决定写进 notes.md。',
    '- 连续性：文字在切点前不得消失（最短可见 1.2s）；一镜最多两个动作串联、单个动作 ≥0.6s；同一空间内不硬切（用同机位延续或运镜过渡）；同场景同构图只有大小变化的两个镜头合并成一个长镜。',
    '',
    '## 别把蓝图当施工图',
    '蓝图是承诺与下限，不是逐条要画出来的图纸。',
    '',
    '- 不要一段画一屏。一段可以是一镜，也可以拆成两三镜；拆的理由是这段里发生了不止一件事。',
    '- 蓝图里的 visual 只是一行意向，不是构图、景别、版式或镜头指令。它说「要出现什么、发生什么变化」，没说「怎么拍、怎么排」。',
    '- 要对得上的是「段落编号与内容」，不是版式。不要为了画面“像蓝图”而牺牲动作、因果和可读性。',
    '- 写不出「这一镜让观众多知道了什么」的镜头，删掉或重做。',
    '- 段落编号只用于对位与验收，不要把它写进画面当标签。',
    '- 蓝图没写的地方不是留白，是你要负责的地方：形式由你定。',
    '',
    '## 方法',
    '读 「' + path.join(dir, '.skill', 'SKILL.md') + '」（或「' + path.join(skillDir, 'SKILL.md') + '」），按它的流程做，不要重写规则。',
    '可以用 bash 运行工程里的 scripts（init / render / type-audit），可以联网找素材或查资料；用到的外部资料、素材要记录来源与许可。',
    '',
    '## 工作流程（顺序不许跳）',
    '0. 询问：数据已给全，跳过；但要在 notes.md 复述一句「这部片子怎么动」。',
    '1. 分镜：先写 storyboard.md（镜号、起止、发生什么、风格、对应段落编号），定稿再写代码。',
    '2. 脚手架：工程已由宿主 init 好（见目录结构）；如需重建可运行 node .skill/scripts/init.mjs . --force。',
    '3. 逐镜：一个场景一个模块，导出 { id, start, end, draw }，并注册进 src/scenes/index.js；id 用它覆盖的段落编号（一段拆成多镜时可用 B01a/B01b）。',
    '4. 联系表：运行 node .skill/scripts/render.mjs --project=. --contact，必须用读图工具真的看 contact.png，逐轮修；至少两轮。联系表没看就等于没自检。',
    '5. 渲染：运行 node .skill/scripts/render.mjs --project=. --out=out/final.mp4' + (fields.audio ? ' --audio=' + fields.audio : '') + '；分块渲染时逐块核对帧数。最后跑一次 node .skill/scripts/type-audit.mjs src/scenes 34，再调用 submit 提交。宿主会在提交后统一编码并混入宿主音轨。',
    '',
    '## 交付',
    '- storyboard.md（定稿分镜）',
    '- src/scenes/*.js 与 src/scenes/index.js（每镜一个模块）',
    '- contact.png（最后一轮的），宿主会收进成片目录',
    '- out/final.mp4（整片，含宿主音轨）',
    '- notes.md（一句话说明怎么动；记录外部来源与许可）',
    '',
    '## 目录结构',
    'project.json / lyrics.lrc / sections.json 已由宿主写好；src/scenes/index.js 是唯一注册入口；out/ 放交付物；.skill/ 是方法目录（只读，不要改）。',
    '',
    '## 字段数据',
    '```json',
    JSON.stringify(fields, null, 2),
    '```',
  ].join('\n')
}

// The task-book prompt builder. Kept as an alias because callers/tests often
// refer to this contract simply as buildPrompt.
export const buildPrompt = skillLanePrompt

export async function contact(dir, opts = {}) {
  const marker = await readJson(path.join(dir, MARKER), {})
  const skillDir = await resolveSkillDir(dir, null, { skillDir: opts.skillDir || marker.skillDir })
  const target = await contactSheet(dir, skillDir, opts)
  return { ok: true, contact: target }
}
