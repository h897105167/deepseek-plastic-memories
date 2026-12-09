/**
 * 来源便签：把宿主拼进请求的三块内容拆成可管理的便签。
 *
 * 三块内容分别是系统提示词的段、工作区指令文件（AGENTS.md / CLAUDE.md）的
 * 小节、以及工具声明。它们本来由内核或别的插件提供；本模块只做三件事：
 *
 * 1. 只读扫描：系统提示词取装配瀑布的基线，工作区指令读磁盘，工具声明读宿主
 *    的工具表；再从内核 / 插件 / 技能文件里建立「这个名字是谁提供的」索引。
 * 2. 拆成便签：一段、一节、一个工具各是一张来源便签，记下来历（内核 / 插件名 /
 *    自定义）、基线正文、开关和用户改写。
 * 3. 临时替代注入：装配时只改内存里的请求，不写内核、插件、技能或 profile 的
 *    任何文件；卸载插件后下一次请求自然恢复原文。
 *
 * 本模块是纯数据层：不订阅事件、不认识 cordis。读写入口由 index.mjs 接线。
 *
 * @module deepseek-plastic-memories/sources
 */

import { createHash } from 'node:crypto'

import { renderInstructionText } from './machine.mjs'
import { readSideFile, writeSideFile } from './store.mjs'

/** 来源便签的三种类型。 */
export const SOURCE_TYPES = Object.freeze(['system', 'instructions', 'tool'])

/** 类型在界面上的名字。 */
export const SOURCE_TYPE_LABELS = Object.freeze({
  system: '系统提示词',
  instructions: '工作区指令',
  tool: '工具声明',
})

/** 类型在界面上的顺序。 */
const TYPE_ORDER = Object.freeze({ system: 0, instructions: 1, tool: 2 })

/** 单张便签正文的上限：足够长，又不至于让一次扫描把整份日志写进 JSON。 */
const MAX_BODY_CHARS = 200000

/** 明确由内核提供的系统段前缀；旧数据里被插件扫描污染的归属按它修回。 */
const KERNEL_SECTION_PREFIXES = Object.freeze([
  'sys:harness:', 'sys:deployment:', 'sys:context:', 'sys:ui:', 'sys:app:',
  'sys:runtime:', 'sys:skills:', 'sys:mcp:',
])
const SELF_PLUGIN_NAME = 'deepseek-plastic-memories'

/**
 * 判断一个来源名是不是本插件自己。
 *
 * 只做规范化后的精确段匹配：`deepseek-plastic-memories-exporter` 这种前缀相同
 * 的第三方插件不能被当成自己，否则会把它真实提供的系统段误迁成内核。
 *
 * @param {unknown} name - 来源名或安装路径。
 * @returns {boolean} 是否本插件。
 */
function isSelfPluginName(name) {
  const normalized = String(name ?? '').replace(/\\/g, '/')
  if (normalized === SELF_PLUGIN_NAME) return true
  return normalized.endsWith('/' + SELF_PLUGIN_NAME) || normalized.includes('/' + SELF_PLUGIN_NAME + '/')
}

/**
 * 旧库迁移：`baseOrigin` 是 2.3.2 才写入的字段。之前的 `origin` 可能已经被
 * 归属扫描污染成插件名（本插件源码里出现段名就被当成提供者）。这里按内核
 * 前缀把基线修回内核，避免「一升级就仍然可删」。
 *
 * 2.3.2 自己也可能在第一次合并时把污染名写进 `baseOrigin`（merge 无条件跟随
 * `origin`），所以这里连「基线是插件名且名字就是本插件」的旧记录一起修。
 *
 * @param {object} entry - 旧便签。
 * @returns {object|undefined} 推断出的基线；无法判断时返回 undefined。
 */
function inferBaseOrigin(entry) {
  if (entry?.type !== 'system') return entry.baseOrigin
  const key = String(entry.key ?? '')
  if (!KERNEL_SECTION_PREFIXES.some((prefix) => key.startsWith(prefix))) return entry.baseOrigin
  const basePolluted = entry.baseOrigin?.kind === 'plugin' && isSelfPluginName(entry.baseOrigin?.name)
  const originPolluted = entry.origin?.kind === 'plugin' && isSelfPluginName(entry.origin?.name)
  // 基线被自己污染时，不管当前 origin 是插件还是已经扫回内核，都必须回内核。
  if (basePolluted || originPolluted) return { kind: 'kernel', name: '内核', detail: '' }
  // 有基线且不是自己污染的，保持基线；真实第三方插件段不能按 `sys:` 前缀一刀切。
  if (entry.baseOrigin !== undefined) return entry.baseOrigin
  // 没有基线、当前来源是真实第三方插件时，也保持插件；只有明确是自己才迁内核。
  return entry.baseOrigin
}

/** 内容去重只看正文，忽略行尾空白与换行风格。 */
function contentHash(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim()
  if (normalized === '') return ''
  return createHash('sha1').update(normalized).digest('hex')
}

/** 小节原文比对只看正文，忽略首尾空白：磁盘小节常带结尾空行，便签不带。 */
function sectionText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

/**
 * 路径归一：反斜杠换成正斜杠；Windows 下大小写不敏感。
 *
 * @param {string} path - 绝对路径。
 * @returns {string} 归一后的键。
 */
export function pathKey(path) {
  const text = String(path ?? '').replace(/\\/g, '/')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * 标题的稳定片段：只留可读字符，够区分同一文件里的重复标题。
 *
 * @param {string} title - 标题。
 * @returns {string} 片段。
 */
function slugOf(title) {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug === '' ? 'h' : slug
}

/**
 * 把一份 Markdown 指令文件切成小节。
 *
 * 切点只认 ATX 标题（`#` 到 `######`）。每节的正文是原文的精确切片：把所有
 * 未改动的小节按顺序拼回去，得到的字节与原文一致，连空行都不变。这是「不改
 * 文件」的前提——用户改的只是内存里的这一份。
 *
 * 没有标题的文件按空行切段：每段单独成一张原生便签，避免「整篇」被删后
 * 整个文件变空。段落正文包含它后面的空行分隔符，原样拼回仍与磁盘一字不差。
 * 只有空白的文件不产生便签。
 *
 * `heading=false` 的小节（前言、段落）没有标题可换，标签名只用于面板识别，
 * 不会在注入时凭空补一个 Markdown 标题。
 *
 * @param {string} text - 文件正文。
 * @returns {Array<{title:string, level:number, body:string, index:number, slug:string, keyTag:string, heading:boolean}>} 小节。
 */
export function splitInstructionText(text) {
  const source = String(text ?? '')
  if (source.trim() === '') return []
  const marks = []
  const pattern = /^(#{1,6})[ \t]+(.+?)[ \t]*$/gm
  let match
  while ((match = pattern.exec(source)) !== null) {
    marks.push({
      start: match.index,
      level: match[1].length,
      title: match[2].trim(),
    })
  }
  if (marks.length === 0) return splitParagraphText(source)
  const sections = []
  let leading = ''
  if (marks[0].start > 0) {
    const preface = source.slice(0, marks[0].start)
    if (preface.trim() !== '') {
      sections.push({
        title: '（前言）', level: 0, body: preface, index: sections.length,
        slug: 'preface', keyTag: sections.length + ':preface', heading: false,
      })
    } else {
      // 标题前的空白不是独立小节，但也不能丢：没有改写时整篇要按字节还原。
      // 把它并进第一节正文，拼回去仍与磁盘逐字相同。
      leading = preface
    }
  }
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i]
    const end = i + 1 < marks.length ? marks[i + 1].start : source.length
    const body = (i === 0 ? leading : '') + source.slice(mark.start, end)
    if (body.trim() === '') continue
    const slug = slugOf(mark.title)
    sections.push({
      title: mark.title,
      level: mark.level,
      body,
      index: sections.length,
      slug,
      keyTag: sections.length + ':' + slug,
      heading: true,
    })
  }
  return sections
}

/**
 * 无标题文件的段落切分。
 *
 * 段落正文带上它后面的空行，`chunks.join('')` 才能逐字节还原原文；拼接时如果
 * 用户改过其中一段，`assembleInstructionFiles` 会走 trim + 空两行的归一化路径。
 *
 * @param {string} source - 文件正文。
 * @returns {Array<object>} 段落小节。
 */
function splitParagraphText(source) {
  const parts = []
  const separator = /\r?\n[ \t]*\r?\n/g
  let last = 0
  let match
  let pending = ''
  const push = (body, core) => {
    if (core.trim() === '') {
      // 连续空行、文件开头的空行都属于下一段的前导空白；先攒着，拼回去时
      // 一个字符都不能少。
      pending += body
      return
    }
    const text = pending + body
    pending = ''
    const first = core.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? ''
    const title = first === '' ? '段落 ' + (parts.length + 1) : (first.length > 24 ? first.slice(0, 24) + '…' : first)
    const hash = contentHash(core).slice(0, 8)
    parts.push({
      title,
      level: 0,
      body: text,
      index: parts.length,
      slug: 'p-' + hash,
      keyTag: 'p' + hash,
      heading: false,
    })
  }
  while ((match = separator.exec(source)) !== null) {
    push(source.slice(last, match.index + match[0].length), source.slice(last, match.index))
    last = match.index + match[0].length
  }
  push(source.slice(last), source.slice(last))
  if (pending !== '' && parts.length > 0) parts[parts.length - 1].body += pending
  return parts
}

/**
 * 便签的键：类型前缀 + 稳定的来源标识。
 *
 * - 系统提示词：`sys:<段名>`
 * - 工作区指令：`ins:<文件键>#<序号>:<标题片段>`
 * - 工具声明：`tool:<工具名>`
 *
 * @param {'system'|'instructions'|'tool'} type - 类型。
 * @param {string} id - 来源标识。
 * @returns {string} 键。
 */
function noteKey(type, id) {
  return (type === 'system' ? 'sys' : type) + ':' + id
}

/**
 * 新建一张来源便签。
 *
 * @param {object} input - 来源描述。
 * @param {number} now - 时间戳。
 * @returns {object} 便签。
 */
function makeNote(input, now) {
  const defaultEnabled = typeof input.defaultEnabled === 'boolean'
    ? input.defaultEnabled
    : input.enabled !== false
  const origin = normalizeOrigin(input.origin)
  return {
    key: input.key,
    type: input.type,
    title: String(input.title ?? ''),
    body: String(input.body ?? ''),
    original: String(input.original ?? input.body ?? ''),
    origin,
    // 不可变的「原本是谁提供的」。旗标可以因为改写临时显示成插件接管，
    // 但内核段的锁定与可删除性永远按这条基线判断。
    baseOrigin: normalizeOrigin(input.baseOrigin ?? input.origin),
    // enabled 是旧版全局开关；v2 起真正的开关按预设存在 enabledByMode 里。
    enabled: defaultEnabled,
    defaultEnabled,
    enabledByMode: normalizeEnabledByMode(input.enabledByMode),
    deleted: false,
    missing: false,
    edited: false,
    order: Number(input.order) || 0,
    createdAt: now,
    updatedAt: now,
    meta: normalizeMeta(input.meta),
  }
}

