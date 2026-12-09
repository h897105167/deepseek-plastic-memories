// 生成队列的视图：面板靠它显示「排队中 / 运行中 · 已 N 秒 / 完成」。
//
// startedAt 只在开跑之后才有，排队中的行没有；它是服务端给的，面板不用自己猜开始时间。
// 这里让子会话一直不结束，把一行钉在 running 状态上，直接看 state() 的输出。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createGenerator } from '../lib/generator.mjs'

/** 子会话永远不结束，直到被取消（signal abort）为止。 */
function neverIdleHost() {
  const created = []
  return {
    created,
    agents: {
      create: async ({ signal, sessionId }) => {
        created.push(sessionId)
        return {
          agent: {
            session: { id: sessionId, snapshotEvents: () => [] },
            followup() {},
            whenIdle: () => new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
          },
          dispose: async () => {},
        }
      },
    },
  }
}

test('队列视图带 startedAt：排队中没有，开跑后才有；轮次内容不进视图', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-gen-'))
  try {
    const host = neverIdleHost()
    const api = {
      read: async () => ({ generation: { enabled: true }, activeModeId: 'm1' }),
      write: async () => [],
      ownSessions: new Set(),
      options: { childTimeoutMs: 100 },
      dataDir: dir,
      log: () => {},
      modeFor: () => ({}),
      workspaceOf: () => dir,
      isolation: () => ({ ok: true }),
    }
    const generator = createGenerator(host, api)
    const turns = [{ turn: 1, messages: [{ role: 'user', content: '这一轮的秘密原文' }, { role: 'assistant', content: '答复' }] }]
    const first = await generator.submit({ turns, originModeId: 'm1', cwd: dir, manual: true })
    // 串行执行：第二单排在后面，直到第一单结束才开跑。
    const second = await generator.submit({ turns: turns.map((turn) => ({ ...turn, turn: 2 })), originModeId: 'm1', cwd: dir, manual: true })

    await new Promise((resolve) => setTimeout(resolve, 30))
    const view = generator.state()
    assert.equal(view.length, 2)
    assert.deepEqual(view.map((row) => row.id), [first.id, second.id])
    assert.equal(view[0].status, 'running')
    assert.equal(typeof view[0].startedAt, 'number', '开跑之后 startedAt 是个时间戳')
    assert.equal(view[0].finishedAt, undefined, '还没结束')
    assert.equal(view[1].status, 'queued')
    assert.equal(view[1].startedAt, undefined, '排队中的行还没开跑，没有 startedAt')
    assert.equal(view[0].manual, true)
    assert.ok(!JSON.stringify(view).includes('这一轮的秘密原文'), '视图里没有轮次原文')
    assert.equal(host.created.length, 1, '只开了一个子会话')

    await generator.close()
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
