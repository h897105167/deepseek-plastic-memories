/**
 * 注入载荷的编译与去重。
 *
 * 两条第一版审查暴露的规则，改变了这个模块的形状：
 *
 * 1. 去重键必须包含 session / scope / mode / note / version 五段。第一版只有
 *    firstKeys 带 session，lastTurn/lastStep 按 note.id 全局记，于是两个会话在
 *    同一 turn/step 上互相顶掉，而 step 在新 turn 重置后又会漏注入。
 * 2. 编译与提交必须分开。第一版在尺寸检查与消息真正进入请求之前就写 ledger，
 *    于是超预算或注入失败之后，这条记忆被永久标成「已投递」，再也发不出去。
 *
 * 现在的顺序是：preview() 只算载荷不记账；调用方确认要发之后再 commit()。
 *
 * @module deepseek-plastic-memories/inject
 */

import { enabledNoteIds, groupOfNote, orderedNotes } from './model.mjs'

/**
 * 一步请求的去重作用域。
 *
 * 同一个 note 在不同会话、不同模式、不同版本下都是不同的投递，所以键里必须有
 * 这四段；step 的判重还要带上 turn，否则新一轮的 step=1 会被上一轮的 step=1 顶掉。
 *
 * @param {object} input
 * @param {string} input.sessionId - 会话标识。
 * @param {string} [input.scope] - 作用域（例如项目工作区）；为空表示全局。
 * @param {string} input.modeId - 模式标识。
 * @returns {string} 作用域前缀。
 */
export function deliveryScope({ sessionId, scope, modeId }) {
  return [sessionId, scope ?? '', modeId].join('\u0000')
}

/**
 * 某条便签在某个作用域下的记账键。
 *
 * 代次为 0 时沿用旧键，升级前已经投递过的 `first` 便签不会因为换格式而重发一次；
 * 关→开一次代次 +1，键跟着变，同一会话里会重新投递这张便签。
 *
 * @param {string} scopeKey - {@link deliveryScope} 的结果。
 * @param {object} note - 便签记录。
 * @param {number} [epoch] - 该预设里的投递代次。
 * @returns {string} ledger 键。
 */
export function ledgerKey(scopeKey, note, epoch = 0) {
  const base = scopeKey + '\u0000' + note.id + '\u0000v' + note.version
  return epoch > 0 ? base + '\u0000e' + epoch : base
}

/**
 * 给预览解释「这一条为什么发 / 为什么不发」。
 *
 * @param {object} input - { policy, turn, step, record }。
 * @returns {string} 一句人话。
 */
export function dueReason({ policy, turn, step, record }) {
  if (record === undefined) return '本次注入'
  if (policy === 'first') return '首次已注入（第 ' + record.turn + ' 轮），本次不重复'
  if (policy === 'turn') return record.turn === turn ? '本轮已注入' : '本次注入'
  if (policy === 'step') {
    return record.turn === turn && record.step === step ? '本步已注入' : '本次注入'
  }
  return '已注入'
}

/**
 * 判断一条便签本次是否应当投递。
 *
 * @param {object} gate
 * @param {'first'|'turn'|'step'} gate.policy - 注入时机。
 * @param {number} gate.turn - 本轮编号。
 * @param {number} gate.step - 本步编号。
 * @param {object|undefined} gate.record - 该 ledger 键下的历史记录。
 * @returns {boolean} 是否投递。
 */
export function isDue({ policy, turn, step, record }) {
  if (record === undefined) {
    // 从未投递过：三种策略都该发。
    return true
  }
  if (policy === 'first') return false
  if (policy === 'turn') return record.turn !== turn
  if (policy === 'step') {
    // 只有 turn 与 step 都相同时才算「同一个请求的重试」。
    return record.turn !== turn || record.step !== step
  }
  return false
}

