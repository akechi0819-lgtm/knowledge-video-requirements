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