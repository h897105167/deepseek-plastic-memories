import test from 'node:test'
import assert from 'node:assert/strict'

import {
  POLICIES, addMode, combineNotes, createNote, deleteMode, deleteNote, dissolveGroup,
  enabledNoteIds, emptyState, findMode, findNote, groupEnabled, normalizeState,
  renameGroup, renameMode, removeFromGroup, resolveMode, setActiveMode, setDefaultMode,
  setGroupEnabled, setNoteEnabled, setSkillEnabled, skillReport, updateNote,
} from '../lib/model.mjs'

test('a fresh state has exactly one mode and it is the default', () => {
  const state = emptyState({ now: 1000 })
  assert.equal(state.modes.length, 1)
  assert.equal(state.defaultModeId, state.modes[0].id)
  assert.equal(state.activeModeId, state.modes[0].id)
  assert.equal(state.modes[0].name, '初始模式')
})

test('only one mode is ever the default', () => {
  const state = emptyState({ now: 1 })
  const second = addMode(state, '工作', 2)
  setDefaultMode(state, second.id)
  const defaults = state.modes.filter((mode) => mode.id === state.defaultModeId)
  assert.equal(defaults.length, 1)
  assert.equal(state.defaultModeId, second.id)
})

test('the last mode cannot be deleted', () => {
  const state = emptyState({ now: 1 })
  assert.throws(() => deleteMode(state, state.modes[0].id), /at least one mode/)
})

test('deleting a mode keeps the shared notes and repairs the pointers', () => {
  const state = emptyState({ now: 1 })
  const note = createNote(state, { title: '边界', body: '不要动生产库' }, 2)
  const second = addMode(state, '第二模式', 3)
  setDefaultMode(state, second.id)
  setActiveMode(state, second.id)

  deleteMode(state, second.id)

  assert.equal(findNote(state, note.id).title, '边界')
  assert.equal(findMode(state, second.id), undefined)
  assert.equal(state.defaultModeId, state.modes[0].id)
  assert.equal(state.activeModeId, state.modes[0].id)
})

test('a mode binding that no longer exists falls back to the default', () => {
  const state = emptyState({ now: 1 })
  const second = addMode(state, '临时', 2)
  setActiveMode(state, second.id)
  setDefaultMode(state, second.id)
  const gone = second.id
  deleteMode(state, gone)
  const mode = resolveMode(state, gone)
  assert.equal(mode.id, state.defaultModeId)
})

test('a new note is enabled only in the mode that created it', () => {
  const state = emptyState({ now: 1 })
  const other = addMode(state, '另一个', 2)
  const note = createNote(state, { title: '偏好', body: '用 pnpm', originModeId: state.modes[0].id }, 3)
  assert.equal(state.modes[0].noteEnabled[note.id], true)
  assert.equal(other.noteEnabled[note.id], undefined)
})

test('note policies are validated', () => {
  const state = emptyState({ now: 1 })
  assert.throws(() => createNote(state, { title: 'x', policy: 'hourly' }), /unknown policy/)
  for (const policy of POLICIES) {
    const note = createNote(state, { title: 'ok', policy })
    assert.equal(note.policy, policy)
  }
})

test('editing a note bumps its version so first-policy delivery can repeat', () => {
  const state = emptyState({ now: 1 })
  const note = createNote(state, { title: 'a', body: 'b' }, 2)
  assert.equal(note.version, 1)
  updateNote(state, note.id, { body: 'c' }, 3)
  assert.equal(findNote(state, note.id).version, 2)
  assert.throws(() => updateNote(state, note.id, { title: '   ' }), /must not be empty/)
})

test('combining two notes creates one group holding both, without duplicates', () => {
  const state = emptyState({ now: 1 })
  const a = createNote(state, { title: 'A', body: 'a' }, 2)
  const b = createNote(state, { title: 'B', body: 'b' }, 3)

  const group = combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id }, 4)
  assert.deepEqual(group.members.sort(), [a.id, b.id].sort())
  assert.equal(state.groups.length, 1)

  const again = combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id, groupId: group.id }, 5)
  assert.equal(again.members.length, 2)
})

test('a note cannot be combined with itself or across two groups', () => {
  const state = emptyState({ now: 1 })
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  const c = createNote(state, { title: 'C', body: 'c' })
  const d = createNote(state, { title: 'D', body: 'd' })

  assert.throws(() => combineNotes(state, { sourceNoteId: a.id, targetNoteId: a.id }), /itself/)
  combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })
  combineNotes(state, { sourceNoteId: c.id, targetNoteId: d.id })
  assert.throws(() => combineNotes(state, { sourceNoteId: a.id, targetNoteId: c.id }), /another group/)
})

