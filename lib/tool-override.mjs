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
 * @param {(agent:object)=>object[]} [input.extraTools] - 需要挂进同一影子的自有工具。
 * @param {(agent:object)=>void} [input.onPtcRoot] - 第一次遇到 PTC 根时通知调用方撤掉根注册。
 * @returns {object} 管理器。
 */
export function createToolOverride({ ctx, store, log = () => {}, isOwn = () => false, modeIdOf = () => '', extraTools = () => [], onPtcRoot = () => {} }) {
  /** sessionId → { fiber, signature, base, at }。 */
  const installed = new Map()
  /** PTC root → { dispose, known }。deep-ptc 的 PTC 根只认自己 root 里的绑定。 */
  const ptcIncludes = new Map()

  /**
   * 一个 agent 当前选中的 PTC 根；native 根没有 bindings/renderSdk，不会命中。
   *
   * @param {object} agent - agent。
   * @returns {object|undefined} PTC 根。
   */
  const ptcRootOf = (agent) => {
    try {
      const tools = agent?.ctx?.tools ?? (typeof agent?.ctx?.get === 'function' ? agent.ctx.get('tools') : undefined)
      if (typeof tools?.selectRoot !== 'function') return undefined
      const root = tools.selectRoot(agent)
      if (root === undefined || root === null) return undefined
      if (typeof root.include !== 'function' || typeof root.bindings !== 'function' || typeof root.renderSdk !== 'function') return undefined
      return root
    } catch {
      return undefined
    }
  }

  /**
   * 安全地读取某个作用域该看到的自工具。
   *
   * @param {object|undefined} scope - agent 或 undefined。
   * @param {Map<string,object>} known - 已知工具名表，供无作用域探测用。
   * @returns {object[]} 工具。
   */
  const extrasOf = (scope, known) => {
    if (scope === undefined) return [...known.values()]
    const id = agentId(scope)
    if (id === '' || isOwn(id)) return []
    try {
      const values = extraTools(scope)
      return (Array.isArray(values) ? values : []).filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' && tool.name !== '')
    } catch {
      return []
    }
  }

  /**
   * 把一个带作用域过滤的绑定提供者 include 进 PTC 根。
   *
   * @param {object} root - PTC 根。
   * @param {object[]} extras - 首次已知的自工具。
   * @returns {void}
   */
  const includePtc = (root, extras) => {
    if (ptcIncludes.has(root) || extras.length === 0) return
    const known = new Map(extras.map((tool) => [tool.name, tool]))
    const provider = {
      getAll(scope) {
        if (scope === undefined) return [...known.values()]
        const id = agentId(scope)
        if (id === '' || isOwn(id)) return []
        const disabled = store.toolOverrides(modeIdOf(scope)).disabled
        return extrasOf(scope, known).filter((tool) => !disabled.has(tool.name))
      },
      get(name, scope) {
        if (scope === undefined) return known.get(name)
        const id = agentId(scope)
        if (id === '' || isOwn(id)) return undefined
        const disabled = store.toolOverrides(modeIdOf(scope)).disabled
        if (disabled.has(name)) return undefined
        return extrasOf(scope, known).find((tool) => tool.name === name)
      },
    }
    try {
      const dispose = root.include(provider)
      ptcIncludes.set(root, { dispose: typeof dispose === 'function' ? dispose : () => {}, known })
    } catch (error) {
      log('PTC 工具绑定失败：' + (error?.message ?? String(error)))
    }
  }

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
    // 本插件自己的工具（project_note）必须和 deny 装在同一个影子里：如果另起
    // 一个更近的作用域注册，DSH 的 restrict 只过滤继承工具，就会绕过禁用。
    const extras = (() => {
      try {
        const values = extraTools(agent)
        return (Array.isArray(values) ? values : [])
          .filter((tool) => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' && tool.name !== '')
          .filter((tool) => !desired.disabled.has(tool.name))
      } catch (error) {
        log('工具扩展读取失败：' + (error?.message ?? String(error)))
        return []
      }
    })()
    const ptcRoot = ptcRootOf(agent)
    if (ptcRoot !== undefined) {
      // 根注册是给 native/无 agent 场景的兜底；PTC 根一旦出现，先把根注册撤掉，
      // 否则它会像普通工具一样被 PTC 根快照进 bindings，按 agent 的禁用就失效。
      try { onPtcRoot(agent) } catch (error) { log('PTC 根注册回收失败：' + (error?.message ?? String(error))) }
      const existing = ptcIncludes.get(ptcRoot)
      if (existing !== undefined) {
        for (const tool of extras) existing.known.set(tool.name, tool)
      } else {
        includePtc(ptcRoot, extras)
      }
    }
    // PTC 根用 include 的绑定提供者；再在 agent 作用域注册同名工具会和它冲突。
    const directExtras = ptcRoot === undefined ? extras : []
    if (desired.disabled.size === 0 && directExtras.length === 0) {
      disposeFor(id)
      return
    }
    if (typeof agent?.ctx?.tools?.register !== 'function' && typeof agent?.ctx?.get !== 'function') return

    // 第二次刷新读到的工具表已经被自己的 deny 过滤过，不能再拿它反推
    // 「这个预设没有覆盖」。用「期望签名」做幂等判断：同一预设连续刷新直接返回，
    // 不会把第一次装上的 deny 撤掉。
    const desiredSignature = JSON.stringify({
      disabled: [...desired.disabled].sort(),
      extras: extras.map((tool) => tool.name).sort(),
    })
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
    if (active.length === 0 && directExtras.length === 0) {
      disposeFor(id)
      return
    }
    const signature = JSON.stringify({
      active: active.map((entry) => [entry.tool.name, entry.disabled]),
      extras: directExtras.map((tool) => tool.name).sort(),
    })
    if (current !== undefined && current.signature === signature) return

    disposeFor(id)
    base = getAll(service, agent)
    if (base === null) return
    active = activeOf(base)
    if (active.length === 0 && directExtras.length === 0) return

    let fiber
    try {
      // 直接挂在 agent 自己的 tools 作用域上，而不是再开一个 child plugin：
      // deep-ptc 的 PTC 根只收 agent 作用域注册的工具，child 作用域里的
      // project_note 不会进 run_code 的 SDK。restrict 和 register 仍在同一层，
      // 关闭项遮住继承工具，自有工具也不会绕过 deny。
      const scoped = agent?.ctx
      const tools = scoped?.tools ?? (typeof scoped?.get === 'function' ? scoped.get('tools') : undefined)
      if (tools === undefined || tools === null || typeof tools.register !== 'function') {
        log('工具覆盖层安装失败：agent 没有 tools 服务')
        return
      }
      const offs = []
      const denied = active.filter((entry) => entry.disabled).map((entry) => entry.tool.name)
      if (denied.length > 0) {
        try {
          const off = tools.restrict({ deny: denied })
          if (typeof off === 'function') offs.push(off)
        } catch (error) {
          log('工具关闭失败：' + (error?.message ?? String(error)))
        }
      }
      for (const tool of directExtras) {
        try {
          const off = tools.register(tool)
          if (typeof off === 'function') offs.push(off)
        } catch (error) {
          log('工具扩展注册失败：' + (error?.message ?? String(error)))
        }
      }
      fiber = {
        dispose() {
          for (let i = offs.length - 1; i >= 0; i -= 1) {
            try { offs[i]() } catch { /* 已释放 */ }
          }
        },
      }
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
    for (const entry of ptcIncludes.values()) {
      try { entry.dispose() } catch { /* 已释放 */ }
    }
    ptcIncludes.clear()
  }

  return {
    refresh,
    refreshAll,
    baseTools,
    dispose,
    stats: () => [...installed.entries()].map(([id, entry]) => ({ id, signature: entry.signature, at: entry.at, tools: entry.base.length })),
  }
}
