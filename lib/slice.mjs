/**
 * 把一段提示词正文切成「便签建议」。
 *
 * 这个模块只做纯函数变换：不认宿主、不碰磁盘、不写任何状态。面板拿到建议后由
 * 用户确认，确认了才走正常的 createNote 落库。所以切分逻辑错了顶多是建议不好用，
 * 不会污染记忆库。
 *
 * 切分分三层，顺序不能颠倒：
 *
 * 1. 结构层：按空行、代码块、标题、列表项切——这些是作者已经写好的边界，不该被
 *    算法重新发明。代码块整体保留，因为切开就没法读了。
 * 2. 长度层：单块超过上限时按句末切，兜底处理「一整段没有任何换行」的长文。
 * 3. 合并层：过短的碎片并回上一条，避免切出一堆「例如：」这样的半句。
 *
 * @module deepseek-plastic-memories/slice
 */

/** 代码围栏的开头或结尾。 */
const FENCE = /^\s*(`{3,}|~{3,})/

/** 顶层列表项：行首无缩进，后接 -、*、+、• 或 1. / 1)。 */
const ITEM = /^(\s*)(?:[-*+•]|\d+[.)])\s+/

/** Markdown 标题；只认行首，且不吃掉后续行。 */
const HEADING = /^[ \t]{0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/m

/** 句末标点；中英文混排都要认。 */
const SENTENCE_END = '。！？!?；;'

/** 短于这个长度的块会被并回上一条（列表项除外）。 */
const MIN_CHARS = 30

/**
 * 去掉行内 markdown 标记，只留可读文本。
 *
 * 标题是给用户认的，不是给模型看的，所以这里可以放心地把标记剥掉；正文一个字符
 * 都不改。
 *
 * @param {string} text - 原始行内文本。
 * @returns {string} 去掉 `**`、反引号、链接语法后的文本。
 */
export function stripInline(text) {
  return String(text ?? '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 截断到指定长度，超出时补省略号。
 *
 * @param {string} text - 文本。
 * @param {number} limit - 上限（字符）。
 * @returns {string} 截断结果。
 */
export function clip(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return value.slice(0, Math.max(1, limit - 1)) + '…'
}

/**
 * 结构层：按空行与代码围栏切块。
 *
 * 围栏内部就算有空行也不切；围栏本身随它所属的块一起走，不单独成块。
 *
 * @param {string} text - 正文。
 * @returns {string[]} 块列表。
 */
export function splitBlocks(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const blocks = []
  let buffer = []
  let fence = null

  const flush = () => {
    if (buffer.length === 0) return
    const block = buffer.join('\n').trim()
    buffer = []
    if (block !== '') blocks.push(block)
  }

  for (const line of lines) {
    const marker = line.match(FENCE)
    if (fence !== null) {
      buffer.push(line)
      if (marker !== null && marker[1][0] === fence[0] && marker[1].length >= fence.length) {
        fence = null
        flush()
      }
      continue
    }
    if (marker !== null) {
      flush()
      fence = marker[1]
      buffer.push(line)
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    buffer.push(line)
  }
  flush()
  return blocks
}

/**
 * 把含多个顶层列表项的块拆成一项一块。
 *
 * 嵌套行跟随它所属的项，不单独成块——一条列表项经常是「标题行 + 缩进说明」，
 * 拆开就没意义了。
 *
 * @param {string} block - 一个块。
 * @returns {string[]} 拆分结果。
 */
export function splitList(block) {
  const lines = block.split('\n')
  const starts = []
  lines.forEach((line, index) => {
    const match = line.match(ITEM)
    if (match !== null && match[1] === '') starts.push(index)
  })
  if (starts.length < 2) return [block]

  const out = []
  const head = lines.slice(0, starts[0]).join('\n').trim()
  if (head !== '') out.push(head)
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length
    const item = lines.slice(start, end).join('\n').trim()
    if (item !== '') out.push(item)
  }
  return out
}

/**
 * 长度层：把超长块按句末切开，再合并成不超过上限的片段。
 *
 * 纯中文长句没有空格，按字符扫描比正则更可靠；英文的句点后面通常带空格，切点
 * 位置不会吃掉下一个词的首字母。
 *
 * @param {string} block - 一个块。
 * @param {number} maxChars - 单块上限。
 * @returns {string[]} 片段列表。
 */
export function splitLong(block, maxChars) {
  if (block.length <= maxChars) return [block]

  const sentences = []
  for (const line of block.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let buffer = ''
    for (const char of trimmed) {
      buffer += char
      if (SENTENCE_END.includes(char)) {
        sentences.push(buffer)
        buffer = ''
      }
    }
    if (buffer.trim() !== '') sentences.push(buffer)
  }

  const out = []
  let current = ''
  for (const sentence of sentences) {
    if (current !== '' && current.length + sentence.length > maxChars) {
      out.push(current.trim())
      current = ''
    }
    current += sentence
    // 单句本身就超上限时按上限硬切，否则它会永远留在 current 里。
    while (current.length > maxChars) {
      out.push(current.slice(0, maxChars).trim())
      current = current.slice(maxChars)
    }
  }
  if (current.trim() !== '') out.push(current.trim())
  return out.filter((part) => part !== '')
}

/**
 * 合并层：过短的块并回上一条。
 *
 * 列表项不参与合并——并列条款本来就是短句，合并会把它们揉成一段。
 *
 * @param {string[]} blocks - 块列表。
 * @returns {string[]} 合并结果。
 */
export function mergeShort(blocks) {
  const out = []
  for (const block of blocks) {
    const isItem = ITEM.test(block)
    const previous = out.length === 0 ? undefined : out[out.length - 1]
    const previousIsItem = previous === undefined ? false : ITEM.test(previous)
    if (previous !== undefined && !isItem && !previousIsItem && block.length < MIN_CHARS) {
      out[out.length - 1] = previous + '\n' + block
      continue
    }
    out.push(block)
  }
  return out
}

/**
 * 为一块内容起一个标题。
 *
 * 优先级：markdown 标题 → 列表项的正文开头 → 首句 → 「段落 N」。标题只用于面板
 * 识别，注入时一个字符都不会进提示词。
 *
 * @param {string} block - 块内容。
 * @param {number} index - 在第几块（从 0 开始），用于兜底标题。
 * @returns {string} 标题。
 */
export function titleOf(block, index = 0) {
  const heading = block.match(HEADING)
  if (heading !== null) return clip(stripInline(heading[2]), 40)

  const item = block.match(ITEM)
  const source = item === null ? block : block.slice(item[0].length)
  const firstLine = source.split('\n')[0] ?? ''
  const sentence = firstLine.split(new RegExp('(?<=[。！？.!?])')).filter((part) => part.trim() !== '')[0] ?? firstLine
  const title = stripInline(sentence)
  return title === '' ? '段落 ' + String(index + 1) : clip(title, 28)
}

/**
 * 切一段正文，产出便签建议。
 *
 * @param {string} text - 正文。
 * @param {object} [options]
 * @param {number} [options.maxChars] - 单条便签的软上限，默认 300。
 * @param {number} [options.limit] - 最多返回多少条，防止一段十万字把面板撑爆。
 * @returns {Array<{title: string, body: string, chars: number}>} 建议列表。
 */
export function proposeNotes(text, { maxChars = 300, limit = 60 } = {}) {
  const source = String(text ?? '').trim()
  if (source === '') return []

  const structural = []
  for (const block of splitBlocks(source)) {
    for (const part of splitList(block)) structural.push(part)
  }

  const sized = []
  for (const block of structural) {
    for (const part of splitLong(block, maxChars)) sized.push(part)
  }

  const merged = mergeShort(sized)
  return merged.slice(0, limit).map((body, index) => ({
    title: titleOf(body, index),
    body,
    chars: body.length,
  }))
}
