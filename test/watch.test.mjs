import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FILES, emptyConfig, inspectProject, writeProjectFile } from '../lib/project.mjs'

/**
 * 外部改动必须能被发现。
 *
 * 这里测的是 inspectProject 的「重读」语义：它每次都从磁盘读，所以外部改动一定
 * 可见；插件把缓存置空后下一次读就会看到新内容或新的损坏。watcher 只是把
 * 「下一次读」提前，正确性不依赖它。
 */

async function workspace() {
  return mkdtemp(join(tmpdir(), 'plame-watch-'))
}

test('an external edit is visible on the next inspection, with a new revision', async () => {
  const root = await workspace()
  try {
    await writeProjectFile(root, FILES.config, emptyConfig())
    await writeProjectFile(root, FILES.notes, { schemaVersion: 1, notes: [] })
    await writeProjectFile(root, FILES.index, { schemaVersion: 1, generatedAt: 0, entries: [] })

    const before = await inspectProject(root)
    assert.equal(before.state, 'ok')
    const revisionBefore = before.files.config.revision

    // 模拟外部编辑器改了这个文件。
    await writeFile(join(root, '.plame', 'config.json'), JSON.stringify({ ...emptyConfig(), boundModeId: 'x' }), 'utf8')

    const after = await inspectProject(root)
    assert.equal(after.state, 'ok')
    assert.notEqual(after.files.config.revision, revisionBefore, 'revision 必须变化')
    assert.equal(after.files.config.value.boundModeId, 'x', '改动必须被读到')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an external corruption turns the next inspection into damaged, not stale-ok', async () => {
  const root = await workspace()
  try {
    await writeProjectFile(root, FILES.config, emptyConfig())
    await writeProjectFile(root, FILES.notes, { schemaVersion: 1, notes: [] })
    await writeProjectFile(root, FILES.index, { schemaVersion: 1, generatedAt: 0, entries: [] })
    assert.equal((await inspectProject(root)).state, 'ok')

    await writeFile(join(root, '.plame', 'notes.json'), '{ broken', 'utf8')

    const after = await inspectProject(root)
    assert.equal(after.state, 'damaged', '外部损坏必须被识别，不能继续当正常')
    assert.ok(after.problems.some((line) => line.includes('notes.json')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a deleted retired index file no longer damages the project', async () => {
  const root = await workspace()
  try {
    await writeProjectFile(root, FILES.config, emptyConfig())
    await writeProjectFile(root, FILES.notes, { schemaVersion: 1, notes: [] })
    await writeProjectFile(root, FILES.index, { schemaVersion: 1, generatedAt: 0, entries: [] })
    assert.equal((await inspectProject(root)).state, 'ok')

    await rm(join(root, '.plame', 'index.json'))

    const after = await inspectProject(root)
    assert.equal(after.state, 'ok', '代码索引已退役，缺 index.json 不算损坏')
    assert.ok(!after.missing.includes('index.json'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a project directory created after being absent is picked up', async () => {
  const root = await workspace()
  try {
    assert.equal((await inspectProject(root)).state, 'absent')
    await mkdir(join(root, '.plame'), { recursive: true })
    assert.equal((await inspectProject(root)).state, 'damaged', '空目录 = 缺 config.json 与 notes.json')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
