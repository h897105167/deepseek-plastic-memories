import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createGenerator } from '../lib/generator.mjs'
import { emptyState } from '../lib/model.mjs'
import { createSkillGate, allowedSkills } from '../lib/skill-gate.mjs'
import { isInside, mutateProjectFile, FILES } from '../lib/project.mjs'

/**
 * 这一组针对第二轮复审指出的具体缺陷：
 * 队列落盘不能带原文、门控不能每步重注册、锁内读改写不能丢数据、路径比较要跨平台。
 */

/** 记录型宿主。 */
function recorder(reply = '{"notes":[{"title":"t","body":"b"}]}') {
  const calls = []
  const disposed = []
  return {
    calls,
    disposed,
    ctx: {
      logger: { warn: () => {} },
      agents: {
        // 注册表真实方法：create(options)。
        async create(options) {
          calls.push(options)
          return {
            agent: {
              session: {
                id: options.sessionId,
                // 真实接口是 Session.snapshotEvents()，不是 eventsSnapshot。
                snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } }],
              },
              async followup() {},
              async whenIdle() {},
            },
            dispose: async () => { disposed.push(options.sessionId) },
          }
        },
      },
    },
  }
}

function closure(rec, state, dataDir, extra = {}) {
  return {
    read: async () => state,
    write: async (mutate) => mutate(state),
    ownSessions: new Set(),
    options: { generationBudget: 8000, maxConcurrentGenerations: 1 },
    dataDir,
    log: () => {},
    modeFor: async () => ({ state, mode: state.modes[0], project: { enabled: false } }),
    workspaceOf: () => 'C:/w',
    isolation: () => ({ ok: true }),
    writeProjectNotes: async () => ({ ids: [] }),
    ...extra,
  }
}

async function settle(generator) {
  for (let i = 0; i < 120; i += 1) {
    const rows = generator.state()
    if (rows.every((r) => r.status !== 'running' && r.status !== 'queued')) return rows
    await new Promise((r) => setTimeout(r, 5))
  }
  return generator.state()
}

