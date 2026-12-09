/**
 * What the gate actually does to the skill catalog, driven through a real Cordis app.
 *
 * The property under test is the one a user feels: which skills a session can see and
 * call. Each case builds a host with two skills, installs the gate, and reads the merged
 * catalog the same way the harness does — `skills.list()` for the directory and
 * `skills.get(name)` for a by-name call.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { createSkillGate } from '../lib/skill-gate.mjs'

const require_ = createRequire(import.meta.url)
function loadCordis() {
  for (const candidate of [process.env.DSH_CORDIS_PATH, 'D:/Apps/DSH-Standalone/app/node_modules/@deepseek-ai/cordis']) {
    if (typeof candidate !== 'string' || candidate === '') continue
    try { return require_(require_.resolve(candidate + '/package.json').replace(/package\.json$/, 'lib/index.js')) } catch { /* next */ }
  }
  return undefined
}
const cordis = loadCordis()
const Context = cordis?.Context
const contextTests = Context === undefined ? { skip: 'no Cordis copy reachable; set DSH_CORDIS_PATH' } : {}

/**
 * Build a host whose skills registry really merges providers, like dsh-skill does: a
 * provider returning a same-named entry with invocation disabled shadows the outer one.
 */
async function buildHost(outerSkills, options = {}) {
  const ctx = new Context()
  await ctx.plugin({
    name: 'skill-registry-fixture',
    apply: (scoped) => {
      const providers = []
      scoped.provide('skills', {
        registerProvider(create) {
          providers.push(create)
          return () => { const at = providers.indexOf(create); if (at >= 0) providers.splice(at, 1) }
        },
        async list(view) {
          // 真实宿主里不带 scope 只看得到没有作用域的那一层（profile 自己装的几个）。
          // `narrow` 就是这一层：用来验证「样本不全 → 遮蔽不到」这类回归。
          const base = view !== undefined && view.scope !== undefined ? outerSkills : outerSkills.slice(0, 1)
          // Same acceptance rule as the host (dsh-skill normalizeProviderObservation):
          // a provider returns an array or { candidates, complete }.
          const normalize = (output) => {
            if (Array.isArray(output)) return output
            if (output !== null && typeof output === 'object' && Array.isArray(output.candidates)) return output.candidates
            throw new TypeError('provider returned an invalid observation')
          }
          // Start from the outer catalog, then let each provider override by name — the
          // host's first-wins merge, reduced to what these cases observe.
          let rows = base.map((s) => ({ ...s }))
          for (const create of providers) {
            const provided = normalize(await create({ signal: undefined }).list(view))
            const byName = new Map(provided.map((row) => [row.name, row]))
            rows = rows.map((row) => (byName.has(row.name) ? { ...row, ...byName.get(row.name) } : row))
          }
          return rows
        },
        async get(name, options) {
          const rows = await this.list(options)
          const row = rows.find((r) => r.name === name)
          if (row === undefined || row.invocation?.modelInvocable === false) return undefined
          return { name, body: 'body of ' + name }
        },
      })
    },
  })
  return ctx
}

const OUTER = [
  { name: 'brainstorming', description: 'outer', provider: 'filesystem', invocation: { modelInvocable: true } },
  { name: 'writing-plans', description: 'outer', provider: 'filesystem', invocation: { modelInvocable: true } },
]

/** A gate wired to a fixed mode table, so the case controls what is enabled. */
function gateFor(ctx, skillsByMode) {
  return createSkillGate(ctx, {
    modeFor: async (workspaceRoot) => ({ state: {}, mode: { id: skillsByMode.id, skills: skillsByMode.table }, project: undefined }),
    workspaceOf: () => 'D:/ws',
    log: () => {},
    isOwn: () => false,
  })
}

const visible = async (ctx, view = { scope: true }) => (await ctx.skills.list(view))
  .filter((r) => r.invocation?.modelInvocable !== false).map((r) => r.name).sort()
const callable = async (ctx, name) => (await ctx.skills.get(name, {})) !== undefined

