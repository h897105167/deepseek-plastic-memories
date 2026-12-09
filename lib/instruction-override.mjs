/**
 * 工作区指令的临时替代。
 *
 * AGENTS.md / CLAUDE.md 由宿主在 `agent/pre-step` 里作为一条 user 消息注入。
 * 这里在同一个钩子里、宿主处理完之后把那条消息的正文换成「按来源便签重装」的
 * 版本——只在内存里，磁盘上的文件一个字节都不动。
 *
 * 如果这一步没有新的指令消息（基线早在会话开头发过了），而用户刚改了便签，
 * 就补一条带 `plastic-memory-instructions` 来源的替代消息，明确说明它替代此前
 * 的基线。模型按最新一条走；卸载插件后下一次会话自然回到磁盘原文。
 *
 * @module deepseek-plastic-memories/instruction-override
 */

import { createHash } from 'node:crypto'

import { renderSourceInstructions } from './sources.mjs'

/**
 * 一条消息的文本块换成新正文，非文本块原样保留。
 *
 * @param {object} message - 宿主消息。
 * @param {string} text - 新正文。
 * @returns {object} 新消息。
 */
export function replaceMessageText(message, text, spans = null) {
  const content = Array.isArray(message?.content)
    ? message.content
    : [{ type: 'text', text: String(message?.content ?? '') }]
  const kept = []
  let replaced = false
  for (const block of content) {
    const isText = typeof block === 'string' || (block !== null && typeof block === 'object' && (block.type === 'text' || typeof block.text === 'string'))
    if (!isText) {
      kept.push(block)
      continue
    }
    if (replaced) continue
    kept.push({ type: 'text', text })
    replaced = true
  }
  if (!replaced) kept.push({ type: 'text', text })
  const next = { ...message, content: kept }
  const source = { ...(message?.source !== null && typeof message?.source === 'object' ? message.source : {}) }
  const pm = { ...(source.plasticMemories !== null && typeof source.plasticMemories === 'object' ? source.plasticMemories : {}) }
  if (Array.isArray(spans) && spans.length > 0) pm.instructionSpans = spans
  else delete pm.instructionSpans
  if (Object.keys(pm).length > 0) source.plasticMemories = pm
  else delete source.plasticMemories
  next.source = source
  return next
}

/**
 * 一条消息里第一块文本的正文。
 *
 * @param {object} message - 宿主消息。
 * @returns {string} 正文。
 */
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  for (const block of content) {
    if (typeof block === 'string') return block
    if (block !== null && typeof block === 'object' && typeof block.text === 'string') return block.text
  }
  return ''
}

/**
 * 给一条原生 AGENTS.md 消息补上便签区间，不改正文。
 *
 * 没有启用任何改写时，宿主的基线消息原样进入请求；发送页仍要逐节高亮，
 * 所以只要正文与当前渲染结果一致，就把区间挂到 source 上。
 *
 * @param {object} message - 宿主消息。
 * @param {object[]} spans - 当前渲染结果的区间。
 * @returns {object} 可能补了区间的消息。
 */
function attachInstructionSpans(message, spans) {
  const source = { ...(message?.source !== null && typeof message?.source === 'object' ? message.source : {}) }
  const pm = { ...(source.plasticMemories !== null && typeof source.plasticMemories === 'object' ? source.plasticMemories : {}) }
  if (Array.isArray(spans) && spans.length > 0) pm.instructionSpans = spans
  else delete pm.instructionSpans
  if (Object.keys(pm).length > 0) source.plasticMemories = pm
  else delete source.plasticMemories
  return { ...message, source }
}

/**
 * 把渲染好的指令包一层「这是便签临时替代」的说明。
 *
 * 渲染结果本身已经有 `<system-reminder>` 外框；这里拆掉外框重包，避免两层
 * system-reminder 嵌套。正文里的 `</system-reminder>` 已在渲染时转义。
 *
 * @param {string} rendered - renderSourceInstructions().text。
 * @param {'replacement'|'restore'|'empty'} kind - 说明类型。
 * @returns {string} 包装后的正文。
 */
