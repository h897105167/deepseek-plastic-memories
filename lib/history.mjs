/**
 * 透视侧的对话历史。
 *
 * 宿主已经把每一轮真实发生过的事写进会话日志；这一模块只做「把日志折成
 * 人看得懂的一列」：轮次 → 消息 → 角色 / 来源 / 正文 / 工具调用。它不改写
 * 任何东西，也不重新拼一份「应该是这样」的历史——读不到就返回空，由路由层
 * 如实说明。
 *
 * @module deepseek-plastic-memories/history
 */

/** 每条消息正文最多回传多少字符。透视是给人读的，不是归档。 */
const MAX_MESSAGE_CHARS = 5000

/** 助手推理最多回传多少字符。 */
const MAX_REASONING_CHARS = 3000

/** 预览长度。 */
const PREVIEW_CHARS = 220

/** 工具参数 / 结果预览长度。 */
const MAX_TOOL_CHARS = 1600

/** 默认保留最近多少轮。 */
const MAX_TURNS = 40

/** 来源名称，和 parts.mjs 的标题保持一致。 */
const SOURCE_TITLES = {
  user: '用户消息',
  'agent-instructions': '工作区指令（AGENTS.md）',
  'skill-catalog': '技能目录',
  'tool-registry': '工具表变更通知',
  'model-selection': '模型选择通知',
  'action-cards': '动作卡片通知',
  'time-context': '时间上下文',
  'plastic-memory': '记忆便签',
  'runtime-context': '运行时上下文',
  'agent-instructions-update': '工作区指令更新',
}

/**
 * 一条消息内容压成文本。
 *
 * @param {unknown} content - 字符串或块数组。
 * @returns {{ text: string, reasoning: string, tools: object[], images: number }} 拆出来的部分。
 */
function blocksOf(content) {
  if (typeof content === 'string') return { text: content, reasoning: '', tools: [], images: 0 }
  if (!Array.isArray(content)) return { text: '', reasoning: '', tools: [], images: 0 }
  const text = []
  const reasoning = []
  const tools = []
  let images = 0
  for (const block of content) {
    if (typeof block === 'string') {
      text.push(block)
      continue
    }
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'reasoning') {
      if (typeof block.text === 'string') reasoning.push(block.text)
      continue
    }
    if (block.type === 'tool-call') {
      tools.push({
        name: String(block.name ?? block.toolName ?? ''),
        callId: String(block.id ?? block.callId ?? ''),
        arguments: typeof block.arguments === 'string'
          ? block.arguments
          : JSON.stringify(block.arguments ?? block.args ?? {}),
      })
      continue
    }
    if (block.type === 'image') {
      images += 1
      continue
    }
    if (typeof block.text === 'string') text.push(block.text)
    else if (typeof block.type === 'string') text.push('[' + block.type + ']')
  }
  return { text: text.join('\n'), reasoning: reasoning.join('\n'), tools, images }
}

/**
 * 截断并标记。
 *
 * @param {string} value - 原文。
 * @param {number} limit - 上限。
 * @returns {{ text: string, truncated: boolean }} 结果。
 */
function clip(value, limit) {
  const text = String(value ?? '')
  return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text, truncated: false }
}

/**
 * 来源的显示名。
 *
 * @param {string} kind - source.kind。
 * @returns {string} 标题。
 */
function sourceTitle(kind) {
  return SOURCE_TITLES[kind] ?? (kind === '' ? '消息' : '插件注入（' + kind + '）')
}

/**
 * 把会话事件折成对话历史。
 *
 * @param {object[]} events - 会话事件数组（按 seq 升序）。
 * @param {object} [options]
 * @param {number} [options.maxTurns] - 最多保留最近多少轮。
 * @param {number} [options.maxChars] - 单条消息上限。
 * @returns {object} { turns, totalTurns, totalMessages, truncated }。
 */
