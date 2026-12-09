/**
 * Pure state operations for the memory library.
 *
 * Nothing here touches the disk or the host: every function takes the state it
 * mutates or reads and returns plain data. That keeps the rules that are easy to
 * get wrong - one default mode, no orphaned note switches, no duplicate group
 * members - testable without booting DSH.
 *
 * @module deepseek-plastic-memories/model
 */

/** Schema version written into the store file. Bump only with a migration. */
export const SCHEMA_VERSION = 2

/** 便签在用户消息两侧的位置：前缀拼在输入前，后缀拼在输入后。 */
export const POLICIES = Object.freeze(['prefix', 'suffix'])

/** 默认位置：新便签默认做前缀。 */
export const DEFAULT_POLICY = 'prefix'

/**
 * A move refused because it would touch the note the panel is editing.
 *
 * Carries `code: 'locked'` so the HTTP layer can answer with a specific status
 * and the panel can show "this note is being edited" instead of a generic
 * failure. It is a normal user action being refused, not a broken invariant.
 */
export class LockedNoteError extends Error {
  /**
   * @param {string} message - user-facing reason.
   */
  constructor(message) {
    super(message)
    this.name = 'LockedNoteError'
    this.code = 'locked'
  }
}

/**
 * Create an id with a readable prefix and a random suffix.
 *
 * The prefix makes a raw id diagnosable in a log; the suffix only has to be
 * unique within one store, so 16 hex characters is plenty and stays short.
 *
 * @param {string} prefix - short noun such as 'note', 'mode' or 'group'.
 * @returns {string} a fresh id.
 */