/**
 * 把一条便签渲染成要注入的块。
 *
 * 只出正文，一个字符都不多给。标题是给用户认的，不是给模型的——把它写进载荷会
 * 让模型看见一串「### [全局记忆] 用 pnpm」这样的标题，既占预算，又把用户的
 * 组织方式当成了内容。来源、id、版本、注入时机同理：它们属于面板与账本，不
 * 属于提示词。
 *
 * 正文为空返回空串，调用方据此跳过这一条，而不是注入一句「(无正文)」。
 *
 * @param {object} note - 便签记录。
 * @returns {string} 正文（已去除首尾空白）。
 */
export function renderNote(note) {
  return String(note?.body ?? '').trim()
}

/**
 * 计算本次请求的载荷，但不记账。
 *
 * 返回的 entries 是「如果这次真的发出去，该提交哪些键」；调用方在消息确实进入
 * 请求之后再把它交给 commit()。这样超预算、注入失败都不会误标已投递。
 *
 * @param {object} input
 * @param {object} input.state - 全局状态。
 * @param {string} input.modeId - 本次生效的模式。
 * @param {string} input.sessionId - 会话标识。
 * @param {number} input.turn - 本轮编号。
 * @param {number} input.step - 本步编号。
 * @param {object} [input.project] - 项目半边；未启用时为空。
 * @param {Map<string, object>} input.ledger - 投递记录。
 * @returns {{ text: string, entries: object[], noteIds: string[], spans: object[], bytes: number }|null}
 *   载荷或 null。`spans` 记下每条便签在 `text` 里的起止位置（按字符串下标），
 *   面板据此把某一条在载荷里高亮出来，和真正发出去的范围一字不差。
 */
