import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scaffold, shotMap, shotAt, render, countFrames, skillLanePrompt } from '../lib/skill-lane.js'
import { createStyles } from '../lib/styles.js'

function lrcSections(text, duration) {
  const cues = [...text.matchAll(/^\[(\d{2}):(\d{2}\.\d{2})\](.*)$/gm)].map(match => ({
    start: Number(match[1]) * 60 + Number(match[2]),
    narration: match[3].trim(),
  }))
  return cues.map((cue, index) => ({
    id: 'S' + String(index + 1).padStart(2, '0'),
    blueprintId: 'B' + String(index + 1).padStart(2, '0'),
    title: cue.narration.slice(0, 18),
    narration: cue.narration,
    facts: ['事实 ' + (index + 1)],
    start: cue.start,
    end: cues[index + 1]?.start ?? duration,
  }))
}

test('skill lane scaffold + shot-map + render dry-run on the L project shape', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'skill-lane-'))
  const skillDir = path.join(root, 'skill')
  const dir = path.join(root, 'project')
  try {
    const sourceProject = {
      width: 1280, height: 720, fps: 30, duration: 71.5,
      palette: { bg: '#f4f1ea', text: '#16130f' }, fx: { grain: true },
    }
    const sourceLyrics = '[00:00.00]半分钟讲解\n[00:35.00]接着讲解\n'
    await mkdir(path.join(skillDir, 'template', 'src', 'scenes'), { recursive: true })
    await writeFile(path.join(skillDir, 'SKILL.md'), '# Skill\n')
    await writeFile(path.join(skillDir, 'template', 'project.json'), JSON.stringify(sourceProject))
    await writeFile(path.join(skillDir, 'template', 'storyboard.md'), 'demo storyboard')
    await writeFile(path.join(skillDir, 'template', 'src', 'scenes', 'demo.js'), 'demo scene')
    const sections = lrcSections(sourceLyrics, sourceProject.duration)
    const production = { topic: '海水浸化', targetDurationSeconds: sourceProject.duration, sections }
    for (const section of sections) {
      section.title = '段落 ' + section.blueprintId
      section.facts = ['1839 年虎门销烟，历时 23 天。']
    }
    const style = {
      id: 'ink-paper', name: '水墨纸本', width: sourceProject.width, height: sourceProject.height,
      fps: sourceProject.fps, palette: sourceProject.palette, fx: sourceProject.fx,
      pack: {
        palette: sourceProject.palette,
        typeScale: { title: 64, body: 36, caption: 34 },
        grid: 12, lineWeight: 2, motionTendency: '纸面推移与墨迹生长',
      },
    }
    const info = await scaffold(dir, production, style, { skillDir, timings: sections, duration: sourceProject.duration })
    assert.equal(info.project.width, 1280)
    assert.equal(info.project.height, 720)
    assert.equal(info.project.fps, 30)
    assert.equal(info.project.duration, 71.5)
    assert.equal(info.project.palette.bg, sourceProject.palette.bg)
    assert.equal(info.project.fx.grain, true)
    assert.equal(info.sections.sections.length, sections.length)
    assert.equal(info.sections.sections[0].id, 'B01')
    assert.equal(info.sections.sections[0].narration, sections[0].narration)
    assert.deepEqual(info.sections.sections[0].facts, sections[0].facts)
    assert.match(await readFile(path.join(dir, 'lyrics.lrc'), 'utf8'), /\[00:00\.00\]半分钟/)
    assert.match(await readFile(path.join(dir, 'src', 'scenes', 'index.js'), 'utf8'), /export default \[\]/)
    assert.equal(existsSync(path.join(dir, 'storyboard.md')), false, 'template storyboard is not delivered as this film storyboard')
    assert.deepEqual(await readdir(path.join(dir, 'src', 'scenes')), ['index.js'])
    assert.ok(existsSync(path.join(dir, '.skill', 'SKILL.md')), 'skill directory is available next to the project')

    const map = await shotMap(dir, { timings: sections, production, duration: sourceProject.duration })
    assert.equal(map.shots.length, sections.length)
    assert.equal(map.shots[0].id, 'B01')
    assert.equal(map.shots[0].start, 0)
    assert.equal(map.shots.at(-1).end, 71.5)
    assert.equal(shotAt(map, 0), 'B01')
    assert.equal(shotAt(map, 80), 'gap')
    assert.ok(existsSync(path.join(dir, 'shot-map.json')))

    const dry = await render(dir, { dryRun: true, skillDir, duration: sourceProject.duration, chunkFrames: 450 })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.totalFrames, 2145)
    assert.deepEqual(dry.chunks.map(chunk => chunk.frames), [450, 450, 450, 450, 345])
    assert.equal(dry.outputs.final, path.join(dir, 'out', 'final.mp4'))
    assert.equal(dry.outputs.contact, path.join(dir, 'out', 'contact.png'))
    assert.ok(existsSync(path.join(dir, 'render-plan.json')))
    assert.equal(existsSync(path.join(dir, 'frames')), false, 'dry-run must not render frames')

    await mkdir(path.join(dir, 'frames'), { recursive: true })
    await writeFile(path.join(dir, 'frames', 'f00000.jpg'), 'a')
    await writeFile(path.join(dir, 'frames', 'f00001.jpg'), 'b')
    assert.equal(await countFrames(dir, 0, 2), 2)
    assert.equal(await countFrames(dir, 1, 2), 1)

    const prompt = skillLanePrompt({
      dir, skillDir, production, style, beats: info.beats, duration: sourceProject.duration,
      width: sourceProject.width, height: sourceProject.height, fps: sourceProject.fps,
      project: info.project, assets: info.assets, audio: path.join(dir, 'host-audio.m4a'),
    })
    assert.match(prompt, /## 必须满足/)
    assert.match(prompt, /## 别把蓝图当施工图/)
    assert.match(prompt, /## 方法/)
    assert.ok(prompt.indexOf('## 别把蓝图当施工图') < prompt.indexOf('## 字段数据'))
    assert.match(prompt, /34px/)
    assert.match(prompt, /src\/scenes/)
    assert.match(prompt, /SKILL\.md/)
    assert.doesNotMatch(prompt, /data-shot-id|JJStage|write_film|director-plan/)

    const styles = await createStyles(path.join(dir, 'style-workspace'), dir).list()
    const general = styles.styles.find(item => item.id === 'general')
    assert.ok(general.pack?.palette?.bg)
    assert.ok(general.pack?.typeScale?.body >= 34)
    const chosen = await createStyles(path.join(dir, 'style-workspace'), dir).chooseBlueprintSkill({ id: 'general' })
    assert.deepEqual(chosen.skill.pack, general.pack)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('offline skill job submits, renders host audio and verifies the delivered film', { timeout: 120000 }, async t => {
  const { resolveTool } = await import('../lib/runtime.js')
  let ffmpeg, ffprobe
  try { ffmpeg = resolveTool('ffmpeg'); ffprobe = resolveTool('ffprobe') }
  catch { t.skip('FFmpeg and FFprobe are required for this offline integration test'); return }
  const { runVideoJob } = await import('../lib/video-job.js')
  const root = await mkdtemp(path.join(os.tmpdir(), 'skill-job-'))
  const job = path.join(root, 'job'), kit = path.join(root, 'kit'), skill = path.join(root, 'skill')
  const modules = path.join(kit, 'WORK', 'modules', 'video')
  const originalLane = process.env.JIANGJIE_LANE, originalRoot = process.env.JIANGJIE_SKILL_LANE_ROOT
  try {
    await mkdir(modules, { recursive: true })
    await mkdir(path.join(skill, 'template'), { recursive: true })
    await mkdir(path.join(skill, 'scripts'), { recursive: true })
    await writeFile(path.join(skill, 'SKILL.md'), '# Offline test skill\n')
    await writeFile(path.join(skill, 'template', 'project.json'), JSON.stringify({ width: 320, height: 180, fps: 10, duration: 1 }))
    await writeFile(path.join(modules, 'style.mjs'), `export default ${JSON.stringify({ paths: { python: process.execPath, ffmpeg, ffprobe }, tts: { voice: 'test', rate: '1' }, video: { width: 320, height: 180, fps: 10 }, timing: { leadIn: 0, tailPad: 0 } })}`)
    await writeFile(path.join(modules, 'pipeline.mjs'), 'export const preparedFrames = durations => durations.map(d => Math.ceil(d * 10)); export function seedTtsCache() {}')
    await writeFile(path.join(modules, 'tts_driver.py'), `
      const fs = require('node:fs')
      const { execFileSync } = require('node:child_process')
      const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
      for (const section of input.segments) {
        execFileSync(${JSON.stringify(ffmpeg)}, [
          '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
          process.argv[3] + '/' + section.id + '.mp3',
        ])
      }
      fs.writeFileSync(process.argv[7], JSON.stringify({
        segments: input.segments.map(section => ({ id: section.id, duration: 1, words: [] })),
      }))
    `)
    await writeFile(path.join(skill, 'scripts', 'render.mjs'), `
      import { execFileSync } from 'node:child_process'
      import { mkdirSync } from 'node:fs'
      import path from 'node:path'
      const arg = name => process.argv.find(x => x.startsWith('--' + name + '='))?.slice(name.length + 3)
      const dir = arg('project'), out = arg('out')
      mkdirSync(path.join(dir, 'frames'), { recursive: true })
      mkdirSync(path.dirname(out), { recursive: true })
      if (arg('start') !== undefined) {
        execFileSync(${JSON.stringify(ffmpeg)}, [
          '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1',
          '-frames:v', '10', '-start_number', '0', path.join(dir, 'frames', 'f%05d.jpg'),
        ])
      } else {
        execFileSync(${JSON.stringify(ffmpeg)}, [
          '-y', '-v', 'error', '-framerate', '10', '-i', path.join(dir, 'frames', 'f%05d.jpg'),
          '-i', arg('audio'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out,
        ])
      }
    `)
    process.env.JIANGJIE_LANE = 'skill'
    process.env.JIANGJIE_SKILL_LANE_ROOT = skill
    const registry = new Map(), listeners = new Map()
    const toolCtx = { tools: { register: tool => registry.set(tool.name, tool), guard() {}, view: () => ({ restrictableNames: [] }), restrict() {} }, on: (name, fn) => listeners.set(name, fn) }
    const ctx = { agentPresets: { mount: async () => {} }, agents: { create: async options => {
      await options.setup(toolCtx)
      return { agent: { followup: async () => {
        await writeFile(path.join(job, 'storyboard.md'), 'Test storyboard')
        await writeFile(path.join(job, 'notes.md'), 'Test notes')
        await writeFile(path.join(job, 'src', 'scenes', 'scene.js'), 'export default {}')
        await writeFile(path.join(job, 'src', 'scenes', 'index.js'), 'export default []')
        await mkdir(path.join(job, 'out'), { recursive: true })
        await writeFile(path.join(job, 'out', 'contact.png'), 'stub contact')
        const rejected = await registry.get('submit').execute({})
        assert.equal(rejected.ok, false)
        assert.match(rejected.message, /还没有注册场景/)
        assert.match(rejected.message, /不是 PNG/)
        await writeFile(path.join(job, 'src', 'scenes', 'index.js'), "import scene from './scene.js'\nexport default [scene]\n")
        await writeFile(path.join(job, 'out', 'contact.png'), Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1sAAAAASUVORK5CYII=', 'base64',
        ))
        assert.equal((await registry.get('submit').execute({})).ok, true)
        listeners.get('session/event')?.({ id: options.sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
      }, whenIdle: () => new Promise(() => {}), cancel() {} } }
    } } }
    const production = { version: 'v1', topic: 'offline', targetDurationSeconds: 1, sections: [{ id: 's1', blueprintId: 'B01', narration: 'test narration' }] }
    const result = await runVideoJob({ ctx, sessionId: 'offline-skill', dir: job, kit, production, executable: null })
    assert.equal(result.film, path.join(job, 'film'))
    const report = JSON.parse(await readFile(path.join(result.film, 'verify-report.json'), 'utf8'))
    assert.equal(report.pass, true)
    assert.deepEqual(report.hardErrors, [])
    assert.equal(report.shots[0].id, 'B01')
    assert.ok(existsSync(path.join(result.film, 'final.mp4')))
    assert.ok(existsSync(path.join(job, 'host-audio.m4a')))
  } finally {
    if (originalLane === undefined) delete process.env.JIANGJIE_LANE; else process.env.JIANGJIE_LANE = originalLane
    if (originalRoot === undefined) delete process.env.JIANGJIE_SKILL_LANE_ROOT; else process.env.JIANGJIE_SKILL_LANE_ROOT = originalRoot
    await rm(root, { recursive: true, force: true })
  }
})
