// 来源便签：拆解、去重、继承、临时替代、内核不可删。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applySourceAssembly,
  assembleInstructionFiles,
  createSourceStore,
  hasInstructionOverrides,
  listSourceNotes,
  mergeSourceNotes,
  normalizeSourceState,
  renderSourceInstructions,
  splitInstructionText,
} from '../lib/sources.mjs'
import { createInstructionOverride } from '../lib/instruction-override.mjs'
import { createToolOverride } from '../lib/tool-override.mjs'

const agentText = [
  '# 规则',
  '',
  '总则：先读再改。',
  '',
  '## 构建',
  '',
  '运行 node scripts/build.mjs。',
  '',
  '## 测试',
  '',
  '运行 node --test。',
  '',
].join('\n')

test('splitInstructionText 切出的每节拼回去与原文逐字一致', () => {
  const parts = splitInstructionText(agentText)
  assert.deepEqual(parts.map((part) => part.title), ['规则', '构建', '测试'])
  assert.equal(parts.map((part) => part.body).join(''), agentText)
})

test('splitInstructionText 保留前言；没有标题时按空行切段', () => {
  const withPreface = '开头一句。\n\n# 标题\n\n正文\n'
  const parts = splitInstructionText(withPreface)
  assert.equal(parts[0].title, '（前言）')
  assert.equal(parts[0].heading, false)
  assert.equal(parts.map((part) => part.body).join(''), withPreface)
  const flat = splitInstructionText('只有正文\n\n第二段\n')
  assert.equal(flat.length, 2)
  assert.equal(flat[0].title, '只有正文')
  assert.equal(flat[0].heading, false)
  assert.equal(flat[0].keyTag.startsWith('p'), true)
  assert.equal(flat.map((part) => part.body).join(''), '只有正文\n\n第二段\n')
})

test('无标题文件的前导空行与连续空行也能原样拼回', () => {
  const lf = '\n\n第一段\n\n\n\n第二段\n'
  const crlf = '\r\n第一段\r\n\r\n\r\n第二段\r\n'
  for (const text of [lf, crlf]) {
    const parts = splitInstructionText(text)
    assert.equal(parts.length, 2, '空白分隔不能被当成第三段')
    assert.equal(parts.map((part) => part.body).join(''), text)
    assert.equal(parts[0].body.startsWith(text.startsWith('\r\n') ? '\r\n' : '\n\n'), true, '前导空行归第一段')
  }
})

test('标题前的空白行不会被丢掉，拼回去仍与磁盘逐字相同', () => {
  const text = '\r\n\r\n# 标题\r\n\r\n正文\r\n'
  const parts = splitInstructionText(text)
  assert.equal(parts.length, 1)
  assert.equal(parts[0].title, '标题')
  assert.equal(parts.map((part) => part.body).join(''), text)
  assert.equal(parts[0].body, text, '前导空行并进第一节正文')
})

test('同一段规则只生成一张便签：跨文件重复按正文去重', () => {
  const state = normalizeSourceState(null)
  const discovered = [
    {
      key: 'ins:c:/a/agents.md#0:a', type: 'instructions', title: '规则', body: '# 规则\n\n同一条\n',
      origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/a/AGENTS.md', index: 0 },
    },
    {
      key: 'ins:c:/b/agents.md#0:a', type: 'instructions', title: '规则', body: '# 规则\n\n同一条\n',
      origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/b/AGENTS.md', index: 0 },
    },
  ]
  const result = mergeSourceNotes(state, discovered)
  assert.equal(result.created.length, 1)
  assert.equal(result.duplicates.length, 1)
  assert.equal(result.duplicates[0].reason, 'content')
})

test('重新扫描保留改写、开关与删除标记，不生成重复便签', () => {
  const state = normalizeSourceState(null)
  const base = [
    {
      key: 'sys:harness:identity', type: 'system', title: 'harness:identity', body: '你是助手',
      origin: { kind: 'kernel', name: '内核' }, meta: { section: 'harness:identity' },
    },
    {
      key: 'tool:bash', type: 'tool', title: 'bash', body: '运行命令',
      origin: { kind: 'kernel', name: '内核' }, meta: { paramsBytes: 10 },
    },
  ]
  mergeSourceNotes(state, base)
  state.notes['sys:harness:identity'].body = '你是严格的助手'
  state.notes['sys:harness:identity'].edited = true
  state.notes['sys:harness:identity'].enabled = false
  state.notes['tool:bash'].deleted = true

  const again = mergeSourceNotes(state, base)
  assert.equal(again.created.length, 0)
  assert.equal(state.notes['sys:harness:identity'].body, '你是严格的助手')
  assert.equal(state.notes['sys:harness:identity'].enabled, false)
  assert.equal(state.notes['tool:bash'].deleted, true)
  assert.equal(Object.keys(state.notes).length, 2)
})