export function frameInstructions(rendered, kind) {
  const text = String(rendered ?? '')
  if (text.trim() === '') {
    const message = kind === 'restore'
      ? 'Plastic Memories note overrides were withdrawn. No workspace instruction file currently contributes content.'
      : 'Plastic Memories note cards disabled every section of the workspace instructions for this session. No workspace instruction content is in effect.'
    return ['<system-reminder>', message, '</system-reminder>'].join('\n')
  }
  const inner = text
    .replace(/^<system-reminder>\r?\n?/, '')
    .replace(/\r?\n?<\/system-reminder>$/, '')
  const lead = kind === 'restore'
    ? 'Plastic Memories note overrides were withdrawn. The following is the current on-disk workspace instruction baseline.'
    : 'The following workspace instructions were reassembled from Plastic Memories note cards as a temporary replacement. No file was modified; this replaces the earlier workspace instruction baseline.'
  return ['<system-reminder>', lead, '', inner, '</system-reminder>'].join('\n')
}

/**
 * 把渲染结果包成消息正文，并把便签区间平移到包装后的坐标。
 *
 * `renderInstructionText` 的 spans 以它自己的 `<system-reminder>` 开头计数；
 * `frameInstructions` 会拆掉外框、换成一段更长的说明，所以不能直接沿用。
 * 先定位包装后正文里「原 inner 文本」的起点，再整体平移。
 *
 * @param {string} rendered - renderSourceInstructions().text。
 * @param {'replacement'|'restore'|'empty'} kind - 说明类型。
 * @param {object[]} [spans] - rendered 里的便签区间。
 * @returns {{text:string, spans:object[]}} 包装后的正文与区间。
 */
function framedInstruction(rendered, kind, spans = []) {
  const text = frameInstructions(rendered, kind)
  const source = String(rendered ?? '')
  const prefix = /^<system-reminder>\r?\n?/.exec(source)
  const innerStart = prefix === null ? 0 : prefix[0].length
  const innerEnd = source.replace(/\r?\n?<\/system-reminder>$/, '').length
  const inner = source.slice(innerStart, innerEnd)
  const at = inner === '' ? -1 : text.indexOf(inner)
  const shift = at >= 0 ? at - innerStart : 0
  const shifted = (Array.isArray(spans) ? spans : []).map((span) => ({
    ...span,
    start: Number(span.start) + shift,
    end: Number(span.end) + shift,
  }))
  return { text, spans: shifted }
}

/**
 * 一条本插件来源的指令消息。
 *
 * @param {string} text - 正文。
 * @param {'replacement'|'restore'} kind - 类型。
 * @param {object[]} [spans] - 正文里的便签区间。
 * @returns {object} 消息。
 */
function instructionMessage(text, kind, spans = []) {
  return {
    role: 'user',
    id: 'plastic-memory-instructions-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    content: [{ type: 'text', text }],
    source: {
      kind: 'plastic-memory-instructions',
      form: 'instructions',
      replacement: kind === 'replacement',
      restore: kind === 'restore',
      ...(spans.length > 0 ? { plasticMemories: { instructionSpans: spans } } : {}),
    },
  }
}

/**
 * 创建指令覆盖器。
 *
 * @param {object} input
 * @param {object} input.store - 来源库。
 * @param {(message:string)=>void} [input.log] - 日志。
 * @returns {object} 覆盖器。
 */
