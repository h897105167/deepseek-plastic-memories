import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadState, mutateState, statePath } from '../lib/store.mjs'

/**
 * The first write after a fresh load must mutate the state the caller already
 * holds, not build a second fresh one. When it does not, every id handed to the
 * panel (mode ids especially) is stale on the next request, which shows up as a
 * mode switch that silently does nothing.
 */
test('a fresh store keeps its ids once the first write lands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plame-prime-'))
  try {
    const path = statePath(dir)
    const primed = await loadState(path)
    assert.equal(primed.existed, false)
    const primedId = primed.state.modes[0].id

    // The plugin persists a fresh state before serving anything, seeding the
    // write with the state it already published.
    await mutateState(path, () => {}, { seed: primed.state })
    const afterFirstWrite = await loadState(path)
    assert.equal(afterFirstWrite.existed, true)
    assert.equal(afterFirstWrite.state.modes[0].id, primedId, 'the id survived the first write')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('two loads before any write are independent, which is why the plugin persists first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'plame-prime2-'))
  try {
    const path = statePath(dir)
    const first = await loadState(path)
    const second = await loadState(path)
    // With no file on disk, each load mints its own initial mode. That is the
    // exact hazard the plugin avoids by persisting immediately at startup; this
    // assertion pins the hazard so the startup rule is not quietly removed.
    assert.notEqual(second.state.modes[0].id, first.state.modes[0].id)

    await mutateState(path, () => {})
    const third = await loadState(path)
    const fourth = await loadState(path)
    assert.equal(fourth.state.modes[0].id, third.state.modes[0].id, 'once a file exists, ids are stable')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
