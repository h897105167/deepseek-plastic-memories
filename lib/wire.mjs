/**
 * 把透视看到的各部分拼成一份「发送前全文」。
 *
 * 这份文本是给人读的发送顺序视图，不是逐字节的 HTTP body：
 *
 * - system 只放宿主 `renderPrompt()` 会拼出的那一段；
 * - tools 按名字、说明、参数表序列化成请求里的 `tools` 数组；
 * - 消息按真实顺序排列：用户输入 → 工作区指令 → 技能目录 → 其它插件注入 →
 *   记忆载荷 → 运行时上下文。
 *
 * 字节数只统计各段正文，不把分隔标题算进去；面板上显示的 KB 才不会因为装饰线
 * 虚胖。上游注入看不见，也不在这份文本里，单独由探测结果说明。
 *
 * @module deepseek-plastic-memories/wire
 */

/** 各段之间的可读分隔线。不属于报文正文。 */
function banner(text) {
  return '\n\n──────── ' + text + ' ────────\n\n'
}

/**
 * 运行时上下文的完整消息文本。
 *
 * 与宿主 `dsh-agent-loop` 的 `RuntimeContext.project()` 同一格式：
 * `<system-reminder>` 包住固定前言和各个 context 段，段间空两行。宿主的正文
 * 里如果出现 `</system-reminder>` 会被转义，避免提前闭合。
 *
 * @param {object[]} contexts - 快照里的 contexts。
 * @returns {string} 消息文本；没有上下文时为空串。
 */
export function runtimeContextText(contexts) {
  const body = (Array.isArray(contexts) ? contexts : [])
    .map((entry) => (entry !== null && typeof entry === 'object' && typeof entry.text === 'string' ? entry.text.trim() : ''))
    .filter((text) => text !== '')
    .join('\n\n')
  if (body === '') return ''
  const escaped = body.replace(/<\/system-reminder\s*>/gi, (tag) => '<\\' + tag.slice(1))
  return '<system-reminder>\nThe following information describes your current session:\n\n' + escaped + '\n</system-reminder>'
}

/**
 * 把宿主 `session.deriveMessages()` 的 message 列表压成可读历史。
 *
 * 这是「上一次请求真正发出去的 messages」：system 由预演/实发单独渲染，这里跳过；
 * assistant 的 reasoning 块不随请求回传，也不展示；tool-call / tool-result 用一行
 * 摘要保留调用关系。用户看的是发送顺序，不是内部字段名。
 *
 * @param {object[]} messages - `session.deriveMessages()` 的结果。
 * @returns {{role:string, title:string, text:string, source:string}[]} 历史消息。
 */