/**
 * 每个预设的开关：只有显式写下的布尔值才算数，其余一律回落到默认值。
 *
 * @param {object|null} raw - 原始映射。
 * @returns {object} 规整后的映射。
 */
function normalizeEnabledByMode(raw) {
  const out = {}
  if (raw === null || typeof raw !== 'object') return out
  for (const [modeId, value] of Object.entries(raw)) {
    if (typeof modeId === 'string' && modeId !== '' && typeof value === 'boolean') out[modeId] = value
  }
  return out
}

/**
 * 这张来源便签在某个预设里是否启用。
 *
 * 默认值跟着便签走：宿主扫描出来的段默认开（新预设也开），手工新建的自定义段
 * 默认关（只在创建它的预设里显式开）。关闭只影响当前预设，不动别的预设。
 *
 * @param {object} note - 来源便签。
 * @param {string} [modeId] - 预设 id；空串表示用默认值。
 * @returns {boolean} 是否启用。
 */
export function enabledIn(note, modeId) {
  if (note === null || note === undefined) return false
  const id = String(modeId ?? '')
  if (id !== '' && note.enabledByMode !== null && typeof note.enabledByMode === 'object'
    && Object.prototype.hasOwnProperty.call(note.enabledByMode, id)) {
    return note.enabledByMode[id] === true
  }
  if (typeof note.defaultEnabled === 'boolean') return note.defaultEnabled
  return note.enabled !== false
}

/**
 * 写开关。给了预设就只改这个预设；没给就是旧版的全局开关。
 *
 * @param {object} note - 来源便签。
 * @param {boolean} enabled - 是否启用。
 * @param {string} [modeId] - 预设 id。
 * @returns {boolean} 是否真的变了。
 */
function setEnabled(note, enabled, modeId) {
  const id = String(modeId ?? '')
  const value = enabled === true
  if (id === '') {
    const changed = note.defaultEnabled !== value || Object.keys(note.enabledByMode ?? {}).length > 0
    note.defaultEnabled = value
    note.enabled = value
    note.enabledByMode = {}
    return changed
  }
  if (note.enabledByMode === null || typeof note.enabledByMode !== 'object') note.enabledByMode = {}
  const changed = note.enabledByMode[id] !== value
  note.enabledByMode[id] = value
  return changed
}

/**
 * 只留下已知的元数据字段，避免旧版本或手工编辑的脏字段一路带下去。
 *
 * @param {object} raw - 原始元数据。
 * @returns {object} 规整后的元数据。
 */
function normalizeMeta(raw) {
  const meta = raw !== null && typeof raw === 'object' ? raw : {}
  const out = {}
  if (typeof meta.section === 'string' && meta.section !== '') out.section = meta.section
  if (typeof meta.path === 'string' && meta.path !== '') out.path = meta.path
  if (typeof meta.display === 'string' && meta.display !== '') out.display = meta.display
  if (typeof meta.scope === 'string' && meta.scope !== '') out.scope = meta.scope
  if (Number.isInteger(meta.index)) out.index = meta.index
  if (Number.isInteger(meta.level)) out.level = meta.level
  if (meta.complete === true) out.complete = true
  if (meta.manual === true) out.manual = true
  if (typeof meta.label === 'string' && meta.label.trim() !== '') out.label = meta.label.trim().slice(0, 80)
  if (Number.isFinite(meta.tagOrder)) out.tagOrder = Number(meta.tagOrder)
  if (meta.archived === true) out.archived = true
  if (typeof meta.modeId === 'string' && meta.modeId !== '') out.modeId = meta.modeId
  if (Number.isFinite(meta.order)) out.order = Number(meta.order)
  if (Number.isFinite(meta.paramsBytes)) out.paramsBytes = Math.max(0, Math.round(Number(meta.paramsBytes)))
  if (typeof meta.package === 'string' && meta.package !== '') out.package = meta.package
  return out
}

/**
 * 默认的空来源库。
 *
 * @returns {object} 状态。
 */
export function emptySourceState() {
  return {
    schemaVersion: 2,
    updatedAt: 0,
    lastScan: null,
    notes: {},
  }
}

/**
 * 把磁盘上的状态规整成已知形状。
 *
 * 来源便签不是用户手写的记忆库：字段不合法就丢掉，最多损失一张便签的显示，
 * 不能让整块功能因为旧版本残留而无法加载。
 *
 * @param {object|null} raw - 反序列化结果。
 * @returns {object} 状态。
 */
export function normalizeSourceState(raw) {
  const state = emptySourceState()
  if (raw === null || typeof raw !== 'object') return state
  state.updatedAt = Number(raw.updatedAt) || 0
  if (raw.lastScan !== null && typeof raw.lastScan === 'object') {
    state.lastScan = {
      at: Number(raw.lastScan.at) || 0,
      scanned: raw.lastScan.scanned !== null && typeof raw.lastScan.scanned === 'object' ? raw.lastScan.scanned : {},
      summary: raw.lastScan.summary !== null && typeof raw.lastScan.summary === 'object' ? raw.lastScan.summary : {},
      duplicateKeys: Array.isArray(raw.lastScan.duplicateKeys) ? raw.lastScan.duplicateKeys.slice(0, 50) : [],
    }
  }
  const notes = raw.notes !== null && typeof raw.notes === 'object' ? raw.notes : {}
  for (const [key, entry] of Object.entries(notes)) {
    if (entry === null || typeof entry !== 'object') continue
    if (!SOURCE_TYPES.includes(entry.type)) continue
    if (typeof entry.body !== 'string') continue
    const note = makeNote({
      key,
      type: entry.type,
      title: entry.title,
      body: entry.body,
      original: typeof entry.original === 'string' ? entry.original : entry.body,
      origin: entry.origin,
      baseOrigin: inferBaseOrigin({ ...entry, key }),
      enabled: entry.enabled !== false,
      defaultEnabled: typeof entry.defaultEnabled === 'boolean' ? entry.defaultEnabled : entry.enabled !== false,
      enabledByMode: entry.enabledByMode,
      order: entry.order,
      meta: entry.meta,
    }, Number(entry.createdAt) || 0)
    note.deleted = entry.deleted === true
    note.gravestoneText = typeof entry.gravestoneText === 'string' ? entry.gravestoneText : ''
    note.missing = entry.missing === true
    note.edited = note.body !== note.original
    note.updatedAt = Number(entry.updatedAt) || note.createdAt
    state.notes[key] = note
  }
  return state
}

/**
 * 合并一次扫描结果。
 *
 * 这一函数是「重新安装能继承」的核心：
 * - 同键已存在：保留用户的开关、改写与删除标记，只把基线正文更新到最新；
 * - 同键不存在但正文已有一份（同一段规则在另一个 AGENTS.md 里重复出现）：跳过，
 *   记一条去重记录，不再生成第二张一样的便签；
 * - 本次没扫到的来源：标记 missing，不删除——插件可能只是暂时没装回来；
 * - 内核便签永远不因为是「重新扫描」而消失。
 *
 * @param {object} state - 来源库状态（就地修改）。
 * @param {object[]} discovered - 扫描得到的来源。
 * @param {object} [options]
 * @param {number} [options.now] - 时间戳。
 * @param {object} [options.scanned] - 扫描范围统计。
 * @param {object} [options.families] - 本次真正扫到的类型；没扫到的类型不标记缺失。
 * @returns {{state:object, summary:object, created:string[], updated:string[], hidden:string[], duplicates:object[], missing:string[]}} 合并结果。
 */