test('a group treats every member, including ones the panel has not loaded', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const notes = []
  for (let i = 0; i < 12; i += 1) notes.push(createNote(state, { title: 'n' + i, body: 'b' + i }, i + 2))
  const group = combineNotes(state, { sourceNoteId: notes[0].id, targetNoteId: notes[1].id }, 20)
  for (const note of notes.slice(2)) combineNotes(state, { sourceNoteId: note.id, targetNoteId: notes[0].id, groupId: group.id }, 21)

  assert.equal(group.members.length, 12)
  setGroupEnabled(state, mode.id, group.id, false, 30)
  assert.equal(enabledNoteIds(state, mode.id).length, 0)
  setGroupEnabled(state, mode.id, group.id, true, 31)
  assert.equal(enabledNoteIds(state, mode.id).length, 12)
})

test('a group state is derived from its members, including the mixed case', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  const group = combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })

  assert.equal(groupEnabled(state, mode.id, group.id), 'on')
  delete mode.noteEnabled[a.id]
  assert.equal(groupEnabled(state, mode.id, group.id), 'mixed')
  setGroupEnabled(state, mode.id, group.id, false)
  assert.equal(groupEnabled(state, mode.id, group.id), 'off')
})

test('a note inside a group has no switch of its own', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })
  assert.throws(() => setNoteEnabled(state, mode.id, a.id, false), /through the group/)
})

test('dissolving a group keeps every member and hands them the group state', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  const group = combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })

  const outcome = dissolveGroup(state, group.id, { modeId: mode.id })
  assert.deepEqual(outcome.members.sort(), [a.id, b.id].sort())
  assert.equal(state.groups.length, 0)
  assert.equal(mode.noteEnabled[a.id], true)
  assert.equal(mode.noteEnabled[b.id], true)
})

test('removing the last member dissolves the group instead of leaving an empty shell', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  const group = combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })

  const first = removeFromGroup(state, { groupId: group.id, noteId: a.id, modeId: mode.id })
  assert.equal(first.group, null)
  assert.equal(state.groups.length, 0)
  assert.equal(mode.noteEnabled[b.id], true)
})

test('renaming a group rejects a blank name', () => {
  const state = emptyState({ now: 1 })
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  const group = combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })
  assert.throws(() => renameGroup(state, group.id, '  '), /must not be empty/)
  assert.equal(renameGroup(state, group.id, '规范组合').name, '规范组合')
})

test('deleting a note cleans group membership and per-mode switches', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const a = createNote(state, { title: 'A', body: 'a' })
  const b = createNote(state, { title: 'B', body: 'b' })
  combineNotes(state, { sourceNoteId: a.id, targetNoteId: b.id })

  deleteNote(state, a.id)
  assert.equal(findNote(state, a.id), undefined)
  assert.equal(mode.noteEnabled[a.id], undefined)
  assert.equal(state.groups.length, 0, 'the one-member group unwrapped')
})

test('renaming a mode keeps the default pointer intact', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  renameMode(state, mode.id, '专注')
  assert.equal(findMode(state, mode.id).name, '专注')
  assert.equal(state.defaultModeId, mode.id)
})

test('skill switches round-trip and report missing skills', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'gpui-kit', true, 2)
  setSkillEnabled(state, mode.id, 'gone-skill', true, 3)
  setSkillEnabled(state, mode.id, 'gone-skill', false, 4)

  const report = skillReport(state, mode.id, ['gpui-kit'])
  assert.deepEqual(report.enabled, ['gpui-kit'])
  assert.deepEqual(report.missing, [])
})

test('a stored switch for an uninstalled skill is reported as missing', () => {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  setSkillEnabled(state, mode.id, 'removed-skill', true, 2)
  const report = skillReport(state, mode.id, [])
  assert.deepEqual(report.missing, ['removed-skill'])
})

test('normalizing a broken file repairs pointers and drops ghost switches', () => {
  const raw = {
    schemaVersion: 99,
    modes: [{ id: 'm1', name: '', noteEnabled: { n1: true, ghost: true } }, { id: 'm1', name: 'dup' }],
    defaultModeId: 'nope',
    activeModeId: 'nope',
    notes: [{ id: 'n1', title: 'kept', body: 'x' }, { id: 'n2', title: '', body: '' }],
    groups: [{ id: 'g1', name: 'G', members: ['n1', 'n1', 'missing'] }],
  }
  const { state, repairs } = normalizeState(raw, { now: 5 })
  assert.equal(state.modes.length, 1)
  assert.equal(state.notes.length, 1)
  assert.equal(state.notes[0].title, 'kept')
  assert.equal(state.defaultModeId, 'm1')
  assert.equal(state.activeModeId, 'm1')
  assert.deepEqual(state.groups[0].members, ['n1'])
  assert.equal(state.modes[0].noteEnabled.ghost, undefined)
  assert.ok(repairs.length > 0)
})

test('normalizing a file with no usable mode recreates the initial mode', () => {
  const { state, repairs } = normalizeState({ modes: [] }, { now: 7 })
  assert.equal(state.modes.length, 1)
  assert.equal(state.modes[0].name, '初始模式')
  assert.equal(state.defaultModeId, state.modes[0].id)
  assert.ok(repairs.some((line) => line.includes('recreated the initial mode')))
})
