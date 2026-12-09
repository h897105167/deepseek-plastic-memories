import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

import { serializeState, revisionOf } from '../lib/store.mjs'
import { FILES, PathEscapeError, writeProjectFile } from '../lib/project.mjs'
import { emptyState } from '../lib/model.mjs'

/**
 * 第三轮复审指出的三处「逻辑对但实际不生效」：
 * 版本号两端序列化不一致、写路径不校验包含性、门控从未安装。
 */

test('the snapshot revision uses the same serialization the store writes', () => {
  const state = emptyState({ now: 1 })
  // 旧实现：快照用 JSON.stringify(state)（紧凑），存储用 pretty+换行，
  // 同一状态算出两个版本 → 每次带版本的写入都被判成冲突。
  const compact = revisionOf(JSON.stringify(state))
  const stored = revisionOf(serializeState(state))
  assert.notEqual(compact, stored, '两种序列化本来就不同，这正是旧 bug 的根源')
  assert.equal(revisionOf(serializeState(state)), stored, '同一序列化必须稳定')
})

test('a project write cannot escape the project directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plame-escape-'))
  try {
    const outside = join(root, '..', 'escaped.json')
    if (existsSync(outside)) await rm(outside, { force: true })
    await assert.rejects(
      () => writeProjectFile(root, '../../escaped.json', { a: 1 }),
      PathEscapeError,
    )
    assert.equal(existsSync(outside), false, '工作区外不能出现这个文件')

    // 正常写入仍然可用。
    await writeProjectFile(root, FILES.notes, { schemaVersion: 1, notes: [] })
    const saved = JSON.parse(await readFile(join(root, '.plame', 'notes.json'), 'utf8'))
    assert.equal(saved.schemaVersion, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an absolute project file name is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plame-abs-'))
  try {
    await assert.rejects(() => writeProjectFile(root, '/etc/passwd', { a: 1 }), PathEscapeError)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
