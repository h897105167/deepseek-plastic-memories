/**
 * 透视的另一半：系统提示词之外、同样进入请求的那些部分。
 *
 * 宿主的系统提示词只由 `system-prompt/assemble` 那条瀑布装配；AGENTS.md、技能目录、
 * 运行时上下文、别的插件挂的消息都不在那条瀑布里——它们是作为 user / developer
 * 消息进入会话的（见 `dsh-agent-instructions`、`dsh-tool-skill` 的 pre-step 监听）。
 * 只看瀑布，面板就只看得见提示词的前半截。
 *
 * 这一模块把会话事件里的这些消息收成「一部分一个容器」的列表：同一来源的更新
 * （技能目录改版、指令文件变更）只保留最新那一份，顺序按请求里它们出现的先后。
 *
 * 纯函数：不读磁盘、不认识宿主，输入是会话事件数组。
 *
 * @module deepseek-plastic-memories/parts
 */

/** 一段正文在列表里的预览长度，与 inspect.mjs 保持一致。 */
const PREVIEW_CHARS = 220

/**
 * 面板上的段名。
 *
 * 用的是提示词分段的名词（工作区指令 / 技能目录 / 运行时上下文），不是内部
 * `kind`：用户看的是「这一段是什么」，不是宿主的字段名。
 */
const TITLES = {
  user: '用户消息',
  'agent-instructions': '工作区指令（AGENTS.md）',
  'plastic-memory-instructions': '工作区指令（便签临时替代）',
  'skill-catalog': '技能目录',
  'tool-registry': '工具表变更通知',
  'model-selection': '模型选择通知',
  'action-cards': '动作卡片通知',
  'time-context': '时间上下文',
  'plastic-memory': '记忆便签',
  'runtime-context': '运行时上下文',
}

/**
 * 拼接顺序。
 *
 * 一次请求里这些消息的先后是：用户自己打的字 → 工作区指令 → 技能目录 → 其它
 * 插件挂的通知 → 本插件注入的记忆 → 运行时上下文（宿主在最后补一份快照）。
 * 数值只用来排序，缺省的分到「其它插件注入」那一档。
 */
const RANKS = {
  user: 10,
  'agent-instructions': 20,
  'plastic-memory-instructions': 22,
  'skill-catalog': 30,
  'tool-registry': 40,
  'model-selection': 50,
  'action-cards': 60,
  'time-context': 70,
  'plastic-memory': 90,
  'runtime-context': 95,
}

/** 没有专门名字的来源都算「其它插件注入」，按首次出现排在有名字的之后。 */
const OTHER_RANK = 80

/**
 * 不属于这一模块的运行时上下文。
 *
 * `runtime-context` 在装配结果里本来就是按名字切好的，用那一份更准，这里不收，
 * 免得同一段正文在面板里出现两次。记忆载荷则保留：报文页在拿不到
 * `deriveMessages()` 时要靠这份日志片段显示上一次真正发出去的记忆，而预演有
 * 当前 payload 时会由 `buildWire` 按正文去重。
 */
const SKIPPED = new Set(['runtime-context'])

/**
 * 一条消息的正文。
 *
 * @param {object} message - UserMessage / DeveloperMessage。
 * @returns {string} 文本块拼起来的正文；非文本块（图片等）只留一个占位标记。
 */
export function textOf(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (block === null || typeof block !== 'object') continue
    if (typeof block.text === 'string') parts.push(block.text)
    else if (typeof block.type === 'string') parts.push('[' + block.type + ']')
  }
  return parts.join('\n')
}

/**
 * 一段正文里的指令文件条数。
 *
 * AGENTS.md 是每个文件一段 `Instructions from: <路径>`；找不到这个标记就报 0，
 * 面板据此决定要不要显示「N 个文件」。
 *
 * @param {string} text - 正文。
 * @returns {number} 文件条数。
 */
export function instructionFileCount(text) {
  const matches = String(text).match(/(?:^|\n)(?:Additional )?[Ii]nstructions from: /g)
  return matches === null ? 0 : matches.length
}

