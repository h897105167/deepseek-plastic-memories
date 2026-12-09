/**
 * 技能批量开关与“新模式默认全选”的行为测试。
 *
 * 这些用例刻意从「磁盘上的状态」与「门控实际放行结果」两头检查，而不是只看
 * 某个函数返回了什么：用户能感知的是写完之后的持久状态，以及下一次请求里技能
 * 到底能不能被列出来、按名调用得到。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addMode, emptyState, setAllSkills, setSkillEnabled, skillNames, skillReport } from '../lib/model.mjs'
import { ConflictError, loadState, mutateState, statePath } from '../lib/store.mjs'
import { allowedSkills } from '../lib/skill-gate.mjs'

const INSTALLED = ['brainstorming', 'nsh', 'gpui-kit', 'writing-plans', 'qemu-sandbox']

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'plame-bulk-'))
}

test('skill names are trimmed, de-duplicated and ignore malformed rows', () => {
  const rows = [
    { name: ' gpui-kit ' },
    'nsh',
    { name: 'gpui-kit' },
    { name: '' },
    { name: 7 },
    null,
    '   ',
  ]
  assert.deepEqual(skillNames(rows), ['gpui-kit', 'nsh'])
  assert.deepEqual(skillNames(undefined), [])
})

test('a new mode stores every skill installed at creation time, explicitly enabled', () => {
  const state = emptyState({ now: 1 })
  const mode = addMode(state, '工作', 2, ['gpui-kit', 'nsh', 'gpui-kit'])

  assert.deepEqual(Object.keys(mode.skills).sort(), ['gpui-kit', 'nsh'])
  assert.equal(allowedSkills(state, mode, undefined).size, 2, '门控看到的必须是显式启用，而不是靠缺省放行')
  // 初始模式是另一个模式，不受影响。
  assert.deepEqual(state.modes[0].skills, {})
})

test('a first-run state built with installed skills enables exactly those', () => {
  const state = emptyState({ now: 5, installedSkills: ['nsh', 'gpui-kit'] })
  assert.deepEqual(state.modes[0].skills, { nsh: true, 'gpui-kit': true })
  assert.equal(allowedSkills(state, state.modes[0], undefined).size, 2)
})

test('an existing mode is never rewritten by the new-mode default', () => {
  const state = emptyState({ now: 1 })
  const existing = state.modes[0]
  existing.skills = { nsh: true }
  const created = addMode(state, '另一个', 2, ['gpui-kit', 'nsh'])

  assert.deepEqual(existing.skills, { nsh: true }, '旧模式的开关原样保留')
  assert.deepEqual(created.skills, { 'gpui-kit': true, nsh: true })
})

test('select-all writes every installed name, including ones a panel list would not render', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const state = emptyState({ now: 1 })
    await mutateState(path, () => {}, { seed: state })

    const many = Array.from({ length: 60 }, (_, i) => 'skill-' + String(i).padStart(2, '0'))
    const outcome = await mutateState(path, (current) => {
      setAllSkills(current, current.modes[0].id, many, true)
      return current.modes[0].skills
    })

    assert.equal(Object.keys(outcome.result).length, 60)
    const reloaded = await loadState(path)
    const stored = Object.keys(reloaded.state.modes[0].skills)
    assert.equal(stored.length, 60, '全选必须落在磁盘上，而不是只活在内存里')
    assert.deepEqual(stored.sort(), many.slice().sort())
    assert.equal(allowedSkills(reloaded.state, reloaded.state.modes[0], undefined).size, 60)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('clear-all leaves an empty table, and empty still means fully disabled', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await mutateState(path, () => {}, { seed: emptyState({ now: 1 }) })
    await mutateState(path, (current) => {
      setAllSkills(current, current.modes[0].id, INSTALLED, true)
    })
    const cleared = await mutateState(path, (current) => {
      setAllSkills(current, current.modes[0].id, INSTALLED, false)
      return current.modes[0]
    })

    assert.deepEqual(cleared.result.skills, {})
    const reloaded = await loadState(path)
    assert.equal(allowedSkills(reloaded.state, reloaded.state.modes[0], undefined).size, 0,
      '取消全选之后必须是真禁用，不能退回“空表=放行”')
    assert.deepEqual(skillReport(reloaded.state, reloaded.state.modes[0].id, INSTALLED).enabled, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale revision makes the whole bulk write fail, leaving no partial state', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const first = await mutateState(path, () => {}, { seed: emptyState({ now: 1 }) })
    const staleRevision = first.revision
    // 外部改动：另一个窗口把某个技能打开。
    await mutateState(path, (current) => { setSkillEnabled(current, current.modes[0].id, 'nsh', true) })

    await assert.rejects(
      () => mutateState(path, (current) => {
        setAllSkills(current, current.modes[0].id, INSTALLED, true)
      }, { expectedRevision: staleRevision }),
      ConflictError,
    )

    const after = await loadState(path)
    assert.deepEqual(Object.keys(after.state.modes[0].skills), ['nsh'],
      '冲突时不能留下半张表：磁盘上仍是冲突前的内容')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bulk writes leave other modes and the project override flag untouched', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const seeded = emptyState({ now: 1 })
    const other = addMode(seeded, '另一个', 2, ['nsh'])
    await mutateState(path, () => {}, { seed: seeded })

    const outcome = await mutateState(path, (current) => {
      const target = current.modes[0]
      setAllSkills(current, target.id, INSTALLED, true)
      return current
    })

    const modes = outcome.result.modes
    const untouched = modes.find((m) => m.id === other.id)
    assert.deepEqual(untouched.skills, { nsh: true }, '别的模式保持自己的表')
    assert.equal(outcome.result.workspaces && Object.keys(outcome.result.workspaces).length, 0,
      '批量技能开关不该创建或修改项目记录')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the stored JSON itself carries the bulk result, not just the in-memory object', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await mutateState(path, () => {}, { seed: emptyState({ now: 1 }) })
    await mutateState(path, (current) => {
      setAllSkills(current, current.modes[0].id, ['nsh', 'gpui-kit'], true)
    })
    const text = await readFile(path, 'utf8')
    const parsed = JSON.parse(text)
    assert.deepEqual(parsed.modes[0].skills, { nsh: true, 'gpui-kit': true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a skill name containing whitespace would break the gate, so trimming happens first', () => {
  const state = emptyState({ now: 1 })
  const mode = addMode(state, 'm', 2, ['  nsh  '])
  assert.deepEqual(Object.keys(mode.skills), ['nsh'])
  assert.equal(allowedSkills(state, mode, undefined).has('nsh'), true)
  assert.equal(allowedSkills(state, mode, undefined).has('  nsh  '), false)
})

// --- 路由层：一次请求、一次写 -------------------------------------------------

import { skillCommand } from '../index.mjs'

/** 一个内存里的状态机，写失败就不改状态，模拟带锁写的事务性。 */
function memoryApi(state) {
  let current = state
  let writes = 0
  return {
    get writes() { return writes },
    api: {
      installedSkills: async () => INSTALLED.slice(),
      read: async () => current,
      write: async (mutate, expectedRevision) => {
        const draft = structuredClone(current)
        const result = mutate(draft)
        if (expectedRevision !== undefined && expectedRevision !== state.revision) {
          throw new ConflictError('stale', { expectedRevision })
        }
        writes += 1
        current = draft
        return result
      },
    },
    state: () => current,
  }
}

