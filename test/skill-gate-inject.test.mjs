/**
 * Skill-gate behaviour against a REAL Cordis context, not a stand-in object.
 *
 * The earlier version of this test used a hand-written proxy that threw on `skills`.
 * That reproduced the symptom but proved nothing about the fix: the real question is
 * whether the gate can be installed at all under Cordis's rule that a service may only
 * be read from a fiber that declared it in `inject` (cordis lib/index.js:1043, error at
 * :1064). These tests build an actual Cordis app, give it a real `skills` service, and
 * drive the gate through it.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

import { createSkillGate } from '../lib/skill-gate.mjs'

// The plugin ships without node_modules: it is mounted into a host that owns Cordis.
// Resolve the host's copy when one is reachable (DSH_CORDIS_PATH, or a sibling install),
// and skip the context-backed cases with an explicit message when it is not. A skip is
// reported as a skip, never as a pass.
const require_ = createRequire(import.meta.url)

function loadCordis() {
  const candidates = [
    process.env.DSH_CORDIS_PATH,
    'D:/Apps/DSH-Standalone/app/node_modules/@deepseek-ai/cordis/package.json',
    '@deepseek-ai/cordis/package.json',
  ].filter((value) => typeof value === 'string' && value !== '')
  for (const candidate of candidates) {
    try {
      const entry = candidate.endsWith('package.json') ? candidate : candidate + '/package.json'
      const pkgPath = require_.resolve(entry)
      return require_(pkgPath.replace(/package\.json$/, 'lib/index.js'))
    } catch { /* try the next candidate */ }
  }
  return undefined
}

const cordis = loadCordis()
const Context = cordis?.Context
const contextTests = Context === undefined ? { skip: 'no Cordis copy reachable; set DSH_CORDIS_PATH to run the context-backed cases' } : {}

/**
 * Build a Cordis app shaped like the real host: the skills service is provided by a
 * plugin fiber, not by the root context.
 *
 * That distinction is the whole bug. Measured on cordis 4.2.0-alpha.2:
 *   - a service provided at the root is readable from anywhere (returns the value);
 *   - a service provided by a plugin fiber is only readable from a fiber that declares
 *     it in inject, and otherwise throws
 *     `cannot get property "skills" without inject` (cordis lib/index.js:1043/:1064).
 * The host provides skills from a plugin, so the second rule applies.
 *
 * @returns {Promise<{ ctx: any, registered: Function[] }>} app context and registrations.
 */
async function hostWithSkills() {
  const ctx = new Context()
  const registered = []
  await ctx.plugin({
    name: 'skill-registry-fixture',
    apply: (scoped) => {
      scoped.provide('skills', {
        registerProvider(create) {
          registered.push(create)
          return () => { const at = registered.indexOf(create); if (at >= 0) registered.splice(at, 1) }
        },
        list: async () => [],
        get: async () => undefined,
      })
    },
  })
  return { ctx, registered }
}

const gateApi = (log) => ({
  modeFor: async () => ({ state: {}, mode: { id: 'm', skills: {} }, project: undefined }),
  workspaceOf: () => 'D:/ws',
  log,
  isOwn: () => false,
})

test('the gate installs a provider inside a real Cordis agent scope', contextTests, async () => {
  const { ctx, registered } = await hostWithSkills()
  const gate = createSkillGate(ctx, gateApi(() => {}))
  const scoped = ctx.isolate('agent-1')
  gate.refresh({ ctx: scoped, session: { id: 'session-a' } })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(registered.length, 1, 'the gate must actually register a provider')
  gate.dispose()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(registered.length, 0, 'dispose must release it')
})

test('a fiber reads a plugin-provided service only when it declares inject', contextTests, async () => {
  const { ctx } = await hostWithSkills()
  const seen = {}
  await ctx.plugin({
    name: 'probe-no-inject',
    apply: (scoped) => {
      try { seen.withoutInject = String(scoped.skills) }
      catch (error) { seen.withoutInject = 'THROW: ' + error.message }
    },
  })
  await ctx.plugin({
    name: 'probe-with-inject',
    inject: ['skills'],
    apply: (scoped) => { seen.withInject = typeof scoped.skills.registerProvider },
  })
  assert.match(seen.withoutInject, /without inject/, 'no inject means the read is refused')
  assert.equal(seen.withInject, 'function', 'declaring inject makes the service readable')
})

test('the gate never throws out of refresh, even with no skills service at all', contextTests, async () => {
  const ctx = new Context()
  const lines = []
  const gate = createSkillGate(ctx, gateApi((m) => lines.push(m)))
  const scoped = ctx.isolate('agent-3')
  assert.doesNotThrow(() => gate.refresh({ ctx: scoped, session: { id: 'session-b' } }))
})

test('one provider per agent, and a second refresh does not stack another', contextTests, async () => {
  const { ctx, registered } = await hostWithSkills()
  const gate = createSkillGate(ctx, gateApi(() => {}))
  const scoped = ctx.isolate('agent-4')
  const agent = { ctx: scoped, session: { id: 'session-c' } }
  gate.refresh(agent)
  gate.refresh(agent)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(registered.length, 1)
})

test('own sessions are skipped', contextTests, async () => {
  const { ctx, registered } = await hostWithSkills()
  const gate = createSkillGate(ctx, { ...gateApi(() => {}), isOwn: () => true })
  gate.refresh({ ctx: ctx.isolate('agent-5'), session: { id: 'session-d' } })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(registered.length, 0)
})