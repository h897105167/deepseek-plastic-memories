/**
 * 请求概要：从会话日志里读「上一次真实请求」的模型与参数。
 *
 * 报文页过去只有一个巨大的纯文本。宿主的 `request/header` / `request/context`
 * 事件其实已经记下了 provider、model、上下文窗口和工具表；`assistant/message`
 * 还带 usage。这里只做只读折叠，不猜配置、不调用模型。
 *
 * @module deepseek-plastic-memories/request-info
 */

/**
 * 数字或 null。
 *
 * @param {unknown} value - 原值。
 * @returns {number|null} 数字。
 */
function numberOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

/**
 * 任意有限数字或 null（temperature 可以是 0）。
 *
 * @param {unknown} value - 原值。
 * @returns {number|null} 数字。
 */
function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * 字符串或空串。
 *
 * @param {unknown} value - 原值。
 * @returns {string} 字符串。
 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * token 数：允许 0，拒绝负数与非数字。
 *
 * @param {unknown} value - 原值。
 * @returns {number|null} 非负整数或 null。
 */
function tokenNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

/**
 * 从一条 usage 对象里取三个计数。
 *
 * 空对象、全空字段都不算「有实测用量」，不能拿它覆盖前一条有效记录。
 * 旧日志可能只有 promptTokens / completionTokens，也一并认。
 *
 * @param {unknown} value - usage 对象。
 * @returns {{inputTokens: number|null, outputTokens: number|null, totalTokens: number|null}|null} 用量。
 */
function usageOf(value) {
  if (value === null || typeof value !== 'object') return null
  const inputTokens = tokenNumber(value.inputTokens ?? value.promptTokens)
  const outputTokens = tokenNumber(value.outputTokens ?? value.completionTokens)
  let totalTokens = tokenNumber(value.totalTokens)
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens
  }
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null
  return { inputTokens, outputTokens, totalTokens }
}

/**
 * 从会话日志折出请求概要。
 *
 * `strict` 用于「上次实发」：只读记录下来的 request/header，不拿当前模型或后来的
 * model/selection 兜底。普通预演才允许用当前选中项补齐缺失字段。
 *
 * @param {object[]} events - 会话事件。
 * @param {object} [fallback] - 当前 agent.model.current() 的结果。
 * @param {object} [options] - `{ strict: boolean }`。
 * @returns {object} 请求概要。
 */
export function latestRequestInfo(events, fallback = {}, options = {}) {
  const strict = options.strict === true
  let header = null
  let headerSeq = 0
  let context = null
  let usage = null
  let selection = null
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'request/header') {
      const value = event.data?.header ?? event.data
      if (value !== null && typeof value === 'object') {
        // request/header 是一条真实请求的起点。换请求时先清掉上一条的
        // context / usage，否则「新模型 + 旧窗口 + 旧用量」会被拼成一条
        // 根本不存在的请求。
        header = value
        headerSeq = Number(event.seq) || 0
        context = null
        usage = null
      }
      continue
    }
    if (event.type === 'request/context') {
      const value = event.data
      if (value !== null && typeof value === 'object') context = value
      continue
    }
    if (event.type === 'assistant/message') {
      // 宿主把 usage 挂在 message 下面；旧日志偶尔放在 data.usage，两个都认。
      // 空对象不能覆盖前一条有效用量。
      const parsed = usageOf(event.data?.message?.usage) ?? usageOf(event.data?.usage)
      if (parsed !== null) usage = parsed
      continue
    }
    if (!strict && (event.type === 'model/selection' || event.type === 'model-selection')) {
      const value = event.data?.selection ?? event.data
      if (value !== null && typeof value === 'object') selection = value
    }
  }

  const config = header?.config !== null && typeof header?.config === 'object' ? header.config : {}
  const tools = Array.isArray(header?.tools) ? header.tools : null
  const headerProvider = stringOf(config.provider)
  const contextProvider = stringOf(context?.provider)
  const selectionProvider = stringOf(selection?.provider)
  const fallbackProvider = stringOf(fallback?.provider)
  const headerModel = stringOf(config.model)
  const contextModel = stringOf(context?.model)
  const selectionModel = stringOf(selection?.model)
  const fallbackModel = stringOf(fallback?.model)
  // 当前选中的模型优先于日志里的历史请求：用户刚切了模型、还没发下一条时，
  // 「发送」页必须显示马上要用的那个，而不是上一条 request/header 里的旧值。
  // 当前选不到时才退回历史 header / context / selection。
  // 「上次实发」的 strict 模式反过来：只认这条 header，缺失就留空。
  const provider = strict ? headerProvider : (fallbackProvider || headerProvider || contextProvider || selectionProvider)
  const model = strict ? headerModel : (fallbackModel || headerModel || contextModel || selectionModel)
  const origin = strict
    ? (header !== null ? 'request' : 'none')
    : fallbackProvider !== '' || fallbackModel !== ''
      ? 'current'
      : header !== null || context !== null
        ? 'request'
        : selectionProvider !== '' || selectionModel !== '' ? 'selection' : 'none'
  const reasoningEffort = strict
    ? stringOf(config.reasoningEffort)
    : stringOf(fallback?.reasoningEffort)
      || stringOf(config.reasoningEffort)
      || stringOf(context?.reasoningEffort)
      || stringOf(selection?.reasoningEffort)
  const stop = Array.isArray(config.stop)
    ? config.stop.map((entry) => String(entry)).filter((entry) => entry !== '')
    : typeof config.stop === 'string' && config.stop !== '' ? [config.stop] : []

  return {
    provider,
    model,
    origin,
    reasoningEffort,
    temperature: finiteNumber(config.temperature),
    maxTokens: numberOrNull(config.maxTokens),
    stop,
    contextWindow: numberOrNull(context?.contextWindow),
    reason: stringOf(context?.reason),
    series: stringOf(context?.series),
    toolCount: tools === null ? null : tools.length,
    toolNames: tools === null ? [] : tools.map((tool) => stringOf(tool?.name)).filter((name) => name !== ''),
    tools: tools === null ? [] : tools,
    usage,
    seq: headerSeq,
  }
}

/**
 * 粗略 token 估算：中文约 1 字 1 token，英文约 4 字符 1 token。
 *
 * 只用于面板上的量级提示；真实计费与上下文占用以宿主返回的 usage 为准。
 *
 * @param {number} bytes - UTF-8 字节数。
 * @param {number} chars - 字符数。
 * @returns {number} 估算 token。
 */
export function estimateTokens(bytes, chars) {
  const byteValue = Number(bytes) || 0
  const charValue = Number(chars) || 0
  if (byteValue <= 0 && charValue <= 0) return 0
  // 以字节为主：英文 1 token ≈ 4 字节，中文 1 token ≈ 3 字节；取 3.6 折中。
  return Math.max(1, Math.round(Math.max(byteValue / 3.6, charValue / 1.6)))
}