test('the bulk route notifies the gate exactly once after a successful write', async () => {
  const seed = emptyState({ now: 1 })
  seed.revision = 'rev-1'
  const box = memoryApi(seed)
  let changed = 0
  await skillCommand({ ...box.api, changed: () => { changed += 1 } }, { modeId: seed.modes[0].id, all: true, enabled: true, revision: 'rev-1' })
  assert.equal(changed, 1, '一次批量写只触发一次目录失效，而不是逐项')
})

test('a rejected bulk write does not claim the catalog changed', async () => {
  const seed = emptyState({ now: 1 })
  seed.revision = 'rev-2'
  const box = memoryApi(seed)
  let changed = 0
  await assert.rejects(
    () => skillCommand({ ...box.api, changed: () => { changed += 1 } }, { modeId: seed.modes[0].id, all: true, enabled: true, revision: 'rev-1' }),
    ConflictError,
  )
  assert.equal(changed, 0, '冲突时什么都没写，不能发变更通知')
})

test('the bulk route performs exactly one write for all installed skills', async () => {
  const seed = emptyState({ now: 1 })
  seed.revision = 'rev-1'
  const box = memoryApi(seed)
  const modeId = seed.modes[0].id

  const out = await skillCommand(box.api, { modeId, all: true, enabled: true, revision: 'rev-1' })

  assert.equal(box.writes, 1, 'N 个技能也只能有一次写，否则失败会留下部分成功')
  assert.deepEqual(out.enabled.slice().sort(), INSTALLED.slice().sort())
  assert.deepEqual(Object.keys(box.state().modes[0].skills).sort(), INSTALLED.slice().sort())
})

