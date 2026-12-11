import test from 'node:test'
import assert from 'node:assert/strict'

import { addMode, combineNotes, createNote, emptyState, setGroupEnabled, setNoteEnabled } from '../lib/model.mjs'
import {
  commitDelivery, compileDecoration, decorateUserMessage, deliveryScope, dumpLedger, isDue, ledgerKey, loadLedger,
  previewPayload, pruneLedger,
} from '../lib/inject.mjs'

/** 造一个带 N 条全局便签的状态。 */
function stateWith(count, policy = 'prefix') {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const notes = []
  for (let i = 0; i < count; i += 1) {
    notes.push(createNote(state, { title: 'n' + i, body: 'b' + i, policy, originModeId: mode.id }, i + 2))
  }
  return { state, mode, notes }
}

/** 项目边：开关打开时才注入项目便签；policy 字段不由面板暴露。 */
function projectWith(notes) {
  return { enabled: true, retroEnabled: true, scope: '/w', notes }
}

test('isDue treats an unseen key as due for every policy', () => {
  for (const policy of ['first', 'turn', 'step']) {
    assert.equal(isDue({ policy, turn: 1, step: 1, record: undefined }), true)
  }
})

test('isDue compares turn and step for the step policy', () => {
  assert.equal(isDue({ policy: 'step', turn: 2, step: 1, record: { turn: 1, step: 1 } }), true, '新一轮的 step=1 必须重发')
  assert.equal(isDue({ policy: 'step', turn: 1, step: 2, record: { turn: 1, step: 1 } }), true)
  assert.equal(isDue({ policy: 'step', turn: 1, step: 1, record: { turn: 1, step: 1 } }), false, '同一请求的重试不重发')
})

test('the ledger key carries session, scope, mode, note and version', () => {
  const scopeA = deliveryScope({ sessionId: 's1', scope: '', modeId: 'm1' })
  const scopeB = deliveryScope({ sessionId: 's2', scope: '', modeId: 'm1' })
  assert.notEqual(scopeA, scopeB, '不同会话不能共用一条记录')

  const note = { id: 'n1', version: 1 }
  assert.notEqual(ledgerKey(scopeA, note), ledgerKey(scopeB, note))
  assert.notEqual(ledgerKey(scopeA, note), ledgerKey(scopeA, { id: 'n1', version: 2 }), '版本不同就是不同投递')
})

test('two sessions do not consume each other\'s project records', () => {
  const { state, mode } = stateWith(0)
  const project = projectWith([{ id: 'p1', title: 'p', body: 'body', enabled: true }])
  const ledger = new Map()

  const first = previewPayload({ state, modeId: mode.id, sessionId: 's1', turn: 1, step: 1, project, ledger })
  commitDelivery(ledger, first.entries)

  const other = previewPayload({ state, modeId: mode.id, sessionId: 's2', turn: 1, step: 1, project, ledger })
  assert.ok(other !== null, '另一个会话在同一 turn/step 上仍应收到')
})

test('an empty project still gets a retro anchor marker', () => {
  const { state, mode } = stateWith(0)
  const preview = previewPayload({ state, modeId: mode.id, sessionId: 's1', turn: 1, step: 1, project: projectWith([]), ledger: new Map() })
  assert.ok(preview !== null)
  assert.match(preview.text, /还没有已批准的约束或目标/)
  assert.ok(preview.entries.some((entry) => entry.noteId === 'project-marker'), '空项目也要有本轮投递锚点')
})

test('preview alone does not record delivery, so a dropped payload can be retried', () => {
  const { state, mode } = stateWith(0)
  const project = projectWith([{ id: 'p1', title: 'p', body: 'body', enabled: true }])
  const ledger = new Map()

  const preview = previewPayload({ state, modeId: mode.id, sessionId: 's1', turn: 1, step: 1, project, ledger })
  assert.ok(preview !== null)
  assert.equal(ledger.size, 0, '预算检查之前不能记账')

  // 模拟超预算：丢弃，不 commit。
  const again = previewPayload({ state, modeId: mode.id, sessionId: 's1', turn: 1, step: 1, project, ledger })
  assert.ok(again !== null, '没有提交过，就还能再发')

  commitDelivery(ledger, again.entries)
  const after = previewPayload({ state, modeId: mode.id, sessionId: 's1', turn: 1, step: 1, project, ledger })
  assert.equal(after, null, '提交之后才真正抑制')
})

test('global notes no longer enter the context payload; only project notes do', () => {
  const { state, mode } = stateWith(1, 'prefix')
  const project = projectWith([{ id: 'p1', title: '项目目标', body: 'p', enabled: true, kind: 'constraint' }])
  const compiled = previewPayload({ state, modeId: mode.id, sessionId: 's', turn: 1, step: 1, project, ledger: new Map() })
  assert.match(compiled.text, /^<memory_payload>/)
  assert.match(compiled.text, /\np\n/)
  assert.doesNotMatch(compiled.text, /\nb0\n/, '全局便签现在只做前后缀，不再进记忆载荷')
  assert.doesNotMatch(compiled.text, /项目目标/)
  assert.doesNotMatch(compiled.text, /全局记忆|项目记忆/)
})

