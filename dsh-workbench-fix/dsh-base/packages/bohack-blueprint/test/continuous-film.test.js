import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { validateDirectorPlan } from '../lib/director-plan.js'
import { runVideoJob } from '../lib/video-job.js'
import { createProduction } from '../lib/production.js'
import { resolveTool } from '../lib/runtime.js'

const sampleBeats = [
  { id: 'S01', beatId: 'B01', start: 0, end: 3, duration: 3 },
  { id: 'S02', beatId: 'B02', start: 3, end: 6, duration: 3 },
  { id: 'S03', beatId: 'B03', start: 6, end: 9, duration: 3 },
]

function validDirectorPlan() {
  return {
    world: '统一俯视深海实验室坐标空间，原点(0,0)为中心实验台，B01全景建立、B02推进芯片内部、B03平移至总览看板。',
    paletteSemantics: {
      '#0F172A': '深海基底背景',
      '#38BDF8': '输入数据流',
      '#F59E0B': '核心计算节点',
      '#34D399': '收敛输出结果',
    },
    persistentCast: [
      { id: 'core_chip', name: '核心芯片', visualForm: '中央发光矩形晶片', appearsInBeats: ['B01', 'B02', 'B03'] },
      { id: 'data_pulse', name: '数据脉冲', visualForm: '沿轨道流动的青色光点', appearsInBeats: ['B01', 'B02', 'B03'] },
      { id: 'summary_arc', name: '收敛刻度环', visualForm: '外圈弧形仪表', appearsInBeats: ['B01', 'B03'] },
    ],
    transitions: [
      { from: 'B01', to: 'B02', type: 'zoom_in', carryOverIds: ['core_chip', 'data_pulse'], description: '镜头弹簧推进钻入核心芯片内部电路' },
      { from: 'B02', to: 'B03', type: 'camera_pan', carryOverIds: ['core_chip', 'data_pulse'], description: '镜头拉远并右移到总览刻度区，保持芯片与脉冲连续' },
    ],
    beatDirections: [
      { beatId: 'B01', shotSize: 'wide', actions: ['建立实验台全景', '激活输入脉冲汇入芯片'], pause: false },
      { beatId: 'B02', shotSize: 'close', actions: ['钻入芯片内部网格', '沿路径点亮计算波纹'], pause: false },
      { beatId: 'B03', shotSize: 'medium', actions: ['镜头平移展开对比指标', '点亮收敛刻度环收尾'], pause: true },
    ],
  }
}

test('validateDirectorPlan accepts valid plan and enforces schema and intentional_cut <= 30% rule', () => {
  const summary = validateDirectorPlan(validDirectorPlan(), sampleBeats)
  assert.equal(summary.valid, true)
  assert.equal(summary.castCount, 3)
  assert.equal(summary.transitionCount, 2)
  assert.equal(summary.intentionalCutCount, 0)

  // Reject too few persistentCast
  const badCast = validDirectorPlan()
  badCast.persistentCast = badCast.persistentCast.slice(0, 1)
  assert.throws(() => validateDirectorPlan(badCast, sampleBeats), /2 到 5 个/)

  // Reject wrong transitions length
  const badLen = validDirectorPlan()
  badLen.transitions = badLen.transitions.slice(0, 1)
  assert.throws(() => validateDirectorPlan(badLen, sampleBeats), /beats\.length - 1/)

  // Reject intentional_cut > 30% (1/2 = 50% > 30%)
  const tooManyCuts = validDirectorPlan()
  tooManyCuts.transitions[0] = { from: 'B01', to: 'B02', type: 'intentional_cut', carryOverIds: [], description: '硬切' }
  assert.throws(() => validateDirectorPlan(tooManyCuts, sampleBeats), /intentional_cut 占比过高/)

  // Allow 1/4 = 25% <= 30%
  const fourBeats = [
    ...sampleBeats,
    { id: 'S04', beatId: 'B04', start: 9, end: 12, duration: 3 },
    { id: 'S05', beatId: 'B05', start: 12, end: 15, duration: 3 },
  ]
  const fourPlan = validDirectorPlan()
  fourPlan.transitions.push(
    { from: 'B03', to: 'B04', type: 'intentional_cut', carryOverIds: [], description: '反问停顿硬切' },
    { from: 'B04', to: 'B05', type: 'pull_back', carryOverIds: ['core_chip'], description: '拉回全景' },
  )
  fourPlan.beatDirections.push(
    { beatId: 'B04', shotSize: 'minimal_pause', actions: ['抛出反问核心词'], pause: true },
    { beatId: 'B05', shotSize: 'wide', actions: ['拉回全局闭环总结'], pause: false },
  )
  const fourSummary = validateDirectorPlan(fourPlan, fourBeats)
  assert.equal(fourSummary.intentionalCutCount, 1)
  assert.equal(fourSummary.intentionalCutRatio, 0.25)

  // Reject zoom_in without carryOverIds
  const noCarry = validDirectorPlan()
  noCarry.transitions[0].carryOverIds = []
  assert.throws(() => validateDirectorPlan(noCarry, sampleBeats), /carryOverIds/)
})

