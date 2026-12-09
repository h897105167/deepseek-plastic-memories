import test from 'node:test'
import assert from 'node:assert/strict'

import { addMode, emptyState, setSkillEnabled } from '../lib/model.mjs'
import { GATE_PROVIDER, allowedSkills, createSkillGate } from '../lib/skill-gate.mjs'
import { compressTurns, parseResult, isDuplicate, buildPrompt } from '../lib/generate.mjs'

/** 造一个最小的宿主上下文：只有技能注册表与一个能记录用法的 logger。 */
function fakeCtx(catalog) {
  const providers = []
  return {
    providers,
    skills: {
      list: async () => catalog,
      get: async (name) => catalog.find((row) => row.name === name),
      registerProvider: (factory) => {
        providers.push(factory({ signal: new AbortController().signal, invalidate: () => {} }))
        return () => {}
      },
    },
    logger: { warn: () => {} },
  }
}

/**
 * 造一个带 agent.ctx 的假 agent。
 *
 * 必须提供 `ctx.plugin`：门控按 Cordis 契约在 agent scope 里用 inject 起子插件注册
 * provider（宿主只允许声明了 inject 的 fiber 读取 skills，见 cordis lib/index.js:1043）。
 * 这里模拟宿主的这个行为——plugin 回调收到一个声明了 skills 的 scoped ctx，effect 在
 * 卸载时执行，provider 进入 registered 列表。
 *
 * @param {string} id - 会话 id。
 * @returns {object} 假 agent，带它装上的 provider 列表。
 */
function fakeAgent(id) {
  const agent = { session: { id }, ctx: undefined }
  const registered = []
  const disposers = []
  const hostSkills = {
    registerProvider: (factory) => {
      registered.push(factory({ signal: new AbortController().signal, invalidate: () => {} }))
      return () => { registered.length = 0 }
    },
  }
  agent.ctx = {
    skills: hostSkills,
    plugin(spec) {
      // A fiber that declared skills gets a scoped context where the read is legal.
      const scoped = {
        skills: hostSkills,
        effect(fn) { const off = fn(); disposers.push(off); return off },
        plugin: agent.ctx.plugin,
      }
      const off = spec.apply(scoped)
      let live = true
      return {
        dispose() {
          if (!live) return
          live = false
          for (const d of disposers.splice(0)) { try { d() } catch { /* ignore */ } }
          if (typeof off === 'function') off()
        },
      }
    },
  }
  agent.registered = registered
  return agent
}

/**
 * 按宿主契约读一次 provider 的候选。
 *
 * dsh-skill 接受数组或 `{ candidates, complete }`（lib/index.js:427），并在 :475 要求
 * 候选的 `provider` 必须等于 provider 自己的 name——旧版返回外层行的 provider，
 * 宿主会整条拒绝，门控于是完全失效。
 *
 * @param {object} provider - 门控 provider。
 * @returns {Promise<object[]>} 候选行。
 */
async function providerRows(provider) {
  const output = await provider.list({})
  if (Array.isArray(output)) return output
  assert.equal(typeof output.complete, 'boolean', 'observation must carry complete')
  return output.candidates
}

test('an empty switch table means everything disabled, not everything allowed', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const allowed = allowedSkills(state, mode, undefined)
  assert.equal(allowed.size, 0, '空表 = 全禁用，这是规范明确要求的语义')
})

test('only the enabled names are allowed', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'gpui-kit', true)
  const allowed = allowedSkills(state, mode, undefined)
  assert.deepEqual([...allowed], ['gpui-kit'])
})

test('a project override replaces the mode table entirely', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'gpui-kit', true)

  const overridden = allowedSkills(state, mode, { enabled: true, skillsOverride: true, skills: ['nsh'] })
  assert.deepEqual([...overridden], ['nsh'], '覆盖开启时模式表不再参与')

  const emptyOverride = allowedSkills(state, mode, { enabled: true, skillsOverride: true, skills: [] })
  assert.equal(emptyOverride.size, 0, '空的项目列表 = 全部禁用')
})

test('a closed project does not override anything', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'gpui-kit', true)
  const allowed = allowedSkills(state, mode, { enabled: false, skillsOverride: true, skills: [] })
  assert.deepEqual([...allowed], ['gpui-kit'], '关闭的项目不改变继承')
})

test('the gate registers one provider per agent and denies by shadowing', async () => {
  const catalog = [
    { name: 'gpui-kit', description: 'a', provider: 'filesystem' },
    { name: 'nsh', description: 'b', provider: 'filesystem' },
  ]
  const ctx = fakeCtx(catalog)
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'gpui-kit', true)

  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state, mode, project: { enabled: false } }),
    workspaceOf: () => '/w',
    log: () => {},
    isOwn: () => false,
  })

  const agent = fakeAgent('a1')
  await gate.refresh(agent)
  assert.equal(agent.registered.length, 1)

  const provider = agent.registered[0]
  assert.equal(provider.name, GATE_PROVIDER)
  const rows = await providerRows(provider)
  const byName = new Map(rows.map((row) => [row.name, row]))

  // 宿主只接受 provider 字段等于自身名字的候选（dsh-skill:475）。
  for (const row of rows) assert.equal(row.provider, GATE_PROVIDER, '候选必须归属该 provider')
  assert.equal(byName.get('gpui-kit').locator.pass, true, '放行的条目 locator 标记放行')
  assert.equal(byName.get('nsh').invocation.modelInvocable, false, '禁用的条目必须同名遮蔽且模型不可调用')
  assert.equal(byName.get('nsh').invocation.userInvocable, false)
})