export function createInstructionOverride({ store, log = () => {} }) {
  /** sessionId → 上一次真正送出的有效正文摘要。 */
  const last = new Map()
  /** 需要立刻重送一次的会话（便签刚改过，正文摘要可能碰巧没变）。 */
  const force = new Set()

  /**
   * 改写这一步的决策。
   *
   * @param {object} decision - `agent/pre-step` 的 next() 结果。
   * @param {object} input - { sessionId, files, own, modeId }。
   * @returns {object} 新决策。
   */
  const rewrite = (decision, { sessionId, files, own = false, modeId = '' } = {}) => {
    if (own === true) return decision
    if (decision === null || decision === undefined || !Array.isArray(decision.messages)) return decision
    const id = String(sessionId ?? '')
    if (id === '') return decision
    let rendered
    try {
      rendered = renderSourceInstructions(files, store.raw(), modeId)
    } catch (error) {
      log('工作区指令便签渲染失败：' + (error?.message ?? String(error)))
      return decision
    }
    const overridden = rendered.overridden === true
    const digest = createHash('sha1').update(rendered.text).digest('hex')

    if (!overridden) {
      // 没有改写时，宿主的 AGENTS.md 基线原样进请求；只有正文与当前渲染结果
      // 一致时才补区间，让「上次实发」也能逐节定位。正文不同就绝不硬套坐标。
      const messages = decision.messages.map((message) => {
        if (message?.source?.kind !== 'agent-instructions') return message
        return messageText(message) === rendered.text ? attachInstructionSpans(message, rendered.spans) : message
      })
      // 用户刚把覆盖全部撤销：这条会话里可能还留着我们上一版的替代正文。
      // 补一条恢复原文的消息，并清掉摘要；没有覆盖历史就什么都不做。
      // 插件重载后内存里的 last 会丢，但请求里仍留着上次的替代正文，必须
      // 从消息本身认出覆盖还没撤销，否则实发上下文会一直停在旧指令。
      const hasPriorReplacement = decision.messages.some((message) => {
        if (message?.source?.kind === 'plastic-memory-instructions' && message.source.replacement === true) return true
        const text = messageText(message)
        return text.includes('reassembled from Plastic Memories note cards as a temporary replacement')
          || text.includes('disabled every section of the workspace instructions')
      })
      if (!last.has(id) && !hasPriorReplacement) return { ...decision, messages }
      last.delete(id)
      force.delete(id)
      const body = framedInstruction(rendered.text, rendered.text.trim() === '' ? 'empty' : 'restore', rendered.spans)
      return { ...decision, messages: [...messages, instructionMessage(body.text, 'restore', body.spans)] }
    }

    let found = false
    // 重载后先撤销、再改写时，历史里可能已经有一条 restore 排在原生指令后面。
    // 只替换前面的原生消息会被后面的 restore 覆盖；应替换最新那条 restore 本身
    // （或排在它之后的原生指令），让模型最后收到的仍是 replacement。
    let lastRestoreIndex = -1
    decision.messages.forEach((message, index) => {
      if (message?.source?.kind === 'plastic-memory-instructions' && message.source.restore === true) lastRestoreIndex = index
    })
    const messages = decision.messages.map((message, index) => {
      if (message?.source?.kind === 'agent-instructions') {
        if (index < lastRestoreIndex) return message
        found = true
        const body = framedInstruction(rendered.text, 'replacement', rendered.spans)
        return replaceMessageText(message, body.text, body.spans)
      }
      if (index === lastRestoreIndex) {
        found = true
        const body = framedInstruction(rendered.text, 'replacement', rendered.spans)
        const next = replaceMessageText(message, body.text, body.spans)
        next.source = { ...next.source, replacement: true, restore: false }
        return next
      }
      return message
    })
    if (!found && (force.has(id) || last.get(id) !== digest)) {
      const body = framedInstruction(rendered.text, 'replacement', rendered.spans)
      messages.push(instructionMessage(body.text, 'replacement', body.spans))
    }
    force.delete(id)
    last.set(id, digest)
    return { ...decision, messages }
  }

  /**
   * 回执给报文页：当前生效的工作区指令正文。
   *
   * @param {object[]} files - 指令文件。
   * @param {string} [modeId] - 当前预设，决定按预设生效的改写。
   * @returns {{text:string, files:object[], candidates:object[], bytes:number, overridden:boolean, failed?:boolean}} 生效正文与全部候选。
   */
  const effective = (files, modeId = '') => {
    try {
      const rendered = renderSourceInstructions(files, store.state(), modeId)
      return {
        text: rendered.text,
        files: Array.isArray(rendered.files) ? rendered.files : [],
        candidates: Array.isArray(rendered.candidates) ? rendered.candidates : [],
        spans: Array.isArray(rendered.spans) ? rendered.spans : [],
        bytes: Number(rendered.bytes) || 0,
        overridden: rendered.overridden === true,
      }
    } catch (error) {
      // 渲染失败不是「结果为空」：调用方（报文推演）要能区分未知状态，
      // 否则会把空串当成当前有效指令，压掉历史里还能兜底的旧正文。
      return {
        text: '',
        files: [],
        candidates: [],
        bytes: 0,
        overridden: false,
        failed: true,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * 来源便签改了：下一次 pre-step 重新送一版。
   *
   * @param {string} [sessionId] - 只清一个会话；不传清全部。
   * @returns {void}
   */
  const invalidate = (sessionId) => {
    if (sessionId === undefined || sessionId === null || sessionId === '') {
      for (const id of last.keys()) force.add(id)
      return
    }
    force.add(String(sessionId))
  }

  return {
    rewrite,
    effective,
    invalidate,
    /** 测试与诊断用。 */
    lastDigest: (sessionId) => last.get(String(sessionId)) ?? null,
  }
}
