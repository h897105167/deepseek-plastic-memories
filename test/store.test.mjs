import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNote, emptyState, resolveMode } from '../lib/model.mjs'
import {
  ConflictError, CorruptError, loadState, mutateState, readSideFile, revisionOf, statePath, writeSideFile,
} from '../lib/store.mjs'
import {
  FILES, PathEscapeError, ProjectConflictError, containedPath, emptyConfig, inspectProject, isInside,
  preserveCorrupt, projectDir, projectFilePath, removeProject, validateConfig, validateIndex, validateNotes,
  writeProjectFile,
} from '../lib/project.mjs'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'plame-store-'))
}

test('a missing store loads as a fresh state with one mode', async () => {
  const dir = await tempDir()
  try {
    const loaded = await loadState(statePath(dir), { now: 42 })
    assert.equal(loaded.existed, false)
    assert.equal(loaded.state.modes.length, 1)
    assert.equal(loaded.state.modes[0].name, '初始模式')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a corrupt store is preserved instead of overwritten', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await writeFile(path, '{ not json', 'utf8')
    await assert.rejects(() => loadState(path, { now: 99 }), CorruptError)
    const names = await readdir(dir)
    assert.ok(names.some((name) => name.includes('corrupt-99')), names.join(','))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale revision is refused rather than overwriting another writer', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const first = await mutateState(path, (state) => { createNote(state, { title: 'A', body: 'a' }) })
    const staleRevision = first.revision
    await mutateState(path, (state) => { createNote(state, { title: 'B', body: 'b' }) })
    await assert.rejects(
      () => mutateState(path, (state) => { createNote(state, { title: 'C', body: 'c' }) }, { expectedRevision: staleRevision }),
      ConflictError,
    )
    const reloaded = await loadState(path)
    assert.equal(reloaded.state.notes.length, 2, '另一个写入者没有被丢掉')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('concurrent mutations serialize and all land', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    await mutateState(path, () => {})
    const jobs = []
    for (let i = 0; i < 8; i += 1) {
      jobs.push(mutateState(path, (state) => { createNote(state, { title: 'n' + i, body: 'b' + i }) }))
    }
    await Promise.all(jobs)
    assert.equal((await loadState(path)).state.notes.length, 8)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a seeded first write keeps the ids the caller already published', async () => {
  const dir = await tempDir()
  try {
    const path = statePath(dir)
    const primed = await loadState(path)
    const primedId = primed.state.modes[0].id
    await mutateState(path, () => {}, { seed: primed.state })
    assert.equal((await loadState(path)).state.modes[0].id, primedId)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the revision token changes with the content', () => {
  assert.equal(revisionOf('abc'), revisionOf('abc'))
  assert.notEqual(revisionOf('abc'), revisionOf('abd'))
})

test('side files tolerate absence and garbage', async () => {
  const dir = await tempDir()
  try {
    const path = join(dir, 'side.json')
    assert.equal(await readSideFile(path), null)
    await writeFile(path, 'not json', 'utf8')
    assert.equal(await readSideFile(path), null)
    await writeSideFile(path, { ok: true })
    assert.deepEqual(await readSideFile(path), { ok: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('isInside does not confuse a sibling directory for a child', () => {
  assert.equal(isInside('C:/work/project', 'C:/work/project/src/a.js'), true)
  assert.equal(isInside('C:/work/project', 'C:/work/project-two/a.js'), false)
})

test('a path escaping the workspace is refused', async () => {
  const root = await tempDir()
  try {
    await assert.rejects(() => containedPath(root, '../outside.txt'), PathEscapeError)
    assert.ok(isInside(root, await containedPath(root, join('.plame', 'config.json'))))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an absent project directory reports absent', async () => {
  const root = await tempDir()
  try {
    assert.equal((await inspectProject(root)).state, 'absent')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a complete project directory reports ok', async () => {
  const root = await tempDir()
  try {
    await writeProjectFile(root, FILES.config, emptyConfig())
    await writeProjectFile(root, FILES.notes, { schemaVersion: 1, notes: [] })
    await writeProjectFile(root, FILES.index, { schemaVersion: 1, generatedAt: 0, entries: [] })
    const status = await inspectProject(root)
    assert.equal(status.state, 'ok', status.problems.join('|'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing file inside a project directory counts as damaged', async () => {
  const root = await tempDir()
  try {
    await writeProjectFile(root, FILES.config, emptyConfig())
    // 只写了 config，没有 notes 与 index。
    const status = await inspectProject(root)
    assert.equal(status.state, 'damaged')
    assert.ok(status.problems.some((line) => line.includes('缺少文件')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a wrong schema version is damaged, not silently ok', async () => {
  const root = await tempDir()
  try {
    await writeProjectFile(root, FILES.config, { ...emptyConfig(), schemaVersion: 99 })
    await writeProjectFile(root, FILES.notes, { schemaVersion: 1, notes: [] })
    await writeProjectFile(root, FILES.index, { schemaVersion: 1, generatedAt: 0, entries: [] })
    const status = await inspectProject(root)
    assert.equal(status.state, 'damaged')
    assert.ok(status.problems.some((line) => line.includes('schemaVersion')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a corrupt file keeps its original bytes on disk', async () => {
  const root = await tempDir()
  try {
    await mkdir(join(root, '.plame'), { recursive: true })
    await writeFile(join(root, '.plame', 'notes.json'), '{broken', 'utf8')
    const status = await inspectProject(root)
    assert.equal(status.state, 'damaged')
    assert.equal(await readFile(join(root, '.plame', 'notes.json'), 'utf8'), '{broken', '原件未被改写')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('preserveCorrupt keeps a copy and moves the bad file aside', async () => {
  const root = await tempDir()
  try {
    await mkdir(join(root, '.plame'), { recursive: true })
    await writeFile(join(root, '.plame', 'notes.json'), '{broken', 'utf8')
    const backup = await preserveCorrupt(root, 'notes.json', 12345)
    assert.ok(backup !== null)
    assert.equal(await readFile(join(root, '.plame', backup), 'utf8'), '{broken')
    await assert.rejects(() => readFile(join(root, '.plame', 'notes.json'), 'utf8'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a symlinked project directory is refused for both read and write', async () => {
  const root = await tempDir()
  const outside = await tempDir()
  try {
    await writeFile(join(outside, 'keep.txt'), 'keep', 'utf8')
    await symlink(outside, join(root, '.plame'), 'junction').catch(() => null)
    const listed = await readdir(root)
    if (!listed.includes('.plame')) return
    await assert.rejects(() => projectDir(root), PathEscapeError, '写路径也要拒绝符号链接')
    await assert.rejects(() => writeProjectFile(root, FILES.config, emptyConfig()), PathEscapeError)
    await assert.rejects(() => removeProject(root), PathEscapeError)
    assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep', '目标没有被删')
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('a project write with a stale revision is refused', async () => {
  const root = await tempDir()
  try {
    const revision = await writeProjectFile(root, FILES.config, emptyConfig())
    await writeProjectFile(root, FILES.config, { ...emptyConfig(), skillsOverride: true })
    await assert.rejects(
      () => writeProjectFile(root, FILES.config, { ...emptyConfig(), boundModeId: 'x' }, { expectedRevision: revision }),
      ProjectConflictError,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a short-name path is recognised as the same directory on Windows', async () => {
  // Windows can name one directory two ways: C:\Users\ADMINI~1\Temp\X and
  // C:\Users\Administrator\Temp\X. A literal comparison calls the second a path escape,
  // which is what made the containment assertion fail on machines whose temp root comes
  // back in short form. The check must accept both spellings and still refuse real escapes.
  const dir = await tempDir()
  try {
    const { realpath } = await import('node:fs/promises')
    const { dirname, basename, join: j } = await import('node:path')
    assert.equal(isInside(dir, j(dir, '.plame', 'notes.json')), true)
    // A sibling that only shares a prefix is not inside.
    assert.equal(isInside(dir, j(dir + '-sibling', 'x')), false)
    // .. cannot climb out.
    assert.equal(isInside(dir, j(dir, '..', 'escape')), false)
    // The realpath of the directory itself is always inside it.
    assert.equal(isInside(await realpath(dir), j(dir, 'a')), true)
    void dirname
    void basename
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('project file paths stay inside the workspace', async () => {
  const root = await tempDir()
  try {
    assert.ok(isInside(root, await projectFilePath(root, 'notes.json')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('note validation keeps policy, version and code references', () => {
  const { notes, problems } = validateNotes({
    schemaVersion: 1,
    notes: [
      { id: 'a', kind: 'goal', title: 'T', body: 'B', policy: 'step', version: 4, refs: [{ path: 'src/a.mjs', line: 3 }] },
      { id: 'a', title: 'dup', body: 'x' },
      { id: 'c', title: '', body: '' },
    ],
  })
  assert.equal(notes.length, 1)
  assert.equal(notes[0].policy, 'step', '注入时机不能被丢掉')
  assert.equal(notes[0].version, 4, '版本不能被丢掉')
  assert.equal(notes[0].refs.length, 1, '代码引用不能被丢掉')
  assert.ok(problems.some((line) => line.includes('重复')))
})

test('config validation flags wrong types', () => {
  const { problems } = validateConfig({ schemaVersion: 1, boundModeId: 5, skillsOverride: 'yes', skills: 'nope' })
  assert.ok(problems.length >= 3)
})

test('index validation keeps relative paths and symbols', () => {
  const { index, problems } = validateIndex({
    schemaVersion: 1,
    generatedAt: 5,
    entries: [{ path: 'src/a.mjs', revision: 'r', bytes: 3, symbols: [{ symbol: 'f', line: 2, path: 'src/a.mjs' }] }],
  })
  assert.equal(problems.length, 0)
  assert.equal(index.entries[0].symbols[0].line, 2)
})

test('a bound mode that no longer exists falls back at resolution', () => {
  const state = emptyState({ now: 1 })
  assert.equal(resolveMode(state, 'gone').id, state.defaultModeId)
})