test('a disabled project contributes nothing', () => {
  const { state, mode } = stateWith(1)
  const project = { enabled: false, notes: [{ id: 'p1', title: 'x', body: 'y', enabled: true }] }
  assert.equal(previewPayload({ state, modeId: mode.id, sessionId: 's', turn: 1, step: 1, project, ledger: new Map() }), null)
})

test('project memory is off by default even when the project itself is enabled', () => {
  const { state, mode } = stateWith(1)
  const project = {
    enabled: true,
    scope: '/w',
    notes: [{ id: 'p1', title: '项目目标', body: 'p', enabled: true, kind: 'constraint' }],
  }
  assert.equal(previewPayload({ state, modeId: mode.id, sessionId: 's', turn: 1, step: 1, project, ledger: new Map() }), null,
    'retroEnabled 缺省为 false 时不能偷偷注入项目便签')
})

test('decoration keeps prefix and suffix in list order', () => {
  const { state, mode } = stateWith(0)
  const a = createNote(state, { title: 'a', body: 'A', policy: 'prefix', originModeId: mode.id }, 2)
  const b = createNote(state, { title: 'b', body: 'B', policy: 'suffix', originModeId: mode.id }, 3)
  const c = createNote(state, { title: 'c', body: 'C', policy: 'prefix', originModeId: mode.id }, 4)
  const d = createNote(state, { title: 'd', body: 'D', policy: 'suffix', originModeId: mode.id }, 5)
  const compiled = compileDecoration({ state, modeId: mode.id })
  // 顶层新建的排在最前：d, c, b, a。前缀组 c,a；后缀组 d,b。
  assert.equal(compiled.prefix, 'C\n\nA')
  assert.equal(compiled.suffix, 'D\n\nB')
  assert.deepEqual(compiled.prefixIds, [c.id, a.id])
  assert.deepEqual(compiled.suffixIds, [d.id, b.id])
})

test('decoration skips disabled and empty notes', () => {
  const { state, mode, notes } = stateWith(2, 'prefix')
  setNoteEnabled(state, mode.id, notes[0].id, false, 10)
  notes[1].body = '   '
  const compiled = compileDecoration({ state, modeId: mode.id })
  assert.equal(compiled.prefix, '')
  assert.equal(compiled.suffix, '')
})

test('decoration delivers every group member, including ones never paged to the UI', () => {
  const { state, mode, notes } = stateWith(10, 'suffix')
  const group = combineNotes(state, { sourceNoteId: notes[0].id, targetNoteId: notes[1].id }, 20)
  for (const note of notes.slice(2)) {
    combineNotes(state, { sourceNoteId: note.id, targetNoteId: notes[0].id, groupId: group.id }, 21)
  }
  setGroupEnabled(state, mode.id, group.id, true, 30)
  const compiled = compileDecoration({ state, modeId: mode.id })
  assert.equal(compiled.suffixIds.length, 10)
})

test('decoration carries spans for each side in the same order as the text', () => {
  const { state, mode } = stateWith(0)
  const a = createNote(state, { title: 'a', body: 'A', policy: 'prefix', originModeId: mode.id }, 2)
  const b = createNote(state, { title: 'b', body: 'BB', policy: 'suffix', originModeId: mode.id }, 3)
  const c = createNote(state, { title: 'c', body: 'CCC', policy: 'prefix', originModeId: mode.id }, 4)
  const d = createNote(state, { title: 'd', body: 'DDDD', policy: 'suffix', originModeId: mode.id }, 5)
  const compiled = compileDecoration({ state, modeId: mode.id })
  // 顶层新建的排在最前：d, c, b, a。前缀 C/A，后缀 D/B。
  assert.equal(compiled.prefix, 'CCC\n\nA')
  assert.equal(compiled.suffix, 'DDDD\n\nBB')
  assert.deepEqual(compiled.spans, [
    { id: d.id, group: null, side: 'suffix', origin: 'global', start: 0, end: 4 },
    { id: c.id, group: null, side: 'prefix', origin: 'global', start: 0, end: 3 },
    { id: b.id, group: null, side: 'suffix', origin: 'global', start: 6, end: 8 },
    { id: a.id, group: null, side: 'prefix', origin: 'global', start: 5, end: 6 },
  ])
  // 区间按 UTF-16 左闭右开，切开要和正文一字不差；空行不属于任何一条。
  for (const span of compiled.spans) {
    const text = span.side === 'prefix' ? compiled.prefix : compiled.suffix
    assert.equal(text.slice(span.start, span.end), [a, b, c, d].find((note) => note.id === span.id).body)
  }
})

