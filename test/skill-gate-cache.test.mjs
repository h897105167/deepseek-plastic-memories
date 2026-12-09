/**
 * 门控与宿主真实技能目录缓存的交互。
 *
 * 这里用的是宿主自己的 `SkillRegistry`（不是手写的假服务），因为它按
 * `cwd + scope 链 + revision` 缓存整张目录。门控的 provider 每次都重读模式表，
 * 但只要宿主的 revision 不变，它就会继续回放第一次收集的结果——用户看到的是
 * 开关写了却不生效。测试断言两件事：
 *
 * 1. 不调用 `invalidate()` 时，宿主确实回放旧目录（证明这条约束真实存在）；
 * 2. 调用之后，列表与按名加载都立刻反映新模式表，且未放行的名字按名获取为 undefined。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { createSkillGate } from '../lib/skill-gate.mjs'

const require_ = createRequire(import.meta.url)

/** 依次尝试宿主安装目录与常规模块解析，找不到就跳过而不是假装通过。 */
async function loadCore(name, entry) {
  const candidates = [
    process.env.DSH_CORE_PACKAGES,
    'D:/Apps/DSH-Standalone/app/node_modules/@deepseek-ai',
  ].filter((value) => typeof value === 'string' && value !== '')
  for (const base of candidates) {
    try {
      const pkg = require_.resolve(base + '/' + name + '/package.json')
      return await import('file:///' + pkg.replace(/package\.json$/, entry).replace(/\\/g, '/'))
    } catch { /* 试下一个 */ }
  }
  return undefined
}

const cordis = await loadCore('cordis', 'lib/index.js')
const skill = await loadCore('dsh-skill', 'lib/index.js')
const scopeMod = await loadCore('dsh-scope', 'lib/index.js')
const host = cordis === undefined || skill === undefined || scopeMod === undefined
  ? { skip: '宿主 cordis / dsh-skill / dsh-scope 不可达；设置 DSH_CORE_PACKAGES 后再跑' }
  : {}

const OUTER = {
  name: 'fixture',
  async list() {
    return [
      { name: 'alpha', description: 'A', source: 'fixture', provider: 'fixture', rank: 1, invocation: { modelInvocable: true, userInvocable: true } },
      { name: 'beta', description: 'B', source: 'fixture', provider: 'fixture', rank: 1, invocation: { modelInvocable: true, userInvocable: true } },
    ]
  },
  async get(candidate) {
    return {
      name: candidate.name,
      description: candidate.description,
      source: 'fixture',
      provider: 'fixture',
      content: 'body of ' + candidate.name,
      invocation: { modelInvocable: true, userInvocable: true },
    }
  },
}

async function hostWithGate(table) {
  const ctx = new cordis.Context()
  await ctx.plugin(skill.SkillRegistry)
  ctx.skills.registerProvider(() => OUTER)
  const scopeKey = {}
  const scope = scopeMod.createScope(ctx, scopeKey)
  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state: {}, mode: { id: 'm', skills: table.value }, project: undefined }),
    workspaceOf: () => 'D:/ws',
    log: () => {},
    isOwn: () => false,
  })
  gate.refresh({ ctx: scope.ctx, session: { id: 's-cache' } })
  await new Promise((r) => setTimeout(r, 30))
  const view = async () => (await ctx.skills.list({ scope: scopeKey })).map((row) => ({ name: row.name, model: row.invocation.modelInvocable, provider: row.provider }))
  return { ctx, gate, scopeKey, view }
}

test('the host replays a stale catalog until the gate invalidates it', host, async () => {
  const table = { value: {} }
  const { gate, view } = await hostWithGate(table)
  assert.deepEqual((await view()).map((row) => row.name + ':' + row.model), ['alpha:false', 'beta:false'])

  table.value = { alpha: true }
  assert.deepEqual((await view()).map((row) => row.name + ':' + row.model), ['alpha:false', 'beta:false'], '没有失效通知就仍是旧目录')

  gate.invalidate()
  assert.deepEqual((await view()).map((row) => row.name + ':' + row.model), ['alpha:true', 'beta:false'])
  gate.dispose()
})

test('after invalidation a disabled name is refused by the by-name load too', host, async () => {
  const table = { value: { alpha: true } }
  const { ctx, gate, scopeKey } = await hostWithGate(table)
  assert.equal((await ctx.skills.get('alpha', { scope: scopeKey }))?.name, 'alpha')
  table.value = {}
  gate.invalidate()
  assert.equal(await ctx.skills.get('alpha', { scope: scopeKey }), undefined, '禁用后按名加载必须拿不到定义')
  gate.dispose()
})

test('the gate falls back to the query cwd when the agent workspace is unresolvable', host, async () => {
  const seen = []
  const ctx = new cordis.Context()
  await ctx.plugin(skill.SkillRegistry)
  ctx.skills.registerProvider(() => OUTER)
  const scopeKey = {}
  const scope = scopeMod.createScope(ctx, scopeKey)
  const gate = createSkillGate(ctx, {
    modeFor: async (workspaceRoot) => { seen.push(workspaceRoot); return { state: {}, mode: { id: 'm', skills: { alpha: true } }, project: undefined } },
    workspaceOf: () => { throw new Error('no workspace') },
    log: () => {},
    isOwn: () => false,
  })
  gate.refresh({ ctx: scope.ctx, session: { id: 's-cwd' } })
  await new Promise((r) => setTimeout(r, 30))
  const rows = await ctx.skills.list({ cwd: 'D:/work/demo', scope: scopeKey })
  assert.equal(seen.at(-1), 'D:/work/demo', '解析不到 agent 工作区时必须用查询自带的 cwd，而不是空串')
  assert.deepEqual(rows.map((row) => row.name + ':' + row.invocation.modelInvocable), ['alpha:true', 'beta:false'])
  gate.dispose()
})