/**
 * 从一条会话事件里取「这是请求的哪一部分」。
 *
 * 只认带 `source.kind` 的消息事件：assistant、tool/result 是模型自己的产出，
 * 不是提示词。取不到来源的（旧日志）返回 null。
 *
 * @param {object} event - 会话事件。
 * @returns {{kind:string, form:string, text:string, entries:number, seq:number}|null} 一条来源记录。
 */
export function partOfEvent(event) {
  if (event === null || typeof event !== 'object') return null
  let message
  if (event.type !== 'user/message' && event.type !== 'developer/message') return null
  // user/message 的 data 就是消息本身；developer/message 是 `{ message }`。两个都
  // 按「有 source 的那个对象就是消息」判，免得宿主换一层包装就整条读不到。
  message = event.data?.source !== undefined ? event.data : event.data?.message
  if (message === undefined || message === null) return null
  const kind = message?.source?.kind
  if (typeof kind !== 'string' || kind === '' || SKIPPED.has(kind)) return null
  const text = textOf(message)
  // 目录消息自带一份结构化条目：用它比对「实时重算」和「上一次实发」的差异，
  // 比解析 `<available_skills>` 文本可靠（那层壳是给模型看的，不该被反解析）。
  const entryList = Array.isArray(message?.source?.entries)
    ? message.source.entries
      .filter((entry) => typeof entry?.name === 'string')
      .map((entry) => ({ name: entry.name, description: typeof entry.description === 'string' ? entry.description : '' }))
    : []
  const spans = Array.isArray(message?.source?.plasticMemories?.instructionSpans)
    ? message.source.plasticMemories.instructionSpans
      .filter((span) => span !== null && typeof span === 'object'
        && Number.isFinite(span.start) && Number.isFinite(span.end))
      .map((span) => ({ noteKey: String(span.noteKey ?? ''), start: Number(span.start), end: Number(span.end) }))
    : []
  return {
    kind,
    form: typeof message.source.form === 'string' ? message.source.form : '',
    text,
    spans,
    entries: Array.isArray(message?.source?.entries) ? message.source.entries.length : 0,
    entryList,
    update: message.source.update === true,
    seq: Number.isFinite(event.seq) ? event.seq : 0,
  }
}

/**
 * 把会话事件收成面板要显示的几个部分。
 *
 * 同一来源只留最新的一份：技能目录改版、指令文件被改动之后，旧的那一份在请求里
 * 已经被替换，再显示出来只会骗人。顺序按 {@link RANKS}，同一档里按首次出现的
 * 先后；没有名字的来源统一归到「其它插件注入」。
 *
 * @param {object[]} events - 会话事件数组（按 seq 升序）。
 * @param {object} [options]
 * @param {number} [options.previewChars] - 预览长度。
 * @returns {object[]} `[{ key, kind, title, form, chars, bytes, preview, text, count, seq, files }]`。
 */
export function collectParts(events, { previewChars = PREVIEW_CHARS } = {}) {
  const byKey = new Map()
  const order = []
  for (const event of Array.isArray(events) ? events : []) {
    const part = partOfEvent(event)
    if (part === null) continue
    const existing = byKey.get(part.kind)
    if (existing === undefined) {
      order.push(part.kind)
      byKey.set(part.kind, { ...part, count: 1, lastSeq: part.seq })
      continue
    }
    // 后来的同一来源替换正文，但保留首次出现的位置：拼接顺序是这一部分在请求里
    // 的位置，不是它最后一次更新的位置。lastSeq 单独记最后一次出现，用来判断
    // 「基线」与「临时替代」谁才是当前生效的那一份。
    existing.text = part.text
    existing.spans = part.spans
    existing.form = part.form
    existing.entries = part.entries
    existing.entryList = part.entryList
    existing.update = part.update
    existing.count += 1
    existing.lastSeq = part.seq
  }

  const rows = []
  for (const kind of order) {
    const part = byKey.get(kind)
    const text = part.text
    rows.push({
      key: kind,
      kind,
      title: TITLES[kind] ?? '插件注入（' + kind + '）',
      form: part.form,
      chars: text.length,
      bytes: Buffer.byteLength(text, 'utf8'),
      preview: text.length > previewChars ? text.slice(0, previewChars) + '…' : text,
      text,
      spans: Array.isArray(part.spans) ? part.spans : [],
      count: part.count,
      seq: part.seq,
      lastSeq: part.lastSeq === undefined ? part.seq : part.lastSeq,
      files: kind === 'agent-instructions' ? instructionFileCount(text) : 0,
      entries: part.entries,
      entryList: part.entryList,
      update: part.update,
      rank: RANKS[kind] ?? OTHER_RANK,
    })
  }
  rows.sort((left, right) => left.rank - right.rank || left.seq - right.seq)
  return rows
}

