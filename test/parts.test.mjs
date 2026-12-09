// 透视的另一半：系统提示词之外的那些消息，怎么从会话事件里收成「一部分一个容器」。
//
// 这一组钉住三条口径：
// 1. 顺序是请求里的顺序（用户 → 工作区指令 → 技能目录 → 其它注入），不是磁盘顺序；
// 2. 同一来源被重新发布时只留最新那份，但位置还是它第一次出现的位置；
// 3. 运行时上下文与本插件的记忆载荷不在这里收——它们各自有更准的来源。
import test from 'node:test'
import assert from 'node:assert/strict'

import { collectParts, instructionFileCount, liveCatalog, partOfEvent, textOf, toolPartFromDefinitions, toolPartOf } from '../lib/parts.mjs'

/** 造一条 user/message 事件。 */
function message(seq, kind, text, source = {}) {
  return {
    seq,
    type: 'user/message',
    data: { role: 'user', id: 'm' + String(seq), content: [{ type: 'text', text }], source: { kind, ...source } },
  }
}

/** 造一条 developer/message 事件：宿主的工具表变更通知走这条。 */
function developer(seq, kind, text) {
  return {
    seq,
    type: 'developer/message',
    data: { message: { role: 'developer', id: 'd' + String(seq), content: [{ type: 'text', text }], source: { kind } } },
  }
}

test('parts come out in the order the request carries them', () => {
  const parts = collectParts([
    message(1, 'user', '帮我改一下这个文件'),
    message(2, 'agent-instructions', 'Instructions from: AGENTS.md\n\n用 pnpm。'),
    message(3, 'skill-catalog', '<available_skills>\n- `sheet`：表格\n</available_skills>', { entries: [{ name: 'sheet', description: '表格' }] }),
  ])
  assert.deepEqual(parts.map((part) => part.kind), ['user', 'agent-instructions', 'skill-catalog'])
  assert.equal(parts[1].files, 1, '一个 AGENTS.md 文件')
  assert.equal(parts[2].entries, 1, '目录里一个技能')
  assert.ok(parts[0].bytes >= parts[0].chars)
})

test('a republished catalog replaces its text but keeps its place', () => {
  const parts = collectParts([
    message(1, 'skill-catalog', '旧目录'),
    message(2, 'user', '接着说'),
    message(3, 'skill-catalog', '新目录'),
  ])
  assert.deepEqual(parts.map((part) => part.kind), ['user', 'skill-catalog'], '来源仍排在用户消息之后')
  const catalog = parts.find((part) => part.kind === 'skill-catalog')
  assert.equal(catalog.text, '新目录', '显示的是最后一次发布的那一份')
  assert.equal(catalog.count, 2, '记下它被发布过两次')
  assert.equal(catalog.lastSeq, 3, '最后一次发布的位置也要留下')
})

test('指令基线被替代后，lastSeq 能指出谁才是当前生效的一份', () => {
  const parts = collectParts([
    message(2, 'agent-instructions', '基线'),
    message(5, 'plastic-memory-instructions', '替代'),
    message(9, 'agent-instructions', '新基线'),
  ])
  const base = parts.find((part) => part.kind === 'agent-instructions')
  const override = parts.find((part) => part.kind === 'plastic-memory-instructions')
  assert.equal(base.seq, 2, '排序仍用首次出现的位置')
  assert.equal(base.lastSeq, 9, '正文是最后一次发布的')
  assert.equal(base.text, '新基线')
  assert.equal(override.lastSeq, 5)
})

test('runtime context is left to its own source, but the sent memory payload stays in the log parts', () => {
  const parts = collectParts([
    message(1, 'runtime-context', 'cwd: C:/w'),
    message(2, 'plastic-memory', '<memory_payload>…</memory_payload>'),
    message(3, 'agent-instructions', 'Instructions from: AGENTS.md\n\n用 pnpm。'),
  ])
  assert.deepEqual(parts.map((part) => part.kind), ['agent-instructions', 'plastic-memory'])
})

