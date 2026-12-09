// 请求概要：只读会话日志，不猜配置。
import test from 'node:test'
import assert from 'node:assert/strict'

import { latestRequestInfo, estimateTokens } from '../lib/request-info.mjs'

test('请求头、上下文窗口、工具数与实测 usage 都能折出来', () => {
  const info = latestRequestInfo([
    {
      type: 'request/header',
      data: {
        header: {
          config: {
            provider: 'agent123', model: 'deepseek-v4.1-flash',
            temperature: 0.7, maxTokens: 8192, reasoningEffort: 'high', stop: ['END'],
          },
          tools: [{ name: 'read' }, { name: 'write' }],
        },
      },
    },
    { type: 'request/context', data: { provider: 'agent123', model: 'deepseek-v4.1-flash', contextWindow: 1000000, reason: 'initial', series: 'main' } },
    { type: 'assistant/message', data: { message: { usage: { inputTokens: 10754, outputTokens: 7, totalTokens: 10761 } } } },
  ])
  assert.equal(info.provider, 'agent123')
  assert.equal(info.model, 'deepseek-v4.1-flash')
  assert.equal(info.reasoningEffort, 'high')
  assert.equal(info.temperature, 0.7)
  assert.equal(info.maxTokens, 8192)
  assert.deepEqual(info.stop, ['END'])
  assert.equal(info.contextWindow, 1000000)
  assert.equal(info.reason, 'initial')
  assert.equal(info.series, 'main')
  assert.equal(info.toolCount, 2)
  assert.deepEqual(info.toolNames, ['read', 'write'])
  assert.deepEqual(info.tools, [{ name: 'read' }, { name: 'write' }], '工具声明原文留给实发报文还原')
  assert.deepEqual(info.usage, { inputTokens: 10754, outputTokens: 7, totalTokens: 10761 })
})

test('没有请求日志时退回当前模型，不编造窗口和 usage', () => {
  const info = latestRequestInfo([], { provider: 'p', model: 'm' })
  assert.equal(info.provider, 'p')
  assert.equal(info.model, 'm')
  assert.equal(info.origin, 'current')
  assert.equal(info.contextWindow, null)
  assert.equal(info.usage, null)
  assert.equal(info.toolCount, null)
  assert.equal(info.temperature, null)
  assert.deepEqual(info.stop, [])
})

test('当前选中的模型优先于上一条请求头，切换后发送页立即换名', () => {
  const info = latestRequestInfo([
    { type: 'request/header', data: { header: { config: { provider: 'old-p', model: 'old-m' } } } },
  ], { provider: 'new-p', model: 'new-m', reasoningEffort: 'high' })
  assert.equal(info.provider, 'new-p')
  assert.equal(info.model, 'new-m')
  assert.equal(info.reasoningEffort, 'high')
  assert.equal(info.origin, 'current')
})

test('第二条请求只有 header 时，不携带上一条的窗口和 usage', () => {
  const info = latestRequestInfo([
    {
      type: 'request/header',
      data: { header: { config: { provider: 'p1', model: 'm1' }, tools: [{ name: 'read' }] } },
    },
    { type: 'request/context', data: { provider: 'p1', model: 'm1', contextWindow: 1000 } },
    { type: 'assistant/message', data: { message: { usage: { inputTokens: 10, outputTokens: 2 } } } },
    {
      type: 'request/header',
      data: { header: { config: { provider: 'p2', model: 'm2' }, tools: [{ name: 'write' }] } },
    },
  ])
  assert.equal(info.provider, 'p2')
  assert.equal(info.model, 'm2')
  assert.equal(info.origin, 'request')
  assert.equal(info.contextWindow, null, '旧窗口不能拼到新请求上')
  assert.equal(info.usage, null, '旧用量不能拼到新请求上')
  assert.equal(info.toolCount, 1)
  assert.deepEqual(info.toolNames, ['write'])
})

test('空 usage 不覆盖有效用量，旧格式与 0 都保留', () => {
  const info1 = latestRequestInfo([
    { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } },
    { type: 'assistant/message', data: { message: { usage: { inputTokens: 7, outputTokens: 3 } } } },
    { type: 'assistant/message', data: { message: { usage: {} } } },
  ])
  assert.deepEqual(info1.usage, { inputTokens: 7, outputTokens: 3, totalTokens: 10 })

  const info2 = latestRequestInfo([
    { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } },
    { type: 'assistant/message', data: { usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } } },
  ])
  assert.deepEqual(info2.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })
})

test('实发 strict 只读该条请求头，后来的模型选择不补进旧请求', () => {
  const events = [
    { type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'read' }] } } },
    { type: 'model/selection', data: { selection: { provider: 'p', model: 'm', reasoningEffort: 'high' } } },
  ]
  const preview = latestRequestInfo(events, { provider: 'p', model: 'm', reasoningEffort: 'high' })
  const live = latestRequestInfo(events, {}, { strict: true })
  assert.equal(preview.reasoningEffort, 'high')
  assert.equal(live.reasoningEffort, '', '旧请求头没记推理强度，实发留空')
  assert.equal(live.origin, 'request')
  assert.equal(live.toolCount, 1)
})

test('token 估算按字节和字符取较大值，空文本为 0', () => {
  assert.equal(estimateTokens(0, 0), 0)
  assert.equal(estimateTokens(3600, 100), 1000)
  assert.equal(estimateTokens(0, 160), 100)
})
