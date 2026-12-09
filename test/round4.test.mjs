// 第四轮：注入代次、旧库迁移、来源开关跟随预设。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  emptyState, createNote, setNoteEnabled, addMode, normalizeState,
} from '../lib/model.mjs'
import { compileDecoration } from '../lib/inject.mjs'
import { decorateIncomingUser } from '../index.mjs'
import { createSourceStore } from '../lib/sources.mjs'

test('关→开标签只改变前后缀，不再看投递账本', () => {
  const state = emptyState()
  const modeA = state.modes[0]
  const modeB = addMode(state, 'B')
  const note = createNote(state, { title: '身份称呼', body: '叫我老王', policy: 'suffix', originModeId: modeB.id })

  setNoteEnabled(state, modeA.id, note.id, true)
  assert.equal(compileDecoration({ state, modeId: modeA.id }).suffix, '叫我老王')

  setNoteEnabled(state, modeA.id, note.id, false)
  assert.equal(compileDecoration({ state, modeId: modeA.id }).suffix, '', '关掉后不再拼进用户消息')

  setNoteEnabled(state, modeA.id, note.id, true)
  assert.equal(compileDecoration({ state, modeId: modeA.id }).suffix, '叫我老王', '再打开立刻恢复，不需要等新一代账本')
})

test('旧库升级：first/turn/step 全部归一为前缀', () => {
  const fresh = emptyState()
  const mode = fresh.modes[0]
  createNote(fresh, { title: '一', body: 'A', policy: 'prefix', originModeId: mode.id })
  createNote(fresh, { title: '二', body: 'B', policy: 'prefix', originModeId: mode.id })
  createNote(fresh, { title: '三', body: 'C', policy: 'prefix', originModeId: mode.id })

  const raw = JSON.parse(JSON.stringify(fresh))
  raw.schemaVersion = 1
  raw.notes[0].policy = 'first'
  raw.notes[1].policy = 'turn'
  raw.notes[2].policy = 'step'

  const upgraded = normalizeState(raw).state
  assert.deepEqual(upgraded.notes.map((note) => note.policy), ['prefix', 'prefix', 'prefix'])
  const compiled = compileDecoration({ state: upgraded, modeId: mode.id })
  assert.equal(compiled.prefix.split('\n\n').length, 3, '三条旧标签都进入前缀，顺序保持')
})

test('空收件箱不装饰历史消息，只装饰本轮新输入', () => {
  const decoration = { prefix: '前', suffix: '后', prefixIds: [], suffixIds: [] }
  const old = { id: 'old', role: 'user', content: [{ type: 'text', text: '上一轮' }], source: { kind: 'user' } }
  const oldCopy = JSON.parse(JSON.stringify(old))
  const emptyInbox = decorateIncomingUser({ kind: 'enter', messages: [old] }, { messages: [] }, decoration)
  assert.deepEqual(emptyInbox.messages[0], oldCopy, '没有新消息时历史一个字都不改')

  const fresh = { id: 'new', role: 'user', content: [{ type: 'text', text: '这一轮' }], source: { kind: 'user' } }
  const out = decorateIncomingUser({ kind: 'enter', messages: [old, fresh] }, { messages: [fresh] }, decoration)
  assert.equal(out.messages[0].content[0].text, '上一轮', '历史不动')
  assert.equal(out.messages[1].content[0].text, '前\n\n这一轮\n\n后', '只装饰本轮输入')
  assert.equal(out.messages[1].source.plasticMemories.decorated, true)

  const retry = decorateIncomingUser({ kind: 'enter', messages: out.messages }, { messages: [out.messages[1]] }, decoration)
  assert.equal(retry.messages[1].content[0].text, '前\n\n这一轮\n\n后', '重试不再套一层')
})

test('来源开关跟着预设走：在一个预设里关掉不改变另一个预设', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-mode-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.load()
    const created = await store.create({ type: 'instructions', path: 'C:/w/AGENTS.md', title: '身份称呼', body: '叫我老王', modeId: 'mode-a' })

    const listA = store.list({ modeId: 'mode-a' })
    const listB = store.list({ modeId: 'mode-b' })
    assert.equal(listA.notes.find((row) => row.key === created.key).enabled, true, '创建它的预设默认开启')
    assert.equal(listB.notes.find((row) => row.key === created.key).enabled, false, '别的预设默认关闭')

    await store.toggle(created.key, false, 'mode-b')
    assert.equal(store.list({ modeId: 'mode-a' }).notes.find((row) => row.key === created.key).enabled, true, '关 B 不影响 A')
    assert.equal(store.list({ modeId: 'mode-b' }).notes.find((row) => row.key === created.key).enabled, false, 'B 已关')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('旧 machine-prompt 只负责首次迁入；系统段迁入后只允许开关', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-source-legacy-'))
  try {
    const store = createSourceStore({ file: join(dir, 'sources.json') })
    await store.load()
    await store.merge([{
      key: 'sys:deployment:persona-prefix', type: 'system', title: 'deployment:persona-prefix',
      body: '旧人设', origin: { kind: 'custom', name: '自定义' }, meta: { section: 'deployment:persona-prefix' },
    }], {}, { system: true })

    await assert.rejects(() => store.update('sys:deployment:persona-prefix', { body: '用户新写的人设' }, 'mode-a'), /只读/)
    await store.toggle('sys:deployment:persona-prefix', false, 'mode-a')
    await store.importMachine({
      sections: { 'deployment:persona-prefix': { text: '旧人设', base: '宿主原文', enabled: true } },
    })

    const row = store.list({ modeId: 'mode-a' }).notes.find((note) => note.key === 'sys:deployment:persona-prefix')
    assert.equal(row.body, '旧人设', '旧正文保留在库里，但不再允许改写')
    assert.equal(row.enabled, false, '用户在当前预设的停用不被旧文件复活')

    await assert.rejects(() => store.remove('sys:deployment:persona-prefix'), /只能禁用/)
    assert.equal(store.get('sys:deployment:persona-prefix').deleted, false, '系统段不能被删除')
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