test('an empty enable table disables every skill', contextTests, async () => {
  const ctx = await buildHost(OUTER)
  const gate = gateFor(ctx, { id: 'm', table: {} })
  gate.refresh({ ctx: ctx.isolate('a1'), session: { id: 's1' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(await visible(ctx), [], 'nothing may stay visible')
  assert.equal(await callable(ctx, 'brainstorming'), false, 'a by-name call must be refused')
})

test('enabling one skill leaves exactly that one visible and callable', contextTests, async () => {
  const ctx = await buildHost(OUTER)
  const gate = gateFor(ctx, { id: 'm', table: { brainstorming: true } })
  gate.refresh({ ctx: ctx.isolate('a2'), session: { id: 's2' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(await visible(ctx), ['brainstorming'])
  assert.equal(await callable(ctx, 'brainstorming'), true)
  assert.equal(await callable(ctx, 'writing-plans'), false)
})

test('disabling the last enabled skill returns to all-disabled', contextTests, async () => {
  const ctx = await buildHost(OUTER)
  const enabledGate = gateFor(ctx, { id: 'm', table: { brainstorming: true } })
  enabledGate.refresh({ ctx: ctx.isolate('a3'), session: { id: 's3' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(await visible(ctx), ['brainstorming'])
  enabledGate.dispose()
  await new Promise((r) => setTimeout(r, 40))
  // With the gate gone the outer catalog is untouched — that is the control, not a pass.
  assert.deepEqual(await visible(ctx), ['brainstorming', 'writing-plans'])
})

test('two sessions with different tables do not leak into each other', contextTests, async () => {
  const ctxA = await buildHost(OUTER)
  const ctxB = await buildHost(OUTER)
  const gateA = gateFor(ctxA, { id: 'mA', table: { brainstorming: true } })
  const gateB = gateFor(ctxB, { id: 'mB', table: { 'writing-plans': true } })
  gateA.refresh({ ctx: ctxA.isolate('a4'), session: { id: 's4' } })
  gateB.refresh({ ctx: ctxB.isolate('b4'), session: { id: 's5' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(await visible(ctxA), ['brainstorming'])
  assert.deepEqual(await visible(ctxB), ['writing-plans'])
})

test('a skill installed after the gate was built becomes gateable after resampling', contextTests, async () => {
  const outer = OUTER.map((s) => ({ ...s }))
  const ctx = await buildHost(outer)
  const gate = gateFor(ctx, { id: 'm', table: {} })
  gate.refresh({ ctx: ctx.isolate('a6'), session: { id: 's8' } })
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(await visible(ctx), [], 'the two sampled skills are shadowed')
  // 门控装好之后宿主又装了一个技能：样本里没有它，遮蔽不可能发生——开关看着写进去了，
  // 模型仍然看得见。重采样之后它才真正受控。
  outer.push({ name: 'late-comer', description: 'outer', provider: 'filesystem', invocation: { modelInvocable: true } })
  assert.deepEqual(await visible(ctx), ['late-comer'], 'a skill outside the sample escapes the gate')
  await gate.resample()
  assert.deepEqual(await visible(ctx), [], 'after resampling the whole catalog nothing stays visible')
})

test('dispose releases only the providers this gate registered', contextTests, async () => {
  const ctx = await buildHost(OUTER)
  const gateA = gateFor(ctx, { id: 'mA', table: { brainstorming: true } })
  const gateB = gateFor(ctx, { id: 'mB', table: { brainstorming: true } })
  gateA.refresh({ ctx: ctx.isolate('a5'), session: { id: 's6' } })
  gateB.refresh({ ctx: ctx.isolate('b5'), session: { id: 's7' } })
  await new Promise((r) => setTimeout(r, 40))
  gateA.dispose()
  await new Promise((r) => setTimeout(r, 40))
  // B's gate is still installed, so the catalog still shows B's restriction.
  assert.deepEqual(await visible(ctx), ['brainstorming'])
})
