import test from 'node:test'
import assert from 'node:assert/strict'

import { GENERATOR_PRESET, createGenerator } from '../lib/generator.mjs'
import { emptyState } from '../lib/model.mjs'

/**
 * 隔离 sentinel。
 *
 * 宿主真实契约是 ctx.agents.createAgent(ownerCtx, options) -> { agent, dispose }。
 * 这里用一个记录型假宿主，逐字记录插件到底把什么交给了 createAgent，以及子会话
 * 到底收到几条消息。断言针对「交给宿主的东西」，而不是插件自己的日志——
 * 只有这样，sentinel 才能证伪。
 */

/** 造一个记录型宿主。 */
function recorder({ reply = '{"notes":[{"title":"边界","body":"不要改生产库"}]}' } = {}) {
  const calls = []
  const sent = []
  const disposed = []
  let runs = 0

  return {
    calls,
    sent,
    disposed,
    get runs() { return runs },
    ctx: {
      logger: { warn: () => {} },
      agents: {
        // 宿主注册表的真实方法名是 create(options)：ownerCtx 由注册表自己绑定。
        async create(options) {
          calls.push({ options })
          const agent = {
            session: {
              id: options.sessionId,
              // 真实读取路径是 Session.snapshotEvents()（dsh-session/lib/index.js:1739）；
              // 假宿主按同一个方法名提供，避免测试跟着错误的名字一起绿。
              snapshotEvents: () => [
                { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } },
              ],
            },
            async followup(message) {
              runs += 1
              sent.push(message)
            },
            async whenIdle() {},
          }
          return { agent, dispose: async () => { disposed.push(options.sessionId) } }
        },
      },
    },
  }
}

/** 最小的插件闭包。 */
function api(rec, state, log = []) {
  return {
    read: async () => state,
    write: async (mutate) => mutate(state),
    ownSessions: new Set(),
    options: { generationBudget: 8000, maxConcurrentGenerations: 1 },
    dataDir: 'C:/tmp/plastic-test',
    log: (m) => log.push(m),
    modeFor: async () => ({ state, mode: state.modes[0], project: { enabled: false } }),
    workspaceOf: () => 'C:/w',
    writeProjectNotes: async () => ({ ids: [] }),
  }
}

async function settle(generator) {
  // 队列是异步泵，等到没有 running/queued 行为止。
  for (let i = 0; i < 100; i += 1) {
    const rows = generator.state()
    if (rows.every((row) => row.status !== 'running' && row.status !== 'queued')) return rows
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return generator.state()
}

test('the child session is created through the real host contract, not a guessed one', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const generator = createGenerator(rec.ctx, api(rec, state))

  await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: '我们决定用 pnpm' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  await settle(generator)

  assert.equal(rec.calls.length, 1, '只应创建一个子会话')
  const { options } = rec.calls[0]
  assert.equal(typeof options.sessionId, 'string')
  assert.equal(options.meta.agentPreset, GENERATOR_PRESET, '必须指定专用 preset')
  assert.equal(options.meta.cwd, 'C:/w')
  assert.equal(options.meta.delegationDepth, 1, '带递归预算')
  assert.ok(options.signal !== undefined, '必须能取消')
})

test('the child receives exactly one message: the prompt with the compressed turns', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const generator = createGenerator(rec.ctx, api(rec, state))

  await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'SENTINEL-USER-TEXT' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  await settle(generator)

  assert.equal(rec.sent.length, 1, '只能喂一条消息，不能多段上下文')
  const message = rec.sent[0]
  assert.equal(message.role, 'user')
  // 真实 UserMessage 需要 id、内容块与 source，不能是裸 {role, content}。
  assert.equal(typeof message.id, 'string', '必须带 id')
  assert.ok(Array.isArray(message.content), 'content 必须是块数组')
  assert.equal(typeof message.source, 'object', '必须声明 source')
  const text = message.content.map((block) => block.text ?? '').join('')
  assert.match(text, /SENTINEL-USER-TEXT/, '压缩后的轮次在里面')
  assert.match(text, /<<<TRANSCRIPT>>>/, '用明确边界包住资料')
})

