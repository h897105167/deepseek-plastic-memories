/**
 * 提示词透视：把每一轮真实装配出来的系统提示词留在内存里，供面板查看。
 *
 * 两条设计约束来自宿主的组装语义：
 *
 * 1. 只在 `system-prompt/assemble` 的 waterfall 里采。裸 `assemble()` 不传 scope，
 *    看不到 agent 作用域的段，用它当「这一轮真实提示词」会骗人。
 * 2. 观测者自己必须调用 `next()` 并把返回值传下去。它拿到的结果因此包含下游
 *    （也就是后注册的、包括本插件自己）的全部改动，快照才是真要发出去的那份。
 *
 * 这个模块只读装配结果，不改 assembly，失败也不抛给宿主。系统提示词是每轮都跑
 * 的热路径，观测器出错的正确表现是「这一轮没有快照」，而不是「这一轮请求失败」。
 *
 * 最近一份快照会顺手落盘：宿主重启后内存表是空的，面板不该因此把已经跑过的
 * 会话显示成「还没有装配快照」。落盘失败同样吞掉，不影响观测本身。
 *
 * @module deepseek-plastic-memories/inspect
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { proposeNotes } from './slice.mjs'
import { writeSideFile } from './store.mjs'

/** 一段正文在列表里的预览长度。 */
const PREVIEW_CHARS = 220

/**
 * 从组装上下文里取会话标识。
 *
 * 宿主不同版本对 Session 的形状有过差别（`id` / `sessionId`），这里都认；取不到
 * 就归到空串，仍然保留一份「无会话」快照，方便排查启动期的装配。
 *
 * @param {object} context - AssembleContext。
 * @returns {string} 会话标识，可能为空串。
 */
export function sessionIdOf(context) {
  const session = context?.session
  if (session === undefined || session === null) return ''
  if (typeof session === 'string') return session
  const id = session.id ?? session.sessionId ?? session.key
  return typeof id === 'string' ? id : ''
}

/**
 * 一节的字节数。
 *
 * @param {string} text - 文本。
 * @returns {number} UTF-8 字节数。
 */