test('the bulk route returns the post-write report rather than echoing the request', async () => {
  const seed = emptyState({ now: 1 })
  seed.revision = 'rev-1'
  seed.modes[0].skills = { nsh: true }
  const box = memoryApi(seed)

  const out = await skillCommand(box.api, { modeId: seed.modes[0].id, all: true, enabled: false, revision: 'rev-1' })
  assert.deepEqual(out.enabled, [], '取消全选之后后端报告为空')
  assert.deepEqual(box.state().modes[0].skills, {})
})

test('a stale revision rejects the bulk route and the state is unchanged', async () => {
  const seed = emptyState({ now: 1 })
  seed.revision = 'rev-2'
  // 请求带的是旧版本
  const box = memoryApi(seed)
  await assert.rejects(
    () => skillCommand(box.api, { modeId: seed.modes[0].id, all: true, enabled: true, revision: 'rev-1' }),
    ConflictError,
  )
  assert.equal(box.writes, 0)
  assert.deepEqual(box.state().modes[0].skills, {})
})

test('a single skill toggle still goes through the same one-write path', async () => {
  const seed = emptyState({ now: 1 })
  seed.revision = 'rev-1'
  const box = memoryApi(seed)
  const out = await skillCommand(box.api, { modeId: seed.modes[0].id, name: 'nsh', enabled: true, revision: 'rev-1' })
  assert.equal(box.writes, 1)
  assert.deepEqual(out.enabled, ['nsh'])
})

test('modes stay independent: enabling everything in a new mode does not change the old one', () => {
  const state = emptyState({ now: 1 })
  const initial = state.modes[0]
  initial.skills = { nsh: true }
  const fresh = addMode(state, '新', 2, INSTALLED)

  assert.equal(allowedSkills(state, initial, undefined).has('gpui-kit'), false, '旧模式仍只放行自己表里的')
  assert.equal(allowedSkills(state, initial, undefined).has('nsh'), true)
  assert.equal(allowedSkills(state, fresh, undefined).size, INSTALLED.length)
})

test('a skill removed from the host is reported as missing and no longer allowed', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  mode.skills = { 'gone-skill': true, nsh: true }
  const report = skillReport(state, mode.id, ['nsh', 'gpui-kit'])

  assert.deepEqual(report.enabled, ['nsh'])
  assert.deepEqual(report.missing, ['gone-skill'])
  const allowed = allowedSkills(state, mode, undefined)
  assert.equal(allowed.has('gone-skill'), true, '门控按存储表判断；宿主目录里没有它所以列不出来')
  assert.equal(allowed.has('gpui-kit'), false, '新装但未启用的技能不能被顺带放行')
})