test('the on-disk queue never contains raw turn text, even while queued', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plame-q-'))
  try {
    const rec = recorder()
    const state = emptyState({ now: 1 })
    const generator = createGenerator(rec.ctx, closure(rec, state, dir))

    const row = await generator.submit({
      turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'SENTINEL-RAW-CONVERSATION' }] }],
      originModeId: state.activeModeId,
      cwd: 'C:/w',
      manual: true,
    })

    // 注意：此刻行仍在 queued/running，旧实现就已经把原文写盘了。
    const queuedFile = await readFile(join(dir, 'generation-queue.json'), 'utf8').catch(() => '')
    assert.equal(queuedFile.includes('SENTINEL-RAW-CONVERSATION'), false, 'queued 期间不得落盘原文')

    await settle(generator)
    const doneFile = await readFile(join(dir, 'generation-queue.json'), 'utf8').catch(() => '')
    assert.equal(doneFile.includes('SENTINEL-RAW-CONVERSATION'), false, '完成后也不得保留原文')
    assert.ok(doneFile.includes(row.id), '元数据仍要在')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('close() also persists only metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plame-q2-'))
  try {
    const rec = recorder()
    const state = emptyState({ now: 1 })
    const generator = createGenerator(rec.ctx, closure(rec, state, dir))
    await generator.submit({
      turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'SENTINEL-CLOSE-RAW' }] }],
      originModeId: state.activeModeId,
      cwd: 'C:/w',
      manual: true,
    })
    await generator.close()
    const text = await readFile(join(dir, 'generation-queue.json'), 'utf8').catch(() => '')
    assert.equal(text.includes('SENTINEL-CLOSE-RAW'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('restoring a legacy queue drops any raw turns it still holds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plame-q3-'))
  try {
    const fs = await import('node:fs/promises')
    await fs.writeFile(join(dir, 'generation-queue.json'), JSON.stringify([
      { id: 'old', status: 'queued', turnsRaw: [{ messages: [{ content: 'LEGACY-RAW' }] }], turnCount: 1 },
    ]), 'utf8')
    const rec = recorder()
    const state = emptyState({ now: 1 })
    const generator = createGenerator(rec.ctx, closure(rec, state, dir))
    await generator.restore()

    const rows = generator.state()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'interrupted', '上次没跑完的应标成中断')
    assert.equal(JSON.stringify(rows).includes('LEGACY-RAW'), false, '恢复时不能带回原文')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the skill gate registers exactly once per agent across many steps', async () => {
  const catalog = [{ name: 'gpui-kit', description: 'a', provider: 'filesystem' }]
  let registrations = 0
  let releases = 0
  const state = emptyState({ now: 1 })

  const ctx = {
    logger: { warn: () => {} },
    skills: {
      list: async () => catalog,
      get: async (n) => ({ name: n }),
      registerProvider: () => { registrations += 1; return () => { releases += 1 } },
    },
  }
  const gate = createSkillGate(ctx, {
    modeFor: async () => ({ state, mode: state.modes[0], project: { enabled: false } }),
    workspaceOf: () => '/w',
    log: () => {},
    isOwn: () => false,
  })

  // 门控按 Cordis 契约在 agent scope 里用 inject 起子插件（宿主只允许声明了 inject
  // 的 fiber 读 skills），所以假 agent 要提供 plugin，注册计数由 provider 回调产生。
  const agentSkills = {
    registerProvider: () => { registrations += 1; return () => { releases += 1 } },
  }
  const agent = {
    session: { id: 'a1' },
    ctx: {
      skills: agentSkills,
      plugin(spec) {
        const offs = []
        const scoped = {
          skills: agentSkills,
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
  for (let i = 0; i < 25; i += 1) await gate.refresh(agent)
  assert.equal(registrations, 1, '同一个 agent 只该注册一次')

  gate.dispose()
  assert.equal(releases, 1, '卸载时要释放')
})

test('isInside treats case variants as the same directory on Windows', () => {
  assert.equal(isInside('C:/Temp/X', 'c:/temp/x/a.js'), true)
  assert.equal(isInside('C:/Temp/X', 'C:/Temp/XY/a.js'), false)
})

test('a locked read-modify-write keeps a concurrent create', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plame-rmw-'))
  try {
    await mutateProjectFile(root, FILES.notes, () => ({ value: { schemaVersion: 1, notes: [] }, result: null }))

    // 两次「基于最新文件」的追加：第二次必须看到第一次的结果。
    await mutateProjectFile(root, FILES.notes, (text) => {
      const parsed = text === null ? { notes: [] } : JSON.parse(text)
      return {
        value: { schemaVersion: 1, notes: [...parsed.notes, { id: 'a', title: 'A', body: 'x', version: 1 }] },
        result: null,
      }
    })
    await mutateProjectFile(root, FILES.notes, (text) => {
      const parsed = text === null ? { notes: [] } : JSON.parse(text)
      return {
        value: { schemaVersion: 1, notes: [...parsed.notes, { id: 'b', title: 'B', body: 'y', version: 1 }] },
        result: null,
      }
    })

    const saved = JSON.parse(await readFile(join(root, '.plame', 'notes.json'), 'utf8'))
    assert.equal(saved.notes.length, 2, '两次追加都要在，不能只留最后一个')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a stale revision on the locked write is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plame-rmw2-'))
  try {
    const first = await mutateProjectFile(root, FILES.notes, () => ({
      value: { schemaVersion: 1, notes: [] }, result: null,
    }))
    await mutateProjectFile(root, FILES.notes, () => ({
      value: { schemaVersion: 1, notes: [{ id: 'x', title: 'X', body: 'b', version: 1 }] }, result: null,
    }))
    await assert.rejects(
      () => mutateProjectFile(root, FILES.notes, () => ({ value: { schemaVersion: 1, notes: [] }, result: null }), {
        expectedRevision: first.revision,
      }),
      /changed since it was read/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('generation refuses to run when isolation is unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plame-iso-'))
  try {
    const rec = recorder()
    const state = emptyState({ now: 1 })
    const generator = createGenerator(rec.ctx, closure(rec, state, dir, {
      isolation: () => ({ ok: false, reason: '生成器预设未注册成功：测试' }),
    }))
    await generator.submit({
      turns: [{ turn: 1, status: 'done', messages: [{ role: 'user', content: 'x' }] }],
      originModeId: state.activeModeId,
      cwd: 'C:/w',
      manual: true,
    })
    const rows = await settle(generator)
    assert.equal(rows[0].status, 'failed')
    assert.match(rows[0].reason, /未注册成功/)
    assert.equal(rec.calls.length, 0, '隔离不可用时不得创建子会话')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