export function mergeSourceNotes(state, discovered, { now = Date.now(), scanned = {}, families = {}, paths = null } = {}) {
  const created = []
  const updated = []
  const unchanged = []
  const hidden = []
  const duplicates = []
  const missing = []
  const seen = new Set()
  const bodyIndex = new Map()
  const list = Array.isArray(discovered) ? discovered : []

  // 文件从「没有标题的整篇」变成「有标题的小节」时，旧的 #0:all 是整篇快照：
  // 新小节已经覆盖同一份文本，它却永远不会再匹配任何 part，继续留在库里只会
  // 在项目页多出一条既不能注入、又像是仍在生效的旧标签。先标出这些路径，后面
  // 既不让它参与跨文件去重，也在合并结束后清掉它。
  const sectionedPaths = new Map()
  const aggregateTargets = new Map()
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions') continue
    const key = String(entry.key ?? '')
    const path = pathKey(entry.meta?.path)
    if (key.endsWith('#0:all')) {
      if (!aggregateTargets.has(path)) aggregateTargets.set(path, entry)
      continue
    }
    if (!sectionedPaths.has(path)) sectionedPaths.set(path, entry)
  }

  // 已有的工作区指令正文先入索引，用于跨文件去重。
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions' || note.deleted || note.missing) continue
    if (String(note.key).endsWith('#0:all') && sectionedPaths.has(pathKey(note.meta?.path))) continue
    const hash = contentHash(note.body)
    if (hash !== '' && !bodyIndex.has(hash)) bodyIndex.set(hash, note.key)
  }

  // 同名同文的多节在扫描时序号会整体后移，逐条按序号找会把两张旧便签
  // 都算到同一节，另一节被新建。先按「路径 + 标题 + 原文」分组，组内按
  // 相对顺序一对一预配对，停用项也参与。
  const planned = new Map()
  const plannedNotes = new Set()
  // 第一遍：原文唯一匹配的先锁给对应小节（含停用墓碑）。这比按序号兜底更可靠：
  // 同标题下 A、A、B 三节，B 删过并在前面插入 X 时，X 不能因为序号撞上 B 的
  // 墓碑就继承它的停用状态。
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions') continue
    const path = pathKey(entry.meta?.path)
    const title = String(entry.title ?? '')
    const text = sectionText(entry.body)
    if (text === '') continue
    const matches = Object.values(state.notes).filter((note) => {
      if (note.type !== 'instructions' || note.meta?.manual === true || plannedNotes.has(note)) return false
      // 墓碑不参与预锁：它还要按标题/序号做一次挪位，先锁死会让前面插入的
      // 异名节只能新建，旧测试里「同 slug 不同标题」的复活路径就断了。
      if (note.deleted) return false
      if (pathKey(note.meta?.path) !== path || note.title !== title) return false
      const anchor = note.deleted ? (note.gravestoneText || note.original) : note.original
      return sectionText(anchor) === text
    })
    if (matches.length === 1) {
      planned.set(entry, matches[0])
      plannedNotes.add(matches[0])
    }
  }
  // 第二遍：同名同文的多节再按组内相对顺序配对，停用项也参与。
  const scanGroups = new Map()
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || entry.type !== 'instructions' || planned.has(entry)) continue
    const key = pathKey(entry.meta?.path) + '\u0000' + String(entry.title ?? '') + '\u0000' + sectionText(entry.body)
    if (!scanGroups.has(key)) scanGroups.set(key, [])
    scanGroups.get(key).push(entry)
  }
  for (const group of scanGroups.values()) {
    if (group.length < 2) continue
    const path = pathKey(group[0].meta?.path)
    const title = String(group[0].title ?? '')
    const text = sectionText(group[0].body)
    const candidates = Object.values(state.notes)
      .filter((note) => {
        if (note.type !== 'instructions' || note.meta?.manual === true || plannedNotes.has(note)) return false
        if (pathKey(note.meta?.path) !== path || note.title !== title) return false
        const anchor = note.deleted ? (note.gravestoneText || note.original) : note.original
        return sectionText(anchor) === text
      })
      .sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
    if (candidates.length !== group.length) continue
    group.sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
    for (let index = 0; index < group.length; index += 1) {
      planned.set(group[index], candidates[index])
      plannedNotes.add(candidates[index])
    }
  }

  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    let key = String(entry.key ?? '')
    if (key === '' || !SOURCE_TYPES.includes(entry.type)) continue
    const body = String(entry.body ?? '')
    if (seen.has(key) && !planned.has(entry)) {
      // 同一 key 落到两节且正文不同（典型是前面插入了同名标题）：不能把后一节
      // 当成重复丢掉，否则项目页会少一张便签，原节也无法独立停用。
      const owner = state.notes[key]
      const sameBody = owner !== undefined && sectionText(owner.body) === sectionText(body)
      if (entry.type === 'instructions' && owner !== undefined && owner.deleted !== true && !sameBody) {
        let alt = `${key}~dup`
        while (state.notes[alt] !== undefined || seen.has(alt)) alt += '_'
        key = alt
      } else {
        duplicates.push({ key, duplicateOf: key, reason: 'key' })
        continue
      }
    }
    seen.add(key)
    if (body.trim() === '') continue

    const plannedNote = planned.get(entry)
    let existing = plannedNote !== undefined ? plannedNote : state.notes[key]
    if (plannedNote === undefined && plannedNotes.has(existing)) existing = undefined
    if (plannedNote !== undefined) {
      key = plannedNote.key
      seen.add(key)
    }
    // 标题不同却撞上同一个 key：最常见的是 slug 不区分大小写，文件前面插入了
    // `# OLD`，原来 `# Old` 的小节后移。旧便签属于旧节，不能直接拿来当新节的状态，
    // 否则新节被隐藏、旧节又会以未删除状态复活。先把它挪到旧节的新 key。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions'
      && String(existing.title ?? '') !== String(entry.title ?? '')) {
      const oldTitle = String(existing.title ?? '')
      const path = pathKey(entry.meta?.path)
      const twin = list.find((item) => (
        item !== null && typeof item === 'object'
        && item !== entry
        && item.type === 'instructions'
        && pathKey(item.meta?.path) === path
        && String(item.title ?? '') === oldTitle
      ))
      let target = twin !== undefined ? String(twin.key ?? '') : `${key}~legacy`
      let reusesTwin = twin !== undefined && target !== key && target !== '' && !seen.has(target) && state.notes[target] === undefined
      if (!reusesTwin) {
        target = `${key}~legacy`
        while (state.notes[target] !== undefined || seen.has(target)) target += '_'
      }
      state.notes[target] = existing
      delete state.notes[key]
      existing.key = target
      existing.meta = { ...existing.meta, index: twin?.meta?.index ?? existing.meta?.index }
      // 有对应扫描项时让那一项自己把 target 标记为 seen；没有对应项才在这里标记。
      if (!reusesTwin) seen.add(target)
      existing = undefined
    }
    let forceCreate = false
    // 文件前面插入别的标题后，同一个 key 可能落到另一节同名小节上。
    // 如果这张便签的旧原文还能在本次扫描里找到对应小节，说明它属于后面
    // 那一节，不是当前这一节：先把它挪到旁边，让当前节新建，后面按原文认领。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions' && existing.meta?.manual !== true
      && existing.original !== body && existing.body !== body) {
      const path = pathKey(entry.meta?.path)
      // 删除过的便签按墓碑原文认亲，不按后来可能被改过的 body。
      const anchor = existing.deleted
        ? (existing.gravestoneText || existing.original)
        : existing.original
      const twinEntry = list.find((item) => (
        item !== null && typeof item === 'object'
        && item !== entry
        && item.type === 'instructions'
        && pathKey(item.meta?.path) === path
        && String(item.title ?? '') === String(existing.title ?? '')
        && sectionText(item.body) === sectionText(anchor)
      ))
      if (twinEntry !== undefined) {
        let target = `${key}~legacy`
        while (state.notes[target] !== undefined) target += '_'
        state.notes[target] = existing
        delete state.notes[key]
        existing.key = target
        existing = undefined
        // 当前节若能在库里找到唯一原文一致的那张，就认领它；否则新建。
        const same = Object.values(state.notes).filter((note) => (
          note.type === 'instructions'
          && note.meta?.manual !== true
          && pathKey(note.meta?.path) === path
          && note.title === String(entry.title ?? '')
          && !seen.has(note.key)
          && !plannedNotes.has(note)
        ))
        const byText = same.filter((note) => sectionText(note.original) === sectionText(body) || sectionText(note.body) === sectionText(body))
        if (byText.length === 1) {
          existing = byText[0]
          key = existing.key
          seen.add(key)
        } else {
          forceCreate = true
        }
      }
    }
    // 外部在文件前面插入标题会让后面所有小节的 index 后移，key 也跟着变。
    // 只看 key 会为旧节新建一张「未删除」的便签，把用户刚删掉的节又放回来。
    // 同一路径 + 同一标题的旧便签视为同一个小节，沿用它的删除/改写状态。
    if (existing === undefined && forceCreate === false && entry.type === 'instructions') {
      const path = pathKey(entry.meta?.path)
      const title = String(entry.title ?? '')
      const same = Object.values(state.notes).filter((note) => (
        note.type === 'instructions'
        && note.meta?.manual !== true
        && pathKey(note.meta?.path) === path
        && note.title === title
        // 同一文件可以有两节同名标题：已经被这一轮前面的扫描项认领的便签
        // 不能再借给下一节，否则两节共用一张便签和同一个删除墓碑。
        && !seen.has(note.key)
        && !plannedNotes.has(note)
        // 旧墓碑只能按「同一段原文」认领。只按标题认领会把用户新加的同名节
        // 当成墓碑复活，项目页就少了一张能独立编辑/停用的便签。
        && (!note.deleted || sectionText(note.original) === sectionText(body)
          || sectionText(note.body) === sectionText(body)
          || sectionText(note.gravestoneText) === sectionText(body))
      ))
      if (same.length > 0) {
        // 同名小节先按原文认领：外部在前面插入别的标题后序号会整体后移，
        // 只按 index 会把第一节的墓碑套到第二节上。原文唯一时才用它，避免
        // 两节正文完全相同时张冠李戴。
        const byText = same.filter((note) => sectionText(note.original) === sectionText(body) || sectionText(note.body) === sectionText(body))
        // 没有唯一原文时再按原来 index 对得上的那张；标题唯一时就是它。
        existing = byText.length === 1
          ? byText[0]
          : (same.find((note) => note.meta?.index === entry.meta?.index) ?? same[0])
        key = existing.key
        seen.add(key)
      }
    }
    // 外部在文件前面插入别的标题后，同一个 key 可能落到另一节同名小节上
    // （例如第二张便签原本占着 #1，插入后 #1 变成第一节）。key 相同但原文
    // 对不上时，先在库里找原文一致的那张，别把两节的状态串了。
    if (plannedNote === undefined && existing !== undefined && entry.type === 'instructions' && existing.meta?.manual !== true) {
      const path = pathKey(entry.meta?.path)
      const sameText = Object.values(state.notes).filter((note) => (
        note.type === 'instructions'
        && note.meta?.manual !== true
        && pathKey(note.meta?.path) === path
        && note.title === String(entry.title ?? '')
        && (sectionText(note.original) === sectionText(body) || sectionText(note.body) === sectionText(body))
        && !seen.has(note.key)
        && !plannedNotes.has(note)
      ))
      if (sameText.length === 1 && sameText[0] !== existing) {
        existing = sameText[0]
        key = existing.key
        seen.add(key)
      }
    }
    if (existing !== undefined) {
      const oldOriginal = existing.original
      const wasEdited = existing.body !== oldOriginal
      let changed = false
      if (existing.original !== body) {
        existing.original = body
        changed = true
      }
      // 用户没改过，就跟着来源更新；改过就保住用户的版本。
      if (!wasEdited && existing.body !== body) {
        existing.body = body
        changed = true
      }
      existing.edited = existing.body !== existing.original
      if (existing.title !== String(entry.title ?? '')) {
        existing.title = String(entry.title ?? '')
        changed = true
      }
      const origin = normalizeOrigin(entry.origin)
      if (existing.origin.kind !== origin.kind || existing.origin.name !== origin.name || existing.origin.detail !== origin.detail) {
        existing.origin = origin
        changed = true
      }
      // 基线只认第一次归属（或旧库迁移结果），之后不再跟着 `origin` 走：
      // 否则一次误扫就能把「内核」改成「插件」，锁也跟着丢。
      if (existing.baseOrigin === undefined) {
        existing.baseOrigin = origin
        changed = true
      }
      const meta = normalizeMeta(entry.meta)
      // 手动为未来工具写的说明：工具出现后保留 manual 标记，恢复原文时才知道
      // 要回到宿主说明，而不是当成一条普通扫描便签。
      if (existing.meta?.manual === true) meta.manual = true
      if (typeof existing.meta?.modeId === 'string' && existing.meta.modeId !== '') meta.modeId = existing.meta.modeId
      // 标签名与拼接顺序是用户在便签库里改的，不属于磁盘扫描结果；重扫必须保留，
      // 否则外部改一下 AGENTS.md 就会把改名/换位全部抹掉。
      if (typeof existing.meta?.label === 'string' && existing.meta.label !== '') meta.label = existing.meta.label
      if (Number.isFinite(existing.meta?.tagOrder)) meta.tagOrder = existing.meta.tagOrder
      if (existing.meta?.archived === true) meta.archived = true
      if (JSON.stringify(existing.meta) !== JSON.stringify(meta)) {
        existing.meta = meta
        changed = true
      }
      if (existing.missing) {
        existing.missing = false
        changed = true
      }
      // 扫描出的原生 AGENTS.md 便签不再允许删除。旧版本已经写下的墓碑在这里
      // 直接复活：用户升级后不需要重扫或手改 sources.json，也不会再看到「删光
      // 便签后发送页变空」。旧版删除同时会把开关关掉，这里一并恢复，否则墓碑
      // 清了、正文却仍被开关挡在外面。自定义的手动便签保留删除能力。
      if (existing.deleted && existing.type === 'instructions' && existing.meta?.manual !== true) {
        existing.deleted = false
        delete existing.gravestoneText
        existing.enabled = true
        existing.defaultEnabled = true
        existing.enabledByMode = {}
        // 旧版删除前可能还改过正文、标签名或顺序。复活的是「磁盘上的这一节」，
        // 不是删除前的旧改写：正文以本次扫描为准，标签名与顺序一并清掉。
        existing.body = body
        existing.original = body
        existing.edited = false
        delete existing.meta.label
        delete existing.meta.tagOrder
        changed = true
      }
      if (existing.deleted) {
        hidden.push(key)
      } else if (changed) {
        existing.updatedAt = now
        updated.push(key)
      } else {
        unchanged.push(key)
      }
      // 被删的插件便签也更新基线：将来恢复时看到的是当前来源，而不是旧版本。
      if (existing.deleted && changed) existing.updatedAt = now
      continue
    }

    // 同一段规则在多个 AGENTS.md 里重复：只留第一张，后面的记去重。
    // 同一个文件里两节标题和正文都相同（例如模板占位）不能跨节去重，
    // 否则两节只建一张便签，删一节会连坐另一节。
    if (entry.type === 'instructions') {
      const hash = contentHash(body)
      const path = pathKey(entry.meta?.path)
      const owner = hash !== '' && bodyIndex.has(hash) ? state.notes[bodyIndex.get(hash)] : undefined
      if (owner !== undefined && pathKey(owner.meta?.path) !== path) {
        duplicates.push({ key, duplicateOf: bodyIndex.get(hash), reason: 'content' })
        continue
      }
      if (hash !== '' && !bodyIndex.has(hash)) bodyIndex.set(hash, key)
    }

    // 预配对已经占住某个旧键时，新插入的同名异文节不能直接覆盖那张便签；
    // 先给它找一个空闲键，停用状态和旧节都留在原位。
    if (state.notes[key] !== undefined) {
      let alt = `${key}~new`
      while (state.notes[alt] !== undefined || seen.has(alt)) alt += '_'
      key = alt
      seen.add(key)
    }
    state.notes[key] = makeNote({
      key,
      type: entry.type,
      title: entry.title,
      body,
      original: body,
      origin: normalizeOrigin(entry.origin),
      enabled: entry.enabled !== false,
      order: entry.order,
      meta: entry.meta,
    }, now)
    created.push(key)
  }

  // 文件从「没有标题的整篇」变成「有标题的小节」时，旧的 #0:all 是整篇快照：
  // 新小节已经覆盖同一份文本，它却永远不会再匹配任何 part，继续留在库里只会
  // 在项目页多出一条既不能注入、又像是仍在生效的旧标签。把用户改过的 label /
  // tagOrder 交给第一节，然后丢掉这份过期快照。
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions' || note.deleted || note.meta?.manual === true) continue
    if (seen.has(note.key)) continue
    const path = pathKey(note.meta?.path)
    if (!String(note.key).endsWith('#0:all')) {
      // 反方向：文件又被改回「没有标题的整篇」，旧的各小节已经不在扫描项里；
      // 新生成的 #0:all 才是当前全文，留着旧小节只会在项目页显示“当前未出现”。
      if (aggregateTargets.has(path)) delete state.notes[note.key]
      continue
    }
    const targetEntry = sectionedPaths.get(path)
    if (targetEntry === undefined) continue
    const target = state.notes[String(targetEntry.key ?? '')]
    if (target !== undefined && target.deleted !== true) {
      if (typeof note.meta?.label === 'string' && note.meta.label !== '' && note.meta.label !== '全文'
        && (typeof target.meta?.label !== 'string' || target.meta.label === '' || target.meta.label === target.title)) {
        target.meta = { ...target.meta, label: note.meta.label }
      }
      if (Number.isFinite(note.meta?.tagOrder) && !Number.isFinite(target.meta?.tagOrder)) {
        target.meta = { ...target.meta, tagOrder: note.meta.tagOrder }
      }
    }
    delete state.notes[note.key]
  }

  // 本次没出现的来源：保留，标记缺失。手工创建的自定义段不参与删除判定。
  // 某一类根本没有扫（例如新会话还没有装配快照）时不标记，避免把整类误判成消失。
  const scannedPaths = Array.isArray(paths) ? new Set(paths.map((path) => pathKey(path))) : null
  for (const note of Object.values(state.notes)) {
    if (families[note.type] === false) continue
    // 指令文件按「本轮实际扫到的路径」判定缺失：扫 B 工作区不能把 A 工作区
    // 里仍然存在的磁盘小节标成消失。
    if (note.type === 'instructions' && scannedPaths !== null && !scannedPaths.has(pathKey(note.meta.path))) continue
    if (seen.has(note.key) || note.deleted || note.meta.manual === true) continue
    if (!note.missing) {
      note.missing = true
      missing.push(note.key)
    }
  }

  // 原位改文：旧便签没匹配上、被标缺失，但同一路径/标题/序号上新建了一张。
  // 这其实是同一节改了正文，停用状态应跟过去，不能把新正文当成默认启用。
  for (const createdKey of created) {
    const note = state.notes[createdKey]
    if (note === undefined || note.deleted === true) continue
    if (note.defaultEnabled === false || note.enabled === false) continue
    const orphan = Object.values(state.notes).find((other) => (
      other !== note
      && other.type === 'instructions'
      && other.missing === true
      && other.deleted !== true
      && pathKey(other.meta?.path) === pathKey(note.meta?.path)
      && String(other.title ?? '') === String(note.title ?? '')
      && Number(other.meta?.index) === Number(note.meta?.index)
      && (other.defaultEnabled === false || other.enabled === false
        || Object.values(other.enabledByMode ?? {}).includes(false))
    ))
    if (orphan !== undefined) {
      // defaultEnabled 管没写预设时的默认，enabled 管当前预设，enabledByMode
      // 管其它预设；三者都要跟过去，只抄 enabled 在预演里仍会被判启用。
      note.defaultEnabled = orphan.defaultEnabled !== false
      note.enabled = orphan.enabled
      note.enabledByMode = { ...(orphan.enabledByMode ?? {}) }
      note.missing = false
    }
  }

  // 顺序：先按本次扫描的顺序，缺失的排在同一类型末尾。
  for (const type of SOURCE_TYPES) {
    const ordered = []
    for (const entry of list) {
      if (entry?.type === type && state.notes[entry.key] !== undefined && !ordered.includes(entry.key)) ordered.push(entry.key)
    }
    const rest = Object.values(state.notes)
      .filter((note) => note.type === type && !ordered.includes(note.key))
      .sort((left, right) => left.order - right.order || left.title.localeCompare(right.title))
    for (const note of rest) ordered.push(note.key)
    ordered.forEach((key, index) => {
      const note = state.notes[key]
      if (note !== undefined) note.order = index
    })
  }

  state.updatedAt = created.length > 0 || updated.length > 0 || missing.length > 0 ? now : state.updatedAt
  state.lastScan = {
    at: now,
    scanned: scanned !== null && typeof scanned === 'object' ? scanned : {},
    summary: {
      created: created.length,
      updated: updated.length,
      unchanged: unchanged.length,
      hidden: hidden.length,
      duplicates: duplicates.length,
      missing: missing.length,
    },
    duplicateKeys: duplicates.slice(0, 50).map((row) => row.key),
  }
  return { state, summary: state.lastScan.summary, created, updated, hidden, duplicates, missing }
}

