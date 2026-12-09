// 组合的位置，以及「连续编号」这条规则本身。
//
// 曾经位置键靠排序算出来：两行挨得太近就退半步写小数，下次写入又被抹成整数，
// 于是键并列、拖动走向反方向；顶层和组内成员还共用同一把键空间。现在顶层与
// 每个组合的成员各自连续编号，每次换位整列重排，这些情形从根上不会出现。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  combineNotes, createNote, dissolveGroup, emptyState, enabledNoteIds, findNote, mergeSelection,
  moveItem, normalizeState, orderedNotes, topLevel,
} from '../lib/model.mjs'

const titles = (state) => orderedNotes(state).map((n) => n.title)
/** 顶层序列，每行写成「组合 / 便签 + 标题」。 */
const shown = (state) => topLevel(state).map((row) => {
  if (row.kind === 'group') {
    const group = state.groups.find((entry) => entry.id === row.id)
    return '[' + group.members.map((id) => findNote(state, id).title).join(' ') + ']'
  }
  return findNote(state, row.id).title
})
const note = (id) => ({ kind: 'note', id })
const beside = (id, target, side = 'before') => ({ id, side, target })

/** 造一个带 n 条便签的库，显示顺序就是给出的话的顺序。 */
function library(names) {
  const state = emptyState({ now: 1000 })
  const notes = []
  for (const name of names.slice().reverse()) notes.unshift(createNote(state, { title: name, body: name }, 1000))
  return { state, mode: state.modes[0], notes }
}

const keysOf = (state) => topLevel(state).map((row) => (row.kind === 'group'
  ? state.groups.find((entry) => entry.id === row.id).order
  : findNote(state, row.id).order))

test('reordering members inside a group leaves the group where it was', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  const before = topLevel(state)
  moveItem(state, beside(notes[0].id, note(notes[1].id), 'after'))
  assert.deepEqual(topLevel(state), before, '顶层序列不变：组合还在原位')
  assert.deepEqual(group.members, [notes[1].id, notes[0].id], '组内顺序确实换了')
})

test('a whole group moves as one row and keeps its members in order', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  const members = group.members.slice()
  moveItem(state, { id: group.id, side: 'after', target: note(notes[3].id) })
  assert.deepEqual(shown(state), ['c', 'd', '[a b]'])
  assert.deepEqual(group.members, members, '成员顺序一个都没动')
  assert.deepEqual(keysOf(state), [0, 1, 2], '顶层重排成连续整数')
})

test('a group dropped between two neighbouring rows lands exactly there', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const group = combineNotes(state, { sourceNoteId: notes[3].id, targetNoteId: notes[2].id })
  moveItem(state, beside(group.id, note(notes[1].id)))
  assert.deepEqual(shown(state), ['a', '[c d]', 'b'])
  // 落盘再读回，还在那条缝里。
  assert.deepEqual(shown(normalizeState(JSON.parse(JSON.stringify(state))).state), ['a', '[c d]', 'b'])
})

test('a group can sit beside another group, in either direction', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const first = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  const second = combineNotes(state, { sourceNoteId: notes[3].id, targetNoteId: notes[2].id })
  moveItem(state, beside(first.id, { kind: 'group', id: second.id }, 'after'))
  assert.deepEqual(shown(state), ['[c d]', '[a b]'])
  moveItem(state, beside(first.id, { kind: 'group', id: second.id }))
  assert.deepEqual(shown(state), ['[a b]', '[c d]'])
})

test('a group cannot be dropped inside another group, and an edited member blocks it', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd', 'e'])
  const first = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  const second = combineNotes(state, { sourceNoteId: notes[3].id, targetNoteId: notes[2].id })
  const before = shown(state)
  moveItem(state, beside(first.id, note(second.members[0])))
  assert.deepEqual(shown(state), before, '组合不会被塞进另一个组合的成员之间')
  assert.throws(() => moveItem(state, { ...beside(first.id, note(notes[4].id)), lockedNoteId: notes[0].id }), /正在编辑/)
  assert.deepEqual(shown(state), before, '被拒绝的移动不留下任何改动')
})