test('video-job continuous film mode enforces write_director_plan before write_film, supports resume & rework, and submits film mode', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'video-film-mode-'))
  const fakeKit = path.join(dir, 'fakekit')
  const modules = path.join(fakeKit, 'WORK/modules/video')
  const previous = path.join(dir, 'previous')
  const job = path.join(dir, 'job')
  try {
    await mkdir(modules, { recursive: true })
    await mkdir(path.join(previous, 'scenes'), { recursive: true })
    await mkdir(job, { recursive: true })
    await writeFile(path.join(previous, 'scenes/film.html'), '<!-- prev film -->')
    await writeFile(path.join(previous, 'director-plan.json'), JSON.stringify(validDirectorPlan()))
    await writeFile(path.join(modules, 'playwright.cjs'), 'module.exports = { chromium: {} }')
    await writeFile(path.join(modules, 'style.mjs'), `export default ${JSON.stringify({ paths: { python: process.execPath, ffprobe: 'fake', playwright: path.join(modules, 'playwright.cjs') }, tts: { voice: 'fake', rate: '1' }, video: { width: 1280, height: 720, fps: 30 }, timing: { leadIn: 0.35, tailPad: 0.55 } })}`)
    await writeFile(path.join(modules, 'pipeline.mjs'), `
      import fs from 'node:fs';
      import path from 'node:path';
      export const preparedFrames = d => d.map(() => 90);
      export function seedTtsCache() {}
      if (process.argv.includes('--prepared')) {
        const bp = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--prepared') + 1], 'utf8'));
        const tm = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--timings') + 1], 'utf8'));
        if (bp.film !== 'film.html' || bp.sceneMode !== 'film') throw new Error('expected film mode production.json');
        if (!tm.beats.every(b => b.role === 'prepared_film' && b.timeMode === 'global')) throw new Error('expected global timings');
        const out = process.argv[process.argv.indexOf('--out') + 1];
        fs.mkdirSync(out, { recursive: true });
        fs.writeFileSync(path.join(out, 'final.mp4'), 'film');
        fs.writeFileSync(path.join(out, 'mapping.json'), '{}');
      }
    `)
    await writeFile(path.join(modules, 'verify.mjs'), `
      import fs from 'node:fs';
      import path from 'node:path';
      fs.writeFileSync(path.join(path.dirname(process.argv[2]), 'verify-report.json'), '{"pass":true,"hardErrors":[]}');
    `)
    await writeFile(path.join(modules, 'isolated-page.mjs'), 'export function installSceneRoutes() {}')
    await writeFile(path.join(modules, 'tts_driver.py'), `
      const fs = require('node:fs');
      const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
      fs.writeFileSync(process.argv[7], JSON.stringify({ segments: input.segments.map(s => ({ id: s.id, duration: 2.0, words: [] })) }));
    `)

    const registry = new Map()
    const toolCtx = { tools: { register: tool => registry.set(tool.name, tool), guard() {}, view: () => ({ restrictableNames: [] }), restrict() {} }, on() {} }
    const ctx = { agentPresets: { mount: async () => {} }, agents: { create: async ({ setup }) => {
      await setup(toolCtx)
      return { agent: { followup: async ({ content }) => {
        const call = (name, args = {}) => registry.get(name).execute(args, {})
        assert.match(content[0].text, /read_previous_film/)
        assert.equal(registry.has('write_director_plan'), true)
        assert.equal(registry.has('write_film'), true)
        assert.equal(registry.has('preview_motion'), true)
        assert.equal(registry.has('read_previous_film'), true)

        const dur = await call('tts_durations')
        assert.equal(dur.timeline.beats.length, 3)
        assert.equal(dur.timeline.totalDuration, 9)

        assert.equal((await call('read_previous_film')).html, '<!-- prev film -->')
        // Rework without changing film must fail
        await assert.rejects(call('submit'), /先按意见修改/)

        // Writing director plan and updated film unlocks submit
        const dpRes = await call('write_director_plan', validDirectorPlan())
        assert.equal(dpRes.ok, true)
        const wfRes = await call('write_film', { html: '<!doctype html><div id="stage"></div><script>window.seek=()=>{}</script>' })
        assert.equal(wfRes.ok, true)
        assert.match((await call('read_saved_film')).html, /window\.seek/)
        const subRes = await call('submit')
        assert.equal(subRes.ok, true)
      }, whenIdle: async () => {}, cancel() {} } }
    } } }

    const production = {
      status: '准备制作',
      version: 'v1',
      topic: 'continuous-test',
      sections: [
        { id: 'S01', blueprintId: 'B01', title: '建立', narration: '一' },
        { id: 'S02', blueprintId: 'B02', title: '深入', narration: '二' },
        { id: 'S03', blueprintId: 'B03', title: '总结', narration: '三' },
      ],
    }

    await runVideoJob({ ctx, dir: job, kit: fakeKit, production, previousDir: previous, feedback: '优化镜头衔接' })
    const savedPlan = JSON.parse(await readFile(path.join(job, 'director-plan.json'), 'utf8'))
    assert.equal(savedPlan.persistentCast.length, 3)
    const savedPrepared = JSON.parse(await readFile(path.join(job, 'scenes/production.json'), 'utf8'))
    assert.equal(savedPrepared.film, 'film.html')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('write_film rejects if director-plan.json has not been saved yet', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'video-film-guard-'))
  const fakeKit = path.join(dir, 'fakekit'), modules = path.join(fakeKit, 'WORK/modules/video'), job = path.join(dir, 'job')
  const sentinel = new Error('done')
  try {
    await mkdir(modules, { recursive: true })
    await mkdir(job, { recursive: true })
    await writeFile(path.join(modules, 'playwright.cjs'), 'module.exports = { chromium: {} }')
    await writeFile(path.join(modules, 'style.mjs'), `export default ${JSON.stringify({ paths: { python: process.execPath, ffprobe: 'fake', playwright: path.join(modules, 'playwright.cjs') }, tts: { voice: 'fake', rate: '1' }, video: { width: 1280, height: 720, fps: 30 }, timing: { leadIn: 0, tailPad: 0 } })}`)
    await writeFile(path.join(modules, 'pipeline.mjs'), 'export const preparedFrames = d => d.map(() => 30); export function seedTtsCache() {}')
    await writeFile(path.join(modules, 'isolated-page.mjs'), 'export function installSceneRoutes() {}')
    await writeFile(path.join(modules, 'tts_driver.py'), `const fs = require('node:fs'); const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); fs.writeFileSync(process.argv[7], JSON.stringify({ segments: input.segments.map(s => ({ id: s.id, duration: 1 })) }));`)
    const registry = new Map()
    const toolCtx = { tools: { register: tool => registry.set(tool.name, tool), guard() {}, view: () => ({ restrictableNames: [] }), restrict() {} }, on() {} }
    const ctx = { agentPresets: { mount: async () => {} }, agents: { create: async ({ setup }) => {
      await setup(toolCtx)
      return { agent: { followup: async () => {
        await assert.rejects(registry.get('write_film').execute({ html: '<div id="stage"></div>' }), /write_director_plan/)
        throw sentinel
      }, cancel() {} } }
    } } }
    const production = { version: 'v1', sections: [{ id: 'S01', blueprintId: 'B01', narration: 'hi' }] }
    await assert.rejects(runVideoJob({ ctx, dir: job, kit: fakeKit, production }), e => e === sentinel)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('production decorate and sourceArchive recognize scenes/film.html and director-plan.json', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'prod-film-decorate-'))
  try {
    const id = '33333333-3333-4333-8333-333333333333'
    const root = path.join(workspace, 'production'), dir = path.join(root, id)
    await mkdir(path.join(dir, 'scenes'), { recursive: true })
    const state = { id, status: 'completed', mode: 'agent', version: 'v1' }
    await writeFile(path.join(root, 'status.json'), JSON.stringify(state) + '\n')
    await writeFile(path.join(dir, 'completed.json'), JSON.stringify(state) + '\n')
    await writeFile(path.join(dir, 'production.json'), JSON.stringify({
      sections: [{ id: 'S01', blueprintId: 'B01', title: '开篇', narration: '测试' }],
    }))
    await writeFile(path.join(dir, 'director-plan.json'), JSON.stringify(validDirectorPlan()))
    await writeFile(path.join(dir, 'scenes', 'film.html'), '<div id="stage"></div>')

    const prod = createProduction(workspace)
    const status = await prod.status()
    assert.equal(status.artifacts.filmScene, true)
    assert.equal(status.artifacts.directorPlan, true)
    assert.equal(status.sections[0].scene, true)
    assert.equal(status.sections[0].sceneKind, 'film')
    assert.equal(await prod.file('director-plan', undefined, id), await realpath(path.join(dir, 'director-plan.json')))
    assert.equal(await prod.file('scene', 'S01', id), await realpath(path.join(dir, 'scenes', 'film.html')))

    // Test source.zip packing if python is resolvable in this environment
    let python = null
    try { python = resolveTool('python') } catch { python = null }
    if (python) {
      const zipPath = await prod.file('source', undefined, id)
      const names = JSON.parse(execFileSync(python, ['-c', 'import json,sys,zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))', zipPath], { encoding: 'utf8' }))
      assert.ok(names.includes('director-plan.json'))
      assert.ok(names.includes('scenes/film.html'))
    }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
