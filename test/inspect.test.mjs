import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createInspector, sessionIdOf, summarize } from '../lib/inspect.mjs'

/** 造一份最小可用的装配结果。 */
function presentation(sections = [], contexts = []) {
  return { sections, contexts, variables: {} }
}

const SECTION = { name: 'tool-bash', order: 1000, text: '用 bash 时优先 rg。\n\n不要用 grep。', interpolate: false }

test('a snapshot counts bytes, chars and complete sections', () => {
  const snapshot = summarize(presentation([
    SECTION,
    { name: 'deployment:persona', order: 0, text: '你是助手。', complete: true },
  ]))
  assert.equal(snapshot.sections.length, 2)
  assert.equal(snapshot.completeCount, 1)
  assert.equal(snapshot.chars, SECTION.text.length + 5)
  assert.ok(snapshot.bytes >= snapshot.chars, '中文一个字符占不止一个字节')
  assert.ok(snapshot.sections[0].preview.length > 0)
})

test('a single complete section marks the rest as superseded', () => {
  const snapshot = summarize(presentation([
    SECTION,
    { name: 'deployment:persona', order: 0, text: '你是助手。', complete: true },
  ]))
  assert.equal(snapshot.completeName, 'deployment:persona')
  assert.equal(snapshot.superseded, 1, '另一段会被覆盖')
  assert.equal(snapshot.effectiveBytes, Buffer.byteLength('你是助手。', 'utf8'), '最终只发 complete 那一段')
  assert.ok(snapshot.effectiveBytes < snapshot.bytes)
})

test('two complete sections are reported as a conflict, not as a winner', () => {
  const snapshot = summarize(presentation([
    { name: 'a', order: 0, text: 'A', complete: true },
    { name: 'b', order: 1, text: 'B', complete: true },
  ]))
  assert.equal(snapshot.completeCount, 2)
  assert.equal(snapshot.completeName, '', '不止一段时不挑赢家')
  assert.equal(snapshot.superseded, 0)
})

test('the session id accepts every shape the host has used', () => {
  assert.equal(sessionIdOf({ session: { id: 's1' } }), 's1')
  assert.equal(sessionIdOf({ session: { sessionId: 's2' } }), 's2')
  assert.equal(sessionIdOf({ session: 's3' }), 's3')
  assert.equal(sessionIdOf({}), '')
  assert.equal(sessionIdOf(undefined), '')
})

test('record then latest returns the newest snapshot without full text', () => {
  const inspector = createInspector()
  inspector.record(presentation([SECTION]), { session: { id: 's1' } })
  const latest = inspector.latest('s1')
  assert.equal(latest.sections.length, 1)
  assert.equal(latest.sections[0].name, 'tool-bash')
  assert.equal(latest.sections[0].text, undefined, '列表视图不带全文')
  assert.ok(latest.sections[0].preview.includes('rg'))
})

test('per-session history is a ring, newest first', () => {
  const inspector = createInspector({ perSession: 2 })
  for (const text of ['第一轮', '第二轮', '第三轮']) {
    inspector.record(presentation([{ name: 'x', order: 0, text }]), { session: { id: 's' } })
  }
  const history = inspector.history('s')
  assert.equal(history.length, 2)
  assert.ok(history[0].sections[0].preview.includes('第三轮'))
  assert.ok(history[1].sections[0].preview.includes('第二轮'))
})

test('sessions are capped by the oldest last-write', () => {
  const inspector = createInspector({ maxSessions: 2 })
  inspector.record(presentation([SECTION]), { session: { id: 'a' } })
  inspector.record(presentation([SECTION]), { session: { id: 'b' } })
  inspector.record(presentation([SECTION]), { session: { id: 'c' } })
  assert.equal(inspector.size(), 2)
  assert.equal(inspector.latest('a'), null, '最旧的会话被丢掉')
  assert.notEqual(inspector.latest('c'), null)
})

test('section() returns the full text; unknown names return null', () => {
  const inspector = createInspector()
  inspector.record(presentation([SECTION]), { session: { id: 's' } })
  const found = inspector.section('s', 'tool-bash')
  assert.equal(found.text, SECTION.text)
  assert.equal(found.interpolate, false)
  assert.equal(inspector.section('s', 'nope'), null)
})

test('slice() proposes notes for a real section and records nothing', () => {
  const inspector = createInspector()
  inspector.record(presentation([SECTION]), { session: { id: 's' } })
  const sliced = inspector.slice('s', 'tool-bash')
  assert.equal(sliced.section.name, 'tool-bash')
  assert.ok(sliced.notes.length >= 1)
  assert.equal(inspector.size(), 1, '切分不写任何状态')
})

test('a broken assembly never throws and never records', () => {
  const inspector = createInspector()
  assert.equal(inspector.record(null, {}), null)
  assert.equal(inspector.record({ sections: 'not-an-array' }, {}), null)
  assert.equal(inspector.latest(''), null)
  assert.equal(inspector.section('', 'x'), null)
})

test('sections without names or text still produce a usable row', () => {
  const snapshot = summarize(presentation([{ order: 5 }]))
  assert.equal(snapshot.sections.length, 1)
  assert.equal(snapshot.sections[0].name, '')
  assert.equal(snapshot.sections[0].chars, 0)
})

test('the latest snapshot survives a restart through the plugin data directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-inspect-'))
  try {
    const first = createInspector({ dataDir: dir })
    first.record(presentation([SECTION]), { session: { id: 's1' } })
    // 落盘是观测热路径上的 fire-and-forget，给它一个短窗口。
    await new Promise((resolve) => setTimeout(resolve, 80))

    const second = createInspector({ dataDir: dir })
    const latest = second.latest('s1')
    assert.notEqual(latest, null, '重启后仍能读回上一轮')
    assert.equal(latest.sections[0].name, 'tool-bash')
    assert.equal(second.section('s1', 'tool-bash').text, SECTION.text, '全文也能读回')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