test('fractional keys written by the old half-step scheme keep their order when read', () => {
  const { state } = normalizeState({
    modes: [{ id: 'm', name: 'x', noteEnabled: {} }],
    notes: [
      { id: 'n1', title: 'A', body: 'a', order: 5 },
      { id: 'n2', title: 'B', body: 'b', order: 5.5 },
      { id: 'n3', title: 'C', body: 'c', order: 6 },
    ],
  })
  assert.deepEqual(titles(state), ['A', 'B', 'C'])
  assert.deepEqual(topLevel(state).map((row) => findNote(state, row.id).order), [0, 1, 2], '读出来就是连续整数')
})

test('two rows sharing a key in an old file come out in a fixed order, group ahead of note', () => {
  const raw = {
    modes: [{ id: 'm', name: 'x', noteEnabled: {} }],
    notes: [
      { id: 'n1', title: 'loose-1', body: 'a', order: 5 },
      { id: 'n2', title: 'loose-2', body: 'b', order: 5 },
      { id: 'n3', title: 'in-1', body: 'c', order: 5 },
      { id: 'n4', title: 'in-2', body: 'd', order: 5 },
    ],
    groups: [{ id: 'g1', name: 'G', members: ['n3', 'n4'], order: 5 }],
  }
  const { state } = normalizeState(raw)
  assert.deepEqual(shown(state), ['[in-1 in-2]', 'loose-1', 'loose-2'])
  const group = state.groups[0]
  assert.deepEqual(group.members.map((id) => findNote(state, id).order), [0, 1], '成员键跟着成员列表走，不和顶层共用一把键')
  // 并列消失之后，两条便签之间也能拉开。
  moveItem(state, beside('n2', note('n1')))
  assert.deepEqual(shown(state), ['[in-1 in-2]', 'loose-2', 'loose-1'])
})

test('a group from before groups carried a key sits where its first member sat', () => {
  const { state } = normalizeState({
    modes: [{ id: 'm', name: 'x', noteEnabled: {} }],
    notes: [
      { id: 'n1', title: 'top', body: 'a', order: 10 },
      { id: 'n2', title: 'first', body: 'b', order: 3 },
      { id: 'n3', title: 'second', body: 'c', order: 7 },
    ],
    groups: [{ id: 'g1', name: 'G', members: ['n2', 'n3'] }],
  })
  assert.deepEqual(shown(state), ['[first second]', 'top'])
})

test('the injector reads notes in the order the panel shows', () => {
  const { state, mode, notes } = library(['a', 'b', 'c', 'd'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  moveItem(state, { id: group.id, side: 'after', target: note(notes[3].id) })
  assert.deepEqual(shown(state), ['c', 'd', '[a b]'])
  assert.deepEqual(
    enabledNoteIds(state, mode.id).map((id) => findNote(state, id).title),
    ['c', 'd', 'a', 'b'],
    '面板里排在后面的，发给模型时也在后面；组合的成员连在一起',
  )
})

test('a merged group sits where the first selected row sat, members in display order', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const group = mergeSelection(state, { noteIds: [notes[2].id, notes[0].id], modeId: state.activeModeId })
  assert.deepEqual(shown(state), ['[a c]', 'b', 'd'])
  assert.deepEqual(group.members, [notes[0].id, notes[2].id])
})

test('merging a note out of another group lets the survivor take that group slot', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd', 'e'])
  combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[1].id })
  const group = mergeSelection(state, { noteIds: [notes[1].id, notes[0].id], modeId: state.activeModeId })
  assert.deepEqual(group.members, [notes[0].id, notes[1].id])
  assert.deepEqual(shown(state), ['[a b]', 'c', 'd', 'e'])
  assert.equal(state.groups.length, 1, '只剩一条成员的组合不再是组合')
})

test('a note filed into a group does not drag the group to the note position', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  moveItem(state, { id: group.id, side: 'after', target: note(notes[3].id) })
  combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[1].id, groupId: group.id })
  assert.deepEqual(shown(state), ['d', '[a b c]'], '组合还在 D 后面，没有跟着 C 跑回前面')
})

test('dissolving a moved group leaves its members where the group had been moved to', () => {
  const { state, notes } = library(['a', 'b', 'c', 'd'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  moveItem(state, { id: group.id, side: 'after', target: note(notes[3].id) })
  dissolveGroup(state, group.id)
  assert.deepEqual(shown(state), ['c', 'd', 'a', 'b'])
})