/**
 * 请求里的工具声明。
 *
 * 工具不写在系统提示词里：它们以 `tools` 参数随请求发出去，所以透视只看瀑布时
 * 这一大块是缺的。这里按名字列出来，附一句说明与参数表的字节数——够让人确认
 * 「这一轮模型手上有哪些工具」，又不把整份 JSON Schema 铺在面板上。
 *
 * @param {object} service - 宿主的 tools 服务（`ctx.tools`）。
 * @param {object} [scope] - 要看的那个 agent。宿主的工具表按作用域合并，不传就看
 *   没有作用域的那一层——在会话里只会漏掉真正发出去的那些工具，所以调用方必须传。
 * @param {object} [options]
 * @param {boolean} [options.full] - 额外生成可直接入报文的 JSON Schema；面板列表不用。
 * @returns {object|null} `{ count, chars, bytes, schemaBytes, text, preview, json? }`；没有工具时 null。
 */
export function toolPartOf(service, scope, options = {}) {
  if (service === undefined || service === null || typeof service.getAll !== 'function') return null
  let rows
  try {
    rows = service.getAll(scope)
  } catch {
    // 没有活动 root、或同名工具在两个作用域里打架时宿主会抛错。透视不该因此失败。
    return null
  }
  if (!Array.isArray(rows)) return null
  if (rows.length === 0) {
    // 成功读到空工具表与「读不到工具表」是两件事：前者要明确告诉预演
    // 「这一轮是 0 个」，不能保留上一条请求的旧数量。
    return { count: 0, chars: 0, bytes: 0, schemaBytes: 0, text: '', entries: [], preview: '' }
  }
  const lines = []
  const entries = []
  const definitions = []
  let schemaBytes = 0
  let offset = 0
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    const name = String(row.name ?? '')
    if (name === '') continue
    const description = String(row.description ?? '').replace(/\s+/g, ' ').trim()
    const line = '- ' + name + '：' + description
    // 工具卡在面板里是整块文本；定位要精确到某一行，就把每行在 text 里的
    // UTF-16 左闭右开区间记下来。重名工具各留一条，由客户端判断是否唯一。
    const start = offset
    lines.push(line)
    offset += line.length
    entries.push({ name, start, end: offset })
    offset += 1
    let parameters = row.parameters ?? {}
    try {
      schemaBytes += Buffer.byteLength(JSON.stringify(parameters), 'utf8')
      // 只保留真正随请求发出去的三项；宿主内部字段（handler、scope 等）不进报文。
      definitions.push({ name, ...(description === '' ? {} : { description }), parameters })
    } catch {
      // 参数表里出现循环引用之类的东西时不计入；一个工具少算几个字节不影响结论。
      parameters = {}
      definitions.push({ name, parameters })
    }
  }
  if (lines.length === 0) return null
  const text = lines.join('\n')
  let json = null
  if (options.full === true) {
    try {
      json = JSON.stringify(definitions, null, 2)
    } catch {
      json = null
    }
  }
  return {
    count: lines.length,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    schemaBytes,
    text,
    entries,
    preview: text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS) + '…' : text,
    ...(json === null ? {} : { json }),
  }
}

/**
 * 从一次真实请求的 `request/header.tools` 还原工具声明。
 *
 * 工具表会随着模型、开关和步骤变化；「上次实发」不能拿当前工具表冒充当时那份。
 * 头里的条目可能已经是 `{ name, description, parameters }`，也可能套着 OpenAI 的
 * `{ type: 'function', function: {...} }`，两种都认。
 *
 * @param {object[]} definitions - 请求头里的工具数组。
 * @param {object} [options] - 与 {@link toolPartOf} 相同。
 * @returns {object|null} 工具卡。
 */
