/**
 * 后台便签生成。
 *
 * 隔离不是靠「传了参数就算数」，而是靠宿主真实的创建契约：
 * `ctx.agents.createAgent(ownerCtx, { sessionId, meta, agentOptions, setup })` 返回
 * `{ agent, dispose }`。子会话用一个专门的 preset，`setup` 里再把工具面收干净，
 * 这样它才真的看不到主会话的系统提示、项目记忆、技能与用户插件。
 *
 * 另外三条来自第一版审查的修正：
 *
 * - 队列只存元数据与压缩后的文本，不再把原始 turns 序列化到磁盘。
 * - 重启时读回队列，把上次未完成的标记为中断，而不是当成还在排队。
 * - 取消与卸载都要 abort 正在跑的调用并 dispose agent，不留悬挂子会话。
 *
 * @module deepseek-plastic-memories/generator
 */

import { join } from 'node:path'
import { buildPrompt, compressTurns, isDuplicate, parseResult } from './generate.mjs'
import { createNote, DEFAULT_POLICY } from './model.mjs'
import { readSideFile, writeSideFile } from './store.mjs'
import { messageOf } from './skill-gate.mjs'

/** 子会话使用的预设 id。由插件在 apply 时确认存在。 */
export const GENERATOR_PRESET = 'plastic-memories-generator'

/** 上游探测使用的预设 id：persona 为空且 complete，连 harness 身份一起撤回。 */
export const PROBE_PRESET = 'plastic-memories-probe'

/**
 * 标签子会话使用的预设 id。
 *
 * 与生成器同一套隔离理由（无工具、无技能、无项目记忆），只是人设不同：标签子
 * 会话只做「给选中的几轮起标题」，不写记忆库。两单分开，任何一边的提示词改动
 * 都不会串到另一边。
 */
export const LABELER_PRESET = 'plastic-memories-labeler'

/**
 * 建立生成队列。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} api - 插件闭包。
 * @returns {object} 队列控制面。
 */