test('install 重新加载 sources.json 能继承上一次的开关', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-sources-'))
  try {
    const file = join(dir, 'sources.json')
    const first = createSourceStore({ file })
    await first.load()
    await first.merge([{
      key: 'tool:bash', type: 'tool', title: 'bash', body: '运行命令',
      origin: { kind: 'kernel', name: '内核' }, meta: {},
    }])
    await first.toggle('tool:bash', false)

    const second = createSourceStore({ file })
    const loaded = await second.load()
    assert.equal(loaded.notes, 1)
    assert.equal(second.get('tool:bash').body, '运行命令')
    const summary = await second.merge([{
      key: 'tool:bash', type: 'tool', title: 'bash', body: '运行命令',
      origin: { kind: 'kernel', name: '内核' }, meta: {},
    }])
    assert.equal(summary.created, 0)
    assert.equal(second.get('tool:bash').enabled, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('系统与工具便签不能删除；关闭状态在重扫后保留', async () => {
  const state = normalizeSourceState(null)
  const store = createSourceStore({ file: join(tmpdir(), 'pm-never-' + Math.random() + '.json') })
  // 直接给 store 注入状态：用 merge 建一条内核与一条插件。
  await store.merge([
    { key: 'sys:harness:identity', type: 'system', title: 'harness:identity', body: '身份', origin: { kind: 'kernel', name: '内核' }, meta: { section: 'harness:identity' } },
    { key: 'sys:demo:extra', type: 'system', title: 'demo:extra', body: '插件段', origin: { kind: 'plugin', name: 'demo-plugin' }, meta: { section: 'demo:extra' } },
  ])
  await assert.rejects(() => store.remove('sys:harness:identity'), /内核级便签不可删除/)
  await assert.rejects(() => store.remove('sys:demo:extra'), /只能禁用/)
  await store.toggle('sys:demo:extra', false)
  assert.equal(store.get('sys:demo:extra').enabled, false)
  const summary = await store.merge([
    { key: 'sys:demo:extra', type: 'system', title: 'demo:extra', body: '插件段', origin: { kind: 'plugin', name: 'demo-plugin' }, meta: { section: 'demo:extra' } },
  ])
  assert.equal(summary.created, 0)
  assert.equal(store.get('sys:demo:extra').enabled, false)
  state.notes = {}
})

test('系统提示词：关闭即移除，旧改写不再进入装配，complete 段不动', () => {
  const state = normalizeSourceState({
    notes: {
      'sys:a': { type: 'system', title: 'a', body: '关闭我', original: '关闭我', origin: { kind: 'kernel', name: '内核' }, enabled: false, meta: { section: 'a' } },
      'sys:b': { type: 'system', title: 'b', body: '改过的 B', original: 'B', origin: { kind: 'plugin', name: 'demo' }, enabled: true, meta: { section: 'b' } },
      'sys:c': { type: 'system', title: 'c', body: '改过的 C', original: 'C', origin: { kind: 'kernel', name: '内核' }, enabled: true, meta: { section: 'c', complete: true } },
      'sys:custom:x': { type: 'system', title: '补充', body: '追加段', original: '', origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { section: 'pm:extra', manual: true, order: 10200 } },
    },
  })
  const assembly = {
    sections: [
      { name: 'a', order: 1, text: '关闭我', interpolate: false },
      { name: 'b', order: 2, text: 'B', interpolate: false },
    ],
  }
  const out = applySourceAssembly(assembly, state)
  assert.equal(out.sections.some((section) => section.name === 'a'), false)
  assert.equal(out.sections.find((section) => section.name === 'b').text, 'B', '旧改写保留在库里但不再替换系统段')
  const completeOnly = applySourceAssembly({ sections: [{ name: 'c', text: 'C', complete: true }] }, state)
  assert.deepEqual(completeOnly.sections.map((section) => section.text), ['C'], 'complete 段时整轮不改')
})

test('工作区指令：关闭一节、改写一节，渲染结果保留其他节', () => {
  const parts = splitInstructionText(agentText)
  const state = normalizeSourceState({
    notes: {
      ['ins:c:/w/agents.md#0:0']: {
        type: 'instructions', title: parts[0].title, body: parts[0].body, original: parts[0].body,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path: 'C:/w/AGENTS.md', display: 'AGENTS.md', index: 0 },
      },
      ['ins:c:/w/agents.md#0:1']: {
        type: 'instructions', title: parts[1].title, body: parts[1].body, original: parts[1].body,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path: 'C:/w/AGENTS.md', display: 'AGENTS.md', index: 1 },
      },
      ['ins:c:/w/agents.md#0:2']: {
        type: 'instructions', title: parts[2].title, body: '## 测试\n\n只跑单测。\n', original: parts[2].body,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path: 'C:/w/AGENTS.md', display: 'AGENTS.md', index: 2 },
      },
    },
  })
  const files = [{ path: 'C:/w/AGENTS.md', name: 'AGENTS.md', display: 'AGENTS.md', exists: true, text: agentText }]
  assert.equal(hasInstructionOverrides(files, state), true)
  const assembled = assembleInstructionFiles(files, state)
  assert.equal(assembled[0].text.includes('运行 node scripts/build.mjs'), false, '关闭的构建节不出现')
  assert.equal(assembled[0].text.includes('只跑单测'), true, '改写的测试节出现')
  assert.equal(assembled[0].text.includes('总则：先读再改。'), true, '其他节保留')
  const rendered = renderSourceInstructions(files, state)
  assert.equal(rendered.overridden, true)
  assert.equal(rendered.text.includes('只跑单测'), true)
})

test('listSourceNotes 按来源与类型统计，内核标记不可删', () => {
  const state = normalizeSourceState({
    notes: {
      'sys:a': { type: 'system', title: 'a', body: 'A', original: 'A', origin: { kind: 'kernel', name: '内核' }, meta: { section: 'a' } },
      'sys:b': { type: 'system', title: 'b', body: 'B', original: 'B', origin: { kind: 'plugin', name: 'demo-plugin' }, meta: { section: 'b' } },
      'tool:c': { type: 'tool', title: 'c', body: 'C', original: 'C', origin: { kind: 'kernel', name: '内核' }, meta: {} },
    },
  })
  const listed = listSourceNotes(state)
  assert.equal(listed.counts.all, 3)
  assert.equal(listed.counts.kernel, 2)
  assert.equal(listed.counts.plugin, 1)
  assert.equal(listed.counts.system, 2)
  assert.equal(listed.counts.tool, 1)
  const kernel = listed.notes.find((row) => row.key === 'sys:a')
  assert.equal(kernel.locked, true)
  assert.equal(kernel.deletable, false)
  const plugin = listed.notes.find((row) => row.key === 'sys:b')
  assert.equal(plugin.locked, false)
  assert.equal(plugin.deletable, false, '系统段只能禁用，不能删除')
  assert.equal(plugin.editable, false, '系统段只能禁用，不能改写')
})

test('旧库内核段被插件名污染：基线修回内核，改写后旗标显示插件但仍不可删', async () => {
  const state = normalizeSourceState({
    notes: {
      'sys:deployment:persona-prefix': {
        type: 'system',
        title: 'deployment:persona-prefix',
        body: '被本插件改写的正文',
        original: '内核原文',
        origin: { kind: 'plugin', name: 'deepseek-plastic-memories', detail: 'D:/plugins/pm' },
        enabled: true,
        meta: { section: 'deployment:persona-prefix' },
      },
    },
  })
  const listed = listSourceNotes(state, { selfName: 'deepseek-plastic-memories' })
  const row = listed.notes[0]
  assert.equal(row.baseOrigin.kind, 'kernel')
  assert.equal(row.origin.kind, 'plugin')
  assert.equal(row.origin.name, 'deepseek-plastic-memories')
  assert.equal(row.locked, true)
  assert.equal(row.deletable, false)
  assert.equal(listed.counts.unused, 0)
})

test('2.3.2 早期把污染名写进 baseOrigin 时也能修回内核', () => {
  const state = normalizeSourceState({
    notes: {
      'sys:deployment:persona-prefix': {
        type: 'system',
        title: 'deployment:persona-prefix',
        body: '被改写的正文',
        original: '内核原文',
        origin: { kind: 'plugin', name: 'deepseek-plastic-memories', detail: 'D:/plugins/pm' },
        baseOrigin: { kind: 'plugin', name: 'deepseek-plastic-memories', detail: 'D:/plugins/pm' },
        enabled: true,
        meta: { section: 'deployment:persona-prefix' },
      },
    },
  })
  const row = listSourceNotes(state, { selfName: 'deepseek-plastic-memories' }).notes[0]
  assert.equal(row.baseOrigin.kind, 'kernel')
  assert.equal(row.locked, true)
  assert.equal(row.deletable, false)
})

test('基线已被污染但 origin 已扫回内核时，仍按内核锁住', () => {
  const state = normalizeSourceState({
    notes: {
      'sys:deployment:persona-prefix': {
        type: 'system',
        title: 'deployment:persona-prefix',
        body: '被改写的正文',
        original: '内核原文',
        origin: { kind: 'kernel', name: 'dsh-system-prompt', detail: '@deepseek-ai/dsh-system-prompt' },
        baseOrigin: { kind: 'plugin', name: 'deepseek-plastic-memories', detail: 'D:/plugins/pm' },
        enabled: true,
        meta: { section: 'deployment:persona-prefix' },
      },
    },
  })
  const row = listSourceNotes(state, { selfName: 'deepseek-plastic-memories' }).notes[0]
  assert.equal(row.baseOrigin.kind, 'kernel')
  assert.equal(row.locked, true)
  assert.equal(row.deletable, false)
})

test('真实第三方插件提供的 sys: 段不会被误判为内核', () => {
  const state = normalizeSourceState({
    notes: {
      'sys:deployment:persona-prefix': {
        type: 'system',
        title: 'deployment:persona-prefix',
        body: '第三方正文',
        original: '第三方正文',
        origin: { kind: 'plugin', name: 'deepseek-plastic-memories-exporter', detail: 'D:/plugins/exporter' },
        enabled: true,
        meta: { section: 'deployment:persona-prefix' },
      },
    },
  })
  const row = listSourceNotes(state, { selfName: 'deepseek-plastic-memories' }).notes[0]
  assert.equal(row.baseOrigin.kind, 'plugin')
  assert.equal(row.baseOrigin.name, 'deepseek-plastic-memories-exporter')
  assert.equal(row.locked, false)
  assert.equal(row.deletable, false, '第三方系统段也只能禁用')
})

