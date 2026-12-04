import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scaffold, shotMap, shotAt, render, countFrames, typeAudit, skillLanePrompt } from '../lib/skill-lane.js'
import { createStyles } from '../lib/styles.js'

const skillDir = process.env.JIANGJIE_SKILL_LANE_ROOT || '/root/pipe/skill-L-base'
const exampleDir = '/root/exp/L'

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

test('skill lane scaffold + shot-map + render dry-run on the L project shape', { skip: !existsSync(skillDir) || !existsSync(exampleDir) }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skill-lane-'))
  try {
    const sourceProject = JSON.parse(await readFile(path.join(exampleDir, 'project.json'), 'utf8'))
    const sourceLyrics = await readFile(path.join(exampleDir, 'lyrics.lrc'), 'utf8')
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
  } finally { await rm(dir, { recursive: true, force: true }) }
})