/**
 * 来源的来历：只有内核 / 插件 / 自定义三种。
 *
 * @param {object} raw - 原始来源。
 * @returns {{kind:string, name:string, detail:string}} 规整后的来源。
 */
function normalizeOrigin(raw) {
  const kind = raw?.kind === 'plugin' || raw?.kind === 'custom' ? raw.kind : 'kernel'
  const fallback = kind === 'kernel' ? '内核' : kind === 'custom' ? '自定义' : '插件'
  return {
    kind,
    name: String(raw?.name ?? fallback) || fallback,
    detail: String(raw?.detail ?? ''),
  }
}

/**
 * 把内存里的来源状态整理成面板行。
 *
 * 只带预览和统计，不带全文；正文按需用 {@link sourceNoteOf} 取。这样来源库
 * 有几十张便签时，面板一次快照也不会把几十万字节推过去。
 *
 * @param {object} state - 来源库状态。
 * @param {object} [context]
 * @param {object[]} [context.baseSections] - 最近一次装配的基线段。
 * @param {object[]} [context.tools] - 当前作用域的工具表。
 * @param {string[]|null} [context.paths] - 当前工作区会读到的指令文件路径；null 表示不过滤。
 * @param {string} [context.selfName] - 本插件名；系统段被改写时旗标显示成它。
 * @returns {{notes:object[], counts:object}} 面板数据。
 */
export function listSourceNotes(state, { baseSections = [], tools = [], toolsKnown = false, paths = null, modeId = '', selfName = '本插件' } = {}) {
  const sectionNames = new Set((Array.isArray(baseSections) ? baseSections : []).map((entry) => entry?.name).filter(Boolean))
  const toolNames = new Set((Array.isArray(tools) ? tools : []).map((entry) => entry?.name).filter(Boolean))
  const pathSet = Array.isArray(paths) ? new Set(paths.map(pathKey)) : null
  const rows = []
  const counts = {
    all: 0, kernel: 0, plugin: 0, custom: 0,
    system: 0, instructions: 0, tool: 0,
    edited: 0, disabled: 0, deleted: 0, missing: 0, unused: 0,
    present: 0,
  }

  for (const note of Object.values(state.notes)) {
    // 已删除的便签不再出现在列表、计数和任何面板里；扫描便签的内部墓碑只
    // 用来阻止它重新生成，用户看到的就是“已经彻底删掉”。
    if (note.deleted) continue
    if (note.type === 'instructions' && pathSet !== null) {
      if (!pathSet.has(pathKey(note.meta.path))) continue
    }
    const present = note.type === 'system'
      ? sectionNames.has(note.meta.section)
      : note.type === 'tool'
        ? toolNames.has(note.title)
        : true
    const manual = note.meta.manual === true
    const missing = note.missing
      || (note.type === 'system' && baseSections.length > 0 && !present && !manual)
      // 工具表已经读到时，手动为某个还没出现的工具写的说明先标「等待出现」；
      // 工具一出现，merge 会把 missing 清掉并接管原说明。
      || (note.type === 'tool' && (toolsKnown || tools.length > 0) && !present)
    const enabled = enabledIn(note, modeId)
    const edited = note.edited || note.body !== note.original
    const baseOrigin = normalizeOrigin(note.baseOrigin ?? note.origin)
    // 系统段被改写后，正文实际由本插件在内存里提供，旗标显示插件名；还原后
    // 自动回到 baseOrigin。锁定与可删除性只看 baseOrigin，避免「改写一下就能删」。
    const shownOrigin = note.type === 'system' && edited
      ? { kind: 'plugin', name: String(selfName || '本插件'), detail: baseOrigin.detail }
      : baseOrigin
    const used = enabled && !note.deleted && !missing && note.body.trim() !== ''
    const row = {
      key: note.key,
      type: note.type,
      typeLabel: SOURCE_TYPE_LABELS[note.type],
      title: note.title,
      label: note.meta.label ?? note.title,
      preview: previewOf(note.body),
      body: note.body,
      bytes: Buffer.byteLength(note.body, 'utf8'),
      chars: note.body.length,
      original: note.original,
      edited,
      enabled,
      used,
      defaultEnabled: typeof note.defaultEnabled === 'boolean' ? note.defaultEnabled : note.enabled !== false,
      enabledByMode: { ...(note.enabledByMode ?? {}) },
      deleted: note.deleted,
      missing,
      present,
      complete: note.meta.complete === true,
      manual,
      order: note.order,
      tagOrder: Number.isFinite(note.meta.tagOrder) ? Number(note.meta.tagOrder) : null,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      origin: shownOrigin,
      baseOrigin,
      locked: baseOrigin.kind === 'kernel',
      // 扫描出的 AGENTS.md 小节是磁盘正文的投影（原生便签），没有「删除」这个
      // 动作：删掉一节就等于把磁盘上的正文从发送文本里抹掉。自定义追加的指令
      // 便签仍可删。
      native: note.type === 'instructions' && !manual,
      // 系统提示词 / 工具声明只保留开关：没有可编辑正文，也没有可恢复的改写。
      deletable: baseOrigin.kind !== 'kernel' && !note.meta.archived
        && note.type !== 'system' && note.type !== 'tool'
        && (note.type !== 'instructions' || manual),
      editable: note.meta.complete !== true && !note.deleted && note.type !== 'system' && note.type !== 'tool',
      resettable: note.type !== 'system' && note.type !== 'tool' && note.meta.complete !== true && !note.deleted,
      paramsBytes: note.meta.paramsBytes ?? 0,
      path: note.meta.path ?? '',
      display: note.meta.display ?? '',
      scope: note.meta.scope ?? '',
      section: note.meta.section ?? '',
    }
    rows.push(row)
    counts.all += 1
    counts[shownOrigin.kind] += 1
    counts[note.type] += 1
    if (row.edited) counts.edited += 1
    if (!enabled) counts.disabled += 1
    if (!used) counts.unused += 1
    if (note.deleted) counts.deleted += 1
    if (missing) counts.missing += 1
    if (present) counts.present += 1
  }

  rows.sort((left, right) => {
    const type = (TYPE_ORDER[left.type] ?? 9) - (TYPE_ORDER[right.type] ?? 9)
    if (type !== 0) return type
    if (left.type === 'instructions') {
      const path = String(left.path).localeCompare(String(right.path))
      if (path !== 0) return path
      const leftTag = Number.isFinite(left.tagOrder) ? left.tagOrder : Number.MAX_SAFE_INTEGER
      const rightTag = Number.isFinite(right.tagOrder) ? right.tagOrder : Number.MAX_SAFE_INTEGER
      if (leftTag !== rightTag) return leftTag - rightTag
    }
    return left.order - right.order || left.title.localeCompare(right.title)
  })
  return { notes: rows, counts }
}