test('人设页改写继承为来源便签，但继承后只允许开关', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-machine-inherit-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.load()
    await store.importMachine({
      sections: {
        'deployment:persona-prefix': { text: '自定义人设', enabled: true, base: '默认人设' },
      },
      extra: { text: '补充一句', enabled: true },
    })
    assert.equal(store.get('sys:deployment:persona-prefix').body, '自定义人设')
    assert.equal(store.get('sys:custom:machine-prompt').body, '补充一句')
    await assert.rejects(() => store.update('sys:deployment:persona-prefix', { body: '来源页改的' }), /只读/)
    assert.equal(store.get('sys:deployment:persona-prefix').body, '自定义人设', '旧正文保留，不再允许改写')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('不同标题撞上同一 slug 时，旧删除标记在新版本会复活', () => {
  const path = 'C:/w/AGENTS.md'
  const oldKey = 'ins:c:/w/agents.md#0:old'
  const state = normalizeSourceState({
    notes: {
      [oldKey]: {
        type: 'instructions', title: 'Old', body: '# Old\n\n旧正文\n', original: '# Old\n\n旧正文\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: true, deleted: true,
        meta: { path, index: 0 },
      },
    },
  })
  const discovered = [
    {
      key: 'ins:c:/w/agents.md#0:old', type: 'instructions', title: 'OLD',
      body: '# OLD\n\n新正文\n', origin: { kind: 'custom', name: '自定义' },
      meta: { path, index: 0 },
    },
    {
      key: 'ins:c:/w/agents.md#1:old', type: 'instructions', title: 'Old',
      body: '# Old\n\n旧正文\n', origin: { kind: 'custom', name: '自定义' },
      meta: { path, index: 1 },
    },
  ]
  mergeSourceNotes(state, discovered)
  assert.equal(state.notes['ins:c:/w/agents.md#0:old'].title, 'OLD')
  assert.equal(state.notes['ins:c:/w/agents.md#0:old'].deleted, false, '旧墓碑复活，新节可见')
  assert.equal(state.notes['ins:c:/w/agents.md#1:old'].title, 'Old')
  assert.equal(state.notes['ins:c:/w/agents.md#1:old'].deleted, false, '扫描出的便签不再允许删除')
})

test('同一 key 落到两节且正文不同时，后一节不会被当成重复丢掉', () => {
  const path = 'C:/w/AGENTS.md'
  const key = 'ins:c:/w/agents.md#0:old'
  const state = normalizeSourceState(null)
  const discovered = [
    {
      key, type: 'instructions', title: 'Old', body: '# Old\n\n第一节\n',
      origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 0 },
    },
    {
      key, type: 'instructions', title: 'Old', body: '# Old\n\n第二节\n',
      origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 1 },
    },
  ]
  const result = mergeSourceNotes(state, discovered)
  const rows = Object.values(state.notes).filter((note) => note.title === 'Old')
  assert.equal(rows.length, 2, '两节各自一张')
  assert.equal(result.duplicates.length, 0)
  assert.equal(rows.some((note) => note.body.includes('第二节')), true)
})

test('旧墓碑前移后，新增的同名节仍能独立建便签', () => {
  const path = 'C:/w/AGENTS.md'
  const oldKey = 'ins:c:/w/agents.md#0:old'
  const state = normalizeSourceState({
    notes: {
      [oldKey]: {
        type: 'instructions', title: 'Old', body: '# Old\n\n旧正文\n', original: '# Old\n\n旧正文\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: true, deleted: true,
        gravestoneText: '# Old\n\n旧正文\n',
        meta: { path, index: 0 },
      },
    },
  })
  const discovered = [
    {
      key: 'ins:c:/w/agents.md#0:old', type: 'instructions', title: 'Old',
      body: '# Old\n\n新加的同名小节\n', origin: { kind: 'custom', name: '自定义' },
      meta: { path, index: 0 },
    },
    {
      key: 'ins:c:/w/agents.md#1:old', type: 'instructions', title: 'Old',
      body: '# Old\n\n旧正文\n', origin: { kind: 'custom', name: '自定义' },
      meta: { path, index: 1 },
    },
  ]
  mergeSourceNotes(state, discovered)
  const rows = Object.values(state.notes).filter((note) => note.title === 'Old')
  assert.equal(rows.length, 2, '新节与旧墓碑各自一张')
  assert.equal(rows.some((note) => note.body.includes('新加的同名小节') && note.deleted !== true), true, '新节可独立编辑')
  assert.equal(rows.some((note) => note.body.includes('旧正文') && note.deleted !== true), true, '旧节复活')
})

test('外部插入标题导致索引移位，旧墓碑复活并跟着原文认领', () => {
  const path = 'C:/w/AGENTS.md'
  const oldKey = 'ins:c:/w/agents.md#0:旧节'
  const state = normalizeSourceState({
    notes: {
      [oldKey]: {
        type: 'instructions', title: '旧节', body: '# 旧节\n\n旧正文\n', original: '# 旧节\n\n旧正文\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: true, deleted: true,
        meta: { path, index: 0 },
      },
    },
  })
  const discovered = [{
    key: 'ins:c:/w/agents.md#1:旧节', type: 'instructions', title: '旧节',
    body: '# 旧节\n\n旧正文\n', origin: { kind: 'custom', name: '自定义' },
    meta: { path, index: 1 },
  }]
  mergeSourceNotes(state, discovered)
  assert.equal(state.notes[oldKey].deleted, false, '历史墓碑在重扫时复活')
  assert.equal(Object.values(state.notes).filter((note) => note.title === '旧节').length, 1, '不新建重复便签')
})

test('文件从整篇变成有标题小节时，过期 #0:all 会被清掉并把标签转给第一节', () => {
  const path = 'C:/w/AGENTS.md'
  const oldKey = 'ins:c:/w/agents.md#0:all'
  const state = normalizeSourceState({
    notes: {
      [oldKey]: {
        type: 'instructions', title: '全文', body: '回答时先给结论。\n', original: '回答时先给结论。\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: true,
        meta: { path, index: 0, label: '我的总则', tagOrder: 2 },
      },
    },
  })
  const discovered = [
    {
      key: 'ins:c:/w/agents.md#0:preface', type: 'instructions', title: '（前言）',
      body: '回答时先给结论。\r\n', origin: { kind: 'custom', name: '自定义' },
      meta: { path, index: 0, level: 0 },
    },
    {
      key: 'ins:c:/w/agents.md#1:测试', type: 'instructions', title: '测试',
      body: '## 测试\r\n\r\n只跑单测。\r\n', origin: { kind: 'custom', name: '自定义' },
      meta: { path, index: 1, level: 2 },
    },
  ]
  mergeSourceNotes(state, discovered)
  assert.equal(state.notes[oldKey], undefined, '整篇快照不能继续留在项目页')
  assert.equal(state.notes['ins:c:/w/agents.md#0:preface'].meta.label, '我的总则', '用户改过的标签转给第一节')
  assert.equal(state.notes['ins:c:/w/agents.md#0:preface'].meta.tagOrder, 2, '拼接顺序也一起转')

  // 反方向：标题被删掉，文件又变回整篇；旧小节不能再以“当前未出现”留在项目页。
  mergeSourceNotes(state, [{
    key: 'ins:c:/w/agents.md#0:all', type: 'instructions', title: '全文',
    body: '回答时先给结论。\r\n\r\n## 测试\r\n\r\n只跑单测。\r\n', origin: { kind: 'custom', name: '自定义' },
    meta: { path, index: 0, level: 0 },
  }])
  assert.ok(state.notes['ins:c:/w/agents.md#0:all'], '应以整篇快照为准')
  assert.equal(state.notes['ins:c:/w/agents.md#0:preface'], undefined, '旧前言不能残留')
  assert.equal(state.notes['ins:c:/w/agents.md#1:测试'], undefined, '旧小节不能残留')
})


