// 对话历史：把宿主日志折成轮次与消息。
//
// 钉住三条口径：
// 1. 用户、助手、工具结果、插件注入各有角色，顺序就是日志顺序；
// 2. 推理与工具调用不丢，但正文分别限长；
// 3. 只留最近 maxTurns 轮，被截掉的轮次如实回报。
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildHistory } from '../lib/history.mjs'

/** 造一条用户消息。 */
function user(seq, text, kind = 'user') {
  return {
    seq, type: 'user/message', time: 1000 + seq,
    data: { role: 'user', id: 'u' + seq, content: [{ type: 'text', text }], source: { kind } },
  }
}

/** 造一条助手消息。 */
function assistant(seq, text, extra = {}) {
  return {
    seq, type: 'assistant/message', time: 2000 + seq,
    data: {
      message: {
        role: 'assistant', id: 'a' + seq,
        content: [
          ...extra.reasoning ? [{ type: 'reasoning', text: extra.reasoning }] : [],
          ...text === '' ? [] : [{ type: 'text', text }],
          ...extra.tools ?? [],
        ],
      },
    },
  }
}

test('一轮里的用户、注入、助手、工具结果按日志顺序折出来', () => {
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
    user(2, '帮我看看这个报错'),
    user(3, 'Instructions from: AGENTS.md\n\n用 pnpm。', 'agent-instructions'),
    assistant(4, '', {
      reasoning: '先读文件',
      tools: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a.ts"}' }],
    }),
    {
      seq: 5, type: 'tool/result', time: 2005,
      data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'export const a = 1' }] } },
    },
    assistant(6, '这里是原因。'),
    { seq: 7, type: 'turn/end', time: 3000, data: { turn: 1, reason: { kind: 'stop' } } },
  ])
  assert.equal(history.totalTurns, 1)
  assert.equal(history.totalMessages, 5)
  const turn = history.turns[0]
  assert.equal(turn.status, 'done')
  assert.deepEqual(turn.messages.map((m) => m.role), ['user', 'injected', 'assistant', 'tool', 'assistant'])
  assert.equal(turn.messages[1].title, '工作区指令（AGENTS.md）')
  assert.equal(turn.messages[2].reasoning, '先读文件')
  assert.equal(turn.messages[2].tools[0].name, 'read')
  assert.equal(turn.messages[3].name, 'read')
  assert.equal(turn.messages[3].text, 'export const a = 1')
  assert.equal(turn.counts.user, 1)
  assert.equal(turn.counts.injected, 1)
  assert.equal(turn.counts.tool, 1)
})

test('只留最近 maxTurns 轮，截断数量如实回报', () => {
  const events = []
  for (let turn = 1; turn <= 6; turn += 1) {
    events.push({ seq: turn * 10, type: 'turn/start', time: turn * 100, data: { turn } })
    events.push(user(turn * 10 + 1, '第 ' + turn + ' 轮'))
    events.push(assistant(turn * 10 + 2, '回复 ' + turn))
    events.push({ seq: turn * 10 + 3, type: 'turn/end', time: turn * 100 + 9, data: { turn } })
  }
  const history = buildHistory(events, { maxTurns: 2 })
  assert.equal(history.totalTurns, 6)
  assert.equal(history.shownTurns, 2)
  assert.equal(history.truncated, true)
  assert.deepEqual(history.turns.map((t) => t.turn), [5, 6])
})

test('超长正文截断并标记，预览压成一行', () => {
  const long = 'a'.repeat(6000)
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    user(2, '第一行\n第二行  第三行'),
    assistant(3, long),
  ], { maxChars: 5000 })
  assert.equal(history.turns[0].messages[0].preview, '第一行 第二行 第三行')
  assert.equal(history.turns[0].messages[1].text.length, 5000)
  assert.equal(history.turns[0].messages[1].truncated, true)
})

test('模型名来自 request/context，状态开着时也能读', () => {
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 2, type: 'request/context', data: { provider: 'deepseek', model: 'deepseek-flash' } },
    user(3, '在吗'),
  ])
  assert.equal(history.turns[0].model, 'deepseek/deepseek-flash')
  assert.equal(history.turns[0].status, 'open')
  assert.equal(history.turns[0].endedAt, 0)
})

test('每轮带请求头、上下文窗口与实测 usage', () => {
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    {
      seq: 2, type: 'request/header',
      data: {
        header: {
          config: { provider: 'agent123', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', temperature: 0.7, maxTokens: 8192 },
          tools: [{ name: 'a' }, { name: 'b' }],
        },
      },
    },
    { seq: 3, type: 'request/context', data: { provider: 'agent123', model: 'deepseek-v4.1-flash', contextWindow: 1000000 } },
    user(4, '在吗'),
    {
      seq: 5, type: 'assistant/message', time: 2005,
      data: {
        message: { role: 'assistant', content: [{ type: 'text', text: '在。' }], usage: { inputTokens: 10754, outputTokens: 7, totalTokens: 10761 } },
      },
    },
  ])
  const turn = history.turns[0]
  assert.equal(turn.model, 'agent123/deepseek-v4.1-flash')
  assert.equal(turn.contextWindow, 1000000)
  assert.equal(turn.toolCount, 2)
  assert.equal(turn.config.reasoningEffort, 'high')
  assert.equal(turn.usage.inputTokens, 10754)
  assert.equal(turn.messages.at(-1).usage.totalTokens, 10761)
})

test('只有工具调用没有正文时也记 usage；空字段不被写成 0', () => {
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    {
      seq: 2, type: 'assistant/message', time: 2,
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }],
          usage: { inputTokens: 120, outputTokens: null, totalTokens: 120 },
        },
      },
    },
  ])
  const turn = history.turns[0]
  assert.equal(turn.usage.inputTokens, 120)
  assert.equal(turn.usage.outputTokens, null)
  assert.equal(turn.usage.totalTokens, 120)
  assert.equal(turn.messages[0].usage.totalTokens, 120)
})

test('usage 全缺时返回 null，不冒充实测 0', () => {
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    {
      seq: 2, type: 'assistant/message', time: 2,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }], usage: { inputTokens: null, outputTokens: '', totalTokens: undefined } } },
    },
  ])
  assert.equal(history.turns[0].usage, null)
  assert.equal(history.turns[0].messages[0].usage, null)
})

test('请求头缺 temperature/maxTokens/stop 时不补 null 或空数组', () => {
  const history = buildHistory([
    { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 2, type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } },
  ])
  const config = history.turns[0].config
  assert.equal(config.provider, 'p')
  assert.equal('temperature' in config, false)
  assert.equal('maxTokens' in config, false)
  assert.equal('stop' in config, false)
})
