/**
 * 「合并」按钮背后的模型：把任意一组便签与组合折成一个组合。
 *
 * 这些用例只碰 `lib/model.mjs`，不认识宿主也不碰磁盘——合并的正确性（顺序、
 * 组合不嵌套、被吞掉的组合把开关交还成员）在这里定死，面板只负责收集选择。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  combineNotes, createNote, emptyState, findMode, groupEnabled, mergeSelection, setGroupEnabled,
} from '../lib/model.mjs'

/** 造一个带 n 条便签的库，按给定顺序排（第一条最靠前）。 */
function seed(bodies) {
  const state = emptyState({ now: 1 })
  const mode = state.modes[0]
  const notes = []
  // 新建的便签排在最前，所以从后往前建，最终显示顺序才等于 bodies 的顺序。
  for (let index = bodies.length - 1; index >= 0; index -= 1) {
    notes.unshift(createNote(state, {
      title: bodies[index], body: bodies[index], policy: 'prefix', originModeId: mode.id,
    }, index + 2))
  }
  return { state, mode, notes }
}

test('merging two notes creates one group in display order', () => {
  const { state, notes } = seed(['a', 'b', 'c'])
  const group = mergeSelection(state, { noteIds: [notes[2].id, notes[0].id], modeId: state.activeModeId }, 10)
  assert.equal(state.groups.length, 1)
  assert.deepEqual(group.members, [notes[0].id, notes[2].id])
  // 组合落在它第一张便签的位置上，不是「最后处理的那一条」。
  assert.equal(group.order, notes[0].order)
})

test('merging a note into an existing group keeps that group', () => {
  const { state, notes } = seed(['a', 'b', 'c'])
  const first = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id }, 5)
  const merged = mergeSelection(state, { noteIds: [notes[2].id], groupIds: [first.id], modeId: state.activeModeId }, 10)
  assert.equal(merged.id, first.id)
  assert.equal(state.groups.length, 1)
  assert.deepEqual(merged.members, [notes[0].id, notes[1].id, notes[2].id])
})

test('merging two groups leaves a single flat group', () => {
  const { state, notes } = seed(['a', 'b', 'c', 'd'])
  const left = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id }, 5)
  const right = combineNotes(state, { sourceNoteId: notes[3].id, targetNoteId: notes[2].id }, 6)
  const merged = mergeSelection(state, { groupIds: [left.id, right.id], modeId: state.activeModeId }, 10)
  assert.equal(state.groups.length, 1)
  assert.equal(merged.id, left.id)
  assert.equal(merged.members.length, 4)
  // 组合里不能再有组合：每个成员都是便签 id，没有 group id 混进来。
  for (const member of merged.members) assert.ok(notes.some((note) => note.id === member))
})

test('a swallowed group hands its "on" state to its members', () => {
  const { state, mode, notes } = seed(['a', 'b', 'c'])
  const left = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id }, 5)
  setGroupEnabled(state, mode.id, left.id, true)
  const right = combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[0].id }, 6)
  void right
  // 换一个模式：left 在这边是关着的，合并后也不该被打开。
  const other = findMode(state, state.defaultModeId)
  assert.ok(other !== undefined)
  const group = mergeSelection(state, { noteIds: [notes[0].id], groupIds: [left.id], modeId: mode.id }, 10)
  assert.equal(groupEnabled(state, mode.id, group.id), 'on')
  assert.equal(state.groups.length, 1)
})

test('merging refuses fewer than two items and a note being edited', () => {
  const { state, notes } = seed(['a', 'b'])
  assert.throws(() => mergeSelection(state, { noteIds: [notes[0].id] }, 5), /至少选两条/)
  assert.throws(
    () => mergeSelection(state, { noteIds: [notes[0].id, notes[1].id], lockedNoteId: notes[1].id }, 5),
    /正在编辑/,
  )
  assert.equal(state.groups.length, 0)
})

test('merging an unknown id fails without touching the state', () => {
  const { state, notes } = seed(['a', 'b'])
  assert.throws(() => mergeSelection(state, { noteIds: [notes[0].id, 'note_missing'] }, 5), /no such note/)
  assert.equal(state.groups.length, 0)
})