test('旧人设只搬一次，且搬入后不能被恢复原文抹掉', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-machine-once-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.load()
    await store.importMachine({
      sections: { 'deployment:persona-prefix': { text: 'OLD', enabled: true, base: 'BASE' } },
      extra: { text: 'OLD EXTRA', enabled: true },
    })
    await assert.rejects(() => store.update('sys:deployment:persona-prefix', { body: 'BASE' }), /只读/)
    await assert.rejects(() => store.reset('sys:deployment:persona-prefix', 'm1'), /只读/)
    await store.importMachine({
      sections: { 'deployment:persona-prefix': { text: 'OLD', enabled: true, base: 'BASE' } },
      extra: { text: 'OLD EXTRA', enabled: true },
    })
    assert.equal(store.get('sys:deployment:persona-prefix').body, 'OLD', '系统段正文不再可改')
    assert.equal(store.get('sys:custom:machine-prompt').body, 'OLD EXTRA', '补充段也只搬一次')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工作区指令以当前磁盘正文为底稿，只叠加便签的改写与关闭', () => {
  const parts = splitInstructionText(agentText)
  const state = normalizeSourceState({
    notes: {
      ['ins:c:/w/agents.md#0:0']: {
        type: 'instructions', title: parts[0].title, body: parts[0].body, original: parts[0].body,
        origin: { kind: 'custom', name: '自定义' }, enabled: false,
        meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
      ['ins:c:/w/agents.md#0:1']: {
        type: 'instructions', title: parts[1].title, body: parts[1].body, original: parts[1].body,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path: 'C:/w/AGENTS.md', index: 1 },
      },
      ['ins:c:/w/agents.md#0:2']: {
        type: 'instructions', title: parts[2].title, body: '## 测试\n\n只跑单测。\n', original: parts[2].body,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path: 'C:/w/AGENTS.md', index: 2 },
      },
    },
  })
  const diskText = '# 新增\n\n新插入的一节。\n\n' + agentText.replace('运行 node scripts/build.mjs。', '运行 node scripts/build-v2.mjs。')
  const files = [{ path: 'C:/w/AGENTS.md', name: 'AGENTS.md', display: 'AGENTS.md', exists: true, text: diskText }]
  const assembled = assembleInstructionFiles(files, state)
  assert.match(assembled[0].text, /新插入的一节/, '外部插到最前面的新节不能被旧序号便签藏掉')
  assert.doesNotMatch(assembled[0].text, /总则：先读再改/, '被关掉的旧节不进入注入')
  assert.match(assembled[0].text, /build-v2/, '未被便签覆盖的小节跟当前磁盘')
  assert.match(assembled[0].text, /只跑单测/, '被改写的节仍用便签正文')
})

test('来源库写盘失败会回滚内存，不留下假保存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-rollback-'))
  try {
    // 把 sources.json 指到一个已存在的目录：rename 必然失败。
    const store = createSourceStore({ file: dir })
    await assert.rejects(
      () => store.create({ type: 'instructions', path: 'C:/w/AGENTS.md', title: '新段', body: '正文', modeId: 'm1' }),
      /EISDIR|EPERM|ENOTDIR|EACCES|EEXIST/,
    )
    assert.equal(store.list().notes.length, 0, '失败后内存里没有半张便签')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('手动建的 AGENTS.md 标签移除是硬删除，不留可恢复副本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-hard-delete-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const note = await store.create({ type: 'instructions', path: 'C:/w/AGENTS.md', title: '测试标签', body: '只跑单测', modeId: 'm1' })
    assert.equal(store.list().notes.length, 1)
    await store.remove(note.key, 'm1')
    assert.equal(store.get(note.key), null, '手建便签直接从库里删掉')
    assert.equal(store.list().notes.length, 0, '列表里不再出现')
    await assert.rejects(() => store.restore(note.key, 'm1'), /删除是彻底的|没有这张/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('扫描出来的 AGENTS.md 小节不可删除，历史墓碑重扫后复活', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-native-undeletable-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const entry = {
      key: 'ins:c:/w/agents.md#0:旧节', type: 'instructions', title: '旧节', body: '# 旧节\n\n旧正文\n',
      origin: { kind: 'custom', name: '自定义' },
      meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 0 },
    }
    await store.merge([entry])
    const key = 'ins:c:/w/agents.md#0:旧节'
    await assert.rejects(() => store.remove(key, 'm1'), /原生便签不可删除|原生.*不可删除/, '扫描出的原生便签没有删除入口')
    assert.ok(store.get(key), '删除失败后便签还在')

    // 旧版本留下的墓碑：升级后一重扫就复活，并保留磁盘原文。旧版删除还会把
    // 开关一起关掉，所以这里连开关也设成关闭，验证迁移会一并恢复。
    store.state().notes[key].deleted = true
    store.state().notes[key].gravestoneText = '# 旧节\n\n旧正文\n'
    store.state().notes[key].defaultEnabled = false
    store.state().notes[key].enabled = false
    store.state().notes[key].enabledByMode = { m1: false }
    store.state().notes[key].missing = true
    store.state().notes[key].body = '# 旧节\n\n删除前的改写\n'
    store.state().notes[key].meta.label = '旧标签'
    store.state().notes[key].meta.tagOrder = 1
    const beforeRescan = [{ path: 'C:/w/AGENTS.md', text: '# 旧节\n\n旧正文\n', exists: true }]
    const immediate = assembleInstructionFiles(beforeRescan, store.state(), 'm1')
    assert.match(immediate[0].text, /旧正文/, '还没重扫也不能显示空')
    assert.doesNotMatch(immediate[0].text, /删除前的改写|旧标签/, '旧墓碑的改写、改名、排序都不生效')
    assert.equal(hasInstructionOverrides(beforeRescan, store.state(), 'm1'), false, '旧墓碑不算覆盖')
    const summary = await store.merge([entry])
    assert.equal(summary.created, 0, '重扫不能再生第二张')
    assert.equal(store.get(key).deleted, false, '墓碑被清掉')
    assert.equal(store.get(key).defaultEnabled, true, '旧版删除附带的关闭也恢复')
    assert.equal(store.get(key).enabledByMode.m1, undefined, '预设级关闭不再压住原文')
    assert.equal(store.get(key).body, '# 旧节\n\n旧正文\n', '正文回到本次扫描')
    assert.equal(store.get(key).meta.label, undefined, '旧标签不再沿用')
    assert.equal(store.get(key).meta.tagOrder, undefined, '旧排序不再沿用')
    assert.equal(store.list().notes.length, 1, '列表里重新出现')

    const files = [{ path: 'C:/w/AGENTS.md', text: '# 旧节\n\n旧正文\n', exists: true }]
    const out = assembleInstructionFiles(files, store.state(), 'm1')
    assert.match(out[0].text, /旧正文/, '原文回到注入里')
    assert.equal(hasInstructionOverrides(files, store.state(), 'm1'), false, '没改写也没关闭，不按覆盖处理')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('相同前缀的小节按区间定位，不会高亮到前一节', () => {
  const text = '# 甲\n\n前缀相同\n\n# 乙\n\n相同\n'
  const parts = splitInstructionText(text)
  const entries = parts.map((part, index) => ({
    key: 'ins:c:/w/agents.md#' + index + ':' + part.slug,
    type: 'instructions', title: part.title, body: part.body,
    origin: { kind: 'custom', name: '自定义' },
    meta: { path: 'C:/w/AGENTS.md', scope: 'project', index },
  }))
  const state = normalizeSourceState(null)
  mergeSourceNotes(state, entries)
  const files = assembleInstructionFiles([{ path: 'C:/w/AGENTS.md', display: 'AGENTS.md', exists: true, text }], state)
  const rendered = renderSourceInstructions(files, state, '')
  assert.equal(rendered.spans.length, 2)
  assert.equal(rendered.text.slice(rendered.spans[0].start, rendered.spans[0].end).trimEnd(), '# 甲\n\n前缀相同')
  assert.equal(rendered.text.slice(rendered.spans[1].start, rendered.spans[1].end).trimEnd(), '# 乙\n\n相同')
})

test('停用旧节后在同名前插入新节，新节不会被旧停用便签顶掉', () => {
  const path = 'C:/w/AGENTS.md'
  const old = '# Old\n\n旧正文\n'
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body: old, original: old,
        origin: { kind: 'custom', name: '自定义' }, enabled: false,
        meta: { path, index: 0 },
      },
    },
  })
  const text = '# Old\n\n新插入的同名节\n\n# Old\n\n旧正文\n'
  const files = assembleInstructionFiles([{ path, display: 'AGENTS.md', exists: true, text }], state, 'm1')
  const rendered = renderSourceInstructions(files, state, 'm1')
  assert.ok(rendered.text.includes('新插入的同名节'), '新节照常进入正文')
  assert.equal(rendered.text.includes('旧正文'), false, '旧停用节仍被隐藏')
})

