import test from 'node:test'
import assert from 'node:assert/strict'

import { assessRetro, deliveredTurn } from '../lib/project-goals.mjs'

function fakeReviewChild(reply) {
  const events = [
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify(reply) }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  return {
    async create(options) {
      options.setup({
        tools: { restrict() {}, guard() {} },
        systemPrompt: { section() {}, suppressRuntimeContext() {} },
      })
      return {
        dispose() {},
        agent: {
          session: { id: options.sessionId },
          followup() {},
          async whenIdle() {},
        },
      }
    },
    readEvents: async () => events,
  }
}

test('retro rejects evidence longer than the review text instead of truncating it into a match', async () => {
  const reviewText = 'A'.repeat(6000)
  const evidence = reviewText + 'FAKE-TAIL'
  const { create, readEvents } = fakeReviewChild({ done: true, evidence, goals: [], constraints: [] })
  const ownSessions = new Set()
  const proposal = await assessRetro({
    agents: { create },
    ownSessions,
    selection: {},
    cwd: process.cwd(),
    goal: { title: 'A', body: '完成 A', criteria: '逐字证据' },
    constraints: [],
    reviewText,
    signal: AbortSignal.timeout(2000),
    readEvents,
  })
  assert.equal(proposal.done, false, '超长证据不能先截断再匹配')
  assert.equal(proposal.evidence, '')
  assert.equal(ownSessions.size, 0, '评审会话必须释放')
})

test('deliveredTurn anchors on the first admitted message of a multi-step turn', () => {
  const ticket = { turn: 3, messageId: 'm1', messageText: '记忆载荷' }
  const events = [
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'user/message', data: { message: { id: 'm1', source: { kind: 'plastic-memory' }, content: [{ type: 'text', text: '记忆载荷' }] } } },
    { type: 'user/message', data: { message: { id: 'm2', content: [{ type: 'text', text: '第二步输入' }] } } },
    { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '完成依据' }] }, stream: [{ chunk: { type: 'finish', reason: { kind: 'stop' } } }] } },
  ]
  assert.deepEqual(deliveredTurn(events, ticket), { reviewText: '完成依据' })
})