export function toolPartFromDefinitions(definitions, options = {}) {
  if (!Array.isArray(definitions) || definitions.length === 0) return null
  const rows = []
  for (const definition of definitions) {
    if (definition === null || typeof definition !== 'object') continue
    const row = definition.function !== null && typeof definition.function === 'object'
      ? definition.function
      : definition
    if (typeof row.name === 'string' && row.name !== '') rows.push(row)
  }
  if (rows.length === 0) return null
  return toolPartOf({ getAll: () => rows }, null, options)
}

/**
 * 技能目录里一条说明的长度上限。
 *
 * 宿主默认 500；配置可以改，但透视读不到那份配置。所以已经有实发记录的名字直接
 * 沿用它当时那条说明（宿主自己截过、逃过），只有新出现的技能才按这个值截。
 */
const CATALOG_DESCRIPTION_MAX = 500

/**
 * 这条技能会不会出现在模型看到的目录里。
 *
 * `modelInvocable` 在 `invocation` 里；被本插件的门控遮蔽掉的技能，宿主返回的是
 * 一条 `modelInvocable: false` 的同名条目，正好在这里被滤掉。
 *
 * @param {object} skill - `ctx.skills.snapshot()` 里的 SkillSummary。
 * @returns {boolean} 是否对模型可见。
 */
function modelVisible(skill) {
  const policy = skill?.invocation
  if (policy !== null && policy !== undefined && typeof policy.modelInvocable === 'boolean') return policy.modelInvocable
  return skill?.modelInvocable !== false
}

/** 与宿主同一套转义：目录行是模型要读的伪 XML，正文里的尖括号不能穿透。 */
function escapeCatalog(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** 与宿主同一套压缩：所有空白压成一个空格，超长截断并以 `...` 收尾。 */
function catalogDescription(value) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim()
  return normalized.length <= CATALOG_DESCRIPTION_MAX
    ? normalized
    : normalized.slice(0, CATALOG_DESCRIPTION_MAX - 3) + '...'
}

/**
 * 按当前开关重算的 `<available_skills>` 块。
 *
 * 宿主只在 `agent/pre-step` 里重发目录，开关本身不会触发一次步骤——面板若只显示
 * 会话日志里那一份，开关看起来就像没生效。这里拿宿主的技能快照（已经过本插件的
 * 门控合并）重算一份，下一次请求就会是这个样子。
 *
 * 说明文字优先沿用上一次实发的那一条：宿主可能按配置改过长度上限，重截一遍只会
 * 让两边对不上。只有新出现的技能才现截。
 *
 * @param {object[]} skills - `snapshot.skills`。
 * @param {object[]} [sent] - 上一次实发目录的 entries（`{ name, description }`）。
 * @returns {{count:number, chars:number, bytes:number, text:string, entries:object[], added:string[], removed:string[], same:boolean}}
 */
export function liveCatalog(skills, sent = []) {
  const known = new Map()
  for (const entry of Array.isArray(sent) ? sent : []) {
    if (typeof entry?.name === 'string' && typeof entry?.description === 'string') known.set(entry.name, entry.description)
  }
  const entries = []
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (typeof skill?.name !== 'string' || skill.name === '' || !modelVisible(skill)) continue
    const previous = known.get(skill.name)
    entries.push({ name: skill.name, description: typeof previous === 'string' ? previous : catalogDescription(skill.description) })
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))

  const head = '<available_skills>\n'
  const lines = []
  const spans = []
  let offset = head.length
  for (const entry of entries) {
    const line = '- `' + entry.name + '`: ' + escapeCatalog(entry.description)
    spans.push({ name: entry.name, start: offset, end: offset + line.length })
    lines.push(line)
    offset += line.length + 1
  }
  const text = head + lines.join('\n') + (lines.length === 0 ? '' : '\n') + '</available_skills>'

  const liveNames = new Set(entries.map((entry) => entry.name))
  const sentNames = new Set(known.keys())
  const added = entries.filter((entry) => !sentNames.has(entry.name)).map((entry) => entry.name)
  const removed = [...sentNames].filter((name) => !liveNames.has(name)).sort()
  const same = added.length === 0 && removed.length === 0
    && entries.every((entry, index) => {
      const previous = sent[index]
      return previous !== undefined && previous.name === entry.name && previous.description === entry.description
    })

  return {
    count: entries.length,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    text,
    entries: spans,
    added,
    removed,
    same,
  }
}