test('同文同名两节按原序号消歧，停用第一节后只保留第二节', () => {
  const path = 'C:/w/AGENTS.md'
  const text = '# Old\n\n同一段正文\n\n# Old\n\n同一段正文\n'
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body: '# Old\n\n同一段正文\n', original: '# Old\n\n同一段正文\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: false,
        meta: { path, index: 0 },
      },
      'ins:c:/w/agents.md#1:old': {
        type: 'instructions', title: 'Old', body: '# Old\n\n同一段正文\n', original: '# Old\n\n同一段正文\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: true,
        meta: { path, index: 1 },
      },
    },
  })
  const files = assembleInstructionFiles([{ path, display: 'AGENTS.md', exists: true, text }], state, 'm1')
  const rendered = renderSourceInstructions(files, state, 'm1')
  assert.equal((rendered.text.match(/同一段正文/g) || []).length, 1, '停用一节后只发一节')
})

test('前面插入两个异名节后，同名同文组仍按组内顺序配对', () => {
  const path = 'C:/w/AGENTS.md'
  const body = '# Old\n\n同一段正文\n'
  const text = '# 新一\n\n一\n\n# 新二\n\n二\n\n' + body + '\n' + body
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body, original: body,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path, index: 0 },
      },
      'ins:c:/w/agents.md#1:old': {
        type: 'instructions', title: 'Old', body, original: body,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path, index: 1 },
      },
    },
  })
  const files = assembleInstructionFiles([{ path, display: 'AGENTS.md', exists: true, text }], state, 'm1')
  const rendered = renderSourceInstructions(files, state, 'm1')
  assert.equal((rendered.text.match(/同一段正文/g) || []).length, 1, '停用一节后只发一节')
  assert.ok(rendered.text.includes('新一') && rendered.text.includes('新二'))
})

test('同标题下混入异文小节时，同文组仍按相对顺序配对', () => {
  const path = 'C:/w/AGENTS.md'
  const same = '# Old\n\n同一段正文\n'
  const other = '# Old\n\n另一段正文\n'
  const text = '# 新一\n\n一\n\n# 新二\n\n二\n\n' + same + '\n' + same + '\n' + other
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body: same, original: same,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path, index: 0 },
      },
      'ins:c:/w/agents.md#1:old': {
        type: 'instructions', title: 'Old', body: same, original: same,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path, index: 1 },
      },
      'ins:c:/w/agents.md#2:old': {
        type: 'instructions', title: 'Old', body: other, original: other,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path, index: 2 },
      },
    },
  })
  const files = assembleInstructionFiles([{ path, display: 'AGENTS.md', exists: true, text }], state, 'm1')
  const rendered = renderSourceInstructions(files, state, 'm1')
  assert.equal((rendered.text.match(/同一段正文/g) || []).length, 1, '停用一节后只发一节')
  assert.equal(rendered.text.includes('另一段正文'), true, '异文小节不受同文组影响')
})

test('重扫前插两个异名节时，同名同文便签按组内顺序复用', () => {
  const path = 'C:/w/AGENTS.md'
  const body = '# Old\n\n同一段正文\n'
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body, original: body,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path, index: 0 },
      },
      'ins:c:/w/agents.md#1:old': {
        type: 'instructions', title: 'Old', body, original: body,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path, index: 1 },
      },
    },
  })
  const discovered = [
    { key: 'ins:c:/w/agents.md#0:new1', type: 'instructions', title: '新一', body: '# 新一\n\n一\n', origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 0 } },
    { key: 'ins:c:/w/agents.md#1:new2', type: 'instructions', title: '新二', body: '# 新二\n\n二\n', origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 1 } },
    { key: 'ins:c:/w/agents.md#2:old', type: 'instructions', title: 'Old', body, origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 2 } },
    { key: 'ins:c:/w/agents.md#3:old', type: 'instructions', title: 'Old', body, origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 3 } },
  ]
  const result = mergeSourceNotes(state, discovered)
  const rows = Object.values(state.notes).filter((note) => note.title === 'Old')
  assert.equal(rows.length, 2, '两张旧便签都复用，没有新建第三张')
  assert.equal(rows[0].enabled, false, '停用状态留在第一节')
  assert.equal(result.created.includes('ins:c:/w/agents.md#2:old'), false)
  assert.equal(result.created.includes('ins:c:/w/agents.md#3:old'), false)
})

test('同名前插异文节时不会覆盖预配对的第一张停用便签', () => {
  const path = 'C:/w/AGENTS.md'
  const same = '# Old\n\n同一段正文\n'
  const other = '# Old\n\n新插入的异文\n'
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body: same, original: same,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path, index: 0 },
      },
      'ins:c:/w/agents.md#1:old': {
        type: 'instructions', title: 'Old', body: same, original: same,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path, index: 1 },
      },
    },
  })
  const discovered = [
    { key: 'ins:c:/w/agents.md#0:old', type: 'instructions', title: 'Old', body: other, origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 0 } },
    { key: 'ins:c:/w/agents.md#1:old', type: 'instructions', title: 'Old', body: same, origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 1 } },
    { key: 'ins:c:/w/agents.md#2:old', type: 'instructions', title: 'Old', body: same, origin: { kind: 'custom', name: '自定义' }, meta: { path, index: 2 } },
  ]
  mergeSourceNotes(state, discovered)
  const rows = Object.values(state.notes).filter((note) => note.title === 'Old')
  assert.equal(rows.length, 3, '新异文节另建一张，两张旧便签保留')
  assert.equal(rows.some((note) => note.body.includes('新插入的异文')), true)
  assert.equal(rows.filter((note) => note.body.includes('同一段正文')).length, 2)
  assert.equal(rows.some((note) => note.body.includes('同一段正文') && note.enabled === false), true, '停用状态还在')
})