test('an unknown source gets a generic name and sorts after the named ones', () => {
  const parts = collectParts([
    message(1, 'some-plugin', '别的插件说的话'),
    message(2, 'agent-instructions', 'Instructions from: AGENTS.md\n\n用 pnpm。'),
  ])
  assert.deepEqual(parts.map((part) => part.title), ['工作区指令（AGENTS.md）', '插件注入（some-plugin）'])
  assert.equal(parts[1].text, '别的插件说的话')
})

test('developer messages count as parts too', () => {
  const parts = collectParts([
    message(1, 'user', '你好'),
    developer(2, 'tool-registry', 'Tools changed: +read -write'),
  ])
  assert.deepEqual(parts.map((part) => part.kind), ['user', 'tool-registry'])
  assert.equal(parts[1].text, 'Tools changed: +read -write')
})

test('a message wrapped the other way round is still readable', () => {
  const wrapped = { seq: 7, type: 'user/message', data: { message: { content: [{ type: 'text', text: '包了一层' }], source: { kind: 'action-cards' } } } }
  const found = partOfEvent(wrapped)
  assert.equal(found.kind, 'action-cards')
  assert.equal(found.text, '包了一层')
})

test('non-text blocks leave a marker instead of disappearing', () => {
  const event = {
    seq: 1,
    type: 'user/message',
    data: { content: [{ type: 'image', url: 'x' }, { type: 'text', text: '看图' }], source: { kind: 'user' } },
  }
  assert.equal(textOf(event.data), '[image]\n看图')
})

test('events without a message source are not parts', () => {
  assert.equal(partOfEvent({ seq: 1, type: 'assistant/message', data: { content: [] } }), null)
  assert.equal(partOfEvent({ seq: 2, type: 'tool/result', data: {} }), null)
  assert.equal(partOfEvent({ seq: 3, type: 'user/message', data: { content: [] } }), null)
  assert.deepEqual(collectParts(null), [])
})

test('instruction files are counted from the headings the host writes', () => {
  const text = [
    'Instructions from: ~/.dsh/AGENTS.md',
    '',
    '全局规则',
    '',
    'Additional instructions from: src/AGENTS.md',
    '',
    '局部规则',
  ].join('\n')
  assert.equal(instructionFileCount(text), 2)
  assert.equal(instructionFileCount('没有文件头'), 0)
})

test('tool declarations are listed by name with their schema sizes', () => {
  const part = toolPartOf({
    getAll: () => [
      { name: 'read', description: '读文件', parameters: { type: 'object' } },
      { name: 'bash', description: '跑一条\n命令', parameters: { type: 'object', properties: {} } },
    ],
  })
  assert.equal(part.count, 2)
  assert.ok(part.text.startsWith('- read：读文件'))
  assert.ok(part.text.includes('- bash：跑一条 命令'), '说明里的换行压成一行')
  assert.deepEqual(part.entries, [
    { name: 'read', start: 0, end: 10 },
    { name: 'bash', start: 11, end: 24 },
  ], '每行在整块文本里的 UTF-16 区间')
  assert.equal(part.text.slice(part.entries[0].start, part.entries[0].end), '- read：读文件')
  assert.equal(part.text.slice(part.entries[1].start, part.entries[1].end), '- bash：跑一条 命令')
  assert.ok(part.schemaBytes > 0)
  assert.ok(part.bytes >= part.chars)
})

test('the agent is passed through so the scope\'s own tools are the ones listed', () => {
  const seen = []
  const agent = { name: 'lead' }
  toolPartOf({
    getAll(scope) {
      seen.push(scope)
      return [{ name: 'read', description: '读文件', parameters: {} }]
    },
  }, agent)
  assert.deepEqual(seen, [agent], '不传作用域只会看到没有 agent 的那一层，漏掉真正发出去的工具')
})

test('request/header 里的工具声明可以原样还原，兼容 OpenAI 的 function 包装', () => {
  const part = toolPartFromDefinitions([
    { name: 'read', description: '读文件', parameters: { type: 'object' } },
    { type: 'function', function: { name: 'bash', description: '跑命令', parameters: { type: 'object' } } },
  ], { full: true })
  assert.equal(part.count, 2)
  assert.deepEqual(part.entries.map((entry) => entry.name), ['read', 'bash'])
  assert.ok(part.json.includes('"name": "read"'))
  assert.ok(part.json.includes('"name": "bash"'))
  assert.equal(toolPartFromDefinitions([]), null)
  assert.equal(toolPartFromDefinitions(null), null)
})

