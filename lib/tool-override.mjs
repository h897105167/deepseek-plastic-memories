/**
 * 工具声明的临时替代。
 *
 * 宿主的工具表按作用域合并，近的作用域会遮住远的同名工具。这里不改任何插件
 * 注册的工具，只在目标 agent 的作用域里挂一层「影子」：
 *
 * - 关闭：`tools.restrict({ deny })` 遮住继承来的同名工具。
 *
 * 改写声明已经退役：它要注册同名工具并转发 execute，但有些工具没有 handler，
 * 改了也不生效；工具声明现在只允许禁用。
 *
 * @module deepseek-plastic-memories/tool-override
 */

/**
 * agent 的会话 id。
 *
 * @param {object} agent - agent。
 * @returns {string} id。
 */
function agentId(agent) {
  return String(agent?.session?.id ?? agent?.id ?? '')
}

/**
 * 从宿主上下文取工具服务；没有就不工作。
 *
 * @param {object} ctx - 宿主上下文。
 * @returns {object|undefined} 工具服务。
 */
function toolsServiceOf(ctx) {
  try {
    if (typeof ctx?.get === 'function') return ctx.get('tools')
    return ctx?.tools
  } catch {
    return undefined
  }
}

/**
 * 安全地列出一个作用域的工具表。
 *
 * @param {object} service - 工具服务。
 * @param {object} agent - agent。
 * @returns {object[]|null} 工具表。
 */
function getAll(service, agent) {
  if (service === undefined || service === null || typeof service.getAll !== 'function') return null
  try {
    const rows = service.getAll(agent)
    return Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object' && typeof row.name === 'string' && row.name !== '') : null
  } catch {
    return null
  }
}

/**
 * 创建工具覆盖管理器。
 *
 * @param {object} input
 * @param {object} input.ctx - 宿主上下文。
 * @param {object} input.store - {@link createSourceStore} 的 store。
 * @param {(message:string)=>void} [input.log] - 日志。
 * @param {(id:string)=>boolean} [input.isOwn] - 是否本插件自己的子会话。
 * @param {(agent:object)=>string} [input.modeIdOf] - 这个 agent 当前生效的预设。
 * @returns {object} 管理器。
 */