test('A、A、B 三节停用 A1 和 B 后前插 X，X 不继承 B 的停用状态', () => {
  const path = 'C:/w/AGENTS.md'
  const a = '# Old\n\nA\n'
  const b = '# Old\n\nB\n'
  const x = '# Old\n\nX\n'
  const text = x + '\n' + a + '\n' + a + '\n' + b
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:old': {
        type: 'instructions', title: 'Old', body: a, original: a,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path, index: 0 },
      },
      'ins:c:/w/agents.md#1:old': {
        type: 'instructions', title: 'Old', body: a, original: a,
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path, index: 1 },
      },
      'ins:c:/w/agents.md#2:old': {
        type: 'instructions', title: 'Old', body: b, original: b,
        origin: { kind: 'custom', name: '自定义' }, enabled: false, meta: { path, index: 2 },
      },
    },
  })
  const files = assembleInstructionFiles([{ path, display: 'AGENTS.md', exists: true, text }], state, 'm1')
  const rendered = renderSourceInstructions(files, state, 'm1')
  assert.ok(rendered.text.includes('X'), '新节可见')
  assert.equal((rendered.text.match(/\nA\n/g) || []).length, 1, '只保留启用的一段 A')
  assert.equal(rendered.text.includes('\nB\n'), false, '停用的 B 仍隐藏')
})