test('tool declarations degrade to nothing when the host has no usable registry', () => {
  assert.equal(toolPartOf(undefined), null)
  assert.equal(toolPartOf({}), null)
  assert.equal(toolPartOf({ getAll: () => [] }).count, 0, '空工具表是有效状态，不是读不到')
  assert.equal(toolPartOf({ getAll: () => { throw new Error('no root') } }), null)
})

test('the live catalog drops shadowed skills and keeps the host\'s line format', () => {
  const catalog = liveCatalog([
    { name: 'sheet', description: '表格\n处理', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'office', description: '不该出现', invocation: { modelInvocable: false, userInvocable: false } },
    { name: 'demo', description: '演示', invocation: { modelInvocable: true, userInvocable: true } },
  ])
  assert.deepEqual(catalog.entries.map((entry) => entry.name), ['demo', 'sheet'], '关掉的技能直接不在目录里')
  assert.equal(catalog.count, 2)
  assert.ok(catalog.text.startsWith('<available_skills>\n- `demo`: 演示\n'))
  assert.ok(catalog.text.endsWith('</available_skills>'))
  assert.equal(catalog.text.split('\n')[1], '- `demo`: 演示')
  assert.ok(catalog.text.includes('- `sheet`: 表格 处理'), '说明里的空白压成一个空格')
})

test('each catalog span slices exactly its own line', () => {
  const catalog = liveCatalog([
    { name: 'a-skill', description: '甲' },
    { name: 'b-skill', description: '乙 <注入> & 说明' },
  ])
  const expected = { 'a-skill': '甲', 'b-skill': '乙 &lt;注入&gt; &amp; 说明' }
  for (const entry of catalog.entries) {
    assert.equal(catalog.text.slice(entry.start, entry.end), '- `' + entry.name + '`: ' + expected[entry.name], '切出来就是那一行，含转义')
  }
  assert.ok(catalog.bytes >= catalog.chars)
})

test('a long description is cut the way the host cuts it', () => {
  const catalog = liveCatalog([{ name: 'long', description: 'x'.repeat(900) }])
  const description = catalog.entries.length === 1 ? catalog.text.slice(catalog.entries[0].start, catalog.entries[0].end).slice('- `long`: '.length) : ''
  assert.equal(description.length, 500)
  assert.ok(description.endsWith('...'))
})

test('a previously sent description is reused instead of re-cut', () => {
  const sent = [{ name: 'sheet', description: '宿主当时给的那一句' }]
  const catalog = liveCatalog([{ name: 'sheet', description: 'x'.repeat(900) }], sent)
  assert.equal(catalog.text.includes('宿主当时给的那一句'), true, '沿用它，不按可能不同的上限重截')
  assert.equal(catalog.same, true)
})

test('toggling a skill off shows up as a diff against the last send', () => {
  const sent = [
    { name: 'demo', description: '演示' },
    { name: 'office', description: '办公' },
  ]
  const before = liveCatalog([{ name: 'demo', description: '演示' }, { name: 'office', description: '办公' }], sent)
  assert.equal(before.same, true)
  assert.deepEqual(before.added, [])
  assert.deepEqual(before.removed, [])

  const after = liveCatalog([{ name: 'demo', description: '演示' }, { name: 'office', description: '办公', invocation: { modelInvocable: false } }], sent)
  assert.equal(after.same, false)
  assert.deepEqual(after.removed, ['office'], '关掉的那个记成「少了」')
  assert.deepEqual(after.added, [])

  const fresh = liveCatalog([{ name: 'demo', description: '演示' }, { name: 'office', description: '办公' }, { name: 'sheet', description: '表格' }], sent)
  assert.deepEqual(fresh.added, ['sheet'], '新开的记成「多了」')
})

test('the catalog message keeps its structured entries for comparison', () => {
  const part = partOfEvent(message(1, 'skill-catalog', '<available_skills>…</available_skills>', {
    entries: [{ name: 'sheet', description: '表格' }],
    update: true,
  }))
  assert.deepEqual(part.entryList, [{ name: 'sheet', description: '表格' }])
  assert.equal(part.update, true, '记得这是更新发布，不是首次')
})
