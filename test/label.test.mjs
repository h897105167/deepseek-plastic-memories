// 标签：skill 读取、提示词拼装、输出解析、落盘与工单。
//
// 这一路和便签生成共用「干净子会话」的隔离理由，但产物完全分开：标签只做历史
// 索引，不写记忆库。测试逐条钉住：契约必须把用户提示词包住（解析器只认一种
// 形状）、散文与截断的 JSON 一律算失败、重复标签不写第二遍、一个会话同时只跑
// 一单。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LABEL_MAX, buildLabelPrompt, createLabelStore, createLabeler, loadLabelSkill, parseLabels, parseSkill,
} from '../lib/label.mjs'

const SKILL_DIR = join(import.meta.dirname, '..', 'skills', 'label')

test('skill 文件里的默认提示词与输出契约都被读出来', async () => {
  const skill = await loadLabelSkill(SKILL_DIR)
  assert.equal(skill.ok, true)
  assert.match(skill.defaultPrompt, /标签/)
  assert.match(skill.contract, /"labels"/)
  assert.match(skill.contract, /<<<TURNS>>>/)
})

test('标记块缺一段就当读不到，回落到内置文案', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-skill-'))
  try {
    await writeFile(join(dir, 'SKILL.md'), '# 只有正文\n\n没有标记块。', 'utf8')
    const skill = await loadLabelSkill(dir)
    assert.equal(skill.ok, false)
    assert.match(skill.defaultPrompt, /标签/)
    assert.match(skill.reason, /标记块/)
    assert.equal(parseSkill('# 空'), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('拼出来的提示词把用户提示词、契约与原文分开，并声明原文只是资料', () => {
  const prompt = buildLabelPrompt({
    instruction: '只标决定',
    contract: '输出 JSON',
    transcript: '第 3 轮\n用户：换掉拖拽库',
  })
  assert.match(prompt, /^只标决定\n/)
  assert.match(prompt, /输出 JSON/)
  assert.match(prompt, /<<<TURNS>>>\n第 3 轮\n用户：换掉拖拽库\n<<<END>>>/)
  assert.ok(prompt.indexOf('只标决定') < prompt.indexOf('输出 JSON'))
  assert.ok(prompt.indexOf('输出 JSON') < prompt.indexOf('<<<TURNS>>>'))
})

test('解析标签：裸 JSON、围栏、夹带解释都能取到', () => {
  const bare = parseLabels('{"labels":[{"text":"换掉拖拽库","summary":"从 dnd 换成自绘"}]}')
  assert.equal(bare.ok, true)
  assert.deepEqual(bare.labels, [{ text: '换掉拖拽库', summary: '从 dnd 换成自绘' }])

  const fenced = parseLabels('好的：\n```json\n{"labels":[{"text":"补测试","summary":""}]}\n```\n以上。')
  assert.equal(fenced.ok, true)
  assert.equal(fenced.labels[0].text, '补测试')

  const empty = parseLabels('{"labels":[]}')
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.labels, [])
})

test('解析标签：散文、截断、字段缺失都算失败，不塞半条', () => {
  assert.equal(parseLabels('我看了这几轮，主要是换了拖拽库。').ok, false)
  assert.equal(parseLabels('{"labels":[{"text":"换掉拖拽').ok, false)
  assert.equal(parseLabels('{"items":[]}').ok, false)
  assert.equal(parseLabels('').ok, false)
  const odd = parseLabels('{"labels":[{"summary":"没有标签"},{"text":"  "},{"text":"有效","summary":12}]}')
  assert.equal(odd.ok, true)
  assert.deepEqual(odd.labels, [{ text: '有效', summary: '' }])
})

test('解析标签：去重、限长、封顶', () => {
  const many = { labels: [] }
  for (let i = 0; i < 9; i += 1) many.labels.push({ text: '标签' + i, summary: 'x'.repeat(200) })
  many.labels.push({ text: '标签0', summary: '重复' })
  many.labels.push({ text: '  超   长'.padEnd(40, '字'), summary: '' })
  const parsed = parseLabels(JSON.stringify(many))
  assert.equal(parsed.ok, true)
  assert.equal(parsed.labels.length, LABEL_MAX)
  assert.equal(parsed.labels.filter((label) => label.text === '标签0').length, 1)
  assert.ok(parsed.labels.every((label) => label.summary.length <= 60))
  assert.ok(parsed.labels.every((label) => label.text.length <= 24))
})

test('标签库：写入、去重、删除、清空，重开还在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-store-'))
  try {
    const file = join(dir, 'labels.json')
    const store = createLabelStore({ file })
    const written = await store.add('s1', [{ text: '换掉拖拽库', summary: '自绘' }], { turns: [3, 4], model: 'm1' })
    assert.equal(written.length, 1)
    assert.deepEqual(written[0].turns, [3, 4])
    assert.equal((await store.add('s1', [{ text: '换掉拖拽库' }], { turns: [5] })).length, 0, '同一个会话里重复标签不写第二遍')

    const reopened = createLabelStore({ file })
    const list = await reopened.list('s1')
    assert.equal(list.length, 1)
    assert.equal(list[0].model, 'm1')
    assert.equal(list[0].text, '换掉拖拽库')

    assert.equal(await reopened.remove('s1', list[0].id), true)
    assert.equal(await reopened.remove('s1', list[0].id), false)
    await reopened.add('s1', [{ text: '再写一条' }], { turns: [1] })
    assert.equal(await reopened.clear('s1'), 1)
    assert.deepEqual(await reopened.list('s1'), [])
    assert.deepEqual(await reopened.list('s2'), [])

    const raw = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(raw.schemaVersion, 1)
    assert.deepEqual(raw.settings, { prompt: '' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('标签库：坏文件读成空，不抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-bad-'))
  try {
    const file = join(dir, 'labels.json')
    await writeFile(file, '{ not json', 'utf8')
    const store = createLabelStore({ file })
    assert.deepEqual(await store.list('s1'), [])
    assert.deepEqual(await store.settings(), { prompt: '' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('默认提示词：保存覆盖、留空回到默认', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-settings-'))
  try {
    const store = createLabelStore({ file: join(dir, 'labels.json') })
    assert.deepEqual(await store.saveSettings({ prompt: '只标结论' }), { prompt: '只标结论' })
    assert.deepEqual(await store.settings(), { prompt: '只标结论' })
    assert.deepEqual(await store.saveSettings({ prompt: '' }), { prompt: '' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 一份能通过解析的回答。 */
const ANSWER = '{"labels":[{"text":"换掉拖拽库","summary":"从 dnd 换成自绘"}]}'

/**
 * 等工单落定：落盘是异步的，不给固定 sleep，免得机器慢一点就抖。
 *
 * @param {object} labeler - 生成器。
 * @param {string} session - 会话。
 * @param {string} [until] - 期望状态；省略表示只要不是 running。
 * @returns {Promise<object>} 最终状态。
 */
async function settled(labeler, session, until = '') {
  for (let i = 0; i < 200; i += 1) {
    const job = labeler.status(session)
    if (job !== null && job !== undefined) {
      const done = until === '' ? job.status !== 'running' && job.status !== 'queued' : job.status === until
      if (done) return job
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('工单没有落定')
}

test('工单：跑完写标签，提示词优先级是用户 > 设置 > skill', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-run-'))
  try {
    const store = createLabelStore({ file: join(dir, 'labels.json') })
    const seen = []
    const labeler = createLabeler({
      store,
      skill: { defaultPrompt: '默认方向', contract: '契约' },
      run: async (input) => {
        seen.push(input.prompt)
        // 每次换一个标签名：同一个会话里重名会被去重，那样第三次就成了 empty。
        return { ok: true, text: JSON.stringify({ labels: [{ text: '标签' + seen.length, summary: '第 ' + seen.length + ' 次' }] }) }
      },
    })

    const job = await labeler.start({ session: 's1', turns: [2, 3], transcript: '第 3 轮', prompt: '', model: 'm1' })
    assert.equal(job.status, 'running')
    assert.equal((await settled(labeler, 's1', 'done')).status, 'done')
    assert.match(seen[0], /^默认方向/, '留空时用 skill 默认')

    const tags = await store.list('s1')
    assert.equal(tags.length, 1)
    assert.deepEqual(tags[0].turns, [2, 3])

    await store.saveSettings({ prompt: '设置里的方向' })
    await labeler.start({ session: 's1', turns: [4], transcript: '第 4 轮', prompt: '' })
    assert.equal((await settled(labeler, 's1', 'done')).status, 'done')
    assert.match(seen[1], /^设置里的方向/, '设置覆盖 skill 默认')

    await labeler.start({ session: 's1', turns: [5], transcript: '第 5 轮', prompt: '这次只看结论' })
    assert.equal((await settled(labeler, 's1', 'done')).status, 'done')
    assert.match(seen[2], /^这次只看结论/, '用户输入优先')

    // 标签条按覆盖的第一轮升序，像目录一样跟对话顺序对齐；后生成的第 4 轮标签排在后面。
    const ordered = await store.list('s1')
    assert.deepEqual(ordered.map((tag) => tag.turns[0]), [2, 4, 5])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工单：解析失败如实标失败，不写半条；同会话并发被拒', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-fail-'))
  try {
    const store = createLabelStore({ file: join(dir, 'labels.json') })
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const labeler = createLabeler({
      store,
      skill: { defaultPrompt: '方向', contract: '契约' },
      run: async () => {
        await gate
        return { ok: true, text: '这几轮就是换了拖拽库。' }
      },
    })
    await labeler.start({ session: 's1', turns: [1], transcript: '第 1 轮' })
    await assert.rejects(() => labeler.start({ session: 's1', turns: [1], transcript: '第 1 轮' }), /已经有一单/)
    release()
    const status = await settled(labeler, 's1')
    assert.equal(status.status, 'failed')
    assert.match(status.reason, /JSON/)
    assert.deepEqual(await store.list('s1'), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工单：空选择与空原文直接拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-empty-'))
  try {
    const store = createLabelStore({ file: join(dir, 'labels.json') })
    const labeler = createLabeler({
      store, skill: { defaultPrompt: '方向', contract: '契约' }, run: async () => ({ ok: true, text: ANSWER }),
    })
    await assert.rejects(() => labeler.start({ session: 's1', turns: [], transcript: '   ' }), /没有可总结的内容/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工单：取消后不再写标签', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-label-cancel-'))
  try {
    const store = createLabelStore({ file: join(dir, 'labels.json') })
    let started
    const began = new Promise((resolve) => { started = resolve })
    const labeler = createLabeler({
      store,
      skill: { defaultPrompt: '方向', contract: '契约' },
      run: async (input) => {
        started()
        await new Promise((resolve, reject) => {
          input.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
        return { ok: true, text: ANSWER }
      },
    })
    const job = await labeler.start({ session: 's1', turns: [1], transcript: '第 1 轮' })
    assert.equal(job.status, 'running')
    await began
    assert.equal(labeler.cancel('s1'), true)
    assert.equal((await settled(labeler, 's1', 'cancelled')).status, 'cancelled')
    assert.deepEqual(await store.list('s1'), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