export function createToolOverride({ ctx, store, log = () => {}, isOwn = () => false, modeIdOf = () => '' }) {
  /** sessionId → { fiber, signature, base, at }。 */
  const installed = new Map()

  /**
   * 释放某个 agent 上的覆盖层。
   *
   * @param {string} id - 会话 id。
   * @returns {void}
   */
  const disposeFor = (id) => {
    const entry = installed.get(id)
    if (entry === undefined) return
    installed.delete(id)
    try {
      entry.fiber?.dispose?.()
    } catch (error) {
      log('工具覆盖释放失败：' + (error?.message ?? String(error)))
    }
  }

  /**
   * 按当前便签重装某个 agent 的覆盖层。
   *
   * @param {object} agent - agent。
   * @param {string} [modeId] - 明确用哪个预设；不传沿用 modeIdOf。
   * @returns {void}
   */
  const refresh = (agent, modeId) => {
    const id = agentId(agent)
    if (id === '' || isOwn(id)) return
    const service = toolsServiceOf(ctx)
    if (service === undefined || service === null) return
    const resolvedModeId = modeId === undefined ? modeIdOf(agent) : String(modeId ?? '')
    // 明确传了空预设说明「还没解析出来」，这不能当成「这个预设没有任何覆盖」：
    // 后者会撤掉刚装好的 deny，尤其在 agent/created 与 pre-step 抢跑时。
    if (modeId !== undefined && resolvedModeId === '') return
    const desired = store.toolOverrides(resolvedModeId)
    // 工具声明只保留「禁用」：改写需要注册同名影子并转发 execute，但有些工具
    // 根本没有可转发的 handler，改了也不生效。旧数据里的 edited 不再安装。
    if (desired.disabled.size === 0) {
      disposeFor(id)
      return
    }
    if (typeof agent?.ctx?.plugin !== 'function') return

    // 第二次刷新读到的工具表已经被自己的 deny 过滤过，不能再拿它反推
    // 「这个预设没有覆盖」。用「期望签名」做幂等判断：同一预设连续刷新直接返回，
    // 不会把第一次装上的 deny 撤掉。
    const desiredSignature = JSON.stringify({ disabled: [...desired.disabled].sort() })
    const current = installed.get(id)
    if (current !== undefined && current.desiredSignature === desiredSignature) return

    // 先拿一份没有被我们影子污染的工具表。已经装过的话，旧影子会遮住原名，
    // 所以必须把安装前保存的基线和当前表按名字并起来（当前表可能已被 deny 过滤）。
    let base = getAll(service, agent)
    if (base === null) return
    if (current?.base !== null && current?.base !== undefined) {
      const names = new Set(base.map((tool) => tool.name))
      base = [...base, ...current.base.filter((tool) => !names.has(tool.name))]
    }
    const activeOf = (rows) => rows
      .map((tool) => (desired.disabled.has(tool.name) ? { tool, disabled: true } : null))
      .filter((entry) => entry !== null)
    let active = activeOf(base)
    if (active.length === 0) {
      disposeFor(id)
      return
    }
    const signature = JSON.stringify(active.map((entry) => [entry.tool.name, entry.disabled]))
    if (current !== undefined && current.signature === signature) return

    disposeFor(id)
    base = getAll(service, agent)
    if (base === null) return
    active = activeOf(base)
    if (active.length === 0) return

    let fiber
    try {
      fiber = agent.ctx.plugin({
        name: 'plastic-memories-tools',
        inject: ['tools'],
        apply(scoped) {
          scoped.effect(() => {
            if (scoped.tools === undefined || scoped.tools === null) return () => {}
            const offs = []
            const denied = active.filter((entry) => entry.disabled).map((entry) => entry.tool.name)
            if (denied.length > 0) {
              try {
                offs.push(scoped.tools.restrict({ deny: denied }))
              } catch (error) {
                log('工具关闭失败：' + (error?.message ?? String(error)))
              }
            }
            return () => {
              for (let i = offs.length - 1; i >= 0; i -= 1) {
                try { offs[i]() } catch { /* 已释放 */ }
              }
            }
          }, 'plastic-memories: tool declarations')
        },
      })
    } catch (error) {
      log('工具覆盖层安装失败：' + (error?.message ?? String(error)))
      return
    }
    installed.set(id, { fiber, signature, desiredSignature, base, at: Date.now() })
  }

  /**
   * 对所有活跃 agent 重装。
   *
   * @param {object[]} [extra] - 额外 agent，给注册表还没列出的会话补装。
   * @returns {void}
   */
  const refreshAll = (extra = []) => {
    let agents = []
    try {
      agents = typeof ctx?.agents?.list === 'function' ? ctx.agents.list() : []
    } catch {
      agents = []
    }
    const seen = new Set()
    for (const entry of [...agents, ...extra]) {
      const agent = entry?.agent ?? entry
      const id = agentId(agent)
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      refresh(agent)
    }
  }

  /**
   * 某个 agent 的原始工具表（影子安装前的那一份）。
   *
   * 来源扫描要用它做基线；没装过覆盖层就返回 null，由调用方自己问宿主。
   *
   * @param {object} agent - agent。
   * @returns {object[]|null} 工具表。
   */
  const baseTools = (agent) => {
    const entry = installed.get(agentId(agent))
    return entry === undefined ? null : entry.base
  }

  /**
   * 释放全部。
   *
   * @returns {void}
   */
  const dispose = () => {
    for (const id of [...installed.keys()]) disposeFor(id)
  }

  return {
    refresh,
    refreshAll,
    baseTools,
    dispose,
    stats: () => [...installed.entries()].map(([id, entry]) => ({ id, signature: entry.signature, at: entry.at, tools: entry.base.length })),
  }
}