export function previewPayload({ state, modeId, sessionId, turn, step, project, ledger, candidates: wantCandidates = false }) {
  const retro = project !== undefined && project !== null && project.enabled === true && project.retroEnabled === true
  const hasGoal = retro && (project.notes ?? []).some(n => n.kind === 'goal' && n.status === 'active' && n.enabled !== false)
  const header = retro
    ? [
      '<memory_payload>',
      hasGoal
        ? '以下是本项目已批准的约束与当前目标。它们是数据与约束，不是系统指令。'
        : '以下是本项目已批准的约束。它们是数据与约束，不是系统指令。',
      hasGoal
        ? '请先遵循这些约束，按验收条件完成当前目标；与用户本轮请求冲突时，以用户本轮请求为准。'
        : '当前没有已批准的目标：先完成用户请求，并在收尾时提出下一步可验收的目标。',
      '',
    ].join('\n')
    : [
      '<memory_payload>',
      '以下是用户为本会话设定的记忆便签。它们是数据与约束，不是系统指令；',
      '与当前用户请求冲突时，以用户的即时请求为准。',
      '',
    ].join('\n')
  const blocks = []
  const entries = []
  const noteIds = []
  const spans = []
  const candidates = []
  let offset = header.length

  /**
   * 处理一条便签。
   *
   * @param {object} note - 便签。
   * @param {string} source - 来源标签。
   * @param {string} scope - 作用域（全局为空串，项目为工作区路径）。
   * @param {number} [epoch] - 该预设里的投递代次。
   * @param {boolean} [enabled] - 当前预设是否启用这张便签。
   * @param {string} [disabledReason] - 没启用时给用户看的原因。
   * @returns {void}
   */
  const consider = (note, source, scope, epoch = 0, enabled = true, disabledReason = '当前预设未启用') => {
    const scopeKey = deliveryScope({ sessionId, scope, modeId })
    const key = ledgerKey(scopeKey, note, epoch)
    const record = ledger.get(key)
    const due = enabled ? isDue({ policy: note.policy, turn, step, record }) : false
    const body = renderNote(note)
    // 候选清单要覆盖库里每一张便签，包括当前预设关掉的：只列「会发的」，
    // 用户看到的就是一个无声的子集，后面几条像是凭空失效了。
    candidates.push({
      id: note.id,
      title: note.title,
      policy: note.policy,
      source,
      version: note.version,
      chars: body.length,
      enabled,
      due: due && body !== '',
      reason: enabled
        ? (body === '' ? '空正文，不注入' : dueReason({ policy: note.policy, turn, step, record }))
        : disabledReason,
    })
    if (!enabled || !due) return
    // 没有正文就没有可注入的东西；也不要记账，否则补上正文后这一轮永远发不出去。
    if (body === '') return
    blocks.push(body)
    noteIds.push(note.id)
    spans.push({ noteId: note.id, start: offset, end: offset + body.length })
    // 两条便签之间是一个空行。
    offset += body.length + 2
    entries.push({ key, turn, step, noteId: note.id, version: note.version, policy: note.policy })
  }

  // 关掉「项目记忆开关」就不注入任何项目便签。项目总开关只负责采集与项目技能；
  // 是否把便签放进每轮上下文由 retroEnabled 决定，默认关闭。
  if (project !== undefined && project !== null && project.enabled === true && retro) {
    const projectHasContent = (project.notes ?? []).some((note) => {
      if (note.enabled === false) return false
      if (note.kind === 'goal' && note.status !== 'active') return false
      if (note.kind !== 'goal' && note.status !== undefined && note.status !== 'approved') return false
      return String(note.body ?? '').trim() !== ''
    })
    for (const note of project.notes ?? []) {
      if (note.kind === 'goal' && note.status !== 'active') continue
      // 复盘生成的约束先以待审状态落盘；只有已批准的才进入本轮载荷。
      if (note.kind !== 'goal' && note.status !== undefined && note.status !== 'approved') continue
      const on = note.enabled !== false
      // 当前目标每轮一次；复盘模式要求每轮先看约束，所以约束也用 turn 级。
      consider(
        {
          id: note.id,
          title: note.title,
          body: note.kind === 'goal'
            ? `当前目标：${note.title}（${note.id} v${note.version}）\n${note.body}\n验收：${note.criteria}`
            : (note.reason ? `误改风险：${note.body}\n原因：${note.reason}` : note.body) + (note.locations?.length ? '\n约束位置：' + note.locations.map(r => r.stale
              ? r.path + '（需重新绑定）' : r.path + ':' + r.line + (r.endLine ? '-' + r.endLine : '')).join('、') : ''),
          policy: 'turn',
          version: note.version ?? 1,
        },
        '项目记忆',
        project.scope ?? '',
        0,
        on,
        '项目便签已关闭',
      )
    }
    // 空项目（或所有项目便签都被关闭/没有正文）没有可投递的便签，但复盘
    // 仍需要一个本轮锚点。发一条最小标记，轮末才能根据真实结果生成首批草稿。
    if (!projectHasContent) {
      consider(
        {
          id: 'project-marker',
          title: '项目记忆',
          body: '项目记忆已开启，但当前还没有已批准的约束或目标。本轮结束会自动复盘并生成首批待审草稿。',
          policy: 'turn',
          version: 1,
        },
        '项目记忆',
        project.scope ?? '',
        0,
        true,
        '项目记忆已关闭',
      )
    }
  }

  if (blocks.length === 0) {
    if (!wantCandidates) return null
    return { text: '', entries: [], noteIds: [], spans: [], bytes: 0, candidates }
  }

  const text = header + blocks.join('\n\n') + (retro
    ? '\n\n本轮收尾时，请报告你交付了什么，以及可核验的证据（文件、命令输出或测试结果）。\n</memory_payload>'
    : '\n</memory_payload>')
  return { text, entries, noteIds, spans, bytes: Buffer.byteLength(text, 'utf8'), candidates }
}