function bytesOf(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 把一次装配压成可展示、可检索的快照。
 *
 * 全文留在内存里（详情接口按名字取），列表接口只给预览。一整份系统提示词通常
 * 几十 KB，保留最近几轮不会造成压力。
 *
 * @param {object} presentation - PromptPresentation。
 * @param {object} [options]
 * @param {number} [options.previewChars] - 列表预览长度。
 * @returns {object} 快照。
 */
export function summarize(presentation, { previewChars = PREVIEW_CHARS } = {}) {
  const sections = []
  for (const entry of Array.isArray(presentation?.sections) ? presentation.sections : []) {
    if (entry === null || typeof entry !== 'object') continue
    const text = typeof entry.text === 'string' ? entry.text : ''
    sections.push({
      name: String(entry.name ?? ''),
      order: Number.isFinite(entry.order) ? entry.order : 0,
      complete: entry.complete === true,
      interpolate: entry.interpolate !== false,
      chars: text.length,
      bytes: bytesOf(text),
      preview: text.length > previewChars ? text.slice(0, previewChars) + '…' : text,
      text,
    })
  }

  const contexts = []
  for (const entry of Array.isArray(presentation?.contexts) ? presentation.contexts : []) {
    if (entry === null || typeof entry !== 'object') continue
    const text = typeof entry.text === 'string' ? entry.text : ''
    contexts.push({
      name: String(entry.name ?? ''),
      chars: text.length,
      bytes: bytesOf(text),
      preview: text.length > previewChars ? text.slice(0, previewChars) + '…' : text,
      text,
    })
  }

  const bytes = sections.reduce((sum, entry) => sum + entry.bytes, 0)
  const contextBytes = contexts.reduce((sum, entry) => sum + entry.bytes, 0)
  // 声明 complete 的那一段会在 waterfall 跑完后被平台恢复成唯一的系统段，其它段
  // 一律作废。快照是在 waterfall 里面采的，所以这里要把「最终真的只剩这一段」
  // 单独算出来，否则面板会把一堆不会发出去的段当成这一轮的提示词。
  const completeSections = sections.filter((entry) => entry.complete)
  const completeName = completeSections.length === 1 ? completeSections[0].name : ''
  return {
    at: Date.now(),
    sections,
    contexts,
    bytes,
    contextBytes,
    chars: sections.reduce((sum, entry) => sum + entry.chars, 0),
    completeCount: completeSections.length,
    completeName,
    // 单段 complete 时，这些段会被覆盖掉，最终不进入模型。
    superseded: completeName === '' ? 0 : sections.length - 1,
    effectiveBytes: completeName === '' ? bytes : completeSections[0].bytes,
    variables: presentation?.variables === undefined ? {} : presentation.variables,
  }
}

/**
 * 复制一份对外的快照：去掉全文，只留预览与统计。
 *
 * @param {object} snapshot - {@link summarize} 的结果。
 * @returns {object} 可 JSON 化的视图。
 */
function viewOf(snapshot) {
  return {
    at: snapshot.at,
    source: snapshot.source === 'preview' ? 'preview' : 'live',
    bytes: snapshot.bytes,
    contextBytes: snapshot.contextBytes,
    chars: snapshot.chars,
    completeCount: snapshot.completeCount,
    completeName: snapshot.completeName,
    superseded: snapshot.superseded,
    effectiveBytes: snapshot.effectiveBytes,
    sections: snapshot.sections.map((entry) => ({
      name: entry.name,
      order: entry.order,
      complete: entry.complete,
      interpolate: entry.interpolate,
      chars: entry.chars,
      bytes: entry.bytes,
      preview: entry.preview,
    })),
    contexts: snapshot.contexts.map((entry) => ({
      name: entry.name,
      chars: entry.chars,
      bytes: entry.bytes,
      preview: entry.preview,
    })),
  }
}

/**
 * 建一个只读的透视器。
 *
 * @param {object} [options]
 * @param {number} [options.perSession] - 每个会话保留几轮。
 * @param {number} [options.maxSessions] - 最多保留几个会话。
 * @param {number} [options.previewChars] - 列表预览长度。
 * @param {string} [options.dataDir] - 插件数据目录；给了才把最近一份快照落盘。
 * @returns {object} { record, latest, history, section, slice, size }。
 */
export function createInspector({ perSession = 6, maxSessions = 24, previewChars = PREVIEW_CHARS, dataDir } = {}) {
  /** sessionId → 快照数组，最新的在前。 */
  const sessions = new Map()
  /**
   * sessionId → 最近一次「预演装配」。
   *
   * 预演不写历史、不落盘：它只是把「如果现在发送，系统提示词会是什么」算给面板看。
   * 每轮真实装配一到，实发快照会覆盖同一会话的展示位置，预演自动退居备胎。
   */
  const previews = new Map()
  /** 落盘文件：<dataDir>/inspect/<safe-session>.json。 */
  const snapshotDir = typeof dataDir === 'string' && dataDir !== '' ? join(dataDir, 'inspect') : null

  /**
   * 一个会话的落盘路径。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {string|null} 路径；没有 dataDir 时为 null。
   */
  const snapshotPath = (sessionId) => {
    if (snapshotDir === null) return null
    const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
    return safe === '' ? null : join(snapshotDir, safe + '.json')
  }

  /**
   * 读回落盘的最近一份快照。坏文件按不存在处理。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 完整快照。
   */
  const stored = (sessionId) => {
    const file = snapshotPath(sessionId)
    if (file === null) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.sections)) return null
      return parsed
    } catch {
      return null
    }
  }

  /**
   * 把一份快照写回磁盘；失败只丢这一次落盘，不影响观测。
   *
   * @param {object} snapshot - {@link summarize} 的结果。
   * @returns {void}
   */
  const persist = (snapshot) => {
    const file = snapshotPath(snapshot?.sessionId ?? '')
    if (file === null) return
    void writeSideFile(file, snapshot).catch(() => {})
  }

  /**
   * 按最旧的时间丢会话，保证内存不随会话数无限增长。
   *
   * @returns {void}
   */
  const trim = () => {
    while (sessions.size > maxSessions) {
      let oldestKey
      let oldestAt = Infinity
      for (const [key, list] of sessions) {
        const at = list.length === 0 ? 0 : list[list.length - 1].at
        if (at < oldestAt) {
          oldestAt = at
          oldestKey = key
        }
      }
      if (oldestKey === undefined) return
      sessions.delete(oldestKey)
    }
  }

  /**
   * 记一轮装配。
   *
   * @param {object} presentation - waterfall 的返回值。
   * @param {object} context - AssembleContext。
   * @returns {object|null} 记录下来的快照；失败返回 null。
   */
  const record = (presentation, context) => {
    try {
      if (presentation === null || typeof presentation !== 'object') return null
      // 两个字段都不是数组，说明拿到的不是装配结果（别的插件传了个怪东西）。
      // 记一条空快照会把面板上的「最近一轮」变成假的，所以直接不记。
      const hasSections = Array.isArray(presentation.sections)
      const hasContexts = Array.isArray(presentation.contexts)
      if (!hasSections && !hasContexts) return null
      const snapshot = summarize(presentation, { previewChars })
      snapshot.sessionId = sessionIdOf(context)
      snapshot.source = 'live'
      const list = sessions.get(snapshot.sessionId) ?? []
      list.unshift(snapshot)
      if (list.length > perSession) list.length = perSession
      sessions.set(snapshot.sessionId, list)
      trim()
      persist(snapshot)
      return snapshot
    } catch {
      return null
    }
  }

  /**
   * 记一次预演装配。
   *
   * 调用方用宿主的 `systemPrompt.assemble({ scope: agent })` 按真实源码路径算一遍，
   * 因此这里拿到的 sections/contexts 与真正发送时同源；区别只在它还没经过
   * 「首轮消息 + 宿主预算」这些发送期步骤，所以面板必须标成「预演」而不是「实发」。
   *
   * @param {object} presentation - assemble 的返回值。
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 完整快照；失败返回 null。
   */
  const preview = (presentation, sessionId) => {
    try {
      if (presentation === null || typeof presentation !== 'object') return null
      if (!Array.isArray(presentation.sections) && !Array.isArray(presentation.contexts)) return null
      const snapshot = summarize(presentation, { previewChars })
      snapshot.sessionId = String(sessionId ?? '')
      snapshot.source = 'preview'
      previews.set(snapshot.sessionId, snapshot)
      while (previews.size > maxSessions) {
        const oldest = previews.keys().next().value
        if (oldest === undefined) break
        previews.delete(oldest)
      }
      return snapshot
    } catch {
      return null
    }
  }

  /**
   * 取某会话最近一次预演快照。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 视图。
   */
  const latestPreview = (sessionId) => {
    const snapshot = previews.get(String(sessionId ?? ''))
    return snapshot === undefined ? null : viewOf(snapshot)
  }

  /**
   * 取某会话最近一轮快照。
   *
   * @param {string} sessionId - 会话标识，空串表示无会话的那份。
   * @returns {object|null} 视图。
   */
  const latest = (sessionId) => {
    const list = sessions.get(String(sessionId ?? ''))
    if (list !== undefined && list.length > 0) return viewOf(list[0])
    const saved = stored(sessionId)
    return saved === null ? null : viewOf(saved)
  }

  /**
   * 取某会话最近一轮的完整快照（含每段全文）。
   *
   * 给本机提示词页用：它要把「原文」放回编辑框，不能只有预览。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {object|null} 完整快照。
   */
  const latestFull = (sessionId) => {
    const list = sessions.get(String(sessionId ?? ''))
    if (list !== undefined && list.length > 0) return list[0]
    const saved = stored(sessionId)
    if (saved !== null) return saved
    return previews.get(String(sessionId ?? '')) ?? null
  }

  /**
   * 取某会话的最近若干轮。
   *
   * @param {string} sessionId - 会话标识。
   * @param {number} [limit] - 条数。
   * @returns {object[]} 视图列表。
   */
  const history = (sessionId, limit = 10) => {
    const list = sessions.get(String(sessionId ?? ''))
    if (list !== undefined && list.length > 0) return list.slice(0, Math.max(1, limit)).map(viewOf)
    const saved = stored(sessionId)
    return saved === null ? [] : [viewOf(saved)]
  }

  /**
   * 取某一节的全文。
   *
   * @param {string} sessionId - 会话标识。
   * @param {string} name - 段名。
   * @returns {object|null} { name, order, complete, chars, bytes, text }。
   */
  const section = (sessionId, name) => {
    const id = String(sessionId ?? '')
    const list = sessions.get(id)
    const live = list !== undefined && list.length > 0 ? list[0] : stored(id)
    const prev = previews.get(id) ?? null
    // 来源页刚改完便签时，实发快照还是旧的；预演比它新就优先读预演，
    // 否则展开的全文与卡片上的预览会互相矛盾。
    const snapshots = [prev, live ?? null]
      .filter((entry) => entry !== null && entry !== undefined)
      .sort((left, right) => (right.at ?? 0) - (left.at ?? 0))
    let found
    for (const snapshot of snapshots) {
      found = snapshot.sections.find((entry) => entry.name === name)
      if (found !== undefined) break
    }
    if (found === undefined) return null
    return {
      name: found.name,
      order: found.order,
      complete: found.complete,
      interpolate: found.interpolate,
      chars: found.chars,
      bytes: found.bytes,
      text: found.text,
    }
  }

  /**
   * 把某一节切成便签建议（不落库）。
   *
   * @param {string} sessionId - 会话标识。
   * @param {string} name - 段名。
   * @param {object} [options] - 传给 {@link proposeNotes}。
   * @returns {object|null} { section, notes } 或 null。
   */
  const slice = (sessionId, name, options = {}) => {
    const found = section(sessionId, name)
    if (found === null) return null
    return {
      section: { name: found.name, chars: found.chars, bytes: found.bytes },
      notes: proposeNotes(found.text, options),
    }
  }

  return {
    record,
    preview,
    latest,
    latestPreview,
    latestFull,
    history,
    section,
    slice,
    size: () => sessions.size,
  }
}