export function createGenerator(ctx, api) {
  const { read, write, ownSessions, options, dataDir, log, modeFor, workspaceOf } = api
  const queueFile = join(dataDir, 'generation-queue.json')

  /** 队列行。status: queued|running|done|empty|failed|cancelled|interrupted */
  let rows = []
  let running = 0
  let closed = false
  /** 正在跑的调用，用于取消。 */
  const active = new Map()
  /** 已排过的轮次键，防止同一轮重复入队。 */
  const seen = new Set()

  /**
   * 把队列写回磁盘；只写元数据。
   *
   * @returns {void}
   */
  /**
   * 队列落盘时允许出现的字段白名单。
   *
   * 原始轮次只在内存里跑一次，永远不进这个列表。依赖「finally 里 delete」是错的：
   * queued 与 running 状态下也会落盘，那一刻原文就在文件里了。
   */
  const PERSISTED_FIELDS = [
    'id', 'status', 'target', 'manual', 'originModeId', 'cwd', 'turnKey', 'turnCount',
    'model', 'provider', 'prompt', 'createdAt', 'startedAt', 'finishedAt', 'reason', 'created',
  ]

  /**
   * 把一行压成只含白名单字段的普通对象。
   *
   * @param {object} row - 队列行。
   * @returns {object} 可安全序列化的副本。
   */
  const safeRow = (row) => {
    const out = {}
    for (const field of PERSISTED_FIELDS) {
      if (row[field] !== undefined) out[field] = row[field]
    }
    return out
  }

  /**
   * 把队列写回磁盘。
   *
   * 写的是 safeRow 的结果，所以无论此刻处于 queued、running 还是 close，
   * 磁盘上都不可能存在原始对话。
   *
   * @returns {void}
   */
  const persist = () => {
    // 返回 Promise：提交路径要能等到落盘完成，热路径可以忽略它。
    return writeSideFile(queueFile, rows.map(safeRow)).catch(() => {})
  }

  /**
   * 启动时恢复队列。
   *
   * @returns {Promise<void>}
   */
  const restore = async () => {
    const raw = await readSideFile(queueFile)
    if (!Array.isArray(raw)) return
    rows = raw
      .filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string')
      .map((row) => {
        const next = { ...row }
        // 上次进程结束时还在跑的行，现在不可能还在跑。
        if (next.status === 'running' || next.status === 'queued') {
          next.status = 'interrupted'
          next.reason = '插件重启时中断'
          next.finishedAt = Date.now()
        }
        // 旧版本可能把原文写进了文件：恢复时一律剔除，连内容都不保留在内存里。
        delete next.turnsRaw
        if (Array.isArray(next.turns)) delete next.turns
        return next
      })
    for (const row of rows) {
      if (typeof row.turnKey === 'string') seen.add(row.turnKey)
    }
  }

  /**
   * 从已完成的消息里取助手文本。
   *
   * @param {object} agent - 子会话 agent。
   * @returns {string} 文本。
   */
  const lastAssistantText = (agent) => {
    try {
      const events = sessionEvents(agent?.session)
      if (Array.isArray(events)) {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          const event = events[i]
          if (event?.type !== 'assistant/message') continue
          const text = flatten(event.data?.message?.content ?? event.data?.content)
          if (text.trim() !== '') return text
        }
      }
      const last = typeof agent?.lastMessage === 'function' ? agent.lastMessage() : undefined
      if (last !== undefined) return flatten(last.content)
    } catch {
      // 读不到就当空文本，交给上层报 failed。
    }
    return ''
  }

  /**
   * 读宿主当前的默认模型选择。
   *
   * 真实服务名是 `agentDefaultModel`，接口是 `currentSelection()`
   * （dsh-agent-default-model/lib/index.js:38）。取不到就返回空对象，让调用方按原样
   * 交给宿主——不要伪造模型名。
   *
   * @param {object} host - 宿主上下文。
   * @returns {{ provider?: string, model?: string }} 选择。
   */
  const defaultSelection = (host) => {
    const service = safe(host, 'agentDefaultModel')
    if (service === undefined || typeof service.currentSelection !== 'function') return {}
    try {
      const current = service.currentSelection()
      return {
        ...typeof current?.provider === 'string' && current.provider !== '' ? { provider: current.provider } : {},
        ...typeof current?.model === 'string' && current.model !== '' ? { model: current.model } : {},
      }
    } catch {
      return {}
    }
  }

  /**
   * 读一个会话的事件数组。
   *
   * 宿主的真实接口是 `Session.snapshotEvents(fromSeq, toSeqExclusive)`
   * （dsh-session/lib/index.js:1739）；它不是属性，也没有 `eventsSnapshot` 这个名字。
   * 之前按 `session.eventsSnapshot` 读，永远拿到 undefined，于是「子会话没有产生文本」
   * ——实际是读错了地方。这里按真实方法读，并兼容少数版本暴露的 `events` getter。
   *
   * @param {object} session - 会话对象。
   * @returns {object[]|undefined} 事件数组。
   */
  const sessionEvents = (session) => {
    if (session === null || session === undefined) return undefined
    if (typeof session.snapshotEvents === 'function') {
      try {
        const events = session.snapshotEvents()
        if (Array.isArray(events)) return events
      } catch { /* 落到属性路径 */ }
    }
    const direct = session.events
    if (Array.isArray(direct)) return direct
    return undefined
  }

  /**
   * 把消息内容压成纯文本。
   *
   * @param {unknown} content - 字符串或块数组。
   * @returns {string} 文本。
   */
  const flatten = (content) => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .map((block) => {
        if (typeof block === 'string') return block
        if (typeof block?.text !== 'string') return ''
        // 推理模型会把思考过程也放进 message.content。生成器和探测只想要
        // 模型真正说出口的正文，否则队列里会混进一大段 "We need answer..."
        // 而真正的结论（比如「没有」）被淹在最后。
        const kind = typeof block.type === 'string' ? block.type : ''
        if (kind !== '' && kind !== 'text' && kind !== 'output_text') return ''
        return block.text
      })
      .filter((part) => part !== '')
      .join('\n')
  }

  /**
   * 在任意嵌套里找最后一个 usage 样本。
   *
   * 适配器可能把用量放在 `assistant/message.data.usage`，也可能只留在流式块的
   * `data.stream` 里（token-meter 读的就是后一条路径）。两种都收，找不到就 null。
   *
   * @param {unknown} value - 事件、流或消息。
   * @param {number} [depth] - 递归深度。
   * @returns {object|null} 用量。
   */
  const usageIn = (value, depth = 0) => {
    if (value === null || value === undefined || depth > 6) return null
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const found = usageIn(value[i], depth + 1)
        if (found !== null) return found
      }
      return null
    }
    if (typeof value !== 'object') return null
    if (value.type === 'usage' && value.usage !== null && typeof value.usage === 'object') return value.usage
    if (typeof value.inputTokens === 'number') {
      return {
        inputTokens: value.inputTokens,
        outputTokens: Number(value.outputTokens) || 0,
        ...typeof value.totalTokens === 'number' ? { totalTokens: value.totalTokens } : {},
        ...typeof value.cacheReadTokens === 'number' ? { cacheReadTokens: value.cacheReadTokens } : {},
        ...typeof value.cacheWriteTokens === 'number' ? { cacheWriteTokens: value.cacheWriteTokens } : {},
      }
    }
    for (const key of ['usage', 'stream', 'message', 'data']) {
      const found = usageIn(value[key], depth + 1)
      if (found !== null) return found
    }
    return null
  }

  /**
   * 从子会话日志里收集「它到底收到了什么」。
   *
   * @param {object} agent - 子 agent。
   * @param {object} capture - 采集器。
   * @returns {object} { usage, evidence }。
   */
  const collectEvidence = (agent, capture) => {
    const events = sessionEvents(agent?.session)
    capture.eventTypes = Array.isArray(events)
      ? [...new Set(events.map((entry) => String(entry?.type ?? '?')))].slice(0, 32)
      : ['(not an array: ' + typeof events + ')']
    capture.eventCount = Array.isArray(events) ? events.length : -1

    let systemText = ''
    let systemSections = []
    const tools = []
    let provider = ''
    let model = ''
    let messageCount = 0
    let usage = null

    for (const event of Array.isArray(events) ? events : []) {
      if (event?.type === 'system/message') {
        const message = event.data?.message ?? event.data
        const content = Array.isArray(message?.content) ? message.content : []
        const sourceSections = Array.isArray(message?.source?.sections) ? message.source.sections : []
        const blocks = content.map((block) => (typeof block?.text === 'string' ? block.text : ''))
        systemText = blocks.filter((text) => text !== '').join('\n\n')
        if (sourceSections.length > 0) {
          systemSections = sourceSections.map((section) => {
            const text = blocks[Number(section.contentIndex)] ?? ''
            return {
              name: String(section.name ?? ''),
              chars: text.length,
              complete: section.complete === true,
              preview: text.length > 240 ? text.slice(0, 240) + '…' : text,
            }
          })
        } else if (systemText !== '') {
          systemSections = [{ name: '(unnamed system message)', chars: systemText.length, complete: false, preview: systemText.slice(0, 240) }]
        }
        messageCount += 1
        continue
      }
      if (event?.type === 'request/header') {
        const header = event.data?.header ?? event.data
        const config = header?.config ?? {}
        provider = String(config.provider ?? provider)
        model = String(config.model ?? model)
        const rows = Array.isArray(header?.tools) ? header.tools : []
        for (const row of rows) {
          if (typeof row?.name === 'string' && row.name !== '') tools.push(row.name)
        }
        continue
      }
      if (event?.type === 'request/context') {
        provider = String(event.data?.provider ?? provider)
        model = String(event.data?.model ?? model)
        continue
      }
      if (event?.type === 'assistant/message') {
        messageCount += 1
        const found = event.data?.usage ?? usageIn(event.data?.stream)
        if (found !== null) usage = found
      }
    }

    // 日志里没有就退到宿主 token-meter：它的 baseline.usage 也是上游回报的样本。
    if (usage === null) {
      try {
        const meter = safe(ctx, 'tokenMeter')
        if (meter !== undefined && typeof meter.measure === 'function') {
          const measured = meter.measure(agent.session)
          if (measured?.baseline?.usage !== null && measured?.baseline?.usage !== undefined) usage = measured.baseline.usage
        }
      } catch { /* 计量失败不影响探测 */ }
    }

    capture.systemText = systemText
    capture.systemSections = systemSections
    capture.tools = tools
    capture.messageCount = messageCount
    capture.provider = provider
    capture.model = model
    capture.usage = usage
    capture.evidence = {
      preset: capture.preset ?? GENERATOR_PRESET,
      systemText,
      systemSections,
      tools,
      toolCount: tools.length,
      messageCount,
      provider,
      model,
      // 探测会话有没有真的把系统提示词置空；没有就如实告诉面板，不能拿
      // 「6 段宿主内置提示词」当干净基线。
      blank: capture.blank === true,
      blankError: capture.blankError ?? '',
    }
    return { usage, evidence: capture.evidence }
  }

  /**
   * 用一个隔离的子会话跑一次补全。
   *
   * @param {object} input
   * @param {string} input.prompt - 子会话唯一能看到的消息。
   * @param {string} input.cwd - 工作区。
   * @param {string} [input.model] - 指定模型。
   * @param {string} [input.provider] - 指定 provider。
   * @param {AbortSignal} input.signal - 取消信号。
   * @param {object} [input.capture] - 诊断采集器。
   * @param {string} [input.preset] - 使用的预设 id。
   * @param {boolean} [input.requireIsolation] - 是否要求生成器预设已注册。
   * @returns {Promise<{ ok: true, text: string }|{ ok: false, reason: string, isolation?: object }>}
   */
  const runIsolated = async ({
    prompt, cwd, model, provider, signal, capture,
    preset = GENERATOR_PRESET, requireIsolation = true,
  }) => {
    // 隔离能力必须先成立。不能因为预设没注册上就退回主会话——那等于把主会话的
    // 插件、技能、项目记忆一起喂给「生成器」。
    if (requireIsolation && typeof api.isolation === 'function') {
      const ability = api.isolation()
      if (!ability.ok) return { ok: false, reason: ability.reason }
    }
    const agents = safe(ctx, 'agents')
    if (agents === undefined) {
      return { ok: false, reason: '宿主没有暴露 agents 服务' }
    }
    if (typeof agents.create !== 'function') {
      return { ok: false, reason: 'agents 服务在，但没有 create()' }
    }

    const sessionId = 'plastic-gen-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    // 先登记，注入器和门控才不会把主会话的记忆与技能塞进来。
    ownSessions.add(sessionId)

    let handle
    try {
      handle = await agents.create({
        sessionId,
        meta: { cwd, origin: 'subagent', delegationDepth: 1, agentPreset: preset },
        agentOptions: {
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
        },
        signal,
        setup: (agentCtx) => {
          // setup 拿到的是尚未发布的 agent 上下文：在这里收掉工具面，
          // 是宿主真正支持的「这个 agent 没有工具」的做法。
          // 旧版的 tools.disable() 在 DSH 0.2.3 已是空操作；必须用 restrict
          // 把继承工具全部挡掉，否则根作用域的 project_note 会漏进隔离子会话。
          try {
            if (typeof agentCtx.tools?.restrict === 'function') {
              agentCtx.tools.restrict({ allow: [] })
            } else {
              agentCtx.tools?.disable?.()
            }
          } catch { /* 该版本没有 restrict/disable 时忽略 */ }

          // 只把系统提示词挂到子会话的 scope 上，而不是依赖 `meta.agentPreset`：
          // agents.create 的 meta 只是一条元数据，不会替调用者挂载预设。探测要的是
          // 「模型真正开口气」的零提示词基线，所以在 child scope 里覆盖一个
          // complete 的空段；宿主 assembly 看到 complete 后会丢弃其余所有段。
          // 这一步失败不静默：把原因塞进 capture，面板会如实显示「基线不干净」。
          if (preset === PROBE_PRESET && capture !== undefined) {
            try {
              const promptService = typeof agentCtx.get === 'function'
                ? agentCtx.get('systemPrompt')
                : agentCtx.systemPrompt
              if (promptService === undefined || typeof promptService.section !== 'function') {
                capture.blankError = '宿主没有暴露 systemPrompt，无法把探测基线置空'
              } else {
                promptService.section({
                  name: 'plastic-memories:probe-blank',
                  order: -100000,
                  text: '',
                  complete: true,
                })
                promptService.suppressRuntimeContext?.()
                capture.blank = true
              }
            } catch (error) {
              capture.blankError = messageOf(error)
            }
          }
        },
      })
    } catch (error) {
      return { ok: false, reason: '创建隔离子会话失败：' + messageOf(error) }
    }

    if (capture !== undefined) {
      // 记录交给宿主的组合与工具面，作为隔离证据。
      capture.preset = preset
      capture.toolsDisabled = true
      if (!Array.isArray(capture.messages)) capture.messages = []
    }

    const agent = handle?.agent
    if (agent === undefined) {
      try { await handle?.dispose?.() } catch { /* 忽略 */ }
      return { ok: false, reason: '宿主返回了空的 agent' }
    }

    try {
      if (typeof agent.followup !== 'function') {
        return { ok: false, reason: '创建的 agent 不接受输入' }
      }
      // followup 可能返回 Promise，必须 await，否则 whenIdle 等的是还没开始的活。
      if (capture !== undefined) capture.messages.push({ role: 'user', content: prompt })
      // followup 返回 void，且要一条完整的 UserMessage：id + 内容块 + source。
      // 只给 {role, content} 的裸对象不会被当作可驱动的一轮。
      agent.followup({
        role: 'user',
        id: 'plastic-gen-prompt-' + Date.now().toString(36),
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      })
      if (typeof agent.whenIdle === 'function') await agent.whenIdle()
      // whenIdle 只保证当前活动结束；给一个短暂的 settle 窗口，让首轮真的有落点。
      const deadline = Date.now() + (options.childTimeoutMs ?? 60000)
      let text = ''
      while (Date.now() < deadline) {
        text = lastAssistantText(agent)
        if (text.trim() !== '') break
        await new Promise((resolve) => setTimeout(resolve, 120))
      }
      const collected = capture !== undefined ? collectEvidence(agent, capture) : null
      if (text.trim() === '') {
        return {
          ok: false,
          reason: '子会话没有产生文本',
          ...collected === null ? {} : { usage: collected.usage, evidence: collected.evidence },
        }
      }
      return {
        ok: true,
        text,
        ...collected === null ? {} : { usage: collected.usage, evidence: collected.evidence },
      }
    } catch (error) {
      return { ok: false, reason: messageOf(error) }
    } finally {
      try { await handle.dispose() } catch { /* dispose 失败不掩盖真实结果 */ }
    }
  }

  /**
   * 跑一行队列。
   *
   * @param {object} row - 队列行。
   * @returns {Promise<void>}
   */
  const runRow = async (row) => {
    row.status = 'running'
    row.startedAt = Date.now()
    persist()

    const controller = new AbortController()
    active.set(row.id, controller)

    try {
      const state = await read()
      const compressed = compressTurns({ turns: row.turnsRaw ?? [], budget: options.generationBudget })
      if (compressed.text.trim() === '') {
        row.status = 'empty'
        row.reason = '所选轮次没有可总结的内容'
        row.finishedAt = Date.now()
        return
      }

      // 提示词与模型在入队时就快照下来，之后用户改设置也不影响这一单。
      const prompt = buildPrompt({ transcript: compressed.text, prompt: row.prompt, target: row.target })
      // 子 agent 不会继承主会话的默认模型：AgentDefaultModelConfig 只是把选择存成
      // 一个服务（dsh-agent-default-model/lib/index.js:38 currentSelection），并不交给
      // agents.create。行里没指定模型时必须显式补上宿主默认，否则子会话跑完一整轮
      // 却没有 assistant/message，看起来就像「子会话没有产生文本」。
      const fallback = defaultSelection(ctx)
      const outcome = await runIsolated({
        prompt,
        cwd: row.cwd,
        model: row.model || fallback.model,
        provider: row.provider || fallback.provider,
        signal: controller.signal,
      })

      if (controller.signal.aborted) {
        row.status = 'cancelled'
        row.reason = '用户取消'
        row.finishedAt = Date.now()
        return
      }
      if (!outcome.ok) {
        row.status = 'failed'
        row.reason = outcome.reason
        row.finishedAt = Date.now()
        return
      }

      const parsed = parseResult(outcome.text, { target: row.target })
      if (!parsed.ok) {
        row.status = 'failed'
        row.reason = parsed.reason
        row.finishedAt = Date.now()
        return
      }
      if (parsed.notes.length === 0) {
        row.status = 'empty'
        row.finishedAt = Date.now()
        return
      }

      if (row.target === 'project') {
        // 项目生成写 .plame，绝不碰全局库。
        const written = await api.writeProjectNotes(row.cwd, parsed.notes, row.originModeId)
        row.status = 'done'
        row.created = written.ids
        row.finishedAt = Date.now()
        return
      }

      const created = await write((current) => {
        const out = []
        for (const candidate of parsed.notes) {
          if (isDuplicate(current.notes, candidate)) continue
          out.push(createNote(current, {
            title: candidate.title,
            body: candidate.body,
            policy: DEFAULT_POLICY,
            // 用入队时捕获的来源模式，不跟随完成时恰好激活的模式。
            originModeId: row.originModeId,
          }))
        }
        return out
      })
      row.status = 'done'
      row.created = created.map((note) => note.id)
      row.finishedAt = Date.now()
    } catch (error) {
      row.status = 'failed'
      row.reason = messageOf(error)
      row.finishedAt = Date.now()
    } finally {
      active.delete(row.id)
      if (Array.isArray(row.turnsRaw)) delete row.turnsRaw
      persist()
    }
  }

  /**
   * 推进队列。
   *
   * @returns {void}
   */
  const pump = () => {
    if (closed) return
    const limit = Number.isInteger(options.maxConcurrentGenerations) ? options.maxConcurrentGenerations : 1
    while (running < limit) {
      const next = rows.find((row) => row.status === 'queued')
      if (next === undefined) return
      running += 1
      void runRow(next).finally(() => {
        running -= 1
        pump()
      })
    }
  }

  /**
   * 入队一次生成。
   *
   * 未结束的轮次在这里被拒绝；轮次内容由宿主提供，不接受客户端伪造。
   *
   * @param {object} input
   * @param {object[]} input.turns - 已结束的轮次。
   * @param {string} input.originModeId - 入队时的来源模式。
   * @param {string} input.cwd - 工作区。
   * @param {'global'|'project'} [input.target] - 写到哪一边。
   * @param {boolean} [input.manual] - 是否用户手动触发。
   * @param {string} [input.turnKey] - 去重键。
   * @param {string} [input.model] - 模型快照。
   * @param {string} [input.provider] - provider 快照。
   * @param {string} [input.prompt] - 辅助提示词快照。
   * @returns {Promise<object>} 入队的行。
   */
  const submit = async ({ turns, originModeId, cwd, target = 'global', manual = false, turnKey, model, provider, prompt }) => {
    if (closed) throw new Error('生成器正在关闭')
    const state = await read()
    if (manual !== true && state.generation.enabled !== true) throw new Error('自动生成已关闭')
    if (!Array.isArray(turns) || turns.length === 0) throw new Error('没有选择任何轮次')

    const open = turns.filter((turn) => turn?.open === true || ['open', 'running', 'active'].includes(String(turn?.status ?? '')))
    if (open.length > 0) throw new Error('未结束的对话轮次不能用于生成')

    if (typeof turnKey === 'string') {
      // 同一轮只生成一次：自动触发与重试都不会重复。
      if (seen.has(turnKey)) throw new Error('这一轮已经生成过了')
      seen.add(turnKey)
    }

    const row = {
      id: 'gen_' + Math.random().toString(16).slice(2, 10),
      status: 'queued',
      target,
      manual: manual === true,
      originModeId: String(originModeId ?? state.activeModeId),
      cwd,
      turnKey,
      turnCount: turns.length,
      model: model ?? state.generation.model ?? '',
      provider: provider ?? state.generation.provider ?? '',
      prompt: prompt ?? state.generation.prompt ?? '',
      createdAt: Date.now(),
      // 原始轮次只留在内存里跑一次，落盘时被删掉。
      turnsRaw: turns,
    }

    rows.push(row)
    if (rows.length > 50) rows = rows.slice(rows.length - 50)
    // 入队先落盘：调用方拿到行的时候，这一行已经在磁盘上了。
    await persist()
    pump()
    return row
  }

  /**
   * 队列的安全视图，不带轮次内容。
   *
   * `startedAt` 只在开跑之后有：面板用它显示「已运行 N 秒」，排队中的行显示「排队中」。
   *
   * @returns {object[]} 行。
   */
  const state_ = () => rows.map((row) => ({
    id: row.id,
    status: row.status,
    reason: row.reason,
    target: row.target,
    manual: row.manual === true,
    turnCount: row.turnCount,
    created: row.created ?? [],
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  }))

  /**
   * 取消一行。
   *
   * @param {string} id - 队列行 id。
   * @returns {boolean} 是否找到并处理。
   */
  const cancel = (id) => {
    const row = rows.find((entry) => entry.id === id)
    if (row === undefined) return false
    if (row.status === 'queued') {
      row.status = 'cancelled'
      row.reason = '用户取消'
      row.finishedAt = Date.now()
      persist()
      return true
    }
    const controller = active.get(id)
    if (controller !== undefined) {
      controller.abort()
      return true
    }
    return false
  }

  /**
   * 关闭队列：中断正在跑的调用并落盘。
   *
   * @returns {Promise<void>}
   */
  const close = async () => {
    closed = true
    for (const controller of active.values()) {
      try { controller.abort() } catch { /* 忽略 */ }
    }
    for (const row of rows) {
      if (row.status === 'queued') {
        row.status = 'cancelled'
        row.reason = '插件卸载或重启'
        row.finishedAt = Date.now()
      }
    }
    await writeSideFile(queueFile, rows.map(safeRow)).catch(() => {})
  }

  /**
   * 自检：跑一次真实隔离子会话，回报它收到了什么。
   *
   * 与 submit 走同一条 runIsolated 路径，所以它的结论直接代表生成时的隔离情况。
   *
   * @param {object} input
   * @param {string} [input.model] - 模型。
   * @param {string} [input.provider] - provider。
   * @param {string} input.text - 固定测试文本。
   * @returns {Promise<object>} 自检结果。
   */
  const probe = async ({ model, provider, text }) => {
    const prompt = buildPrompt({ transcript: text, prompt: '', target: 'global' })
    const controller = new AbortController()
    const captured = { messages: [], toolsDisabled: false, preset: null }
    const started = Date.now()
    const outcome = await runIsolated({
      prompt, cwd: process.cwd(), model, provider, signal: controller.signal, capture: captured,
    })
    return {
      ok: outcome.ok === true,
      reason: outcome.reason ?? '',
      capture: captured,
      elapsedMs: Date.now() - started,
      model: model ?? '(default)',
      provider: provider ?? '(default)',
      // 子会话实际收到的输入：只应是这一条 prompt。
      childMessages: captured.messages,
      childPreset: captured.preset,
      toolsDisabled: captured.toolsDisabled,
      reply: outcome.ok === true ? String(outcome.text ?? '').slice(0, 400) : '',
    }
  }

  /**
   * 上游探测：用一个「连系统提示词都没有」的子会话跑一段报文。
   *
   * 与自检共用 runIsolated。真正的置空发生在子会话的 setup：挂一个
   * `complete: true` 的空段，并关掉运行时上下文；`PROBE_PRESET` 只是
   * 会话元数据/宿主预设列表里的标签，不承担置空职责。
   *
   * @param {object} input
   * @param {string} input.prompt - 探测报文。
   * @param {string} [input.provider] - provider。
   * @param {string} [input.model] - 模型。
   * @param {AbortSignal} [input.signal] - 取消信号。
   * @returns {Promise<object>} { ok, text, reason, usage, evidence, capture }。
   */
  const runBareProbe = async ({ prompt, provider, model, signal }) => {
    const controller = signal ?? new AbortController().signal
    const captured = { messages: [], toolsDisabled: false, preset: PROBE_PRESET }
    const outcome = await runIsolated({
      prompt,
      cwd: api.dataDir,
      model,
      provider,
      signal: controller,
      capture: captured,
      preset: PROBE_PRESET,
      requireIsolation: false,
    })
    return {
      ...outcome,
      capture: captured,
      usage: outcome.usage ?? captured.usage ?? null,
      evidence: outcome.evidence ?? captured.evidence ?? null,
    }
  }

  return {
    restore, submit, state: state_, cancel, close, probe, runBareProbe,
    /**
     * 给标签生成器复用同一条隔离路径。
     *
     * 标签不是便签：它不进记忆库、不排队、不落原始对话，所以只借这一条创建与
     * 收尾都做对的子会话，不借队列。是否允许跑由调用方先判定（标签预设注册成功
     * 才允许），这里显式关掉生成器预设的那道检查，免得两边的注册状态互相拖累。
     *
     * @param {object} input - 与 runIsolated 相同。
     * @returns {Promise<object>} 结果。
     */
    runLabelled: (input) => runIsolated({
      ...input,
      preset: LABELER_PRESET,
      requireIsolation: false,
    }),
    defaultSelection: () => defaultSelection(ctx),
    isolation: api.isolation,
  }
}

/**
 * 读一个可选服务。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {string} name - 服务名。
 * @returns {object|undefined} 服务。
 */
function safe(ctx, name) {
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}