/**
 * 列表里一行正文的预览。
 *
 * @param {string} body - 正文。
 * @returns {string} 压平后的预览。
 */
function previewOf(body) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim()
  return text.length > 120 ? text.slice(0, 120) + '…' : text
}

/**
 * 取单张便签（带全文）。
 *
 * @param {object} state - 来源库。
 * @param {string} key - 键。
 * @returns {object|null} 便签。
 */
export function sourceNoteOf(state, key) {
  const note = state.notes[String(key ?? '')]
  return note === undefined ? null : note
}

/**
 * 系统提示词的临时替代。
 *
 * 规则与宿主一致：
 * - 关闭的段直接从 sections 里拿掉；
 * - 改写的段在内存里换正文，`interpolate` 关掉——用户写的是最终文本；
 * - complete 段不动（宿主在瀑布之后会恢复它，改了也不会发出去）。
 *
 * @param {object} assembly - `next()` 的返回值。
 * @param {object} state - 来源库。
 * @param {object} [options]
 * @param {boolean} [options.own] - 是否本插件自己的子会话。
 * @returns {object} 处理后的装配结果。
 */
export function applySourceAssembly(assembly, state, options = {}) {
  if (options.own === true) return assembly
  if (assembly === null || assembly === undefined || !Array.isArray(assembly.sections)) return assembly
  if (assembly.sections.some((section) => section?.complete === true)) return assembly
  const modeId = String(options.modeId ?? '')

  const bySection = new Map()
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'system' || note.deleted) continue
    if (note.meta.complete === true) continue
    bySection.set(note.meta.section, note)
  }

  const sections = []
  for (const section of assembly.sections) {
    const note = bySection.get(section?.name)
    if (note === undefined) {
      sections.push(section)
      continue
    }
    if (!enabledIn(note, modeId)) continue
    // 系统段只保留“开/关”：旧版手写改写留在库里做记录，但不再进入装配。
    // 工具声明同理只允许禁用（见 tool-override）；两者都不该再出现“界面说
    // 已停用、实际还在注入”的分叉。
    sections.push(section)
  }

  return { ...assembly, sections }
}

/**
 * 按便签重排工作区指令文件。
 *
 * 没有便签的文件原样返回；有便签的文件按小节顺序拼回去。只要有一节被改写，
 * 拼接就改成「每节 trim 后空两行」，避免用户删掉结尾换行时把两节粘成一段。
 * 全部删除的文件返回空正文，宿主会跳过它。
 *
 * @param {object[]} files - {@link listInstructionFiles} 的 files。
 * @param {object} state - 来源库。
 * @returns {object[]} 替换正文后的 files。
 */
export function assembleInstructionFiles(files, state, modeId = '') {
  const byPath = new Map()
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions') continue
    const key = pathKey(note.meta.path)
    if (!byPath.has(key)) byPath.set(key, [])
    byPath.get(key).push(note)
  }
  return (Array.isArray(files) ? files : []).map((file) => {
    if (file === null || typeof file !== 'object') return file
    // 已经按便签拼过一次的文件不能再拼第二次：第二次的节序号已经被重排，
    // 同名同文的停用便签会重新认领唯一剩下的那一节，把正文整段藏掉。
    if (file.assembled === true) return file
    const notes = byPath.get(pathKey(file.path))
    if (notes === undefined || notes.length === 0) return file
    // 底稿必须是「当前磁盘正文」，不能拿扫描时的便签正文拼：外部编辑器改过
    // AGENTS.md 之后，没被便签覆盖的小节也应该显示新内容。便签只决定四件事：
    // 这一节是否删除、是否关闭、正文是否换掉、标签名与拼接顺序。
    const parts = splitInstructionText(file.text)
    const chunks = []
    let edited = false
    const entries = []    // 同名小节各用各的便签：一张便签只许匹配一节，否则删掉其中一节会把
    // 另一节一起藏掉。先给所有小节做唯一原文匹配，再对剩下的小节按序号兜底；
    // 逐节贪心会把新插入的同名节按序号抢走旧便签，旧节反而被排到后面。
    const claimed = new Set()
    const partRows = parts.map((part) => {
      const partText = sectionText(part.body)
      const matches = (note) => {
        if (note.deleted) return sectionText(note.gravestoneText || note.original) === partText
        return sectionText(note.original) === partText || sectionText(note.body) === partText
      }
      return { part, partText, matches, note: undefined }
    })
    // 同名同文组（例如模板里两节完全一样）先按组内相对顺序配对，停用项也参与。
    // 只按绝对序号兜底时，前面插入两个异名节会让旧节序号整体后移，停用便签
    // 认不到自己的位置，最后把停用正文当成「新节」又发出去。
    const titleGroups = new Map()
    for (const row of partRows) {
      const key = row.part.title + '\u0000' + row.partText
      if (!titleGroups.has(key)) titleGroups.set(key, [])
      titleGroups.get(key).push(row)
    }
    for (const [, group] of titleGroups) {
      if (group.length < 2) continue
      const groupNotes = notes
        .filter((note) => {
          if (note.title !== group[0].part.title || note.meta.manual === true || claimed.has(note)) return false
          // 分组只看磁盘基线（或墓碑原文），不看用户改写后的 body：改写正文
          // 不能让一张本来属于别节/别组的便签混进同文组，抢走另一节的位置。
          const anchor = note.deleted
            ? (note.gravestoneText || note.original)
            : note.original
          return sectionText(anchor) === group[0].partText
        })
        .sort((left, right) => (Number(left.meta?.index) || 0) - (Number(right.meta?.index) || 0))
      if (groupNotes.length !== group.length) continue
      for (let index = 0; index < group.length; index += 1) {
        group[index].note = groupNotes[index]
        claimed.add(groupNotes[index])
      }
    }
    for (const row of partRows) {
      if (row.note !== undefined) continue
      const candidates = notes.filter((note) => (
        note.title === row.part.title
        && note.meta.manual !== true
        && !claimed.has(note)
        && (!note.deleted || row.matches(note))
      ))
      const byText = candidates.filter(row.matches)
      // 两节标题与正文都完全相同时，原文无法唯一认领；先按原序号消歧，
      // 让停用的第一节仍对应第一节，不能把两节都留给后面的启用兜底。
      const exact = byText.filter((note) => note.meta.index === row.part.index)
      const match = byText.length === 1 ? byText[0] : exact.length === 1 ? exact[0] : undefined
      if (match !== undefined) {
        row.note = match
        claimed.add(match)
      }
    }
    for (const row of partRows) {
      if (row.note !== undefined) continue
      const candidates = notes.filter((note) => (
        note.title === row.part.title
        && note.meta.manual !== true
        && !claimed.has(note)
        && (!note.deleted || row.matches(note))
        // 序号兜底只给还在生效的便签：停用旧节后在同名前插入新节，新节没有
        // 自己的便签，不能顶用旧停用便签的序号而被一起藏掉。
        && (note.deleted === true || enabledIn(note, modeId))
      ))
      const note = candidates.find((entry) => entry.meta.index === row.part.index) ?? candidates[0]
      if (note !== undefined) {
        row.note = note
        claimed.add(note)
      }
    }
    for (const row of partRows) {
      const note = row.note
      const legacyDeleted = note !== undefined && note.deleted === true && note.meta?.manual !== true
      entries.push({
        part: row.part,
        note,
        legacyDeleted,
        // 没设 tagOrder 的节按磁盘顺序排在已排序标签之后，避免和 1..n 抢位。
        // 旧墓碑的改名/排序不算数，按磁盘顺序来。
        order: !legacyDeleted && Number.isFinite(note?.meta?.tagOrder) ? Number(note.meta.tagOrder) : 1000 + row.part.index,
      })
    }
    const manual = notes
      .filter((note) => note.meta.manual === true)
      .map((note, index) => ({
        manual: true,
        note,
        order: Number.isFinite(note.meta.tagOrder) ? Number(note.meta.tagOrder) : 2000 + index,
      }))
    const blocks = [
      ...entries.map((entry) => ({ ...entry, manual: false })),
      ...manual,
    ].sort((left, right) => left.order - right.order
      || (left.part?.index ?? 0) - (right.part?.index ?? 0))
    // 只换位（tagOrder 改变）时，原文切片不能直接按新顺序首尾相接：最后一节
    // 可能没有末尾换行，搬到前面就会和下一节标题粘成一行。只要实际顺序变了，
    // 就走下面的归一化重拼路径，由空行分隔每个小节。
    const diskOrder = entries.map((entry) => entry.part.index).join(',')
    const renderOrder = blocks.filter((block) => block.manual !== true).map((block) => block.part?.index).join(',')
    if (diskOrder !== renderOrder) edited = true
    for (const block of blocks) {
      const note = block.note
      if (note === undefined) {
        chunks.push({ text: block.part.body, noteKey: '' })
        continue
      }
      // 扫描出的原生便签不可删除；历史版本留下的墓碑按「仍生效」处理。
      // 只有手动追加的自定义便签才允许通过删除来退出拼接。旧版删除还会把开关
      // 一起关掉，所以墓碑必须连开关一起忽略，否则升级后仍会渲染成空串。
      const legacyDeleted = note.deleted === true && note.meta?.manual !== true
      const removable = note.deleted === true && note.meta?.manual === true
      if (removable || (!legacyDeleted && (note.missing || !enabledIn(note, modeId)))) {
        edited = true
        continue
      }
      if (block.manual === true) {
        if (note.body.trim() === '') continue
        // 手动指令便签的标题只用于面板识别，注入只发正文：标题不是提示词的一部分。
        // 扫描出的 AGENTS.md 小节不在此列，它们的 meta.label 是用户对真实小节标题的
        // 改写，仍由下面的 retitleInstruction 覆盖正文标题。
        chunks.push({ text: note.body, noteKey: note.key })
        edited = true
        continue
      }
      const body = legacyDeleted
        ? block.part.body
        : note.body !== note.original ? note.body : block.part.body
      const label = legacyDeleted ? '' : String(note.meta.label ?? '').trim()
      // 无标题的段落小节没有标题可换；标签名只作为面板识别，不再凭空补一个
      // Markdown 标题，否则「按段落拆」会把段落改成带标题的小节。
      const text = block.part.heading === false || label === '' || label === note.title
        ? body
        : retitleInstruction(body, label)
      chunks.push({ text, noteKey: note.key })
      if (!legacyDeleted && (note.body !== note.original || text !== body)) edited = true
    }
    let text = ''
    const segments = []
    if (edited) {
      const kept = chunks
        .map((chunk) => ({ text: chunk.text.trimEnd(), noteKey: chunk.noteKey }))
        .filter((chunk) => chunk.text !== '')
      text = kept.map((chunk) => chunk.text).join('\n\n') + (chunks.length > 0 ? '\n' : '')
      let offset = 0
      for (const chunk of kept) {
        if (offset > 0) offset += 2
        if (chunk.noteKey !== '') segments.push({ noteKey: chunk.noteKey, text: chunk.text, start: offset, end: offset + chunk.text.length })
        offset += chunk.text.length
      }
    } else {
      text = chunks.map((chunk) => chunk.text).join('')
      let offset = 0
      for (const chunk of chunks) {
        if (chunk.noteKey !== '') segments.push({ noteKey: chunk.noteKey, text: chunk.text, start: offset, end: offset + chunk.text.length })
        offset += chunk.text.length
      }
    }
    return {
      ...file,
      assembled: true,
      // 只要插件追加了内容，这条文件就要进入渲染；否则 renderInstructionText
      // 会把「磁盘上不存在」的候选整个跳过。
      exists: file.exists === true || edited === true,
      text,
      chars: text.length,
      bytes: Buffer.byteLength(text, 'utf8'),
      // 每段正文在 text 里的位置；renderInstructionText 再把它平移进整条消息。
      segments,
      sourceNoteEdited: notes.some((note) => note.body !== note.original || note.meta.label !== undefined),
      sourceNoteCount: notes.length,
    }
  })
}