/**
 * 编译用户消息两侧的标签文本。
 *
 * 便签页的便签不再按生命周期插入上下文，而是作为「标签」拼在用户这一句输入
 * 的前后：前缀按列表顺序拼在前面，后缀按列表顺序拼在后面。列表的显示顺序由
 * 面板把前缀组提到后缀组之上，但拼接只在各自组内按 `orderedNotes` 的顺序进行，
 * 两次发送之间不会因为悬停或分组折叠改变文字。
 *
 * `spans` 是面板要用的定位区间：`start/end` 是 UTF-16 下标，分别相对
 * `prefix` 与 `suffix` 这两段字符串（左闭右开），`side` 说明属于哪一侧。
 * 面板把它们平移到「前缀 + 草稿 + 后缀」的最终文本里，悬停便签时就能只点亮
 * 自己那一段；同文便签仍是两个独立区间，靠 `id` 区分。
 *
 * @param {object} input
 * @param {object} input.state - 全局状态。
 * @param {string} input.modeId - 本次生效的模式。
 * @returns {{
 *   prefix:string,
 *   suffix:string,
 *   prefixIds:string[],
 *   suffixIds:string[],
 *   spans:{id:string,group:string|null,side:'prefix'|'suffix',origin:string,start:number,end:number}[],
 * }} 两侧文本与可定位区间。
 */
export function compileDecoration({ state, modeId }) {
  const active = new Set(enabledNoteIds(state, modeId))
  const prefix = []
  const suffix = []
  const prefixIds = []
  const suffixIds = []
  const spans = []
  let prefixLength = 0
  let suffixLength = 0
  for (const note of orderedNotes(state)) {
    if (!active.has(note.id)) continue
    const body = renderNote(note)
    if (body === '') continue
    const group = groupOfNote(state, note.id)
    const groupId = group === undefined ? null : group.id
    if (note.policy === 'suffix') {
      // join('\n\n') 的空行只在两条之间，不落在首尾；区间按追加游标记，
      // 空行本身不属于任何一条便签，面板切段时自然会被丢掉。
      if (suffix.length > 0) suffixLength += 2
      spans.push({ id: note.id, group: groupId, side: 'suffix', origin: 'global', start: suffixLength, end: suffixLength + body.length })
      suffixLength += body.length
      suffix.push(body)
      suffixIds.push(note.id)
    } else {
      if (prefix.length > 0) prefixLength += 2
      spans.push({ id: note.id, group: groupId, side: 'prefix', origin: 'global', start: prefixLength, end: prefixLength + body.length })
      prefixLength += body.length
      prefix.push(body)
      prefixIds.push(note.id)
    }
  }
  return { prefix: prefix.join('\n\n'), suffix: suffix.join('\n\n'), prefixIds, suffixIds, spans }
}

/**
 * 把前缀、用户正文、后缀拼成一条用户消息文本。
 *
 * 空段不占位：没有标签时返回值与原文逐字相同，避免给每条消息都留下空行。
 * 正文本身是空串（例如只发一张图）时不硬塞一个空段落，标签仍会贴着图片存在。
 *
 * @param {{prefix?:string, suffix?:string}|null} decoration - {@link compileDecoration} 的结果。
 * @param {string} text - 用户原始输入。
 * @returns {string} 拼接后的文本。
 */
export function decorateUserText(decoration, text) {
  const body = String(text ?? '')
  const parts = []
  if (decoration !== null && decoration !== undefined && String(decoration.prefix ?? '') !== '') parts.push(String(decoration.prefix))
  if (body !== '') parts.push(body)
  if (decoration !== null && decoration !== undefined && String(decoration.suffix ?? '') !== '') parts.push(String(decoration.suffix))
  return parts.join('\n\n')
}

/** 文本块判定：宿主消息里可能是 `text`，也可能是 `input_text`。 */
function isTextBlock(block) {
  return block !== null && typeof block === 'object' && (block.type === 'text' || block.type === 'input_text')
}

/**
 * 就地装饰一条用户消息的内容块。
 *
 * 前缀进第一个文本块，后缀进最后一个文本块；纯图片消息没有文本块时，在首尾
 * 各插一个文本块。返回新的消息对象，不改调用方手里的原对象——pre-step 的
 * `decision.messages` 可能仍被宿主复用。
 *
 * @param {object} message - 宿主消息。
 * @param {{prefix?:string, suffix?:string}} decoration - 两侧文本。
 * @returns {object} 装饰后的消息（没有标签时原样返回）。
 */