export function buildHistory(events, options = {}) {
  const maxTurns = Number(options.maxTurns) > 0 ? Number(options.maxTurns) : MAX_TURNS
  const maxChars = Number(options.maxChars) > 0 ? Number(options.maxChars) : MAX_MESSAGE_CHARS
  const turns = []
  const callNames = new Map()
  let current = null

  const ensureTurn = (number) => {
    if (current !== null && current.turn === number) return current
    current = {
      turn: number,
      status: 'open',
      startedAt: 0,
      endedAt: 0,
      model: '',
      modelProvider: '',
      contextWindow: 0,
      config: null,
      usage: null,
      toolCount: 0,
      steps: 0,
      messages: [],
      counts: { user: 0, assistant: 0, tool: 0, injected: 0 },
    }
    turns.push(current)
    return current
  }

  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      const turn = ensureTurn(Number(data.turn) || turns.length + 1)
      turn.startedAt = Number(event.time) || 0
      continue
    }
    if (event.type === 'turn/end') {
      const number = Number(data.turn) || 0
      let target = current
      if (target === null || target.turn !== number) {
        const found = turns.find((entry) => entry.turn === number)
        if (found === undefined) continue
        target = found
      }
      target.status = 'done'
      target.endedAt = Number(event.time) || 0
      target.reason = data.reason?.kind ?? ''
      continue
    }
    if (current === null) continue
    if (event.type === 'step/start') {
      current.steps += 1
      continue
    }
    if (event.type === 'request/context') {
      const provider = String(data.provider ?? '')
      const model = String(data.model ?? '')
      current.modelProvider = provider
      current.model = provider === '' ? model : provider + '/' + model
      current.contextWindow = Number(data.contextWindow) || 0
      continue
    }
    if (event.type === 'request/header') {
      const header = data.header ?? data
      const config = header?.config
      if (config !== null && typeof config === 'object') {
        const next = {}
        if (config.provider !== undefined) next.provider = String(config.provider ?? '')
        if (config.model !== undefined) next.model = String(config.model ?? '')
        if (config.reasoningEffort !== undefined) next.reasoningEffort = String(config.reasoningEffort ?? '')
        if (config.temperature !== undefined && config.temperature !== null && Number.isFinite(Number(config.temperature))) {
          next.temperature = Number(config.temperature)
        }
        if (config.maxTokens !== undefined && config.maxTokens !== null && Number.isFinite(Number(config.maxTokens))) {
          next.maxTokens = Number(config.maxTokens)
        }
        if (Array.isArray(config.stop)) next.stop = config.stop.map((entry) => String(entry))
        current.config = next
      } else {
        current.config = null
      }
      current.toolCount = Array.isArray(header?.tools) ? header.tools.length : 0
      continue
    }
    if (event.type === 'tool/call') {
      const callId = String(data.callId ?? '')
      const name = String(data.name ?? '')
      if (callId !== '' && name !== '') callNames.set(callId, name)
      continue
    }
    if (event.type === 'user/message' || event.type === 'developer/message') {
      const message = event.data?.source !== undefined ? event.data : event.data?.message
      if (message === null || message === undefined) continue
      const parsed = blocksOf(message.content)
      const kind = String(message.source?.kind ?? 'user')
      const isUser = message.role === 'user' && (kind === 'user' || kind === '')
      const text = clip(parsed.text, maxChars)
      if (text.text.trim() === '' && parsed.images === 0) continue
      const row = {
        role: isUser ? 'user' : 'injected',
        kind,
        title: isUser ? '用户' : sourceTitle(kind),
        text: text.text,
        preview: clip(parsed.text.replace(/\s+/g, ' ').trim(), PREVIEW_CHARS).text,
        chars: parsed.text.length,
        truncated: text.truncated,
        images: parsed.images,
        at: Number(event.time) || 0,
        seq: Number(event.seq) || 0,
      }
      current.messages.push(row)
      if (isUser) current.counts.user += 1
      else current.counts.injected += 1
      continue
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message ?? event.data
      if (message === null || message === undefined) continue
      const parsed = blocksOf(message.content)
      const text = clip(parsed.text, maxChars)
      const reasoning = clip(parsed.reasoning, MAX_REASONING_CHARS)
      // usage 可能在一条「只有工具调用、没有正文」的助手消息上；先记账再决定
      // 要不要生成展示行，否则这一轮的用量会丢。
      const usage = usageOf(message.usage ?? event.data?.usage)
      if (usage !== null) current.usage = usage
      if (text.text.trim() === '' && parsed.tools.length === 0 && reasoning.text.trim() === '') continue
      // 工具结果事件只带 callId；名字要在助手的 tool-call 里登记，后面才认得出。
      for (const tool of parsed.tools) {
        if (tool.callId !== '' && tool.name !== '') callNames.set(tool.callId, tool.name)
      }
      current.messages.push({
        role: 'assistant',
        kind: 'assistant',
        title: '助手',
        text: text.text,
        preview: clip(parsed.text.replace(/\s+/g, ' ').trim(), PREVIEW_CHARS).text,
        reasoning: reasoning.text,
        reasoningTruncated: reasoning.truncated,
        tools: parsed.tools.map((tool) => ({
          name: tool.name,
          callId: tool.callId,
          arguments: clip(tool.arguments, MAX_TOOL_CHARS).text,
          truncated: tool.arguments.length > MAX_TOOL_CHARS,
        })),
        chars: parsed.text.length,
        truncated: text.truncated,
        usage: usageOf(message.usage ?? event.data?.usage),
        at: Number(event.time) || 0,
        seq: Number(event.seq) || 0,
      })
      current.counts.assistant += 1
      continue
    }
    if (event.type === 'tool/result') {
      const message = event.data?.message ?? event.data
      if (message === null || message === undefined) continue
      const parsed = blocksOf(message.content)
      const callId = String(message.toolCallId ?? event.data?.toolCallId ?? '')
      const text = clip(parsed.text, MAX_TOOL_CHARS)
      const isError = /^\s*(error|错误)\b/i.test(parsed.text) || message.source?.isError === true
      current.messages.push({
        role: 'tool',
        kind: 'tool-result',
        title: '工具结果',
        name: callNames.get(callId) ?? String(message.source?.toolName ?? ''),
        callId,
        text: text.text,
        preview: clip(parsed.text.replace(/\s+/g, ' ').trim(), PREVIEW_CHARS).text,
        chars: parsed.text.length,
        truncated: text.truncated,
        isError,
        at: Number(event.time) || 0,
        seq: Number(event.seq) || 0,
      })
      current.counts.tool += 1
    }
  }

  // 只留最近 maxTurns 轮；被截掉的轮次数量如实回报。
  const totalTurns = turns.length
  const kept = turns.length > maxTurns ? turns.slice(-maxTurns) : turns
  let totalMessages = 0
  for (const turn of turns) totalMessages += turn.messages.length
  return {
    turns: kept,
    totalTurns,
    totalMessages,
    shownTurns: kept.length,
    truncated: totalTurns > kept.length,
  }
}

/**
 * usage 只保留数字，缺失就是 null：面板分得清「实测 0」和「没记」。
 *
 * @param {unknown} value - 原始 usage。
 * @returns {object|null} 用量。
 */
function usageOf(value) {
  if (value === null || typeof value !== 'object') return null
  // `Number(null)` 和 `Number('')` 都是 0；先排除空值，才能把「没记」留给
  // null，把显式的 0 当成真实数字保留。
  const finite = (raw) => (raw === null || raw === undefined || raw === '' ? null : Number.isFinite(Number(raw)) ? Number(raw) : null)
  const inputTokens = finite(value.inputTokens)
  const outputTokens = finite(value.outputTokens)
  let totalTokens = finite(value.totalTokens)
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null
  if (totalTokens === null) totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0)
  return { inputTokens, outputTokens, totalTokens }
}