/**
 * 把一节正文的标题换成标签名；正文没有标题时补一个二级标题。
 *
 * 只动第一行标题，保留标题级别与小节正文；用于“标签改名”不改磁盘的语义。
 *
 * @param {string} body - 小节正文。
 * @param {string} label - 标签名。
 * @returns {string} 换标题后的正文。
 */
function retitleInstruction(body, label) {
  const text = String(body ?? '')
  const match = /^(#{1,6})[ \t]+.*$/m.exec(text)
  if (match === null) return '## ' + label + '\n\n' + text
  return text.slice(0, match.index) + match[1] + ' ' + label + text.slice(match.index + match[0].length)
}

/**
 * 某一组指令文件是否被便签改过。
 *
 * 「改过」包括改写、关闭、删除；只是扫描出来但原样保留不算——那种情况下
 * 宿主的原始消息已经正确，不需要替换。
 *
 * @param {object[]} files - 指令文件。
 * @param {object} state - 来源库。
 * @returns {boolean} 是否存在覆盖。
 */
export function hasInstructionOverrides(files, state, modeId = '') {
  const paths = new Set((Array.isArray(files) ? files : []).map((file) => pathKey(file?.path)))
  for (const note of Object.values(state.notes)) {
    if (note.type !== 'instructions') continue
    if (!paths.has(pathKey(note.meta.path))) continue
    // 手动指令块是「有正文才存在」的追加段：关闭它不表示要删掉磁盘上的任何
    // 小节，因此不能按普通便签的「关闭 = 覆盖」处理。
    if (note.meta.manual === true) {
      if (!note.deleted && enabledIn(note, modeId) && note.body.trim() !== '') return true
      continue
    }
    // 扫描出的原生便签不可删除；历史墓碑不构成「覆盖」，否则磁盘明明有正文，
    // 面板却按空串替换，最终发出去的 AGENTS.md 就消失了。旧版删除同时关掉的
    // 开关也一并忽略，直到 merge 把它正式复活。
    const legacyDeleted = note.deleted === true && note.meta?.manual !== true
    if (legacyDeleted) continue
    if (!enabledIn(note, modeId) || note.body !== note.original) return true
    // 改名与换位不改正文，但会改变注入的标题与顺序；不把它们算成覆盖，
    // assembleInstructionFiles 就不会被调用，界面上的改名看起来像没生效。
    const label = String(note.meta.label ?? '').trim()
    if (label !== '' && label !== note.title) return true
    if (Number.isFinite(note.meta.tagOrder)) return true
  }
  return false
}

/**
 * 渲染便签改写后的工作区指令消息。
 *
 * @param {object[]} files - 指令文件。
 * @param {object} state - 来源库。
 * @returns {{text:string, files:object[], bytes:number, overridden:boolean}} 渲染结果。
 */
export function renderSourceInstructions(files, state, modeId = '') {
  const assembled = assembleInstructionFiles(files, state, modeId)
  const rendered = renderInstructionText(assembled)
  return { ...rendered, overridden: hasInstructionOverrides(files, state, modeId) }
}

/**
 * 从装配结果里记下基线段。
 *
 * 基线一定要在机器改写之前采：来源便签的「原文」必须是宿主真正提供的那份，
 * 而不是用户此前改过的版本。只存内存，不写盘。
 *
 * @param {object} assembly - 装配结果。
 * @returns {object[]} 基线段列表。
 */
export function captureBaseSections(assembly) {
  if (assembly === null || assembly === undefined || !Array.isArray(assembly.sections)) return []
  return assembly.sections
    .filter((section) => section !== null && typeof section === 'object' && typeof section.text === 'string')
    .map((section, index) => ({
      name: String(section.name ?? ''),
      text: section.text,
      order: Number.isFinite(section.order) ? Number(section.order) : index,
      complete: section.complete === true,
    }))
    .filter((section) => section.name !== '')
}

/**
 * 来源库的读写入口。
 *
 * @param {object} input
 * @param {string} input.file - sources.json 的路径。
 * @param {(message:string)=>void} [input.log] - 日志。
 * @returns {object} store。
 */
export function createSourceStore({ file, log = () => {} }) {
  let state = emptySourceState()
  let baseSections = []
  let baseAt = 0
  /** sessionId → 最近一次该会话的宿主基线；跨会话扫来源时不能互相覆盖。 */
  const baseBySession = new Map()

  /**
   * 从磁盘读。文件不存在或坏掉都从空库开始：来源便签是「可重建的视图」，
   * 不能因为它损坏而让整个插件起不来。
   *
   * @returns {Promise<{existed:boolean, notes:number}>} 读取结果。
   */
  const load = async () => {
    const raw = await readSideFile(file)
    state = normalizeSourceState(raw)
    // 2.4 及更早版本把手建便签删成 deleted=true，面板里会留一张“已移除、可恢复”
    // 的卡。删除已经改成彻底删除，这里把旧残留一次性清掉；扫描便签的墓碑保留，
    // 否则 AGENTS.md 的小节会在下次扫描时重新冒出来。
    let purged = 0
    for (const [key, note] of Object.entries(state.notes)) {
      if (note.deleted === true && note.meta?.manual === true) {
        delete state.notes[key]
        purged += 1
      }
    }
    if (purged > 0) {
      state.updatedAt = Date.now()
      try {
        await persist()
      } catch {
        // 迁移写盘失败不能拖垮插件启动：内存里已经清掉，下次启动再试。
      }
    }
    return { existed: raw !== null, notes: Object.keys(state.notes).length }
  }

  /** 写回磁盘。 */
  const persist = async () => {
    try {
      await writeSideFile(file, state)
    } catch (error) {
      // 写失败必须让调用方知道：路由已经改了内存，若这里吞掉，接口会回 ok，
      // 用户以为保存成功，重启后却发现改动没了。
      log('来源便签写入失败：' + (error?.message ?? String(error)))
      throw error
    }
  }

  /** 事务前的状态副本；来源库是纯 JSON，深拷贝足够。 */
  const cloneState = () => JSON.parse(JSON.stringify(state))
  /** 写操作串行队列：两个并发保存不能各自基于同一份旧状态回滚。 */
  let queue = Promise.resolve()
  /** 提交计数：同一毫秒里连写两次，光看 updatedAt 会以为没变。 */
  let commits = 0

  /**
   * 先写后发布：任何写盘失败都把内存回滚到操作前。
   *
   * 否则第一次失败会留下「内存里已经改了、磁盘还是旧的」，用户原样重试时
   * `changed` 为 false 直接返回 200，等于假保存。
   *
   * @param {Function} run - 执行修改并 persist 的函数。
   * @returns {Promise<*>} run 的返回值。
   */
  const transact = (run) => {
    const job = queue.then(async () => {
      const before = cloneState()
      try {
        const result = await run()
        // 只有真的改了状态才推进提交号：扫描没发现变化时不能让面板以为
        // 来源换了版本、跟着重取快照。
        if (before.updatedAt !== state.updatedAt || JSON.stringify(before.notes) !== JSON.stringify(state.notes)) commits += 1
        return result
      } catch (error) {
        state = before
        throw error
      }
    })
    queue = job.catch(() => {})
    return job
  }

  /**
   * 合并一次扫描并落盘。
   *
   * @param {object[]} discovered - 来源。
   * @param {object} [scanned] - 扫描范围。
   * @param {object} [families] - 本次真正扫到的类型。
   * @returns {Promise<object>} 合并摘要。
   */
  const merge = async (discovered, scanned = {}, families = {}, options = {}) => transact(async () => {
    const result = mergeSourceNotes(state, discovered, { ...options, scanned, families })
    await persist()
    return result.summary
  })

  /**
   * 记下基线段。
   *
   * @param {object} assembly - 装配结果。
   */
  const capture = (assembly, sessionId = '') => {
    const next = captureBaseSections(assembly)
    if (next.length === 0) return
    baseSections = next
    baseAt = Date.now()
    const id = String(sessionId ?? '')
    if (id !== '') baseBySession.set(id, next)
  }

  /**
   * 某个会话最近一次基线；没有就用最近一次任意会话的。
   *
   * @param {string} [sessionId] - 会话标识。
   * @returns {object[]} 基线段。
   */
  const sections = (sessionId = '') => {
    const id = String(sessionId ?? '')
    const list = id !== '' && baseBySession.has(id) ? baseBySession.get(id) : baseSections
    return list.map((section) => ({ ...section }))
  }

  /**
   * 面板列表。
   *
   * @param {object} [context] - 见 {@link listSourceNotes}。
   * @returns {object} 列表与统计。
   */
  const list = (context = {}) => listSourceNotes(state, context)

  /** 单张。 */
  const get = (key) => sourceNoteOf(state, key)

  /**
   * 改正文或开关。
   *
   * 开关按预设走：带 modeId 就只改那个预设，不带才是旧版的全局开关。正文是
   * 共享的，所有预设看到同一份改写。
   *
   * @param {string} key - 键。
   * @param {object} patch - { body?, enabled? }。
   * @param {string} [modeId] - 预设 id。
   * @returns {Promise<object>} 更新后的便签。
   */
  /** 手动工具便签的归属预设；老数据没有 modeId 时退化为唯一的覆盖键。 */
  const manualToolOwner = (note) => {
    if (note?.type !== 'tool' || note.meta?.manual !== true) return ''
    return typeof note.meta.modeId === 'string' ? note.meta.modeId : ''
  }

  const update = async (key, patch = {}, modeId = '') => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    if (note.deleted) throw new Error('这张来源便签已被移除，先恢复再编辑')
    if (note.meta.complete === true) throw new Error('完整段（complete）由宿主恢复，不能在这里改写')
    // 系统提示词与工具声明只保留开关：正文改写已退役，避免改到宿主骨架或
    // 注册一个没有 handler 的工具影子。
    if ((note.type === 'system' || note.type === 'tool') && patch.body !== undefined && String(patch.body) !== note.body) {
      throw new Error('系统提示词与工具声明已改为只读；只能启用或禁用')
    }
    const toolOwner = manualToolOwner(note)
    if (note.type === 'tool' && note.meta.manual === true && patch.body !== undefined
      && (toolOwner === '' ? modeId !== '' : modeId !== toolOwner)) {
      throw new Error('这张工具便签属于另一个预设，或归属不明；可以在这里开关，但不能改写它的正文')
    }
    let changed = false
    if (patch.body !== undefined) {
      const body = String(patch.body)
      if (body.trim() === '') throw new Error('正文不能为空；要停用请用开关')
      if (body.length > MAX_BODY_CHARS) throw new Error('正文超过 ' + MAX_BODY_CHARS + ' 字符上限')
      if (note.type === 'tool' && body.trim() === '') throw new Error('工具说明不能为空')
      if (note.body !== body) {
        note.body = body
        changed = true
      }
    }
    if (patch.enabled !== undefined) {
      if (setEnabled(note, patch.enabled === true, modeId)) changed = true
    }
    if (!changed) return note
    note.edited = note.body !== note.original
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 开关。
   *
   * @param {string} key - 键。
   * @param {boolean} enabled - 是否启用。
   * @param {string} [modeId] - 预设 id。
   * @returns {Promise<object>} 便签。
   */
  const toggle = (key, enabled, modeId = '') => update(key, { enabled }, modeId)

  /**
   * 手工系统段之间换位。
   *
   * 宿主段的 order 由宿主决定，插件只在装配后追加自定义段；这里只重排
   * `meta.manual === true` 的那些段，绝不改内核/插件段的顺序。序号从 10200
   * 起连续分配，既保持「都排在宿主段之后」，又让刷新后顺序稳定。
   *
   * @param {string} key - 被移动的段。
   * @param {string} targetKey - 目标段。
   * @param {'before'|'after'} side - 放在目标前还是后。
   * @returns {Promise<object[]>} 重排后的手工段。
   */
  const moveManual = async (key, targetKey, side) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    const target = state.notes[String(targetKey ?? '')]
    if (note === undefined || target === undefined) throw new Error('没有这张来源便签')
    if (note.type !== 'system' || note.meta.manual !== true) throw new Error('只有手动新建的系统段可以换位')
    if (target.type !== 'system' || target.meta.manual !== true) throw new Error('只能放到另一张手动新建的系统段旁边')
    if (note.key === target.key) throw new Error('不能放到自己旁边')
    if (note.deleted || target.deleted) throw new Error('已移除的来源便签不能换位')
    const list = Object.values(state.notes)
      .filter((entry) => entry.type === 'system' && entry.meta.manual === true && !entry.deleted)
      .sort((left, right) => (Number(left.meta.order ?? left.order) || 0) - (Number(right.meta.order ?? right.order) || 0)
        || left.title.localeCompare(right.title))
    const from = list.indexOf(note)
    if (from < 0) throw new Error('源便签不在可换位的列表里')
    list.splice(from, 1)
    let at = list.indexOf(target)
    if (at < 0) throw new Error('目标段不在可换位的列表里')
    if (side === 'after') at += 1
    list.splice(at, 0, note)
    const now = Date.now()
    list.forEach((entry, index) => {
      entry.meta.order = 10200 + index
      entry.order = entry.meta.order
      entry.updatedAt = now
    })
    state.updatedAt = now
    await persist()
    return list
  })

  /**
   * 给 AGENTS.md 标签改名。
   *
   * 只改插件这一侧的标签名与注入标题，不改磁盘文件；来源键仍按原小节标题
   * 匹配，所以重新扫描不会把改名丢掉，也不会生成第二张。
   *
   * @param {string} key - 标签键。
   * @param {string} label - 新名字。
   * @returns {Promise<object>} 标签。
   */
  const renameInstruction = async (key, label) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张指令标签：' + String(key))
    if (note.type !== 'instructions') throw new Error('只有 AGENTS.md 标签可以改名')
    const name = String(label ?? '').trim()
    if (name === '') throw new Error('标签名不能为空')
    if (name.length > 80) throw new Error('标签名最多 80 字')
    if (note.meta.label === name) return note
    note.meta = { ...note.meta, label: name }
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 在同一个 AGENTS.md 里给标签换位。
   *
   * 位置写在 `meta.tagOrder`，从 1 连续编号；磁盘小节、手动标签一起排。
   * 只改插件内的拼接顺序，不改磁盘文件。
   *
   * @param {string} key - 被移动的标签。
   * @param {string} targetKey - 目标标签。
   * @param {'before'|'after'} side - 放在目标前还是后。
   * @returns {Promise<object[]>} 重排后的标签。
   */
  const moveInstruction = async (key, targetKey, side) => transact(async () => {
    const note = state.notes[String(key ?? '')]
    const target = state.notes[String(targetKey ?? '')]
    if (note === undefined || target === undefined) throw new Error('没有这张指令标签')
    if (note.type !== 'instructions' || target.type !== 'instructions') throw new Error('只有 AGENTS.md 标签可以换位')
    if (note.key === target.key) throw new Error('不能放到自己旁边')
    if (note.deleted || target.deleted) throw new Error('已移除的标签不能换位')
    const path = pathKey(note.meta.path)
    if (path !== pathKey(target.meta.path)) throw new Error('只能在同一份 AGENTS.md 内换位')
    const list = Object.values(state.notes)
      .filter((entry) => entry.type === 'instructions' && !entry.deleted && pathKey(entry.meta.path) === path)
      .sort((left, right) => (Number(left.meta.tagOrder ?? left.order) || 0) - (Number(right.meta.tagOrder ?? right.order) || 0)
        || String(left.title).localeCompare(String(right.title)))
    const from = list.indexOf(note)
    if (from < 0) throw new Error('标签不在可换位的列表里')
    list.splice(from, 1)
    let at = list.indexOf(target)
    if (at < 0) throw new Error('目标标签不在可换位的列表里')
    if (side === 'after') at += 1
    list.splice(at, 0, note)
    const now = Date.now()
    list.forEach((entry, index) => {
      entry.meta = { ...entry.meta, tagOrder: index + 1 }
      entry.updatedAt = now
    })
    state.updatedAt = now
    await persist()
    return list
  })

  /**
   * 恢复原文。
   *
   * @param {string} key - 键。
   * @param {string} [modeId] - 预设 id。
   * @returns {Promise<object>} 便签。
   */
  const reset = async (key, modeId = '') => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    // 扫描便签的墓碑还在，但旧面板迟到的「恢复原文」不能把它清掉，否则
    // 已经删除的小节会在下一次装配里重新注入。
    if (note.deleted) throw new Error('这张便签已彻底删除，不能恢复原文；需要这一节请重新扫描来源文件')
    if (note.type === 'system' || note.type === 'tool') {
      throw new Error('系统提示词与工具声明已改为只读；没有可恢复的改写')
    }
    const owner = manualToolOwner(note)
    if (note.type === 'tool' && note.meta.manual === true && (owner === '' || modeId !== owner)) {
      // 归属不明（老数据有多个覆盖键）时也不能清空共享正文；只撤销当前预设
      // 自己的开关覆盖，正文留给能确认归属的那一边。
      if (note.enabledByMode !== null && typeof note.enabledByMode === 'object'
        && Object.prototype.hasOwnProperty.call(note.enabledByMode, modeId)) {
        delete note.enabledByMode[modeId]
      }
      note.updatedAt = Date.now()
      state.updatedAt = note.updatedAt
      await persist()
      return note
    }
    note.body = note.original
    // 手动系统段是「有文本才存在」的段：恢复原文等于清空并关闭。
    // 手动工具说明如果宿主还没提供原说明，也清空并关闭；已经出现过的工具
    // 则回到宿主当前的说明。手动指令块没有「原文」，同样清空并关闭。
    if ((note.type === 'system' && note.meta.manual === true) || (note.meta.manual === true && note.original === '')) {
      note.body = ''
      setEnabled(note, false, modeId)
    } else {
      setEnabled(note, true, modeId)
    }
    note.deleted = false
    note.edited = false
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 移除一张来源便签。
   *
   * 手动建的便签（系统段、AGENTS.md 标签、工具说明）直接从库里删掉，不再留
   * 「已移除 / 恢复」的副本；扫描出来的 AGENTS.md 小节则只留一个内部的删除
   * 标记，扫描时不会再生成第二张，也不会再进注入。这个标记不会出现在列表、
   * 计数或面板里，用户看到的就是“删掉了”。
   *
   * @param {string} key - 键。
   * @returns {Promise<object>} 便签（已删除的返回最后一份快照）。
   */
  const remove = async (key, modeId = '') => transact(async () => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) throw new Error('没有这张来源便签：' + String(key))
    const toolOwner = manualToolOwner(note)
    if (note.type === 'tool' && note.meta.manual === true
      && (toolOwner === '' ? modeId !== '' : modeId !== toolOwner)) {
      throw new Error('这张工具便签属于另一个预设，或归属不明，不能在当前预设里移除')
    }
    const baseOrigin = note.baseOrigin ?? note.origin
    if (baseOrigin.kind === 'kernel') {
      throw new Error('内核级便签不可删除；只能禁用，内核文件不会被改动')
    }
    if (note.type === 'system' || note.type === 'tool') {
      if (note.meta?.manual !== true) throw new Error('系统提示词与工具声明不能从库里删除；只能禁用')
      delete state.notes[String(key ?? '')]
      state.updatedAt = Date.now()
      await persist()
      return { ...note, deleted: true }
    }
    if (note.type === 'instructions' && note.meta?.manual !== true) {
      // 扫描出的原点便签是磁盘正文的投影，不是可以「删掉一截」的独立数据。
      // 删除会让整个小节从注入文本里消失，所以只允许关闭或改写；要停止整份
      // AGENTS.md 请直接改文件。
      throw new Error('AGENTS.md 原生便签不可删除；要停止这一节请用开关，要恢复正文请点「恢复原文」')
    }
    if (note.type === 'instructions' && note.meta?.manual === true) {
      // 手建标签不来自扫描，没有“重生”问题，直接删干净。
      delete state.notes[String(key ?? '')]
      state.updatedAt = Date.now()
      await persist()
      return { ...note, deleted: true }
    }
    note.deleted = true
    // 墓碑记住「删除那一刻的磁盘原文」：之后即使这张便签的 body 被改过，
    // 也只能按这段原文认出原来那一节，不会把新插入的同名节当成它。
    note.gravestoneText = note.original
    note.defaultEnabled = false
    note.enabled = false
    note.enabledByMode = {}
    note.updatedAt = Date.now()
    state.updatedAt = note.updatedAt
    await persist()
    return note
  })

  /**
   * 恢复已移除的来源便签（已退役）。
   *
   * 删除现在是彻底的：手建便签已经不在库里，扫描便签的标记也不对外暴露。
   * 保留这个入口只为给旧客户端一个明确答复，不再真的恢复任何东西。
   */
  const restore = async () => {
    throw new Error('删除是彻底的，不能恢复；需要这一节请重新扫描来源文件，或新建一张标签')
  }

  /**
   * 新建一张来源便签。
   *
   * - system：不属于宿主任何一段，装配时追加；默认只在创建它的预设里开启。
   * - instructions：挂在某个 AGENTS.md 路径下，装配时作为独立一节追加。
   * - tool：为一个工具写说明；工具还没出现时标「等待出现」，出现后自动接管。
   *
   * @param {object} input - { type, title, body, modeId, path, display, scope, toolName }。
   * @returns {Promise<object>} 新便签。
   */
  const create = async ({
    type = 'system', title, body, modeId = '',
    path = '', display = '', scope = '', toolName = '',
  } = {}) => transact(async () => {
    const name = String(title ?? '').trim()
    const text = String(body ?? '').trim()
    const kind = type === 'instructions' || type === 'tool' ? type : 'system'
    // 新增系统段 / 工具声明已退役，只允许新增 AGENTS.md 标签。
    if (kind !== 'instructions') {
      throw new Error('系统提示词与工具声明已改为只读；只能启用或禁用')
    }
    if (text === '') throw new Error('正文不能为空')
    if (text.length > MAX_BODY_CHARS) throw new Error('正文超过 ' + MAX_BODY_CHARS + ' 字符上限')
    const now = Date.now()
    let note
    if (kind === 'system') {
      if (name === '') throw new Error('标题不能为空')
      if (name.length > 60) throw new Error('标题最多 60 字')
      const used = new Set(Object.values(state.notes).map((entry) => entry.meta.section))
      let id = ''
      do {
        id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      } while (used.has('plastic-memories:custom:' + id))
      const order = 10200 + Object.keys(state.notes).length
      note = makeNote({
        key: 'sys:custom:' + id,
        type: 'system',
        title: name,
        body: text,
        original: '',
        origin: { kind: 'custom', name: '自定义', detail: '用户新建的系统段' },
        defaultEnabled: false,
        enabledByMode: { [String(modeId ?? '')]: true },
        order,
        meta: { section: 'plastic-memories:custom:' + id, manual: true, order },
      }, now)
    } else if (kind === 'instructions') {
      const target = String(path ?? '').trim()
      if (target === '') throw new Error('缺少目标 AGENTS.md 路径')
      if (name === '') throw new Error('标题不能为空')
      if (name.length > 60) throw new Error('标题最多 60 字')
      let id = ''
      do {
        id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      } while (state.notes['ins:manual:' + id] !== undefined)
      note = makeNote({
        key: 'ins:manual:' + id,
        type: 'instructions',
        title: name,
        body: text,
        original: '',
        origin: { kind: 'custom', name: '自定义', detail: '用户新建的项目指令块' },
        defaultEnabled: false,
        enabledByMode: { [String(modeId ?? '')]: true },
        order: 10400 + Object.keys(state.notes).length,
        meta: { path: target, display: String(display ?? ''), scope: String(scope ?? 'project'), manual: true },
      }, now)
    } else {
      const tool = String(toolName ?? '').trim()
      if (tool === '') throw new Error('缺少工具名')
      if (state.notes['tool:' + tool] !== undefined) throw new Error('工具「' + tool + '」已经有便签了，直接改写那一张')
      note = makeNote({
        key: 'tool:' + tool,
        type: 'tool',
        title: tool,
        body: text,
        original: '',
        origin: { kind: 'custom', name: '自定义', detail: '用户新建的工具声明' },
        defaultEnabled: false,
        enabledByMode: { [String(modeId ?? '')]: true },
        order: 10500 + Object.keys(state.notes).length,
        meta: { manual: true, modeId: String(modeId ?? '') },
      }, now)
    }
    note.edited = true
    state.notes[note.key] = note
    state.updatedAt = now
    await persist()
    return note
  })

  /**
   * 工具声明的覆盖表。
   *
   * @returns {{disabled:Set<string>, edited:Map<string,string>}} 覆盖。
   */
  const toolOverrides = (modeId = '') => {
    const disabled = new Set()
    const edited = new Map()
    const id = String(modeId ?? '')
    for (const note of Object.values(state.notes)) {
      if (note.type !== 'tool' || note.deleted) continue
      // 手动为未来工具写的说明只属于写到的那一个预设；别的预设没有配置过，
      // 不能把「默认关闭」解释成「显式禁用」，否则工具一出现就被别的预设拉黑。
      if (note.meta.manual === true
        && (note.enabledByMode === null || typeof note.enabledByMode !== 'object'
          || !Object.prototype.hasOwnProperty.call(note.enabledByMode, id))) continue
      if (!enabledIn(note, modeId)) disabled.add(note.title)
      else if (note.body !== note.original) edited.set(note.title, note.body)
    }
    return { disabled, edited }
  }

  /**
   * 把旧的人设页改写接进来。
   *
   * 以前部署人设与「人设补充」存在 machine-prompt.json 里；现在它们是来源便签
   * 的一部分。首次加载时继承过来，用户不必重写一遍。
   *
   * @param {object} machineState - machine.state()。
   * @returns {Promise<boolean>} 是否改了状态。
   */
  const importMachine = async (machineState) => transact(async () => {
    if (machineState === null || typeof machineState !== 'object') return false
    let changed = false
    for (const [section, entry] of Object.entries(machineState.sections ?? {})) {
      if (entry === null || typeof entry !== 'object' || typeof entry.text !== 'string') continue
      if (entry.text.trim() === '' || entry.enabled !== true) continue
      const key = noteKey('system', section)
      let note = state.notes[key]
      if (note === undefined) {
        note = makeNote({
          key,
          type: 'system',
          title: section,
          body: entry.text,
          original: typeof entry.base === 'string' && entry.base !== '' ? entry.base : entry.text,
          origin: { kind: 'kernel', name: '内核', detail: 'machine-prompt 继承' },
          meta: { section, machineImported: true },
        }, Date.now())
        state.notes[key] = note
        changed = true
      } else {
        // 旧人设文件只负责「第一次搬进来」。一旦这张便签存在，它的正文、开关、
        // 删除标记都归用户所有；重启再导入会把「恢复原文」又变回旧人设，
        // 或把用户刚清空的内容写回来。
        note.edited = note.body !== note.original
      }
      note.edited = note.body !== note.original
    }
    const extra = machineState.extra
    if (extra !== null && typeof extra === 'object' && extra.enabled === true && typeof extra.text === 'string' && extra.text.trim() !== '') {
      const key = 'sys:custom:machine-prompt'
      let note = state.notes[key]
      if (note === undefined) {
        note = makeNote({
          key,
          type: 'system',
          title: '人设补充提示词',
          body: extra.text,
          original: '',
          origin: { kind: 'custom', name: '自定义', detail: 'machine-prompt 继承' },
          meta: { section: 'plastic-memories:machine-prompt', manual: true, order: 10200 },
        }, Date.now())
        state.notes[key] = note
        changed = true
      }
      // 已经存在就一律不动：用户可能改过正文、关掉或删除它；每次启动再导入会
      // 把新版本覆盖回旧 machine-prompt 的内容。旧文件只负责「第一次搬进来」。
      if (note !== undefined) note.edited = note.body !== note.original
    }
    if (changed) {
      state.updatedAt = Date.now()
      await persist()
    }
    return changed
  })

  /**
   * 让某个工具便签的改名同步回旧的人设页。
   *
   * 这是兼容层：人设页与来源页编辑的是同一段，任何一个入口改了，另一个入口
   * 下次打开都该看到同一份。
   *
   * @param {string} key - 来源便签键。
   * @returns {{section:string, text:string}|null} 需要同步的人设段。
   */
  const machineSectionOf = (key) => {
    const note = state.notes[String(key ?? '')]
    if (note === undefined) return null
    if (note.meta.section === 'deployment:persona-prefix' || note.meta.section === 'deployment:persona-suffix') {
      return { section: note.meta.section, text: note.body }
    }
    if (note.key === 'sys:custom:machine-prompt') return { section: 'extra', text: note.body }
    return null
  }

  return {
    file,
    load,
    persist,
    merge,
    capture,
    sections,
    baseAt: () => baseAt,
    list,
    get,
    create,
    update,
    toggle,
    moveManual,
    renameInstruction,
    moveInstruction,
    reset,
    remove,
    restore,
    toolOverrides,
    importMachine,
    machineSectionOf,
    /** 面板拿它判断来源页要不要重取；提交号保证同一毫秒的两次写入也不同。 */
    revision: () => String(state.updatedAt) + ':' + String(commits),
    /** 热路径用：不复制，调用方只读。 */
    raw: () => state,
    /** 测试与诊断用。 */
    state: () => JSON.parse(JSON.stringify(state)),
  }
}