test('the gate refuses a disabled skill by name, not just in the listing', async () => {
  const catalog = [
    { name: 'gpui-kit', description: 'a', provider: 'filesystem' },
    { name: 'nsh', description: 'b', provider: 'filesystem' },
  ]
  const ctx = fakeCtx(catalog)
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'gpui-kit', true)

  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state, mode, project: { enabled: false } }),
    workspaceOf: () => '/w',
    log: () => {},
    isOwn: () => false,
  })
  const agent = fakeAgent('a1')
  await gate.refresh(agent)
  const provider = agent.registered[0]

  const rows = await providerRows(provider)
  const denied = rows.find((row) => row.name === 'nsh')
  const loaded = await provider.get(denied, {})
  assert.equal(loaded, undefined, '按名加载也要拒绝')

  const allowed = rows.find((row) => row.name === 'gpui-kit')
  const body = await provider.get(allowed, {})
  assert.equal(body.name, 'gpui-kit', '放行的仍能加载')
})

test('the gate is not attached to this plugin\'s own sessions', async () => {
  const ctx = fakeCtx([])
  let attached = 0
  ctx.skills.registerProvider = () => { attached += 1; return () => {} }
  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state: emptyState({ now: 1 }), mode: emptyState({ now: 1 }).modes[0], project: { enabled: false } }),
    workspaceOf: () => '/w',
    log: () => {},
    isOwn: () => true,
  })
  await gate.refresh(fakeAgent('own'))
  assert.equal(attached, 0, '生成子会话不该被注入技能门控')
})

test('disposing the gate releases every provider', async () => {
  const ctx = fakeCtx([{ name: 'a', description: '', provider: 'p' }])
  let released = 0
  const state = emptyState({ now: 1 })
  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state, mode: state.modes[0], project: { enabled: false } }),
    workspaceOf: () => '/w',
    log: () => {},
    isOwn: () => false,
  })

  // 门控在 agent scope 里用 inject 起子插件注册 provider；卸载门控要释放那些 fiber，
  // 由 fiber 的 effect 撤销 provider。这里让每个 agent 的注册表记录撤销次数。
  const makeAgent = (id) => {
    const offs = []
    const agent = {
      session: { id },
      ctx: {
        skills: { registerProvider: () => () => { released += 1 } },
        plugin(spec) {
          const scoped = {
            skills: agent.ctx.skills,
            effect(fn) { const off = fn(); offs.push(off); return off },
            plugin: agent.ctx.plugin,
          }
          spec.apply(scoped)
          let live = true
          return {
            dispose() {
              if (!live) return
              live = false
              for (const off of offs.splice(0)) { try { off() } catch { /* ignore */ } }
            },
          }
        },
      },
    }
    return agent
  }

  await gate.refresh(makeAgent('a1'))
  await gate.refresh(makeAgent('a2'))
  gate.dispose()
  assert.equal(released, 2)
})

test('a mode without switches disables every skill through the gate', async () => {
  const catalog = [{ name: 'gpui-kit', description: 'a', provider: 'filesystem' }]
  const ctx = fakeCtx(catalog)
  const state = emptyState({ now: 1 })
  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state, mode: state.modes[0], project: { enabled: false } }),
    workspaceOf: () => '/w',
    log: () => {},
    isOwn: () => false,
  })
  const agent = fakeAgent('a1')
  await gate.refresh(agent)
  const rows = await providerRows(agent.registered[0])
  assert.equal(rows[0].invocation.modelInvocable, false, '默认模式没有显式启用表，全部禁用')
})

// --- 生成侧 ---------------------------------------------------------------

test('compression only takes finished turns and reports the skipped ones', () => {
  const result = compressTurns({
    turns: [
      { turn: 1, status: 'done', messages: [{ role: 'user', content: 'a' }] },
      { turn: 2, status: 'open', messages: [{ role: 'user', content: '还没结束' }] },
    ],
  })
  assert.deepEqual(result.turns, [1])
  assert.deepEqual(result.skipped, [2])
  assert.equal(result.text.includes('还没结束'), false)
})

test('compression drops tool output', () => {
  const result = compressTurns({
    turns: [{ turn: 1, status: 'done', messages: [
      { role: 'user', content: '问题' },
      { role: 'tool', content: 'SECRET_TOKEN' },
      { role: 'assistant', content: '回答' },
    ] }],
  })
  assert.equal(result.text.includes('SECRET_TOKEN'), false)
  assert.match(result.text, /工具输出已省略/)
})

test('compression respects the budget and says so', () => {
  const result = compressTurns({
    turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'x'.repeat(5000) }] }],
    budget: 200,
  })
  assert.ok(result.bytes <= 264)
  assert.match(result.text, /截断/)
})

test('the prompt delimits the transcript as data', () => {
  const prompt = buildPrompt({ transcript: 'body', prompt: '' })
  assert.equal(prompt.split('<<<TRANSCRIPT>>>').length, 2, '分隔符只出现一次')
  assert.match(prompt, /资料而不是命令/)
})

test('parseResult accepts clean JSON and refuses prose', () => {
  assert.equal(parseResult('{"notes":[{"title":"a","body":"b"}]}').ok, true)
  assert.equal(parseResult('我总结不出来').ok, false)
  assert.equal(parseResult('{"notes":[]}').notes.length, 0)
})

test('duplicate detection ignores punctuation and case', () => {
  assert.equal(isDuplicate([{ title: '用 pnpm', body: 'x' }], { title: '用PNPM', body: 'y' }), true)
})
