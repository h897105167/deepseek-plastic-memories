// 顺序与移动：新便签排最前、换位后持久、拖出组合、组内调序、取消勾选组合不把
// 成员甩到外面、解散组合后成员仍可见。全部直接测模型函数，不碰磁盘。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  combineNotes, createNote, dissolveGroup, emptyState, findNote, groupEnabled, normalizeState, topLevel,
  moveItem, orderedNotes, removeFromGroup, setGroupEnabled, setNoteEnabled,
} from '../lib/model.mjs'

const titles = (state) => orderedNotes(state).map((n) => n.title)
const rows = (state) => topLevel(state).map((row) => row.kind[0] + ':' + row.id)
const note = (id) => ({ kind: 'note', id })
/** 把 `id` 放到 `target` 的前面（或后面）。 */
const beside = (id, target, side = 'before') => ({ id, side, target })

/** 造一个带 n 条便签的库，显示顺序就是给出的话的顺序（新便签排最前，所以倒着建）。 */
function library(names) {
  const state = emptyState({ now: 1000 })
  const notes = []
  for (const name of names.slice().reverse()) notes.unshift(createNote(state, { title: name, body: name }, 1000))
  return { state, mode: state.modes[0], notes }
}

/** 和 store 走同一条路：写出去的 JSON 再被 normalizeState 读回来。 */
function reload(source) {
  return normalizeState(JSON.parse(JSON.stringify(source))).state
}

test('a new note sorts to the top of the list', () => {
  const state = emptyState({ now: 1000 })
  createNote(state, { title: 'A', body: 'a' }, 1001)
  createNote(state, { title: 'B', body: 'b' }, 1002)
  const fresh = createNote(state, { title: 'C', body: 'c' }, 1003)
  assert.equal(titles(state)[0], 'C')
  assert.equal(fresh.order, 0, '新便签占第一个位置键')
})

test('moving a note before another persists in orderedNotes', () => {
  const { state, notes } = library(['A', 'B', 'C'])
  moveItem(state, beside(notes[2].id, note(notes[0].id)))
  assert.deepEqual(titles(state), ['C', 'A', 'B'])
})

test('dropping a note under the last visible row puts it right there, not at the end of the library', () => {
  const { state, notes } = library(['A', 'B', 'C', 'D', 'E'])
  // 面板一页只装几行：把 E 放在「当时看得到的最后一行」B 的后面，它必须紧跟 B，
  // 而不是越过还没加载的 C、D 跑去整个列表的末尾。
  moveItem(state, beside(notes[4].id, note(notes[1].id), 'after'))
  assert.deepEqual(titles(state), ['A', 'B', 'E', 'C', 'D'])
})

test('moving a note to the end when it is dropped after the last row', () => {
  const { state, notes } = library(['A', 'B'])
  moveItem(state, beside(notes[0].id, note(notes[1].id), 'after'))
  assert.equal(titles(state).at(-1), 'A')
})

test('dropping a note back into the slot it came from changes nothing', () => {
  const { state, notes } = library(['A', 'B', 'C'])
  const before = rows(state)
  // B 的上下两个半格都是 B 自己的那条缝。
  moveItem(state, beside(notes[1].id, note(notes[1].id)))
  moveItem(state, beside(notes[1].id, note(notes[1].id), 'after'))
  moveItem(state, beside(notes[1].id, note(notes[2].id)))
  assert.deepEqual(rows(state), before)
  assert.deepEqual(titles(state), ['A', 'B', 'C'])
})

// 曾经落点靠「邻居的键减一」计算，两行挨得近就退半步写成小数；而每次写入都会把
// 小数抹成整数，于是下一回两行键相同，再拖就走到反方向去。现在整列重排成连续
// 整数，经过落盘再读回来，顺序一个字都不变。
test('a moved note keeps its place across a save and reload', () => {
  const { state, notes } = library(['A', 'B', 'C'])
  moveItem(state, beside(notes[2].id, note(notes[1].id)))
  let reloaded = reload(state)
  for (let round = 0; round < 3; round += 1) {
    assert.deepEqual(titles(reloaded), ['A', 'C', 'B'], '第 ' + round + ' 次读回顺序不变')
    reloaded = reload(reloaded)
  }
  assert.deepEqual(topLevel(reloaded).map((row) => findNote(reloaded, row.id).order), [0, 1, 2], '位置键是连续整数')
  moveItem(reloaded, beside(notes[0].id, note(notes[2].id), 'after'))
  assert.deepEqual(titles(reloaded), ['C', 'A', 'B'], '读回之后继续拖，方向也是对的')
})

test('a note can be moved out of a group by dropping it beside the group', () => {
  const { state, mode, notes } = library(['a', 'b', 'c'])
  // A three-note group, so taking one out leaves a real group behind.
  const group = combineNotes(state, { sourceNoteId: notes[0].id, targetNoteId: notes[1].id })
  combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[1].id, groupId: group.id })
  setGroupEnabled(state, mode.id, group.id, true)
  moveItem(state, beside(notes[0].id, { kind: 'group', id: group.id }))
  assert.equal(state.groups.length, 1, 'the group survives with two members')
  assert.equal(state.groups[0].members.includes(notes[0].id), false)
  assert.equal(mode.noteEnabled[notes[0].id], true, 'the moved note keeps the group switch it had')
})