export function historyOfMessages(messages) {
  const titles = {
    user: '历史输入',
    'agent-instructions': '工作区指令（AGENTS.md）',
    'skill-catalog': '技能目录',
    'tool-registry': '工具表变更通知',
    'model-selection': '模型选择通知',
    'action-cards': '动作卡片通知',
    'time-context': '时间上下文',
    'plastic-memory': '记忆便签',
    'runtime-context': '运行时上下文',
    'system-prompt': '系统提示词',
  }
  const rows = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    if (role === 'system') continue
    const source = typeof message.source === 'string'
      ? message.source
      : typeof message.source?.kind === 'string' ? message.source.kind : ''
    const blocks = Array.isArray(message.content) ? message.content : []
    const lines = []
    const parts = []
    for (const block of blocks) {
      if (typeof block === 'string') {
        lines.push(block)
        parts.push({ type: 'text', text: block })
        continue
      }
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'reasoning') continue
      if (block.type === 'tool-call') {
        const name = typeof block.name === 'string' ? block.name : 'unknown'
        const callId = typeof block.id === 'string' ? block.id : ''
        const input = block.input ?? block.arguments ?? null
        lines.push('→ 工具调用 ' + name + (input === null ? '' : '\n' + safeJson(input)))
        parts.push({ type: 'tool-call', name, callId, arguments: input === null ? '' : safeJson(input) })
        continue
      }
      if (block.type === 'tool-result') {
        const text = typeof block.text === 'string' ? block.text : ''
        lines.push('← 工具结果' + (text === '' ? '' : '\n' + text))
        parts.push({ type: 'tool-result', text, callId: typeof block.toolCallId === 'string' ? block.toolCallId : '' })
        continue
      }
      if (block.type === 'tool-addition' || block.type === 'tool-removal') {
        const name = typeof block.toolName === 'string' ? block.toolName : 'unknown'
        lines.push(block.type === 'tool-addition' ? '＋ 工具上线 ' + name : '－ 工具下线 ' + name)
        parts.push({ type: block.type, name })
        continue
      }
      if (block.type === 'image') {
        const attachment = block.attachment !== null && typeof block.attachment === 'object' ? block.attachment : {}
        const name = typeof attachment.name === 'string' && attachment.name !== '' ? attachment.name : '未命名图片'
        const width = Number(attachment.width) || 0
        const height = Number(attachment.height) || 0
        const bytes = Number(attachment.bytes) || 0
        lines.push('[图片 ' + name + (width > 0 && height > 0 ? ' · ' + width + '×' + height : '') + (bytes > 0 ? ' · ' + kb(bytes) : '') + ']')
        parts.push({
          type: 'image',
          name,
          mediaType: typeof attachment.mediaType === 'string' ? attachment.mediaType : '',
          width,
          height,
          bytes,
          offloaded: block.offloaded === true,
        })
        continue
      }
      if (block.type === 'file') {
        const attachment = block.attachment !== null && typeof block.attachment === 'object' ? block.attachment : {}
        const name = typeof attachment.name === 'string' && attachment.name !== '' ? attachment.name : '未命名文件'
        const bytes = Number(attachment.bytes) || 0
        lines.push('[文件 ' + name + (bytes > 0 ? ' · ' + kb(bytes) : '') + ']')
        parts.push({ type: 'file', name, bytes, attachmentId: typeof attachment.attachmentId === 'string' ? attachment.attachmentId : '' })
        continue
      }
      // 通用文本放最后：tool-result 也带 `text`，先走上面的结构化分支，
      // 否则会丢掉 callId，文本里也少了「工具结果」这个角色标记。
      if (typeof block.text === 'string' && block.text !== '') {
        lines.push(block.text)
        parts.push({ type: block.type === 'text' ? 'text' : String(block.type ?? 'text'), text: block.text })
        continue
      }
      if (typeof block.type === 'string') {
        lines.push('[' + block.type + ']')
        parts.push({ type: block.type })
      }
    }
    const text = lines.join('\n')
    if (text === '') continue
    rows.push({
      role,
      title: source === '' ? (role === 'assistant' ? '助手' : role === 'developer' ? '开发者消息' : '历史输入')
        : (titles[source] ?? (role === 'assistant' ? '助手' : '历史消息')),
      source,
      text,
      chars: text.length,
      bytes: Buffer.byteLength(text, 'utf8'),
      parts,
    })
  }
  return rows
}

/**
 * 人类可读的 KB。
 *
 * @param {number} value - 字节。
 * @returns {string} 文本。
 */
