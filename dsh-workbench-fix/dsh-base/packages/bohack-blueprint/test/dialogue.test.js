import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createService } from '../lib/service.js'

test('restores history and blocks stale requirements', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bohack-dialogue-'))
  try {
    const service = createService({}, { workspace })
    await service.styles.select({ id: 'general' })
    const inbox = path.join(workspace, 'inbox', '需求.md')
    let turn = 0, recovered = ''
    const engine = {
      async chatTurn(args) {
        recovered = args.historyText
        if (++turn === 1) {
          return { reply: '需求已整理。', requirementMarkdown: '# 主题\n火山\n' }
        }
        return { reply: '记下修改。', requirementChanged: true }
      },
      async produce() { throw new Error('生成已调用') },
    }
    await service.chat({ text: '整理火山需求' }, engine)
    await assert.rejects(service.generate({}, engine), /生成已调用/)
    await service.chat({ text: '改成讲地震' }, engine)
    assert.match(recovered, /整理火山需求/)
    await assert.rejects(service.generate({}, engine), /最新对话不一致/)
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

test('blueprint freezes baseline until explicit replacement and keeps old version', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bohack-baseline-'))
  try {
    const service = createService({}, { workspace })
    const engine = { async chatTurn() { return { reply: '已整理', requirementMarkdown: '# 新需求' } } }
    await service.chat({ text: '整理需求' }, engine)
    const outbox = path.join(workspace, 'outbox')
    await writeFile(path.join(outbox, '蓝图_v1.md'), '# 蓝图：测试')
    engine.chatTurn = async () => ({ reply: '已整理', requirementMarkdown: '# 意外改动' })
    const blocked = await service.chat({ text: '改一下蓝图' }, engine)
    assert.match(blocked.reply, /需求基线只读/)
    assert.equal((await service.requirement()).raw, '# 新需求\n')
    engine.chatTurn = async () => ({ reply: '基线已重建', requirementMarkdown: '# 更新的需求', replaceBaseline: true })
    await service.chat({ text: '同意重建需求基线' }, engine)
    assert.equal((await service.requirement()).raw, '# 更新的需求\n')
    const { readdir, readFile } = await import('node:fs/promises')
    const history = path.join(workspace, 'inbox', '需求基线历史')
    const files = await readdir(history)
    assert.equal(files.length, 1)
    assert.equal(await readFile(path.join(history, files[0]), 'utf8'), '# 新需求\n')
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

test('dialogue text materials are registered and reach blueprint generation', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bohack-material-'))
  try {
    const service = createService({}, { workspace })
    await service.styles.select({ id: 'general' })
    let received
    const engine = {
      async chatTurn() {
        return { reply: '已记下资料', requirementMarkdown: '# 主题\n火山', textAssets: [{ name: '资料摘录', note: '火山灰可以影响航空。' }] }
      },
      async produce(args) { received = args.textAssets; throw new Error('已收到资料') },
    }
    await service.chat({ text: '整理需求，并参考：火山灰可以影响航空。' }, engine)
    const assets = await service.listAssets()
    assert.equal(assets.assets[0].note, '火山灰可以影响航空。')
    await service.updateAsset({ id: assets.assets[0].id, action: 'approve' })
    await assert.rejects(service.generate({}, engine), /已收到资料/)
    assert.equal(received[0].name, '资料摘录')
    assert.equal(received[0].note, '火山灰可以影响航空。')
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

test('需求上下文不注入制作专用文字并容忍缺失路径', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bohack-chat-material-'))
  try {
    const service = createService({}, { workspace })
    await service.uploadAsset({ name: '制作.txt', dataBase64: Buffer.from('只供成片的全文').toString('base64'), side: 'videomake' })
    await service.addAsset({ name: '无路径', type: 'text', note: '内联文字' })
    let context
    await service.chat({ text: '我想讲火山' }, { async chatTurn(args) { context = args.contextText; return { reply: '记下了' } } })
    assert.ok(!context.includes('只供成片的全文'))
  } finally { await rm(workspace, { recursive: true, force: true }) }
})


test('需求须先保存供查看，修改后重新确认才可生成蓝图', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bohack-review-'))
  try {
    const service = createService({}, { workspace })
    await service.styles.select({ id: 'general' })
    let response, calls = 0
    const engine = { async chatTurn() { return response }, async produce() { calls++; throw new Error('已调用蓝图') } }
    response = { reply: '缺少对象', blueprintRequested: true }
    let result = await service.chat({ text: '做一本书的视频' }, engine)
    assert.equal(result.generationError.code, 'REQUIREMENT_REVIEW_REQUIRED')
    assert.equal(calls, 0)
    response = { reply: '已整理', requirementMarkdown: '# 主题\n火山', blueprintRequested: true }
    result = await service.chat({ text: '讲火山喷发，确认并生成蓝图' }, engine)
    assert.equal(result.generationError.code, 'REQUIREMENT_REVIEW_REQUIRED')
    assert.match((await service.requirement()).raw, /火山/)
    const firstReview = (await service.requirement()).reviewHash
    assert.equal(calls, 0)
    response = { reply: '已更新', requirementMarkdown: '# 主题\n地震', blueprintRequested: true }
    result = await service.chat({ text: '改讲地震，确认并生成蓝图' }, engine)
    assert.equal(result.generationError.code, 'REQUIREMENT_REVIEW_REQUIRED')
    assert.match((await service.requirement()).raw, /地震/)
    await assert.rejects(service.generate({ requirementReviewHash:firstReview }, engine), { code:'STALE_REQUIREMENT' })
    assert.equal(calls, 0)
    response = { reply: '请求生成', blueprintRequested: true }
    result = await service.chat({ text: '生成蓝图' }, engine)
    assert.equal(result.generationError.code, 'REQUIREMENT_REVIEW_REQUIRED')
    result = await service.chat({ text: '确认需求，生成蓝图' }, engine)
    assert.match(result.generationError.message, /已调用蓝图/)
    assert.equal(calls, 1)
    await writeFile(path.join(workspace, 'outbox', '蓝图_v1.md'), '# 蓝图：地震')
    const duplicate = await service.chat({ text: '确认需求，生成蓝图' }, engine)
    assert.equal(duplicate.generationError.code, 'BLUEPRINT_EXISTS')
    await assert.rejects(service.generate({ requirementReviewHash:(await service.requirement()).reviewHash }, engine), { code:'BLUEPRINT_EXISTS' })
    assert.equal(calls, 1)
  } finally { await rm(workspace, { recursive: true, force: true }) }
})


test('conversation images retain their reference and production roles', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'bohack-image-roles-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const service = createService({}, { workspace })
  const dataBase64 = Buffer.from('uploaded image bytes').toString('base64')
  for (const [name, side, conversation] of [['题图.png','blueprint',true], ['原图.png','videomake',true], ['待审核.png','blueprint',false]]) {
    await service.uploadAsset({ name, side, conversation, dataBase64 })
  }
  const engine = {
    async chatTurn({ images }) {
      assert.deepEqual(images.map(image => image.name), ['题图.png', '原图.png', '待审核.png'])
      assert.match(images[0].label, /供蓝图参考/)
      assert.match(images[1].label, /用于成片/)
      assert.deepEqual(await images[0].read(), Buffer.from(dataBase64, 'base64'))
      return { reply:'已整理', requirementMarkdown:'# 主题\n题图' }
    },
    async produce({ images }) {
      assert.deepEqual(images.map(image => image.name), ['题图.png'])
      throw new Error('已收到原题图')
    },
  }
  await service.chat({ text:'讲附件里的题目' }, engine)
  await assert.rejects(service.generate({}, engine), /已收到原题图/)
})