test('只换位时也按小节分隔重拼，最后一节不会和下一节标题粘连', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-reorder-'))
  try {
    const text = '# 甲\n\n甲正文\n\n# 乙\n\n乙正文'
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.merge([
      { key: 'ins:c:/w/agents.md#0:甲', type: 'instructions', title: '甲', body: '# 甲\n\n甲正文\n', origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 0 } },
      { key: 'ins:c:/w/agents.md#1:乙', type: 'instructions', title: '乙', body: '# 乙\n\n乙正文', origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 1 } },
    ])
    await store.moveInstruction('ins:c:/w/agents.md#1:乙', 'ins:c:/w/agents.md#0:甲', 'before')
    const files = assembleInstructionFiles([{ path: 'C:/w/AGENTS.md', display: 'AGENTS.md', exists: true, text }], store.state(), 'm1')
    assert.equal(files[0].text, '# 乙\n\n乙正文\n\n# 甲\n\n甲正文\n', '换位后仍以小节分隔符拼接')
    assert.doesNotMatch(files[0].text, /乙正文# 甲/, '最后一节无末尾换行也不能粘住下一节标题')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工作区指令回执带上便签区间，发送页才能逐节高亮', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-spans-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const text = '# 规则\n\n总则：先读再改。\n'
    await store.merge([{
      key: 'ins:c:/w/agents.md#0:规则', type: 'instructions', title: '规则', body: text,
      origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 0 },
    }])
    const files = [{ path: 'C:/w/AGENTS.md', display: 'AGENTS.md', label: '项目根', scope: 'project', depth: 1, exists: true, text }]
    const rendered = renderSourceInstructions(files, store.state(), 'm1')
    assert.equal(rendered.spans.length, 1, '一节一个区间')
    assert.equal(rendered.text.slice(rendered.spans[0].start, rendered.spans[0].end), text)

    const override = createInstructionOverride({ store })
    const effective = override.effective(files, 'm1')
    assert.equal(effective.spans.length, 1, 'override.effective 不能把区间吞掉')
    assert.equal(effective.text.slice(effective.spans[0].start, effective.spans[0].end), text)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('同一文件两节同名标题各用各的便签，删一节不连坐另一节', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-duplicate-title-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const text = '# 重复\n\n第一段\n\n# 重复\n\n第二段\n'
    const entries = [
      {
        key: 'ins:c:/w/agents.md#0:重复', type: 'instructions', title: '重复', body: '# 重复\n\n第一段\n',
        origin: { kind: 'custom', name: '自定义' },
        meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 0 },
      },
      {
        key: 'ins:c:/w/agents.md#1:重复', type: 'instructions', title: '重复', body: '# 重复\n\n第二段\n',
        origin: { kind: 'custom', name: '自定义' },
        meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 1 },
      },
    ]
    await store.merge(entries)
    assert.equal(store.list({ modeId: 'm1' }).notes.length, 2, '两节同名也要各有便签')
    await store.toggle('ins:c:/w/agents.md#0:重复', false, 'm1')
    const files = [{ path: 'C:/w/AGENTS.md', text, exists: true }]
    const out = assembleInstructionFiles(files, store.state(), 'm1')
    assert.doesNotMatch(out[0].text, /第一段/, '关掉的是第一节')
    assert.match(out[0].text, /第二段/, '同名第二节不能被连坐隐藏')
    assert.ok(hasInstructionOverrides(files, store.state(), 'm1'))

    // 在两节之前再插入一个不同标题的节：序号整体后移，仍要按原文认领。
    const shifted = [
      {
        key: 'ins:c:/w/agents.md#0:新增', type: 'instructions', title: '新增', body: '# 新增\n\n新插入\n',
        origin: { kind: 'custom', name: '自定义' },
        meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 0 },
      },
      { ...entries[0], key: 'ins:c:/w/agents.md#1:重复', meta: { ...entries[0].meta, index: 1 } },
      { ...entries[1], key: 'ins:c:/w/agents.md#2:重复', meta: { ...entries[1].meta, index: 2 } },
    ]
    await store.merge(shifted)
    const shiftedFiles = [{
      path: 'C:/w/AGENTS.md', text: '# 新增\n\n新插入\n\n' + text, exists: true,
    }]
    const shiftedOut = assembleInstructionFiles(shiftedFiles, store.state(), 'm1')
    assert.match(shiftedOut[0].text, /新插入/, '插入的新节要保留')
    assert.doesNotMatch(shiftedOut[0].text, /第一段/, '关掉的第一节不能因为序号后移复活')
    assert.match(shiftedOut[0].text, /第二段/, '第二节不能因为序号后移被藏掉')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('同名小节关第二节后前插异名节，第一节保留、第二节不复活', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-duplicate-second-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const text = '# 重复\n\n第一段\n\n# 重复\n\n第二段\n'
    const base = [
      {
        key: 'ins:c:/w/agents.md#0:重复', type: 'instructions', title: '重复', body: '# 重复\n\n第一段\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
      {
        key: 'ins:c:/w/agents.md#1:重复', type: 'instructions', title: '重复', body: '# 重复\n\n第二段\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 1 },
      },
    ]
    await store.merge(base)
    await store.toggle('ins:c:/w/agents.md#1:重复', false, 'm1')
    await store.merge([
      {
        key: 'ins:c:/w/agents.md#0:新增', type: 'instructions', title: '新增', body: '# 新增\n\n新插入\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
      { ...base[0], key: 'ins:c:/w/agents.md#1:重复', meta: { ...base[0].meta, index: 1 } },
      { ...base[1], key: 'ins:c:/w/agents.md#2:重复', meta: { ...base[1].meta, index: 2 } },
    ])
    const files = [{ path: 'C:/w/AGENTS.md', text: '# 新增\n\n新插入\n\n' + text, exists: true }]
    const out = assembleInstructionFiles(files, store.state(), 'm1')
    assert.match(out[0].text, /第一段/, '第一节仍保留')
    assert.match(out[0].text, /新插入/, '新插入的异名节要保留')
    assert.doesNotMatch(out[0].text, /第二段/, '关掉的第二节不能复活')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('同名小节关第一节后前插同名节，新节不能被旧开关连坐', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-duplicate-insert-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const text = '# 重复\n\n第一段\n\n# 重复\n\n第二段\n'
    const base = [
      {
        key: 'ins:c:/w/agents.md#0:重复', type: 'instructions', title: '重复', body: '# 重复\n\n第一段\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
      {
        key: 'ins:c:/w/agents.md#1:重复', type: 'instructions', title: '重复', body: '# 重复\n\n第二段\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 1 },
      },
    ]
    await store.merge(base)
    await store.toggle('ins:c:/w/agents.md#0:重复', false, 'm1')
    const inserted = '# 重复\n\n新插入\n'
    await store.merge([
      {
        key: 'ins:c:/w/agents.md#0:重复', type: 'instructions', title: '重复', body: inserted,
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
      { ...base[0], key: 'ins:c:/w/agents.md#1:重复', meta: { ...base[0].meta, index: 1 } },
      { ...base[1], key: 'ins:c:/w/agents.md#2:重复', meta: { ...base[1].meta, index: 2 } },
    ])
    const files = [{ path: 'C:/w/AGENTS.md', text: inserted + '\n' + text, exists: true }]
    const out = assembleInstructionFiles(files, store.state(), 'm1')
    assert.match(out[0].text, /新插入/, '新插入的同名节不能被旧开关藏掉')
    assert.doesNotMatch(out[0].text, /第一段/, '关掉的第一节不能复活')
    assert.match(out[0].text, /第二段/, '第二节仍保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AGENTS.md 标签改名与换位在重扫后保留，并按标签拼接', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-tag-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const files = [{
      path: 'C:/w/AGENTS.md', text: '# 甲\n\n甲正文\n\n# 乙\n\n乙正文\n', exists: true,
    }]
    const entries = [
      { key: 'ins:tag-a', type: 'instructions', title: '甲', body: '# 甲\n\n甲正文\n', origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 0 } },
      { key: 'ins:tag-b', type: 'instructions', title: '乙', body: '# 乙\n\n乙正文\n', origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/w/AGENTS.md', scope: 'project', index: 1 } },
    ]
    await store.merge(entries)
    await store.renameInstruction('ins:tag-a', '甲改')
    await store.moveInstruction('ins:tag-b', 'ins:tag-a', 'before')

    const rowA = store.list({ modeId: 'm1' }).notes.find((row) => row.key === 'ins:tag-a')
    assert.equal(rowA.label, '甲改')
    assert.equal(rowA.tagOrder, 2)

    await store.merge(entries)
    const again = store.get('ins:tag-a')
    assert.equal(again.meta.label, '甲改', '重扫不能抹掉标签名')
    assert.equal(again.meta.tagOrder, 2, '重扫不能抹掉拼接顺序')

    const out = assembleInstructionFiles(files, store.state(), 'm1')
    assert.ok(out[0].text.indexOf('# 乙') < out[0].text.indexOf('# 甲改'), '按 tagOrder 先乙后甲')
    assert.ok(!out[0].text.includes('# 甲\n'), '磁盘标题被标签名替换')
    assert.ok(hasInstructionOverrides(files, store.state(), 'm1'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AGENTS.md 标签可换位，tagOrder 连续写回', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-move-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    const first = await store.create({ type: 'instructions', path: 'C:/w/AGENTS.md', title: '第一段', body: '一', modeId: 'm1' })
    const second = await store.create({ type: 'instructions', path: 'C:/w/AGENTS.md', title: '第二段', body: '二', modeId: 'm1' })
    assert.notEqual(second.key, first.key)

    await store.moveInstruction(second.key, first.key, 'before')
    const state = store.state()
    assert.equal(state.notes[second.key].meta.tagOrder, 1)
    assert.equal(state.notes[first.key].meta.tagOrder, 2)

    await assert.rejects(() => store.moveInstruction('ins:missing', first.key, 'after'), /没有这张指令标签/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('手动指令块追加到目标 AGENTS.md，文件不存在也保留', () => {
  const state = normalizeSourceState({
    notes: {
      'ins:manual:abc': {
        type: 'instructions', title: '项目补充', body: '只改 src。\n', original: '',
        origin: { kind: 'custom', name: '自定义' }, defaultEnabled: true,
        enabledByMode: { m1: true },
        order: 10400,
        meta: { path: 'C:/w/AGENTS.md', display: 'AGENTS.md', scope: 'project', manual: true },
      },
    },
  })
  const files = [{ path: 'C:/w/AGENTS.md', name: 'AGENTS.md', display: 'AGENTS.md', exists: true, text: agentText }]
  const assembled = assembleInstructionFiles(files, state, 'm1')
  assert.match(assembled[0].text, /只改 src/)
  assert.match(assembled[0].text, /运行 node --test/, '原有磁盘小节仍然保留')
  assert.doesNotMatch(assembled[0].text, /## 项目补充/, '手动便签标题只给用户看，不能进注入正文')

  const missing = assembleInstructionFiles([], state, 'm1')
  assert.equal(missing.length, 0, '没有对应磁盘文件时不凭空造文件')

  // 缺文件的手动块仍然可见：paths 由调用方把便签路径并进来，而不是只看磁盘。
  const listed = listSourceNotes(state, { tools: [], paths: ['C:/w/AGENTS.md'], modeId: 'm1' })
  const row = listed.notes.find((note) => note.key === 'ins:manual:abc')
  assert.equal(row.missing, false)
  assert.equal(row.used, true)
})

test('新建工具声明已拒绝，工具只能从扫描结果里禁用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-tool-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await assert.rejects(
      () => store.create({ type: 'tool', title: 'bash', toolName: 'bash', body: '只在需要 shell 时用。', modeId: 'm1' }),
      /只读/,
    )
    assert.equal(store.state().notes['tool:bash'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工具关闭只影响写它的预设，别的预设不受影响', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-tool-mode-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.merge([{
      key: 'tool:future', type: 'tool', title: 'future', body: '运行 future',
      origin: { kind: 'kernel', name: '内核' }, meta: {},
    }])
    await store.toggle('tool:future', false, 'm1')
    assert.deepEqual([...store.toolOverrides('m1').disabled], ['future'])
    assert.equal(store.toolOverrides('m2').disabled.size, 0, 'B 没有配置过，不能把工具拉黑')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('扫描 B 工作区不会把 A 仍存在的指令小节标成 missing', () => {
  const state = normalizeSourceState({
    notes: {
      'ins:a': {
        type: 'instructions', title: 'A 节', body: 'A\n', original: 'A\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/a/AGENTS.md', display: 'A', scope: 'project', index: 0 },
      },
      'ins:b': {
        type: 'instructions', title: 'B 节', body: 'B\n', original: 'B\n',
        origin: { kind: 'custom', name: '自定义' }, meta: { path: 'C:/b/AGENTS.md', display: 'B', scope: 'project', index: 0 },
      },
    },
  })
  mergeSourceNotes(state, [], { families: { instructions: true }, paths: ['C:/b/AGENTS.md'] })
  assert.equal(state.notes['ins:a'].missing, false, 'A 不在本轮扫描范围，不能误判缺失')
  assert.equal(state.notes['ins:b'].missing, true, 'B 确实没扫到，仍要标缺失')
})

test('工具声明不能改写或删除，只能禁用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-tool-owner-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.load()
    await store.merge([{
      key: 'tool:future', type: 'tool', title: 'future', body: '运行 future',
      origin: { kind: 'kernel', name: '内核' }, meta: {},
    }])
    await assert.rejects(store.update('tool:future', { body: 'B 改写' }, 'm2'), /只读/)
    await assert.rejects(store.reset('tool:future', 'm2'), /只读/)
    await assert.rejects(store.remove('tool:future', 'm2'), /内核级便签不可删除|只能禁用/)
    await store.toggle('tool:future', false, 'm2')
    assert.deepEqual([...store.toolOverrides('m2').disabled], ['future'])
    assert.equal(store.state().notes['tool:future'].body, '运行 future')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工具禁用状态经过重载仍然有效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-tool-reload-'))
  try {
    const first = createSourceStore({ file: join(dir, 'sources.json') })
    await first.load()
    await first.merge([{
      key: 'tool:future', type: 'tool', title: 'future', body: '运行 future',
      origin: { kind: 'kernel', name: '内核' }, meta: {},
    }])
    await first.toggle('tool:future', false, 'm1')
    const second = createSourceStore({ file: join(dir, 'sources.json') })
    await second.load()
    assert.deepEqual([...second.toolOverrides('m1').disabled], ['future'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('工具覆盖：只关闭（deny），不再注册改写影子', () => {
  const calls = []
  const store = {
    toolOverrides: () => ({
      disabled: new Set(['bash']),
      edited: new Map([['read', '读取文件（已改写）']]),
    }),
  }
  const bash = { name: 'bash', description: '运行命令', parameters: {}, execute: () => 'bash' }
  const read = { name: 'read', description: '读取文件', parameters: { type: 'object' }, execute: (input) => ({ input }) }
  let installedPlugin = null
  const agent = {
    session: { id: 's1' },
    ctx: {
      plugin(definition) {
        installedPlugin = definition
        const scoped = {
          tools: {
            restrict(input) { calls.push({ kind: 'restrict', input }); return () => calls.push({ kind: 'unrestrict' }) },
            register(tool) { calls.push({ kind: 'register', tool }); return () => calls.push({ kind: 'unregister', name: tool.name }) },
          },
          effect(fn) { return fn() },
        }
        definition.apply(scoped)
        return { dispose() { calls.push({ kind: 'dispose' }) } }
      },
    },
  }
  const ctx = { get: () => ({ getAll: () => [bash, read] }) }
  const manager = createToolOverride({ ctx, store, isOwn: () => false })
  manager.refresh(agent)
  const afterFirst = calls.length
  // 同一预设连续刷新必须幂等：第二次读到的工具表已经被 deny 过滤，不能再据此
  // 判定「没有覆盖」并把第一次装好的 deny 撤掉。
  manager.refresh(agent)
  assert.equal(calls.length, afterFirst, '同一预设连续刷新不装卸')
  manager.refresh(agent, '')
  assert.equal(calls.length, afterFirst, '空预设不撤掉已生效的 deny')
  assert.equal(installedPlugin.name, 'plastic-memories-tools')
  assert.deepEqual(calls.find((call) => call.kind === 'restrict').input.deny, ['bash'])
  assert.equal(calls.some((call) => call.kind === 'register'), false, '改写影子已经退役')
  assert.equal(manager.baseTools(agent).length, 2)
  manager.dispose()
  assert.ok(calls.some((call) => call.kind === 'dispose'))
})

test('没有改写时也给原生 AGENTS.md 消息补区间，实发视图能逐节定位', () => {
  const text = '# 规则\n\n原文\n'
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:规则': {
        type: 'instructions', title: '规则', body: text, original: text,
        origin: { kind: 'custom', name: '自定义' }, enabled: true,
        meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
    },
  })
  const store = { raw: () => state, state: () => state }
  const override = createInstructionOverride({ store })
  const files = [{ path: 'C:/w/AGENTS.md', display: 'AGENTS.md', exists: true, text }]
  const rendered = renderSourceInstructions(files, state, '')
  const baseline = {
    kind: 'enter',
    messages: [{
      role: 'user', content: [{ type: 'text', text: rendered.text }],
      source: { kind: 'agent-instructions', form: 'instructions' },
    }],
  }
  const out = override.rewrite(baseline, { sessionId: 's-native', files })
  assert.equal(out.messages[0].content[0].text, rendered.text, '正文一个字符都不改')
  const spans = out.messages[0].source?.plasticMemories?.instructionSpans
  assert.ok(Array.isArray(spans) && spans.length === 1, '只补区间')
  assert.equal(rendered.text.slice(spans[0].start, spans[0].end).trimEnd(), '# 规则\n\n原文')
})

test('工作区指令覆盖：基线替换一次，改动后补一条替代消息，撤销后补恢复消息', () => {
  const state = normalizeSourceState({
    notes: {
      'ins:c:/w/agents.md#0:0': {
        type: 'instructions', title: '规则', body: '# 规则\n\n便签版本\n', original: '# 规则\n\n原文\n',
        origin: { kind: 'custom', name: '自定义' }, enabled: true, meta: { path: 'C:/w/AGENTS.md', index: 0 },
      },
    },
  })
  const store = { raw: () => state, state: () => state }
  const override = createInstructionOverride({ store })
  const files = [{ path: 'C:/w/AGENTS.md', name: 'AGENTS.md', display: 'AGENTS.md', exists: true, text: '# 规则\n\n原文\n' }]
  const baseline = {
    kind: 'enter',
    messages: [{
      role: 'user', content: [{ type: 'text', text: '<system-reminder>原文</system-reminder>' }],
      source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
    }],
  }
  const first = override.rewrite(baseline, { sessionId: 's1', files })
  assert.equal(first.messages.length, 1)
  assert.match(first.messages[0].content[0].text, /便签版本/)
  assert.match(first.messages[0].content[0].text, /temporary replacement/)
  const framed = first.messages[0]
  const framedSpans = framed.source?.plasticMemories?.instructionSpans
  assert.ok(Array.isArray(framedSpans) && framedSpans.length === 1, '替代消息带上便签区间')
  assert.equal(framed.content[0].text.slice(framedSpans[0].start, framedSpans[0].end), '# 规则\n\n便签版本',
    '区间按包装后的正文偏移，能准确切出这一节')

  const again = override.rewrite({ kind: 'enter', messages: [] }, { sessionId: 's1', files })
  assert.equal(again.messages.length, 0, '正文没变就不重复补')

  state.notes['ins:c:/w/agents.md#0:0'].body = '# 规则\n\n第二次改写\n'
  override.invalidate('s1')
  const third = override.rewrite({ kind: 'enter', messages: [] }, { sessionId: 's1', files })
  assert.equal(third.messages.length, 1)
  assert.match(third.messages[0].content[0].text, /第二次改写/)

  state.notes['ins:c:/w/agents.md#0:0'].body = state.notes['ins:c:/w/agents.md#0:0'].original
  const restored = override.rewrite({ kind: 'enter', messages: [] }, { sessionId: 's1', files })
  assert.equal(restored.messages.length, 1)
  assert.match(restored.messages[0].content[0].text, /withdrawn/)
})

test('工作区指令渲染失败带 failed 与原因，调用方不会把它当成空指令', () => {
  const override = createInstructionOverride({
    store: { raw: () => ({}), state: () => { throw new Error('来源库损坏') } },
  })
  const result = override.effective([])
  assert.equal(result.failed, true)
  assert.equal(result.text, '')
  assert.match(result.error, /来源库损坏/)
})