test('decoration spans keep identical bodies apart by id', () => {
  const { state, mode } = stateWith(0)
  const first = createNote(state, { title: '一', body: '同名', policy: 'prefix', originModeId: mode.id }, 2)
  const second = createNote(state, { title: '二', body: '同名', policy: 'prefix', originModeId: mode.id }, 3)
  const compiled = compileDecoration({ state, modeId: mode.id })
  assert.equal(compiled.prefix, '同名\n\n同名')
  assert.equal(compiled.spans.length, 2)
  assert.deepEqual(compiled.spans.map((span) => [span.id, span.start, span.end]), [
    [second.id, 0, 2],
    [first.id, 4, 6],
  ], '同文便签仍是两个独立区间，不能并成一段')
})

test('decoration spans carry the group id so hovering a group lights every member', () => {
  const { state, mode, notes } = stateWith(2, 'prefix')
  const group = combineNotes(state, { sourceNoteId: notes[0].id, targetNoteId: notes[1].id }, 20)
  setGroupEnabled(state, mode.id, group.id, true, 30)
  const compiled = compileDecoration({ state, modeId: mode.id })
  assert.equal(compiled.spans.length, 2)
  assert.deepEqual(compiled.spans.map((span) => span.group), [group.id, group.id])
})

test('a disabled or blank note leaves no span behind', () => {
  const { state, mode, notes } = stateWith(2, 'prefix')
  setNoteEnabled(state, mode.id, notes[0].id, false, 10)
  notes[1].body = '   '
  const compiled = compileDecoration({ state, modeId: mode.id })
  assert.deepEqual(compiled.spans, [], '没有正文就没有可点亮的区间，面板不能凭空造一段')
})

test('a mode with nothing enabled decorates nothing', () => {
  const { state } = stateWith(1)
  const second = addMode(state, '空模式', 2)
  const compiled = compileDecoration({ state, modeId: second.id })
  assert.equal(compiled.prefix, '')
  assert.equal(compiled.suffix, '')
})

test('the ledger round-trips through JSON and can be pruned', () => {
  const ledger = new Map()
  ledger.set('k1', { turn: 3, step: 1, at: 9 })
  const restored = loadLedger(JSON.parse(JSON.stringify(dumpLedger(ledger))))
  assert.deepEqual(restored.get('k1'), { turn: 3, step: 1, at: 9 })

  for (let i = 0; i < 60; i += 1) ledger.set('k' + i, { turn: i, step: 1 })
  assert.ok(pruneLedger(ledger, 10) > 0)
  assert.equal(ledger.size, 10)
})

test('a garbage ledger loads without throwing', () => {
  assert.equal(loadLedger(null).size, 0)
  assert.equal(loadLedger('nope').size, 0)
  // 非对象的行被丢掉：留一个空记录会让那条便签永远等不到投递。
  assert.equal(loadLedger({ a: 'bad' }).size, 0)
  assert.equal(loadLedger({ a: { turn: 1, step: 2 } }).size, 1)
})

test('候选清单覆盖项目边每张便签，关掉的也说明原因', () => {
  const { state, mode } = stateWith(0)
  const project = projectWith([
    { id: 'p1', title: '开', body: 'a', enabled: true },
    { id: 'p2', title: '关', body: 'b', enabled: false },
    { id: 'p3', title: '空', body: '', enabled: true },
  ])
  const compiled = previewPayload({
    state, modeId: mode.id, sessionId: 's', turn: 1, step: 1, ledger: new Map(), candidates: true, project,
  })
  assert.equal(compiled.entries.length, 1, '只注入启用的非空项目便签')
  assert.equal(compiled.candidates.length, 3, '候选要覆盖全部三张')
  const off = compiled.candidates.find((row) => row.id === 'p2')
  assert.equal(off.enabled, false)
  assert.equal(off.due, false)
  assert.match(off.reason, /关闭|未启用/)
})

test('纯图片消息：前缀在图片前，后缀在图片后', () => {
  const message = {
    id: 'u1',
    role: 'user',
    content: [{ type: 'image', url: 'file:///a.png' }],
    source: { kind: 'user' },
  }
  const out = decorateUserMessage(message, { prefix: '前', suffix: '后' })
  assert.deepEqual(out.content.map((block) => block.type), ['text', 'image', 'text'])
  assert.equal(out.content[0].text, '前')
  assert.equal(out.content[2].text, '后')
  assert.deepEqual(message.content.map((block) => block.type), ['image'], '原消息不被就地修改')
})

test('文本块后面跟着图片时，后缀落在图片之后', () => {
  const message = {
    id: 'u2',
    role: 'user',
    content: [{ type: 'text', text: '正文' }, { type: 'image', url: 'file:///a.png' }],
    source: { kind: 'user' },
  }
  const out = decorateUserMessage(message, { prefix: '前', suffix: '后' })
  assert.deepEqual(out.content.map((block) => block.type), ['text', 'image', 'text'])
  assert.equal(out.content[0].text, '前\n\n正文')
  assert.equal(out.content[2].text, '后')
})