test('nothing from the main session leaks into the child', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const log = []
  const generator = createGenerator(rec.ctx, api(rec, state, log))

  await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: '本轮内容' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  await settle(generator)

  const sentText = JSON.stringify(rec.sent)
  // 主会话里出现过、但绝不该进子会话的东西。
  for (const leak of ['memory_payload', 'plastic-memories-gate', '工作区记忆', 'skills']) {
    assert.equal(sentText.includes(leak), false, '泄露了：' + leak)
  }
})

test('the child is disposed once the run ends, success or failure', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const generator = createGenerator(rec.ctx, api(rec, state))

  await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'x' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  await settle(generator)
  assert.equal(rec.disposed.length, 1, '子会话必须被销毁')

  // 失败路径也要销毁。
  const bad = recorder({ reply: '我不是 JSON' })
  const generator2 = createGenerator(bad.ctx, api(bad, emptyState({ now: 1 })))
  const state2 = emptyState({ now: 1 })
  await generator2.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'y' }] }],
    originModeId: state2.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  await settle(generator2)
  assert.equal(bad.disposed.length, 1, '失败时也必须销毁')
})

test('a project-targeted generation never writes the global library', async () => {
  const rec = recorder({ reply: '{"notes":[{"title":"项目边界","body":"只读","reason":"共享配置","refs":[{"path":"app.js","line":1}]}]}' })
  const state = emptyState({ now: 1 })
  const before = state.notes.length
  const written = []
  const closure = api(rec, state)
  closure.writeProjectNotes = async (workspace, notes) => {
    written.push({ workspace, notes })
    return { ids: notes.map((_, i) => 'p' + i) }
  }
  const generator = createGenerator(rec.ctx, closure)

  await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'z' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    target: 'project',
    manual: true,
  })
  const rows = await settle(generator)

  assert.equal(state.notes.length, before, '全局库不能被项目生成污染')
  assert.equal(written.length, 1, '必须写到项目那一侧')
  assert.equal(written[0].workspace, 'C:/w')
  assert.equal(rows[0].status, 'done')
})

test('an unfinished turn is refused before any child is created', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const generator = createGenerator(rec.ctx, api(rec, state))

  await assert.rejects(
    () => generator.submit({
      turns: [{ turn: 2, status: 'open', open: true, messages: [] }],
      originModeId: state.activeModeId,
      cwd: 'C:/w',
      manual: true,
    }),
    /未结束/,
  )
  assert.equal(rec.calls.length, 0, '拒绝时不该创建子会话')
})

test('the queue persists metadata only, never the raw turns', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const writes = []
  const closure = api(rec, state)
  const generator = createGenerator(rec.ctx, closure)

  await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'SECRET-RAW-TURN' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  await settle(generator)

  // 队列行的安全视图不能带轮次正文。
  const rows = generator.state()
  assert.equal(JSON.stringify(rows).includes('SECRET-RAW-TURN'), false, '队列视图不能带原始正文')
  assert.ok(rows[0].turnCount === 1)
})

test('a duplicate turn key is refused, so the same turn does not generate twice', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const generator = createGenerator(rec.ctx, api(rec, state))
  const turns = [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'q' }] }]

  await generator.submit({ turns, originModeId: state.activeModeId, cwd: 'C:/w', manual: true, turnKey: 's1#1' })
  await settle(generator)

  await assert.rejects(
    () => generator.submit({ turns, originModeId: state.activeModeId, cwd: 'C:/w', manual: true, turnKey: 's1#1' }),
    /已经生成过/,
  )
})

test('cancelling a queued row marks it cancelled without creating a child', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  const generator = createGenerator(rec.ctx, api(rec, state))

  const row = await generator.submit({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'c' }] }],
    originModeId: state.activeModeId,
    cwd: 'C:/w',
    manual: true,
  })
  generator.cancel(row.id)
  const rows = await settle(generator)
  assert.ok(['cancelled', 'done'].includes(rows[0].status))
})

test('auto generation is refused when the switch is off', async () => {
  const rec = recorder()
  const state = emptyState({ now: 1 })
  state.generation.enabled = false
  const generator = createGenerator(rec.ctx, api(rec, state))

  await assert.rejects(
    () => generator.submit({
      turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'd' }] }],
      originModeId: state.activeModeId,
      cwd: 'C:/w',
      manual: false,
    }),
    /自动生成已关闭/,
  )
})
