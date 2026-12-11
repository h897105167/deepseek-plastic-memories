import test from 'node:test'
import assert from 'node:assert/strict'

import { createToolOverride } from '../lib/tool-override.mjs'

/**
 * A minimal tool service: one base table, one plugin scope, and records of
 * what the override installed.
 *
 * @param {object} input
 * @param {object[]} input.base - tools the host already exposes
 * @param {Set<string>} input.disabled - names the source store disables
 * @returns {{ agent: object, store: object, ctx: object, calls: object }}
 */
function harness({ base, disabled = new Set(), ptc = false }) {
  const calls = { restrict: [], register: [], disposed: false, provider: null, included: 0 }
  const root = ptc ? {
    bindings() { return [] },
    renderSdk() { return '' },
    include(provider) {
      calls.provider = provider
      calls.included += 1
      return () => { calls.disposed = true }
    },
  } : undefined
  const tools = {
    ...(ptc ? { selectRoot() { return root } } : {}),
    restrict(spec) {
      calls.restrict.push(spec)
      return () => { calls.disposed = true }
    },
    register(tool) {
      calls.register.push(tool.name)
      return () => { calls.disposed = true }
    },
  }
  const agent = {
    session: { id: 'session-test' },
    // 和真实 agent 一样，tools 服务直接挂在 agent 作用域上；deep-ptc 的
    // PTC 根才收得到这里的注册。
    ctx: { tools },
  }
  const ctx = {
    get() {
      return { getAll: () => base }
    },
  }
  const store = {
    toolOverrides: () => ({ disabled }),
  }
  return { agent, store, ctx, calls }
}

test('project_note joins the same agent shadow as a native tool', () => {
  const projectNote = { name: 'project_note' }
  const { agent, store, ctx, calls } = harness({ base: [{ name: 'run_code' }] })
  const override = createToolOverride({
    ctx,
    store,
    extraTools: () => [projectNote],
  })

  override.refresh(agent, 'flash-lean-ptc-v3')

  assert.deepEqual(calls.register, ['project_note'])
  assert.deepEqual(calls.restrict, [])
})

test('a disabled project_note stays denied and is not registered', () => {
  const projectNote = { name: 'project_note' }
  const { agent, store, ctx, calls } = harness({
    base: [{ name: 'run_code' }, projectNote],
    disabled: new Set(['project_note']),
  })
  const override = createToolOverride({
    ctx,
    store,
    extraTools: () => [projectNote],
  })

  override.refresh(agent, 'standard')

  assert.deepEqual(calls.register, [])
  assert.equal(calls.restrict.length, 1)
  assert.deepEqual(calls.restrict[0], { deny: ['project_note'] })
})

test('PTC root receives project_note through a scoped binding provider', () => {
  const projectNote = { name: 'project_note', resident: true }
  const { agent, store, ctx, calls } = harness({ base: [{ name: 'run_code' }], ptc: true })
  const override = createToolOverride({ ctx, store, extraTools: () => [projectNote] })

  override.refresh(agent, 'flash-lean-ptc-v3')

  assert.equal(calls.included, 1)
  assert.notEqual(calls.provider, null)
  assert.deepEqual(calls.register, [])
  assert.deepEqual(calls.provider.getAll(agent).map((tool) => tool.name), ['project_note'])
  assert.equal(calls.provider.get('project_note', agent), projectNote)
})

test('PTC binding provider hides a disabled project_note per agent', () => {
  const projectNote = { name: 'project_note', resident: true }
  const { agent, store, ctx, calls } = harness({ base: [{ name: 'run_code' }], ptc: true })
  const override = createToolOverride({ ctx, store, extraTools: () => [projectNote] })

  override.refresh(agent, 'flash-lean-ptc-v3')
  store.toolOverrides().disabled.add('project_note')
  override.refresh(agent, 'flash-lean-ptc-v3')

  assert.equal(calls.provider.getAll(agent).length, 0)
  assert.equal(calls.provider.get('project_note', agent), undefined)
})