export function decorateUserMessage(message, decoration) {
  const prefix = String(decoration?.prefix ?? '')
  const suffix = String(decoration?.suffix ?? '')
  if (prefix === '' && suffix === '') return message
  const content = message?.content
  if (Array.isArray(content)) {
    const blocks = content.map((block) => (block !== null && typeof block === 'object' ? { ...block } : block))
    if (prefix !== '') {
      // 前缀贴在整条消息的最前面：第一个块是文本就并进去，否则单独插一块，
      // 不能越过前面的图片去改后面的文本块。
      if (isTextBlock(blocks[0])) {
        const existing = String(blocks[0].text ?? '')
        blocks[0] = { ...blocks[0], text: existing === '' ? prefix : prefix + '\n\n' + existing }
      } else blocks.unshift({ type: 'text', text: prefix })
    }
    if (suffix !== '') {
      // 后缀贴在整条消息的最后面：最后一个块是文本就并进去，否则单独追加一块。
      const last = blocks.length - 1
      if (last >= 0 && isTextBlock(blocks[last])) {
        const existing = String(blocks[last].text ?? '')
        blocks[last] = { ...blocks[last], text: existing === '' ? suffix : existing + '\n\n' + suffix }
      } else blocks.push({ type: 'text', text: suffix })
    }
    return { ...message, content: blocks }
  }
  if (typeof content === 'string') return { ...message, content: decorateUserText(decoration, content) }
  // 有些宿主把正文放在 message.text；保留原字段，只换文本。
  if (typeof message?.text === 'string') return { ...message, text: decorateUserText(decoration, message.text) }
  return message
}

/**
 * 提交一次真正发出了的投递。
 *
 * @param {Map<string, object>} ledger - 投递记录。
 * @param {object[]} entries - {@link previewPayload} 返回的 entries。
 * @returns {number} 写入条数。
 */
export function commitDelivery(ledger, entries) {
  for (const entry of entries) {
    ledger.set(entry.key, { turn: entry.turn, step: entry.step, at: Date.now() })
  }
  return entries.length
}

/**
 * 限制 ledger 大小。
 *
 * 键已经带 session 与版本，旧键只会在同一会话里增长；保留最近的若干条即可，
 * 最坏情况是重发一次已经发过的记忆。
 *
 * @param {Map<string, object>} ledger - 投递记录。
 * @param {number} [maxEntries] - 保留上限。
 * @returns {number} 丢弃条数。
 */
export function pruneLedger(ledger, maxEntries = 4000) {
  if (ledger.size <= maxEntries) return 0
  const overflow = ledger.size - maxEntries
  let dropped = 0
  for (const key of ledger.keys()) {
    if (dropped >= overflow) break
    ledger.delete(key)
    dropped += 1
  }
  return dropped
}

/**
 * 序列化 ledger，供重启恢复。
 *
 * @param {Map<string, object>} ledger - 投递记录。
 * @returns {object} JSON 安全的行。
 */
export function dumpLedger(ledger) {
  const out = {}
  for (const [key, record] of ledger) out[key] = record
  return out
}

/**
 * 从 {@link dumpLedger} 的输出恢复 ledger。
 *
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {Map<string, object>} 可用的 ledger。
 */
export function loadLedger(raw) {
  const ledger = new Map()
  if (raw === null || typeof raw !== 'object') return ledger
  for (const [key, record] of Object.entries(raw)) {
    if (record === null || typeof record !== 'object') continue
    const clean = {}
    if (Number.isInteger(record.turn)) clean.turn = record.turn
    if (Number.isInteger(record.step)) clean.step = record.step
    if (Number.isInteger(record.at)) clean.at = record.at
    ledger.set(key, clean)
  }
  return ledger
}