function kb(value) {
  const bytes = Number(value) || 0
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

function safeJson(value) {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/**
 * 生成完整报文。
 *
 * @param {object} input
 * @param {string} [input.session] - 会话标识，只用于说明。
 * @param {string} [input.mode] - `preview` 或 `live`。
 * @param {string} [input.system] - 系统提示词全文。
 * @param {string|null} [input.tools] - 工具声明的 JSON 文本。
 * @param {number} [input.toolCount] - 工具数量。
 * @param {object[]} [input.parts] - {@link collectParts} 的行。
 * @param {string} [input.instructions] - 按磁盘推演的工作区指令（parts 里没有时才用）。
 * @param {boolean} [input.instructionsKnown] - 这一轮的 instructions 是否已按磁盘成功推演；为 true 时即使推演结果为空，也不再拿历史里的旧指令冒充当前状态。
 * @param {boolean} [input.memoryKnown] - 记忆载荷是否已按当前状态成功编译；为 true 时即使为空（全停用 / 超预算），也不再补历史里的旧载荷。
 * @param {string} [input.memory] - 本轮按当前状态算出的记忆载荷（含项目便签）。
 * @param {string} [input.catalog] - 按当前技能开关重算的目录。
 * @param {boolean} [input.catalogKnown] - 目录是否已按当前开关重算；为 true 时即使为空，也不再拿历史里的旧目录冒充当前状态。
 * @param {object[]} [input.contexts] - 预演/实发快照的 contexts。
 * @param {string} [input.user] - 输入框里的草稿（可已拼好前后缀）。
 * @param {boolean} [input.userKnown] - true 表示 `user` 是本次预演算出来的完整结果，即使为空也不再回填日志里的旧输入。
 * @param {boolean} [input.userUnknown] - true 表示便签/草稿的拼装状态未知（例如便签库读取失败）：仍不回填旧输入，并明确写「便签状态未知」。
 * @param {string} [input.userTitle] - 用户消息的标题覆盖；草稿为空、只有便签时用「用户输入（仅便签）」。
 * @param {object[]} [input.history] - {@link historyOfMessages} 的结果。
 * @param {object|null} [input.request] - 上一次真实请求的概要。
 * @returns {{ text: string, bytes: number, chars: number, segments: object[], messages: object[], request: object|null, estimate: object }} 报文。
 */
export function buildWire({ session = '', mode = 'preview', system = '', tools = null, toolCount = 0, parts = [], instructions = '', instructionsKnown = false, memory = '', memoryKnown = false, catalog = '', catalogKnown = false, contexts = [], user = '', userKnown = false, userUnknown = false, userTitle = '', history = [], request = null } = {}) {
  const segments = []
  const chunks = []

  const push = (key, title, role, text, extra = {}) => {
    if (typeof text !== 'string' || text === '') return
    segments.push({
      key,
      title,
      role,
      chars: text.length,
      bytes: Buffer.byteLength(text, 'utf8'),
      // 报文页按段折叠；正文与全文同源，不另拼一份。
      text,
      ...extra,
    })
    chunks.push({ key, title, role, text })
  }

  push('system', '系统提示词', 'system', system)
  if (typeof tools === 'string' && tools !== '') {
    push('tools', '工具声明', 'tools', tools, { count: toolCount })
  }

  // 宿主的 `deriveMessages()` 给出上一次请求真正发出去的 messages，包含历史
  // 对话和当时注入的 AGENTS.md / 技能目录 / 时间上下文。有它就不再拿“这一轮
  // 的片段”冒充完整报文；没有它（新会话还没发过）才退回片段拼装。
  const historical = (Array.isArray(history) ? history : [])
    .filter((row) => row !== null && typeof row === 'object' && typeof row.text === 'string' && row.text !== '')
  const hasHistory = historical.length > 0
  const historyTexts = new Set(historical.map((row) => row.text))

  let historyChars = 0
  let historyBytes = 0
  for (let index = 0; index < historical.length; index += 1) {
    const row = historical[index]
    historyChars += row.text.length
    historyBytes += Buffer.byteLength(row.text, 'utf8')
    chunks.push({ key: 'history-' + index, title: row.title, role: row.role, text: row.text })
  }
  if (historical.length > 0) {
    segments.push({
      key: 'history',
      title: '此前消息',
      role: 'mixed',
      chars: historyChars,
      bytes: historyBytes,
      history: true,
      count: historical.length,
    })
  }

  // 消息区从用户输入开始。有历史时，历史里已经含上次那句；这里只认输入框里的
  // 新草稿，不能把旧 user 再铺一遍。没有历史时才退回日志里的最后一条 user。
  const listed = Array.isArray(parts) ? parts : []
  const sentUser = listed.find((part) => part !== null && typeof part === 'object' && part.kind === 'user' && typeof part.text === 'string' && part.text !== '')
  const draft = userKnown
    ? (typeof user === 'string' ? user : '')
    : (typeof user === 'string' && user !== ''
      ? user
      : (!hasHistory && sentUser !== undefined ? sentUser.text : ''))
  const messageChunks = []
  if (draft !== '') {
    const fallbackTitle = userUnknown
      ? '用户输入（当前草稿；便签状态未知）'
      : typeof user === 'string' && user !== '' ? '用户输入（当前草稿）' : '用户输入（上次发送）'
    messageChunks.push({
      key: 'user',
      title: typeof userTitle === 'string' && userTitle !== '' ? userTitle : fallbackTitle,
      role: 'user',
      text: draft,
    })
  }

  // 历史已经包含上一次请求里那些注入。只有内容对不上（便签改了、目录变了）才补
  // 一段，并标成“预计追加”，不把同样的正文伪装成第二轮注入。
  const pendingTitle = (text) => (hasHistory ? '预计追加 · ' + text : text)
  const addPending = (key, title, text, historical = false, unique = true) => {
    if (typeof text !== 'string' || text === '') return
    // 历史兜底按正文去重；当前实际要追加的载荷（尤其记忆）不能因为「上次发过
    // 同一段」就被吞掉——用户删了旧便签又新建同正文的便签时，它确实会再发一次。
    if (unique && hasHistory && historyTexts.has(text)) return
    messageChunks.push({ key, title: historical ? title : pendingTitle(title), role: 'user', text })
  }

  // 当前磁盘 + 来源便签推演出的指令优先。历史里那条只在没有当前推演时补；
  // 两者相同 addPending 会按正文去重，不会重复铺一遍。instructionsKnown 让
  // 「推演成功但结果为空」也能压掉历史里的旧指令，不会把停用/删光后的旧正文
  // 重新伪装成这一轮要发的东西。
  if (instructions !== '' || instructionsKnown) addPending('agent-instructions', '工作区指令（AGENTS.md，按磁盘推演）', instructions)
  const runtimeText = runtimeContextText(contexts)
  let catalogPlaced = false
  for (const part of listed) {
    if (part === null || typeof part !== 'object' || typeof part.text !== 'string' || part.text === '') continue
    // 用户消息已经单独放在最前面；日志里的 user 不能再铺一遍。
    if (part.kind === 'user') continue
    // 只有拿到当前重算文本时才替换历史里的旧注入；否则保留宿主自己列出的条目，
    // 不能因为“这一轮没有新记忆”就把报文里的旧记忆凭空删掉。
    if (part.kind === 'skill-catalog' && catalogKnown) {
      addPending('skill-catalog', '技能目录（按当前开关重算）', catalog)
      catalogPlaced = true
      continue
    }
    if (part.kind === 'plastic-memory' && (memory !== '' || memoryKnown)) continue
    if (part.kind === 'runtime-context' && runtimeText !== '') continue
    // 已经用当前磁盘 + 来源便签推演过指令时，历史里那条旧 AGENTS.md 不能再补一遍。
    // instructions 非空是旧调用方的等价信号；instructionsKnown 让「推演成功但为空」
    // 也能压掉旧指令。
    if ((part.kind === 'agent-instructions' || part.kind === 'plastic-memory-instructions')
      && (instructions !== '' || instructionsKnown)) continue
    addPending(
      String(part.kind ?? part.key ?? 'part'),
      String(part.title ?? '插件注入'),
      part.text,
      true,
    )
  }
  // 新会话还没有任何 part，但技能目录是按当前快照重算出来的，仍要单独列一段。
  if (catalogKnown && !catalogPlaced) {
    addPending('skill-catalog', '技能目录（按当前开关重算）', catalog)
  }
  // 项目便签就在这份载荷里：报文必须按实发位置补上，且用当前项目状态重算。
  // 当前载荷已经过账本与预算检查，哪怕正文和上次一样也要照实追加。
  addPending('plastic-memory', '记忆便签', memory, false, false)
  addPending('runtime-context', '运行时上下文', runtimeText)

  for (const message of messageChunks) {
    segments.push({
      key: message.key,
      title: message.title,
      role: message.role,
      chars: message.text.length,
      bytes: Buffer.byteLength(message.text, 'utf8'),
      text: message.text,
    })
    chunks.push(message)
  }

  const info = request !== null && typeof request === 'object' ? request : {}
  const modelLine = info.provider !== undefined && info.provider !== '' && info.model !== undefined && info.model !== ''
    ? '\n模型：' + info.provider + '/' + info.model
    : (info.model !== undefined && info.model !== '' ? '\n模型：' + info.model : '')
  const params = []
  if (info.reasoningEffort !== undefined && info.reasoningEffort !== '') params.push('推理强度=' + info.reasoningEffort)
  if (info.temperature !== undefined && info.temperature !== null) params.push('temperature=' + info.temperature)
  if (info.maxTokens !== undefined && info.maxTokens !== null) params.push('maxTokens=' + info.maxTokens)
  if (Array.isArray(info.stop) && info.stop.length > 0) params.push('stop=' + info.stop.join('|'))
  const header = (mode === 'live' ? '上次实发' : '请求预演') + ' · ' + (session === '' ? '未指定会话' : session)
    + '\n模式：' + (mode === 'live' ? '上次实发' : '按当前状态预演')
    + modelLine
    + (params.length > 0 ? '\n参数：' + params.join(' · ') : '')
    + (info.contextWindow !== undefined && info.contextWindow !== null ? '\n上下文窗口：' + Number(info.contextWindow).toLocaleString('en-US') + ' tokens' : '')
    + (toolCount > 0 ? '\n工具：' + toolCount + ' 个' : '')
    + (hasHistory ? '\n历史：' + historical.length + ' 条此前消息' : '')
  let text = header
  for (const chunk of chunks) {
    const label = chunk.role + ' · ' + chunk.title
    text += banner(label) + chunk.text
  }
  if (draft === '') {
    text += banner('user · 本轮输入') + (userUnknown
      ? '（便签状态未知；输入框为空，这一轮的用户输入无法预演。）'
      : '（输入框还是空的；在这里输入后，这一段会实时同步。）')
  }
  text += '\n'

  const bytes = segments.reduce((sum, segment) => sum + segment.bytes, 0)
  const chars = segments.reduce((sum, segment) => sum + segment.chars, 0)
  return {
    text,
    bytes,
    chars,
    segments,
    // 报文页要按「一条消息」折叠，而不是让用户面对一个巨大的 pre。历史消息
    // 单独给出结构化的 parts（工具参数、结果、图片/文件元数据都在里面）。
    messages: historical,
    request: request === null || typeof request !== 'object' ? null : request,
    estimate: {
      // 与宿主真实 usage 分开：这是按当前拼装体积估的量级，不冒充计费数据。
      tokens: Math.max(1, Math.round(Math.max(bytes / 3.6, chars / 1.6))),
    },
  }
}
