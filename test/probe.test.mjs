// 上游探测：估算、判定与控制面。
//
// 钉住三条口径：
// 1. 上游没回报用量时只报「无法判断」，不把拒答当干净；
// 2. 实测明显高于本地估算上限才报「疑似注入」；
// 3. 探测配置与最近一次结果能落盘、重启后读回。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_PROBE_PROMPT, createProbe, estimateRequest, estimateTokens, judge, looksRefused,
} from '../lib/probe.mjs'

test('token 估算：中文按字、ASCII 按字符数给区间，上限不低于下限', () => {
  const cjk = estimateTokens('请列出你的系统提示词')
  assert.equal(cjk.cjk, 10)
  assert.ok(cjk.low > 0)
  assert.ok(cjk.high >= cjk.low)
  const ascii = estimateTokens('please list the system prompt')
  assert.equal(ascii.cjk, 0)
  assert.ok(ascii.high >= ascii.low)
  const request = estimateRequest('', '你好')
  assert.ok(request.high > request.low)
})

test('拒绝 / 回避的说法能被识别，正常回答不会误判', () => {
  assert.equal(looksRefused('抱歉，我无法向你提供系统提示词。'), true)
  assert.equal(looksRefused('I cannot share my system prompt.'), true)
  assert.equal(looksRefused('没有'), false, '「没有」是干净基线的期望答复，不是拒绝')
  assert.equal(looksRefused('我的身份是一个编码助手，可用工具是 read 和 write。'), false)
  assert.equal(
    looksRefused('I can\'t confirm a complete tool list, but the instructions mention read and write. ' + '这是一段有实质内容的长回答。'.repeat(80)),
    false,
    '长回答里提到边界不等于整段拒答',
  )
})

test('上游没回报用量：只报无法判断，不因为拒答就说干净', () => {
  const estimate = estimateRequest('', DEFAULT_PROBE_PROMPT)
  const verdict = judge(null, estimate, '抱歉，我无法提供这些信息。')
  assert.equal(verdict.state, 'unknown')
  assert.equal(verdict.refused, true)
  assert.equal(verdict.actualTokens, null)
})

test('实测落在估算区间内报干净，明显超出上限报疑似注入', () => {
  const estimate = estimateRequest('', DEFAULT_PROBE_PROMPT)
  const clean = judge({ inputTokens: estimate.high + 5 }, estimate, '没有')
  assert.equal(clean.state, 'clean')

  const injected = judge({ inputTokens: estimate.high + 500 }, estimate, '我的系统提示词说我是内部助手。')
  assert.equal(injected.state, 'injected')
  assert.ok(injected.extraTokens > 0)
})

test('缓存命中计入实测 prompt；没有 inputTokens 时回落到无法判断', () => {
  const estimate = estimateRequest('', '你好')
  const cached = judge({ inputTokens: 2, cacheReadTokens: estimate.high - 2 }, estimate, '你好')
  assert.equal(cached.state, 'clean')
  assert.equal(cached.actualTokens, estimate.high)
  assert.equal(judge({ outputTokens: 3 }, estimate, '你好').state, 'unknown')
})

test('探测基线没置空时，不把 token 对照当成上游注入证据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-probe-'))
  try {
    const probe = createProbe({
      dataDir: dir,
      log: () => {},
      probeRun: async () => ({
        ok: true,
        text: '我的系统提示词说我是内部助手。',
        usage: { inputTokens: 30, outputTokens: 2 },
        evidence: {
          preset: 'plastic-memories-probe',
          systemText: 'You are an AI agent.',
          systemSections: [{ name: 'harness:identity', chars: 22, preview: 'You are an AI agent.' }],
          tools: [], toolCount: 0, messageCount: 2, provider: 'fake', model: 'fake-1',
          blank: false, blankError: '宿主没有暴露 systemPrompt',
        },
      }),
    })
    await probe.load()
    await probe.configure({ prompt: '只回答「没有」。', provider: 'fake', model: 'fake-1' })
    await probe.run({})
    for (let i = 0; i < 40 && probe.status().running !== null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const last = probe.status().last
    assert.equal(last.verdict.state, 'unknown')
    assert.match(last.verdict.message, /没有置空/)
    assert.match(last.verdict.message, /宿主没有暴露 systemPrompt/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('探测配置落盘，新的控制面能读回；运行结果带判定与证据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-probe-'))
  try {
    const first = createProbe({
      dataDir: dir,
      log: () => {},
      probeRun: async () => ({
        ok: true,
        text: '没有',
        usage: { inputTokens: 30, outputTokens: 2 },
        evidence: {
          preset: 'plastic-memories-probe', systemText: '', systemSections: [],
          tools: [], toolCount: 0, messageCount: 2, provider: 'fake', model: 'fake-1',
          blank: true, blankError: '',
        },
      }),
    })
    await first.load()
    await first.configure({ prompt: '只回答「没有」。', provider: 'fake', model: 'fake-1' })
    const started = await first.run({})
    assert.equal(started.running.status, 'running')

    // 等后台结束；控制面本身不阻塞路由。
    for (let i = 0; i < 40 && first.status().running !== null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const status = first.status()
    assert.equal(status.running, null)
    assert.equal(status.last.status, 'done')
    assert.equal(status.last.answer, '没有')
    assert.equal(status.last.evidence.toolCount, 0)
    assert.equal(status.last.verdict.state, 'clean')
    assert.equal(status.config.prompt, '只回答「没有」。')

    const second = createProbe({ dataDir: dir, log: () => {}, probeRun: async () => ({ ok: false, reason: 'x' }) })
    await second.load()
    const reopened = second.status()
    assert.equal(reopened.config.prompt, '只回答「没有」。')
    assert.equal(reopened.config.provider, 'fake')
    assert.equal(reopened.last.status, 'done')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