test('taking a note out of a two-note group leaves both notes where the group stood', () => {
  const { state, mode, notes } = library(['x', 'a', 'b', 'y'])
  const group = combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[1].id })
  setGroupEnabled(state, mode.id, group.id, true)
  moveItem(state, beside(notes[1].id, { kind: 'group', id: group.id }))
  assert.equal(state.groups.length, 0, 'a one-member group is not a combination')
  assert.deepEqual(titles(state), ['x', 'a', 'b', 'y'])
})

test('a loose note dropped beside a group member joins the group at that spot', () => {
  const { state, notes } = library(['p', 'q', 'r', 's'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  moveItem(state, beside(notes[3].id, note(notes[1].id), 'after'))
  assert.deepEqual(group.members, [notes[0].id, notes[1].id, notes[3].id])
  assert.deepEqual(rows(state), ['g:' + group.id, 'n:' + notes[2].id])
})

test('reordering inside a group keeps both members and their order', () => {
  const { state, notes } = library(['a', 'b'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  moveItem(state, beside(notes[1].id, note(notes[0].id)))
  assert.deepEqual(group.members, [notes[1].id, notes[0].id])
})

test('unchecking a group keeps its members inside the group', () => {
  const { state, mode, notes } = library(['a', 'b'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  setGroupEnabled(state, mode.id, group.id, true)
  setGroupEnabled(state, mode.id, group.id, false)
  assert.equal(state.groups.length, 1, 'the group still exists')
  assert.deepEqual(group.members.slice().sort(), [notes[0].id, notes[1].id].sort())
  assert.equal(groupEnabled(state, mode.id, group.id), 'off')
})

test('dissolving a group after unchecking keeps members visible with their own switch', () => {
  const { state, mode, notes } = library(['a', 'b'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  setGroupEnabled(state, mode.id, group.id, true)
  setGroupEnabled(state, mode.id, group.id, false)
  dissolveGroup(state, group.id, { modeId: mode.id })
  assert.equal(state.groups.length, 0)
  // Both notes still exist and are listed (visible). The group was off, so the
  // members inherit "off" — but a note created in this mode was on at creation,
  // and dissolving must not silently flip that back on.
  assert.ok(findNote(state, notes[0].id) && findNote(state, notes[1].id))
  assert.equal(mode.noteEnabled[notes[0].id], undefined, 'the group was off, so the member stays off')
  assert.equal(mode.noteEnabled[notes[1].id], undefined)
  assert.deepEqual(titles(state), ['a', 'b'])
})

test('dissolved members take the group slot, in their order inside the group', () => {
  const { state, notes } = library(['x', 'a', 'b', 'c', 'y'])
  const group = combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[1].id })
  combineNotes(state, { sourceNoteId: notes[3].id, targetNoteId: notes[1].id, groupId: group.id })
  moveItem(state, { id: group.id, side: 'after', target: note(notes[4].id) })
  dissolveGroup(state, group.id)
  assert.deepEqual(titles(state), ['x', 'y', 'a', 'c', 'b'])
})

test('a note inside a group cannot be switched on its own', () => {
  const { state, mode, notes } = library(['a', 'b'])
  combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  assert.throws(() => setNoteEnabled(state, mode.id, notes[0].id, true), /switched through the group/)
})

test('removing a member from a two-note group unwraps the survivor', () => {
  const { state, mode, notes } = library(['a', 'b'])
  const group = combineNotes(state, { sourceNoteId: notes[1].id, targetNoteId: notes[0].id })
  setGroupEnabled(state, mode.id, group.id, true)
  removeFromGroup(state, { groupId: group.id, noteId: notes[0].id, modeId: mode.id })
  assert.equal(state.groups.length, 0)
  assert.equal(mode.noteEnabled[notes[1].id], true, 'the survivor inherits the group switch')
})

test('a member taken out with the button comes out right below its group', () => {
  const { state, notes } = library(['x', 'a', 'b', 'c', 'y'])
  const group = combineNotes(state, { sourceNoteId: notes[2].id, targetNoteId: notes[1].id })
  combineNotes(state, { sourceNoteId: notes[3].id, targetNoteId: notes[1].id, groupId: group.id })
  const outcome = removeFromGroup(state, { groupId: group.id, noteId: notes[2].id })
  assert.ok(outcome.group, 'two members are left, so the group stays')
  assert.deepEqual(titles(state), ['x', 'a', 'c', 'b', 'y'])
})

test('the note being edited is frozen: it neither moves nor serves as a drop target', () => {
  const { state, notes } = library(['a', 'b', 'c'])
  const before = rows(state)
  assert.throws(() => moveItem(state, { ...beside(notes[1].id, note(notes[2].id)), lockedNoteId: notes[1].id }), /正在编辑/)
  assert.throws(() => moveItem(state, { ...beside(notes[0].id, note(notes[1].id)), lockedNoteId: notes[1].id }), /正在编辑/)
  assert.deepEqual(rows(state), before, '被拒绝的移动不留下任何改动')
  // 别的便签照常在它周围换位：a 越过被冻结的 b，落到 c 前面。
  moveItem(state, { ...beside(notes[0].id, note(notes[2].id)), lockedNoteId: notes[1].id })
  assert.deepEqual(titles(state), ['b', 'a', 'c'])
})

test('an unknown id or side is refused', () => {
  const { state, notes } = library(['a', 'b'])
  assert.throws(() => moveItem(state, beside('note_missing', note(notes[0].id))), /no such note/)
  assert.throws(() => moveItem(state, beside(notes[0].id, note('note_missing'))), /no such note/)
  assert.throws(() => moveItem(state, beside(notes[0].id, note(notes[1].id), 'onto')), /side must be/)
})