export function newId(prefix) {
  const bytes = new Uint8Array(8)
  globalThis.crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${prefix}_${hex}`
}

/**
 * Turn a host skill listing into a clean, de-duplicated name list.
 *
 * The host list is external input: rows may be malformed, names may contain
 * surrounding whitespace, and a test or a broken provider can repeat a name.
 * Every entry point that persists a "all skills" default goes through this so
 * the stored table has one stable key per skill.
 *
 * @param {unknown} rows - host rows (`{ name }`) or plain strings.
 * @returns {string[]} unique non-empty names.
 */
export function skillNames(rows) {
  const out = []
  const seen = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    const raw = typeof row === 'string' ? row : row !== null && typeof row === 'object' ? row.name : undefined
    if (typeof raw !== 'string') continue
    const name = raw.trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/**
 * Build the state a first run starts from.
 *
 * `initialMode` is created here rather than by a caller so the invariant "at
 * least one mode always exists" holds from the very first write.
 *
 * @param {object} [options]
 * @param {string} [options.modeName] - display name of the first mode.
 * @param {number} [options.now] - timestamp to stamp, for deterministic tests.
 * @param {string[]} [options.installedSkills] - skills the host serves now; the
 *   first mode starts with all of them enabled, matching "new mode = all on".
 * @returns {object} a complete, valid state.
 */
export function emptyState({ modeName = '初始模式', now = Date.now(), installedSkills = [] } = {}) {
  const modeId = newId('mode')
  const skills = {}
  for (const name of skillNames(installedSkills)) skills[name] = true
  return {
    schemaVersion: SCHEMA_VERSION,
    modes: [{ id: modeId, name: modeName, noteEnabled: {}, noteEpoch: {}, skills, createdAt: now, updatedAt: now }],
    defaultModeId: modeId,
    activeModeId: modeId,
    notes: [],
    groups: [],
    // Which workspaces have the project page switched on. Kept global because
    // turning it on is what creates .plame/, so the flag cannot live inside it.
    workspaces: {},
    generation: { enabled: true, provider: '', model: '', prompt: '' },
  }
}

/**
 * Read a boolean from an object where the key may be absent.
 *
 * `undefined` matters: an absent switch means "not enabled by this mode", which
 * is false, but a stored `true` must survive the round trip.
 *
 * @param {object} table - the switch table.
 * @param {string} key - switch name.
 * @returns {boolean} the stored value, or false.
 */
function flag(table, key) {
  return table !== null && typeof table === 'object' && table[key] === true
}

/**
 * Normalize a parsed store file into a state that satisfies every invariant.
 *
 * A hand-edited or half-written file must not brick the panel, so unknown fields
 * are dropped and broken rows are repaired rather than rejected wholesale. The
 * one thing never invented is user content: a note without a title or body is
 * dropped, because a blank note is worse than a missing one.
 *
 * @param {unknown} raw - parsed JSON from disk.
 * @param {object} [options]
 * @param {number} [options.now] - timestamp used for repaired values.
 * @returns {{ state: object, repairs: string[] }} repaired state and what changed.
 */
export function normalizeState(raw, { now = Date.now() } = {}) {
  const repairs = []
  const source = raw !== null && typeof raw === 'object' ? raw : {}

  if (source.schemaVersion !== SCHEMA_VERSION) {
    repairs.push(`schemaVersion ${String(source.schemaVersion)} normalized to ${SCHEMA_VERSION}`)
  }

  const notes = []
  const seenNote = new Set()
  for (const entry of Array.isArray(source.notes) ? source.notes : []) {
    if (entry === null || typeof entry !== 'object') continue
    const title = typeof entry.title === 'string' ? entry.title.trim() : ''
    const body = typeof entry.body === 'string' ? entry.body : ''
    if (title === '' && body.trim() === '') { repairs.push('dropped a note with no title and no body'); continue }
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : newId('note')
    if (seenNote.has(id)) { repairs.push(`dropped duplicate note id ${id}`); continue }
    seenNote.add(id)
    const policy = POLICIES.includes(entry.policy) ? entry.policy : DEFAULT_POLICY
    if (entry.policy !== policy) repairs.push(`note ${id} policy ${String(entry.policy)} normalized to ${policy}`)
    const createdAt = Number.isInteger(entry.createdAt) ? entry.createdAt : now
    notes.push({
      id,
      title: title === '' ? '(untitled)' : title,
      body,
      policy,
      version: Number.isInteger(entry.version) && entry.version > 0 ? entry.version : 1,
      // The key is the note's slot in whichever list holds it (see `topLevel`).
      // A fractional key is a real position and is kept as is: rounding it down
      // would drop the note onto its lower neighbour.
      order: Number.isFinite(entry.order) ? entry.order : createdAt,
      createdAt,
      updatedAt: Number.isInteger(entry.updatedAt) ? entry.updatedAt : now,
    })
  }

  const noteIds = new Set(notes.map((n) => n.id))
  const groups = []
  const seenGroup = new Set()
  for (const entry of Array.isArray(source.groups) ? source.groups : []) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : newId('group')
    if (seenGroup.has(id)) { repairs.push(`dropped duplicate group id ${id}`); continue }
    seenGroup.add(id)
    // A group is a single-level container: members are note ids only. Filtering
    // here is what keeps a corrupt file from turning into nesting later.
    const members = []
    for (const member of Array.isArray(entry.members) ? entry.members : []) {
      if (typeof member !== 'string' || !noteIds.has(member) || members.includes(member)) continue
      members.push(member)
    }
    const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : '组合'
    const createdAt = Number.isInteger(entry.createdAt) ? entry.createdAt : now
    // A group has a slot of its own in the top-level list. Files written before
    // groups carried one put it where the first member sits.
    const first = members.length === 0 ? undefined : notes.find((note) => note.id === members[0])
    const order = Number.isFinite(entry.order) ? entry.order : first === undefined ? createdAt : noteOrder(first)
    groups.push({
      id,
      name,
      members,
      order,
      createdAt,
      updatedAt: Number.isInteger(entry.updatedAt) ? entry.updatedAt : now,
    })
  }

  // A note belongs to at most one group; the first group claiming it wins so a
  // corrupt file cannot double-count the same note into two combinations.
  const grouped = new Set()
  for (const group of groups) {
    group.members = group.members.filter((id) => (grouped.has(id) ? false : (grouped.add(id), true)))
  }
  // Both kinds of list come out numbered end to end, whatever the file carried:
  // two rows can never share a key, so the order on screen is the only order.
  renumber({ notes, groups })

  const modes = []
  const seenMode = new Set()
  for (const entry of Array.isArray(source.modes) ? source.modes : []) {
    if (entry === null || typeof entry !== 'object') continue
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : newId('mode')
    if (seenMode.has(id)) { repairs.push(`dropped duplicate mode id ${id}`); continue }
    seenMode.add(id)
    const rawNote = entry.noteEnabled !== null && typeof entry.noteEnabled === 'object' ? entry.noteEnabled : {}
    // Only real note ids survive, so a deleted note cannot leave a ghost switch
    // that silently re-enables it if the same id is ever reused.
    const noteEnabled = {}
    for (const noteId of Object.keys(rawNote)) {
      if (noteIds.has(noteId) && rawNote[noteId] === true) noteEnabled[noteId] = true
    }
    const rawSkills = entry.skills !== null && typeof entry.skills === 'object' ? entry.skills : {}
    const skills = {}
    for (const skillName of Object.keys(rawSkills)) {
      if (rawSkills[skillName] === true) skills[skillName] = true
    }
    // 关→开一次代次 +1，账本键跟着变，这张便签会在同一会话里重新投递一次。
    const rawEpoch = entry.noteEpoch !== null && typeof entry.noteEpoch === 'object' ? entry.noteEpoch : {}
    const noteEpoch = {}
    for (const noteId of Object.keys(rawEpoch)) {
      if (noteIds.has(noteId) && Number.isInteger(rawEpoch[noteId]) && rawEpoch[noteId] > 0) noteEpoch[noteId] = rawEpoch[noteId]
    }
    // 从 v1 升到 v2 时，先把「当前仍启用」的便签各记一代：旧版关闭再启用不会
    // 换代，账本里那条 first 记录会一直压着它，升级后必须让它们重新发一次。
    if (!(Number(source.schemaVersion) >= 2)) {
      for (const noteId of Object.keys(noteEnabled)) {
        if (!(Number(noteEpoch[noteId]) >= 1)) noteEpoch[noteId] = 1
      }
    }
    modes.push({
      id,
      name: typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : '记忆模式',
      noteEnabled,
      noteEpoch,
      skills,
      createdAt: Number.isInteger(entry.createdAt) ? entry.createdAt : now,
      updatedAt: Number.isInteger(entry.updatedAt) ? entry.updatedAt : now,
    })
  }

  if (modes.length === 0) {
    repairs.push('no usable mode found; recreated the initial mode')
    const modeId = newId('mode')
    modes.push({ id: modeId, name: '初始模式', noteEnabled: {}, noteEpoch: {}, skills: {}, createdAt: now, updatedAt: now })
  }

  const modeIds = new Set(modes.map((m) => m.id))
  let defaultModeId = typeof source.defaultModeId === 'string' && modeIds.has(source.defaultModeId)
    ? source.defaultModeId
    : modes[0].id
  if (defaultModeId !== source.defaultModeId) repairs.push('default mode repaired')
  let activeModeId = typeof source.activeModeId === 'string' && modeIds.has(source.activeModeId)
    ? source.activeModeId
    : defaultModeId
  if (activeModeId !== source.activeModeId) repairs.push('active mode repaired')

  const workspaces = {}
  const rawWorkspaces = source.workspaces !== null && typeof source.workspaces === 'object' ? source.workspaces : {}
  for (const key of Object.keys(rawWorkspaces)) {
    const entry = rawWorkspaces[key]
    if (entry === null || typeof entry !== 'object') continue
    workspaces[key] = { projectEnabled: entry.projectEnabled === true }
  }

  const rawGeneration = source.generation !== null && typeof source.generation === 'object' ? source.generation : {}
  const generation = {
    enabled: rawGeneration.enabled !== false,
    provider: typeof rawGeneration.provider === 'string' ? rawGeneration.provider : '',
    model: typeof rawGeneration.model === 'string' ? rawGeneration.model : '',
    prompt: typeof rawGeneration.prompt === 'string' ? rawGeneration.prompt : '',
  }

  return {
    state: { schemaVersion: SCHEMA_VERSION, modes, defaultModeId, activeModeId, notes, groups, workspaces, generation },
    repairs,
  }
}

// --- modes -----------------------------------------------------------------

/**
 * Find a mode by id.
 *
 * @param {object} state - the store state.
 * @param {string} id - mode id.
 * @returns {object|undefined} the mode record.
 */
export function findMode(state, id) {
  return state.modes.find((mode) => mode.id === id)
}

/**
 * Resolve which mode a request should read: an explicit override, else the
 * active one, else the default.
 *
 * The fallback chain is the whole reason a deleted mode cannot strand a
 * workspace: whatever id it was bound to simply fails to resolve and the
 * default takes over.
 *
 * @param {object} state - the store state.
 * @param {string} [overrideId] - a preference, such as a project binding.
 * @returns {object} the mode that should apply.
 */
export function resolveMode(state, overrideId) {
  if (typeof overrideId === 'string' && overrideId !== '') {
    const bound = findMode(state, overrideId)
    if (bound !== undefined) return bound
  }
  return findMode(state, state.activeModeId) ?? findMode(state, state.defaultModeId) ?? state.modes[0]
}

/**
 * Add a mode that shares the existing note library.
 *
 * A new mode starts with every skill that was installed at the moment it was
 * created explicitly enabled. The list has to be written down: an empty table
 * means "everything disabled" in this plugin, so relying on absence would make
 * a fresh mode silently gate off the whole catalog.
 *
 * Names are filtered and de-duplicated because the host list is external input.
 * Passing no list keeps the old behavior (nothing enabled), which is what the
 * low-level tests and repair paths expect.
 *
 * @param {object} state - state to mutate.
 * @param {string} name - display name.
 * @param {number} [now] - timestamp.
 * @param {string[]} [installedSkills] - names served by the host right now.
 * @returns {object} the created mode.
 */
export function addMode(state, name, now = Date.now(), installedSkills = []) {
  const trimmed = String(name ?? '').trim()
  if (trimmed === '') throw new Error('mode name must not be empty')
  const skills = {}
  for (const skill of skillNames(installedSkills)) skills[skill] = true
  const mode = { id: newId('mode'), name: trimmed, noteEnabled: {}, noteEpoch: {}, skills, createdAt: now, updatedAt: now }
  state.modes.push(mode)
  return mode
}

/**
 * Rename a mode in place.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - mode id.
 * @param {string} name - new display name.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated mode.
 */
export function renameMode(state, id, name, now = Date.now()) {
  const mode = findMode(state, id)
  if (mode === undefined) throw new Error(`no such mode: ${id}`)
  const trimmed = String(name ?? '').trim()
  if (trimmed === '') throw new Error('mode name must not be empty')
  mode.name = trimmed
  mode.updatedAt = now
  return mode
}

/**
 * Delete a mode and its per-mode switches.
 *
 * The shared note library is deliberately untouched: a mode is a lens over the
 * notes, not their owner. Deleting the last mode is refused because every other
 * invariant assumes at least one exists.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - mode id.
 * @param {number} [now] - timestamp.
 * @returns {{ removed: string, defaultModeId: string, activeModeId: string }}
 */
export function deleteMode(state, id, now = Date.now()) {
  const index = state.modes.findIndex((mode) => mode.id === id)
  if (index < 0) throw new Error(`no such mode: ${id}`)
  if (state.modes.length === 1) throw new Error('at least one mode must remain')
  state.modes.splice(index, 1)
  if (state.defaultModeId === id) state.defaultModeId = state.modes[0].id
  if (state.activeModeId === id) state.activeModeId = state.defaultModeId
  void now
  return { removed: id, defaultModeId: state.defaultModeId, activeModeId: state.activeModeId }
}

/**
 * Make one mode the default, clearing the flag from every other mode.
 *
 * The store keeps the default as a single id rather than a per-mode boolean, so
 * "exactly one default" cannot drift out of sync.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - mode id.
 * @returns {string} the new default mode id.
 */
export function setDefaultMode(state, id) {
  if (findMode(state, id) === undefined) throw new Error(`no such mode: ${id}`)
  state.defaultModeId = id
  return id
}

/**
 * Record which mode the panel is currently switched to.
 *
 * This is a preference, not an injection decision: the injector re-reads it per
 * request, which is exactly why a switch takes effect from the next request.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - mode id.
 * @returns {string} the new active mode id.
 */
export function setActiveMode(state, id) {
  if (findMode(state, id) === undefined) throw new Error(`no such mode: ${id}`)
  state.activeModeId = id
  return id
}

// --- notes -----------------------------------------------------------------

/**
 * Find a note by id.
 *
 * @param {object} state - the store state.
 * @param {string} id - note id.
 * @returns {object|undefined} the note record.
 */
export function findNote(state, id) {
  return state.notes.find((note) => note.id === id)
}

/**
 * Create a note and enable it in the mode that created it.
 *
 * Only the origin mode starts with the switch on. Every other mode starts off,
 * so a note written while one mode is active cannot quietly appear in another.
 *
 * @param {object} state - state to mutate.
 * @param {object} input
 * @param {string} input.title - display title.
 * @param {string} [input.body] - note body.
 * @param {string} [input.policy] - one of {@link POLICIES}.
 * @param {string} [input.originModeId] - mode that created it.
 * @param {number} [now] - timestamp.
 * @returns {object} the created note.
 */
export function createNote(state, { title, body = '', policy = DEFAULT_POLICY, originModeId }, now = Date.now()) {
  const trimmed = String(title ?? '').trim()
  if (trimmed === '') throw new Error('note title must not be empty')
  if (!POLICIES.includes(policy)) throw new Error(`unknown policy: ${policy}`)
  // 新便签排在顶层最前：用户刚建完就要在列表顶部看到它，而不是翻到后面去找。
  const note = { id: newId('note'), title: trimmed, body: String(body ?? ''), policy, version: 1, order: 0, createdAt: now, updatedAt: now }
  const rows = [{ kind: 'note', id: note.id }, ...topLevel(state)]
  state.notes.push(note)
  writeTop(state, rows)
  const origin = resolveMode(state, originModeId)
  origin.noteEnabled[note.id] = true
  origin.updatedAt = now
  return note
}

/**
 * Update a note's title, body or position.
 *
 * Editing bumps `version`. The ledger no longer drives note delivery — 便签现在
 * 只拼在用户消息的前后缀，不再按生命周期注入——但版本号仍用于面板与缓存失效。
 *
 * @param {object} state - state to mutate.
 * @param {string} id - note id.
 * @param {object} patch - any of title, body, policy.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated note.
 */
export function updateNote(state, id, patch, now = Date.now()) {
  const note = findNote(state, id)
  if (note === undefined) throw new Error(`no such note: ${id}`)
  if (patch.title !== undefined) {
    const trimmed = String(patch.title).trim()
    if (trimmed === '') throw new Error('note title must not be empty')
    note.title = trimmed
  }
  if (patch.body !== undefined) note.body = String(patch.body)
  if (patch.policy !== undefined) {
    if (!POLICIES.includes(patch.policy)) throw new Error(`unknown policy: ${patch.policy}`)
    note.policy = patch.policy
  }
  note.version += 1
  note.updatedAt = now
  return note
}

/**
 * Delete a note and every reference to it.
 *
 * Group membership and per-mode switches are cleaned in the same pass so no
 * caller has to remember to do it, and the file stays readable by hand.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - note id.
 * @returns {{ removed: string }}
 */
export function deleteNote(state, id) {
  const index = state.notes.findIndex((note) => note.id === id)
  if (index < 0) throw new Error(`no such note: ${id}`)
  state.notes.splice(index, 1)
  for (const mode of state.modes) {
    delete mode.noteEnabled[id]
    if (mode.noteEpoch !== null && typeof mode.noteEpoch === 'object') delete mode.noteEpoch[id]
  }

  for (const group of state.groups) {
    if (!group.members.includes(id)) continue
    group.members = group.members.filter((member) => member !== id)
    // One member left is not a combination: the survivor takes the group's slot
    // and gets its own switch back in every mode.
    if (group.members.length < 2) ungroup(state, group, group.members)
  }
  return { removed: id }
}

/**
 * Switch one note on or off for one mode.
 *
 * A note inside a group has no independent switch: its state is derived from
 * the group, so writing a per-note flag here would create two answers to the
 * same question. The call is refused with the members reset instead.
 *
 * @param {object} state - state to mutate.
 * @param {string} modeId - target mode.
 * @param {string} noteId - target note.
 * @param {boolean} enabled - desired state.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated mode.
 */
export function setNoteEnabled(state, modeId, noteId, enabled, now = Date.now()) {
  const mode = findMode(state, modeId)
  if (mode === undefined) throw new Error(`no such mode: ${modeId}`)
  if (findNote(state, noteId) === undefined) throw new Error(`no such note: ${noteId}`)
  if (groupOfNote(state, noteId) !== undefined) {
    throw new Error('a note inside a group is switched through the group')
  }
  if (mode.noteEpoch === null || typeof mode.noteEpoch !== 'object') mode.noteEpoch = {}
  if (enabled) {
    // 从关到开：代次 +1，账本里那条「首轮已投递」的旧记录不再压住这张便签。
    if (mode.noteEnabled[noteId] !== true) mode.noteEpoch[noteId] = (Number(mode.noteEpoch[noteId]) || 0) + 1
    mode.noteEnabled[noteId] = true
  } else {
    delete mode.noteEnabled[noteId]
  }
  mode.updatedAt = now
  return mode
}

/**
 * 某张便签在某个预设里的投递代次。
 *
 * @param {object} state - the store state.
 * @param {string} modeId - target mode.
 * @param {string} noteId - note id.
 * @returns {number} 代次；0 表示从未重新启用过。
 */
export function noteEpochOf(state, modeId, noteId) {
  const mode = findMode(state, modeId)
  if (mode === undefined) return 0
  const value = Number(mode.noteEpoch?.[noteId])
  return Number.isInteger(value) && value > 0 ? value : 0
}

// --- groups ----------------------------------------------------------------

/**
 * Find the group that holds a note, if any.
 *
 * @param {object} state - the store state.
 * @param {string} noteId - note id.
 * @returns {object|undefined} the owning group.
 */
export function groupOfNote(state, noteId) {
  return state.groups.find((group) => group.members.includes(noteId))
}

/**
 * Combine two notes into a group, or file a note into an existing group.
 *
 * Rejected cases are the ones that would corrupt the single-level model: the
 * same note twice, a note already inside another group, and a note with itself.
 * Notes that were already switched on are folded into the group's state by
 * {@link setGroupEnabled} rather than being lost.
 *
 * @param {object} state - state to mutate.
 * @param {object} input
 * @param {string} input.sourceNoteId - the note being filed.
 * @param {string} input.targetNoteId - the note it is dropped next to.
 * @param {string} [input.groupId] - file into this group instead of creating one.
 * @param {string} [input.name] - display name for a new group.
 * @param {string|null} [input.lockedNoteId] - note being edited right now.
 * @param {number} [now] - timestamp.
 * @returns {object} the affected group.
 */
export function combineNotes(state, { sourceNoteId, targetNoteId, groupId, name, lockedNoteId = null }, now = Date.now()) {
  if (sourceNoteId === targetNoteId) throw new Error('a note cannot be combined with itself')
  if (findNote(state, sourceNoteId) === undefined) throw new Error(`no such note: ${sourceNoteId}`)
  if (findNote(state, targetNoteId) === undefined) throw new Error(`no such note: ${targetNoteId}`)
  // Editing a note must not change its group membership behind the open editor:
  // the row would be redrawn under the form and the saved patch could land on a
  // different combination than the one the user was looking at.
  if (lockedNoteId !== null && lockedNoteId !== undefined && (sourceNoteId === lockedNoteId || targetNoteId === lockedNoteId)) {
    throw new LockedNoteError('正在编辑的便签不能参与合并')
  }

  const sourceGroup = groupOfNote(state, sourceNoteId)
  const targetGroup = groupOfNote(state, targetNoteId)
  if (sourceGroup !== undefined && targetGroup !== undefined && sourceGroup.id !== targetGroup.id) {
    throw new Error('a group cannot contain another group')
  }

  const existing = groupId !== undefined ? state.groups.find((group) => group.id === groupId) : undefined
  if (groupId !== undefined && existing === undefined) throw new Error(`no such group: ${groupId}`)

  let group = existing ?? sourceGroup ?? targetGroup
  if (group === undefined) {
    // A new group takes the slot of the first of the two notes; they become its
    // members in the order they were listed.
    const rows = topLevel(state)
    const pair = rows.filter((row) => row.kind === 'note' && (row.id === targetNoteId || row.id === sourceNoteId))
    group = {
      id: newId('group'),
      name: String(name ?? '').trim() === '' ? defaultGroupName(state, sourceNoteId, targetNoteId) : String(name).trim(),
      members: pair.map((row) => row.id),
      createdAt: now,
      updatedAt: now,
    }
    state.groups.push(group)
    const kept = rows.filter((row) => !pair.includes(row))
    kept.splice(rows.indexOf(pair[0]), 0, { kind: 'group', id: group.id })
    writeTop(state, kept)
    writeMembers(state, group)
    return group
  }
  if (group.members.includes(sourceNoteId)) return group

  // Filing into a group that already exists: the note goes right after the one
  // it was dropped on, or to the end when the target is not a member.
  const at = group.members.includes(targetNoteId) ? group.members.indexOf(targetNoteId) + 1 : group.members.length
  group.members.splice(at, 0, sourceNoteId)
  group.updatedAt = now
  writeMembers(state, group)
  if (sourceGroup === group) return group
  // The note stops being a row wherever it was: loose notes leave the top-level
  // list, a member of another group leaves that group.
  if (sourceGroup === undefined) writeTop(state, topLevel(state).filter((row) => !(row.kind === 'note' && row.id === sourceNoteId)))
  else detach(state, sourceGroup, sourceNoteId, undefined, now)
  return group
}

/**
 * Merge an arbitrary selection of notes and groups into one group.
 *
 * 这是「合并」按钮的后端：面板先收集用户选中的便签与组合，再一次性提交。
 * 与 {@link combineNotes} 不同，它不做「两条合成一条」的增量操作，而是一次
 * 把整个选择折成一个组合 —— 否则 N 条就要发 N-1 个请求，中途失败会留下半个
 * 组合。
 *
 * 规则：
 * - 选中组合等于选中它的全部成员；组合不嵌套。
 * - 目标是选中项里位置最靠前的那个组合；没有组合就新建一个。
 * - 合并后的组合落在选中项里最靠前那一行的位置上，成员按显示顺序排。
 * - 正在编辑的便签不能被卷进合并：面板会挡住，模型也拒绝。
 *
 * 开关本来就按便签各存一份（`mode.noteEnabled`），组合消失时成员各自带着
 * 自己的开关离开，不需要另外交接。
 *
 * @param {object} state - state to mutate.
 * @param {object} input
 * @param {string[]} [input.noteIds] - 直接选中的便签。
 * @param {string[]} [input.groupIds] - 直接选中的组合。
 * @param {string} [input.modeId] - 接口对齐用，合并不需要它。
 * @param {string} [input.name] - name for a newly created group.
 * @param {string|null} [input.lockedNoteId] - note being edited right now.
 * @param {number} [now] - timestamp.
 * @returns {object} the merged group.
 */
export function mergeSelection(state, { noteIds = [], groupIds = [], modeId, name, lockedNoteId = null } = {}, now = Date.now()) {
  void modeId
  const pickedGroups = groupIds
    .map((id) => state.groups.find((group) => group.id === id))
    .filter((group) => group !== undefined)
  const ids = new Set(noteIds)
  for (const group of pickedGroups) for (const member of group.members) ids.add(member)
  for (const id of ids) if (findNote(state, id) === undefined) throw new Error(`no such note: ${id}`)
  if (ids.size < 2) throw new Error('至少选两条便签或一个组合才能合并')
  if (lockedNoteId !== null && lockedNoteId !== undefined && ids.has(lockedNoteId)) {
    throw new LockedNoteError('正在编辑的便签不能参与合并')
  }

  const top = topLevel(state)
  const slotOf = (group) => top.findIndex((row) => row.kind === 'group' && row.id === group.id)
  // 成员按显示顺序：从上到下走过一遍，选中的依次进组。
  const members = orderedNotes(state).filter((note) => ids.has(note.id)).map((note) => note.id)
  // 目标组合：位置最靠前的那个选中组合，没有就新建。
  let target = pickedGroups.slice().sort((left, right) => slotOf(left) - slotOf(right))[0]
  if (target === undefined) {
    target = {
      id: newId('group'),
      name: String(name ?? '').trim() === '' ? defaultGroupName(state, members[0], members[1]) : String(name).trim(),
      members: [],
      createdAt: now,
      updatedAt: now,
    }
    state.groups.push(target)
  }

  // 选中的那些行从顶层撤下，合并后的组合插在它们最靠前的位置上。
  const goes = (row) => row.kind === 'group' ? pickedGroups.some((group) => group.id === row.id) : ids.has(row.id)
  const rows = []
  let slot = -1
  for (const row of top) {
    if (goes(row)) {
      if (slot < 0) slot = rows.length
      continue
    }
    rows.push(row)
  }
  rows.splice(slot < 0 ? rows.length : slot, 0, { kind: 'group', id: target.id })
  writeTop(state, rows)

  // 别的组合交出被选中的成员；只剩一条的不再是组合，剩下的便签顶上它的位置。
  for (const group of state.groups) {
    if (group.id === target.id || !group.members.some((member) => ids.has(member))) continue
    group.members = group.members.filter((member) => !ids.has(member))
    if (group.members.length >= 2) writeMembers(state, group)
    else ungroup(state, group, group.members)
  }
  target.members = members
  target.updatedAt = now
  writeMembers(state, target)
  return target
}

/**
 * Compose a readable default name for a new group out of its two notes.
 * @param {object} state - the store state.
 * @param {string} firstId - one note id.
 * @param {string} secondId - the other note id.
 * @returns {string} a short Chinese label.
 */
function defaultGroupName(state, firstId, secondId) {
  const first = findNote(state, firstId)
  const second = findNote(state, secondId)
  const left = first === undefined ? '便签' : first.title
  const right = second === undefined ? '便签' : second.title
  return `${left} + ${right}`
}

/**
 * Rename a group.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - group id.
 * @param {string} name - new display name.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated group.
 */
export function renameGroup(state, id, name, now = Date.now()) {
  const group = state.groups.find((entry) => entry.id === id)
  if (group === undefined) throw new Error(`no such group: ${id}`)
  const trimmed = String(name ?? '').trim()
  if (trimmed === '') throw new Error('group name must not be empty')
  group.name = trimmed
  group.updatedAt = now
  return group
}

/**
 * Dissolve a group, keeping every member note.
 *
 * The caller supplies the mode whose switches inherit the group's former state,
 * because "what the group meant" is per-mode and the model has no single answer.
 * The members stay where the group stood, in their order inside it.
 *
 * @param {object} state - state to mutate.
 * @param {string} id - group id.
 * @param {object} [options]
 * @param {string} [options.modeId] - mode that inherits the members' switches.
 * @param {number} [now] - timestamp.
 * @returns {{ removed: string, members: string[] }}
 */
export function dissolveGroup(state, id, { modeId } = {}, now = Date.now()) {
  const group = findGroup(state, id)
  if (group === undefined) throw new Error(`no such group: ${id}`)
  const members = [...group.members]
  const mode = modeId === undefined ? undefined : findMode(state, modeId)
  if (mode !== undefined) {
    // groupEnabled returns 'on'|'off'|'mixed'; only 'on' means the group was on.
    // Treating the string 'off' as truthy would switch every member back on.
    const wasOn = groupEnabled(state, mode.id, id) === 'on'
    for (const noteId of members) {
      if (wasOn) mode.noteEnabled[noteId] = true
      else delete mode.noteEnabled[noteId]
    }
  }
  // 成员留在组合原来的位置上，按组内顺序排开。
  ungroup(state, group, members)
  void now
  return { removed: id, members }
}

/**
 * Take one note out of its group.
 *
 * The note keeps whatever switch state the group had for that mode, so removing
 * a member never silently disables something the user could see was on. It
 * comes out as a loose note right below the group; when the group is unwrapped
 * it follows the survivor, which takes the group's place.
 *
 * @param {object} state - state to mutate.
 * @param {object} input
 * @param {string} input.groupId - group id.
 * @param {string} input.noteId - note to remove.
 * @param {string} [input.modeId] - mode that inherits the switch.
 * @param {number} [now] - timestamp.
 * @returns {{ group: object|null, noteId: string }}
 */
export function removeFromGroup(state, { groupId, noteId, modeId }, now = Date.now()) {
  const group = state.groups.find((entry) => entry.id === groupId)
  if (group === undefined) throw new Error(`no such group: ${groupId}`)
  if (!group.members.includes(noteId)) throw new Error(`note ${noteId} is not in group ${groupId}`)
  const rest = detach(state, group, noteId, modeId, now, [noteId])
  if (rest !== null) {
    const rows = topLevel(state)
    place(rows, { kind: 'note', id: noteId }, rows.findIndex((row) => row.kind === 'group' && row.id === group.id) + 1, sameRow)
    writeTop(state, rows)
  }
  return { group: rest, noteId }
}

/**
 * Derive a group's on/off state for one mode from its members.
 *
 * All members on means on, none on means off, anything in between means mixed.
 * Storing this separately is what the spec forbids, because the stored copy and
 * the members can disagree after an edit that failed halfway.
 *
 * @param {object} state - the store state.
 * @param {string} modeId - target mode.
 * @param {string} groupId - group id.
 * @returns {'on'|'off'|'mixed'} the derived state.
 */
export function groupEnabled(state, modeId, groupId) {
  const mode = findMode(state, modeId)
  const group = state.groups.find((entry) => entry.id === groupId)
  if (mode === undefined || group === undefined || group.members.length === 0) return 'off'
  const on = group.members.filter((noteId) => flag(mode.noteEnabled, noteId)).length
  if (on === 0) return 'off'
  if (on === group.members.length) return 'on'
  return 'mixed'
}

/**
 * Switch a whole group on or off for one mode.
 *
 * This is the only path that writes member switches, which is why the derived
 * state stays consistent: there is no second place to disagree with.
 *
 * @param {object} state - state to mutate.
 * @param {string} modeId - target mode.
 * @param {string} groupId - group id.
 * @param {boolean} enabled - desired state.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated mode.
 */
export function setGroupEnabled(state, modeId, groupId, enabled, now = Date.now()) {
  const mode = findMode(state, modeId)
  const group = state.groups.find((entry) => entry.id === groupId)
  if (mode === undefined) throw new Error(`no such mode: ${modeId}`)
  if (group === undefined) throw new Error(`no such group: ${groupId}`)
  if (mode.noteEpoch === null || typeof mode.noteEpoch !== 'object') mode.noteEpoch = {}
  for (const noteId of group.members) {
    if (enabled) {
      // 整组重新打开时，成员各自加一代，确保旧账本不挡住这一组。
      if (mode.noteEnabled[noteId] !== true) mode.noteEpoch[noteId] = (Number(mode.noteEpoch[noteId]) || 0) + 1
      mode.noteEnabled[noteId] = true
    } else {
      delete mode.noteEnabled[noteId]
    }
  }
  mode.updatedAt = now
  return mode
}

/**
 * List the note ids a mode actually delivers, in display order.
 *
 * Groups contribute all their members here, which is what makes "the group's
 * checkbox acts on members that are not loaded yet" true on the host rather
 * than in the browser.
 *
 * @param {object} state - the store state.
 * @param {string} modeId - target mode.
 * @returns {string[]} enabled note ids.
 */
export function enabledNoteIds(state, modeId) {
  const mode = findMode(state, modeId)
  if (mode === undefined) return []
  const out = []
  for (const note of orderedNotes(state)) {
    if (flag(mode.noteEnabled, note.id)) out.push(note.id)
  }
  return out
}

// --- order -----------------------------------------------------------------

/**
 * Position key of a note: the slot it holds in whichever list contains it — the
 * top-level list for a loose note, its group's member list otherwise. Records
 * from before keys existed fall back to their creation time.
 *
 * @param {object|undefined} note - note record.
 * @returns {number} sort key.
 */
function noteOrder(note) {
  if (note === undefined) return 0
  return Number.isFinite(note.order) ? note.order : note.createdAt
}

function findGroup(state, id) {
  return state.groups.find((group) => group.id === id)
}

const sameRow = (left, right) => left.kind === right.kind && left.id === right.id
const sameId = (left, right) => left === right

/**
 * The top-level list in display order: every group plus the notes that belong
 * to no group. A note inside a group is not a row here; it holds a slot in that
 * group's own member list.
 *
 * 顶层与每个组合的成员各自连续编号（见 writeTop / writeMembers），所以一个键永远
 * 不需要「落在两个键之间」，也不可能和另一张表里的键撞上。只有旧文件会带来相等
 * 的键：那时组合排在便签前面，其余保持文件里的先后。
 *
 * @param {object} state - the store state.
 * @returns {{ kind: 'note'|'group', id: string }[]} top-level rows.
 */
export function topLevel(state) {
  const grouped = new Set(state.groups.flatMap((group) => group.members))
  const rows = state.groups.map((group, index) => {
    const first = group.members.length === 0 ? undefined : findNote(state, group.members[0])
    return { kind: 'group', id: group.id, key: Number.isFinite(group.order) ? group.order : noteOrder(first), rank: index }
  })
  state.notes.forEach((note, index) => {
    if (!grouped.has(note.id)) rows.push({ kind: 'note', id: note.id, key: noteOrder(note), rank: state.groups.length + index })
  })
  rows.sort((left, right) => left.key - right.key || left.rank - right.rank)
  return rows.map(({ kind, id }) => ({ kind, id }))
}

/** Write the top-level order back: row i gets key i. */
function writeTop(state, rows) {
  const notes = new Map(state.notes.map((note) => [note.id, note]))
  rows.forEach((row, index) => {
    const record = row.kind === 'group' ? findGroup(state, row.id) : notes.get(row.id)
    if (record !== undefined) record.order = index
  })
}

/**
 * Member keys mirror the member list: member i gets key i. The list itself is
 * the order; the keys are there so the file reads the same way.
 */
function writeMembers(state, group) {
  group.members.forEach((noteId, index) => {
    const note = findNote(state, noteId)
    if (note !== undefined) note.order = index
  })
}

/** Renumber both kinds of list from the keys they carry right now. */
function renumber(state) {
  writeTop(state, topLevel(state))
  for (const group of state.groups) writeMembers(state, group)
}

/**
 * Remove a group and let the given notes take over its top-level slot, in the
 * order given. Callers settle the members' switches before calling this.
 */
function ungroup(state, group, successors) {
  const rows = topLevel(state)
  rows.splice(rows.findIndex((row) => row.kind === 'group' && row.id === group.id), 1, ...successors.map((id) => ({ kind: 'note', id })))
  state.groups = state.groups.filter((entry) => entry !== group)
  writeTop(state, rows)
}

/**
 * Put an item at a slot of a list and shift the rest.
 *
 * @returns {boolean} false when it already sat in that slot.
 */
function place(list, item, at, equals) {
  const from = list.findIndex((entry) => equals(entry, item))
  if (from === at) return false
  if (from >= 0) list.splice(from, 1)
  if (from >= 0 && from < at) at -= 1
  list.splice(at, 0, item)
  return true
}

/**
 * Every note in display order: down the top-level list, each group opened up
 * into its members. The panel lists notes this way and the injector sends them
 * this way, so the order the user arranged is the order the model reads.
 *
 * @param {object} state - the store state.
 * @returns {object[]} notes.
 */
export function orderedNotes(state) {
  const byId = new Map(state.notes.map((note) => [note.id, note]))
  const out = []
  const take = (noteId) => {
    const note = byId.get(noteId)
    if (note !== undefined) out.push(note)
  }
  for (const row of topLevel(state)) {
    if (row.kind === 'note') take(row.id)
    else for (const noteId of findGroup(state, row.id).members) take(noteId)
  }
  return out
}

/**
 * Take a note out of a group. The note keeps the switch the group had for the
 * mode, so one the user can see is on does not go dark on the way out. A group
 * left with fewer than two members is not a combination: `follow` names notes
 * that then take its slot, right behind the survivor.
 *
 * @param {object} state - state to mutate.
 * @param {object} group - the group being left.
 * @param {string} noteId - the note leaving it.
 * @param {string|undefined} modeId - mode whose switch the note inherits.
 * @param {number} now - timestamp.
 * @param {string[]} [follow] - notes to place behind the survivor.
 * @returns {object|null} the group that remains, or null when it was unwrapped.
 */
function detach(state, group, noteId, modeId, now, follow = []) {
  const mode = modeId === undefined ? undefined : findMode(state, String(modeId))
  if (mode !== undefined && groupEnabled(state, mode.id, group.id) === 'on') mode.noteEnabled[noteId] = true
  group.members = group.members.filter((member) => member !== noteId)
  group.updatedAt = now
  if (group.members.length >= 2) return group
  ungroup(state, group, group.members.concat(follow))
  return null
}

/**
 * Move one row to the slot right beside another.
 *
 * `id` names what is being moved: a note (loose, or inside a group) or a whole
 * group. `target` names the row it was dropped beside and `side` which half of
 * that row the pointer was in. Whichever list the move lands in is renumbered
 * around the result, so no key is ever shared or squeezed between two others.
 *
 * 两者同在一张表里时只是换位；分属两张表（顶层与某个组合的成员）时，这次移动
 * 同时改变成员关系——便签就是这样被拖进或拖出组合的。
 *
 * `lockedNoteId` is the note the panel is editing. It does not move, nothing is
 * dropped beside it, and no move may change the membership of the group that
 * holds it. Everything else moves freely around it.
 *
 * @param {object} state - state to mutate.
 * @param {object} input
 * @param {string} input.id - the note or group being moved.
 * @param {'before'|'after'} input.side - which half of the target row.
 * @param {{ kind: 'note'|'group', id: string }} input.target - the row dropped beside.
 * @param {string} [input.modeId] - mode whose switches inherit a membership change.
 * @param {string|null} [input.lockedNoteId] - note being edited right now.
 * @param {number} [now] - timestamp.
 * @returns {object} the moved note or group.
 */
export function moveItem(state, { id, side, target, modeId, lockedNoteId = null }, now = Date.now()) {
  if (side !== 'before' && side !== 'after') throw new Error('side must be before or after')
  const group = findGroup(state, id)
  const note = group === undefined ? findNote(state, id) : undefined
  if (group === undefined && note === undefined) throw new Error(`no such note: ${id}`)
  const targetGroup = target.kind === 'group' ? findGroup(state, target.id) : undefined
  const targetNote = target.kind === 'group' ? undefined : findNote(state, target.id)
  if (targetGroup === undefined && targetNote === undefined) throw new Error(`no such note: ${target.id}`)
  const offset = side === 'after' ? 1 : 0

  const home = note === undefined ? undefined : groupOfNote(state, note.id)
  const targetHome = targetNote === undefined ? undefined : groupOfNote(state, targetNote.id)
  // A group is only ever a top-level row, so it cannot be dropped inside one.
  if (group !== undefined && targetHome !== undefined) return group

  if (lockedNoteId !== null && lockedNoteId !== undefined) {
    const holds = (owner) => owner !== undefined && owner.members.includes(lockedNoteId)
    if (id === lockedNoteId) throw new LockedNoteError('正在编辑的便签不能移动')
    if (targetNote !== undefined && targetNote.id === lockedNoteId) throw new LockedNoteError('不能把便签放到正在编辑的便签旁边')
    if (holds(group)) throw new LockedNoteError('正在编辑的便签所在的组合不能移动')
    // 只有换一张表才改成员关系；同表换位不碰任何组合。
    if (home !== targetHome && (holds(home) || holds(targetHome))) {
      throw new LockedNoteError('正在编辑的便签所在的组合不能被改动')
    }
  }

  if (home === targetHome) {
    // 同一张表里换位：成员关系一个都不动。
    if (home === undefined) {
      const moving = group === undefined ? { kind: 'note', id: note.id } : { kind: 'group', id: group.id }
      const beside = targetGroup === undefined ? { kind: 'note', id: targetNote.id } : { kind: 'group', id: targetGroup.id }
      const rows = topLevel(state)
      place(rows, moving, rows.findIndex((row) => sameRow(row, beside)) + offset, sameRow)
      writeTop(state, rows)
    } else {
      place(home.members, note.id, home.members.indexOf(targetNote.id) + offset, sameId)
      home.updatedAt = now
      writeMembers(state, home)
    }
    return group ?? note
  }

  // 换表：先离开原来的组合。拖出来的便签先落在组合后面——组合若因此散掉，就落在
  // 顶替它的那条后面——所以位置不会在半路丢掉。
  if (home !== undefined) detach(state, home, note.id, modeId, now, [note.id])
  let beside = targetGroup === undefined ? { kind: 'note', id: targetNote.id } : { kind: 'group', id: targetGroup.id }
  if (home !== undefined && targetGroup === home && !state.groups.includes(home)) {
    // 落点就是刚离开的那个组合，而它已经散了：「放在它旁边」指的其实是顶替它的
    // 那一条；连顶替的都没有时，便签已经在组合原来的位置上。
    if (home.members.length === 0) return note
    beside = { kind: 'note', id: home.members[0] }
  }
  if (targetHome === undefined) {
    const rows = topLevel(state)
    place(rows, { kind: 'note', id: note.id }, rows.findIndex((row) => sameRow(row, beside)) + offset, sameRow)
    writeTop(state, rows)
  } else {
    place(targetHome.members, note.id, targetHome.members.indexOf(targetNote.id) + offset, sameId)
    targetHome.updatedAt = now
    writeMembers(state, targetHome)
  }
  return note
}

/**
 * Switch one skill on or off for one mode.
 *
 * @param {object} state - state to mutate.
 * @param {string} modeId - target mode.
 * @param {string} skillName - stable skill name.
 * @param {boolean} enabled - desired state.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated mode.
 */
export function setSkillEnabled(state, modeId, skillName, enabled, now = Date.now()) {
  const mode = findMode(state, modeId)
  if (mode === undefined) throw new Error(`no such mode: ${modeId}`)
  const name = String(skillName ?? '').trim()
  if (name === '') throw new Error('skill name must not be empty')
  if (enabled) mode.skills[name] = true
  else delete mode.skills[name]
  mode.updatedAt = now
  return mode
}

/**
 * Turn every installed skill on, or turn everything off, in one mode.
 *
 * "All on" writes an explicit `true` for each name the host serves right now,
 * so skills that appear in the catalog but not in the rendered list are covered
 * too. "All off" clears the whole table, including switches left behind by
 * skills that have since been uninstalled; otherwise reinstalling one would
 * silently bring it back. Either way the result is one state object, which the
 * caller writes under a single lock and revision check.
 *
 * @param {object} state - state to mutate.
 * @param {string} modeId - target mode.
 * @param {string[]} installedSkills - names served by the host right now.
 * @param {boolean} enabled - true selects all, false clears all.
 * @param {number} [now] - timestamp.
 * @returns {object} the mutated mode.
 */
export function setAllSkills(state, modeId, installedSkills, enabled, now = Date.now()) {
  const mode = findMode(state, modeId)
  if (mode === undefined) throw new Error(`no such mode: ${modeId}`)
  if (enabled) {
    for (const name of skillNames(installedSkills)) mode.skills[name] = true
  } else {
    mode.skills = {}
  }
  mode.updatedAt = now
  return mode
}

/**
 * Report which stored skill switches no longer match any installed skill.
 *
 * A skill can be uninstalled while its switch stays behind. Listing the misses
 * lets the panel say "this skill is gone" instead of silently showing a switch
 * that does nothing.
 *
 * @param {object} state - the store state.
 * @param {string} modeId - target mode.
 * @param {string[]} installedNames - names the host currently serves.
 * @returns {{ enabled: string[], missing: string[] }}
 */
export function skillReport(state, modeId, installedNames) {
  const mode = findMode(state, modeId)
  if (mode === undefined) return { enabled: [], missing: [] }
  const installed = new Set(installedNames)
  const enabled = Object.keys(mode.skills).filter((name) => installed.has(name))
  const missing = Object.keys(mode.skills).filter((name) => !installed.has(name))
  return { enabled, missing }
}
