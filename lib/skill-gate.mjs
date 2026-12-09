/**
 * 按 agent 控制技能可见性。
 *
 * 第一版的做法是「把启用的技能重新提供一遍」，这在宿主的合并规则下是错的：
 * 注册表把全局层与该 agent 作用域链合并，最近层的同名条目直接胜出；只是少提供
 * 一条，并不会挡住外层那条。所以要真正禁用，必须为每个被禁的技能注册一条同名
 * 条目，把 `modelInvocable` 与 `userInvocable` 都设为 false——列目录和按名加载
 * 读的是同一份合并视图，两条路径就都拒绝了。
 *
 * 另一个被审查指出的语义错误：空启用表曾经被当成「全部放行」。规范是
 * 「空列表 = 全部禁用」，所以这里不再有放行分支；想让初始模式全开，就在建模式时
 * 显式写入启用表。
 *
 * @module deepseek-plastic-memories/skill-gate
 */

/** 本插件注册的提供者名，用来识别并剔除自己的行。 */
export const GATE_PROVIDER = 'plastic-memories-gate'

/**
 * 决定一个 agent 现在允许哪些技能。
 *
 * 项目覆盖开启时，项目列表就是全部答案；否则用当前模式的启用表。两种情况下
 * 「空」都表示全禁用，不是全放行。
 *
 * @param {object} state - 全局状态。
 * @param {object} mode - 生效模式。
 * @param {object} [project] - 项目半边。
 * @returns {Set<string>} 允许的技能名。
 */
export function allowedSkills(state, mode, project) {
  void state
  if (project !== undefined && project !== null && project.enabled === true && project.skillsOverride === true) {
    return new Set(project.skills ?? [])
  }
  const table = mode.skills ?? {}
  return new Set(Object.keys(table).filter((name) => table[name] === true))
}

/**
 * 建立一个按 agent 隔离的技能门控。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} api
 * @param {Function} api.modeFor - 由工作区解析出 { state, mode, project }。
 * @param {Function} api.workspaceOf - 由 agent 解析出工作区。
 * @param {Function} api.log - 日志。
 * @param {Function} api.isOwn - 判断是否本插件自己的子会话。
 * @returns {{ dispose: Function, refresh: Function }} 控制面。
 */
export function createSkillGate(ctx, api) {
  const { modeFor, workspaceOf, log, isOwn } = api
  const skills = safeService(ctx, 'skills')
  if (skills === undefined || typeof skills.registerProvider !== 'function') {
    log('技能门控不可用：宿主没有技能注册表')
    return { dispose: () => {}, refresh: () => {} }
  }

  /** 每个 agent 一个门控，互不影响；弱引用避免留住已销毁的 agent。 */
  const gates = new WeakMap()
  /** 装过门控的 agent，供重新采样时遍历（WeakMap 不可遍历）。 */
  const installed = new Set()
  /** 供撤销用：插件卸载时逐个释放。 */
  const disposals = new Set()
  /**
   * 每个 agent 的外部技能目录快照。
   *
   * 为什么是快照而不是每次去问宿主：宿主遍历 provider 的过程中会调用本插件的
   * `list()`，在里面再次调用 `skills.list()` 会重复进入同一次收集。所以在装门控时
   * 采样一次外部目录，之后只用模式表决定放行还是遮蔽；模式表每次都重新读，因此
   * 开关技能仍然即时生效。
   */
  const catalogs = new WeakMap()
  /** 采样进行中的 promise：list() 先等它，避免读到半成品目录。 */
  const catalogWaiters = new WeakMap()
  /**
   * 正在重采样的 agent。
   *
   * 重采样要读宿主目录，而宿主在遍历 provider 时会反过来调本门控的 `list()`：
   * 这时若去等「采样完成」，等的就是自己。重采样期间这里什么都不提供，宿主就
   * 保留外层原始行，采样才认得出「哪些行是原始的」。安装时不用这个开关——那时
   * provider 还没注册，不会重入。
   */
  const resampling = new WeakSet()
  /**
   * 每个门控注册的宿主失效句柄。
   *
   * 宿主的技能目录按 `cwd + scope 链 + revision` 缓存；我们的 provider 每次
   * `list()` 都重读模式表，但目录内容变了不会自己增加宿主的 revision，宿主就
   * 一直回放第一次收集的旧目录——开关看起来写了，实际模型和斜杠菜单都读旧表。
   * `registerProvider` 给的控制对象里 `invalidate()` 正是为此存在：登记后每次
   * 开关变化调用它，宿主才会丢掉缓存并通知观察者。
   */
  const invalidators = new Set()

  /**
   * 读一次外部技能目录，剔除本插件自己贡献的行。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object[]} 外部技能行。
   */
  const sampleCatalog = async (agent) => {
    try {
      // 采样必须和模型看到的是同一份目录：带这个 agent 的作用域，才包含内置与
      // 运行时技能；不带就只有 profile 自己装的那几个，其余的名字进不了样本，
      // 门控也就永远遮蔽不了它们——开关拨了等于没拨。
      let cwd
      try {
        cwd = workspaceOf(agent)
      } catch {
        cwd = undefined
      }
      const rows = await skills.list(cwd === undefined ? { scope: agent } : { cwd, scope: agent })
      const outer = rows.filter((row) => row.provider !== GATE_PROVIDER)
      catalogs.set(agent, outer)
      return outer
    } catch (error) {
      log('门控采样失败：' + messageOf(error))
      catalogs.set(agent, [])
      return []
    }
  }

  /**
   * 读该 agent 已采样的外部目录。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object[]|undefined} 采样结果，未采样时为 undefined。
   */
  const catalogFor = (agent) => catalogs.get(agent)

  /**
   * 为一个 agent 生成提供者。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object} SkillProvider。
   */
  /**
   * 为一个 agent 生成提供者。
   *
   * 宿主 dsh-skill 对 provider 有明确契约（lib/index.js），照它写才生效：
   *
   * - `list()` 返回数组或 `{ candidates, complete }`（:427）；
   * - 每个候选的 `provider` 必须等于**本 provider 的 name**（:475 校验，否则整条被丢弃）；
   * - 候选必须有非空 description、合法 invocation、数字 rank、字符串 source（:465-477）；
   * - 同层内同名候选先按优先级排序，再 first-wins（:325-338）。
   *
   * 所以这里为每个技能产出**自己的**候选：放行的带上真实 locator 让 `get()` 回到宿主，
   * 禁用/放行两种情况的 `provider` 都写 GATE_PROVIDER，否则宿主直接判非法。
   *
   * 注意不要再调用 `skills.list()`：宿主遍历 provider 时就在调用本方法，再次进入会
   * 重复收集同一张表，并且把自己的行再算一遍。
   *
   * @param {object} agent - 目标 agent。
   * @returns {object} SkillProvider。
   */
  const providerFor = (agent) => ({
    name: GATE_PROVIDER,

    /**
     * 返回该 agent 视角下的完整候选集合（遮蔽 + 放行）。
     *
     * @param {object} options - 宿主查询选项。
     * @returns {Promise<object[]>} 候选技能。
     */
    async list(options) {
      // 重采样正在读目录，而宿主会反过来调这里。此时什么都不提供：产出候选会被
      // 宿主按名覆盖到外层行上，采样就再也认不出「哪些行是原始的」了。
      if (resampling.has(agent)) return { candidates: [], complete: true }
      try {
        // 工作区解析失败时退回宿主本次查询自带的 cwd。斜杠菜单与技能工具都会传
        // cwd；丢了它门控会返回空集合，等于对外层技能 fail-open。
        let workspaceRoot
        try {
          workspaceRoot = workspaceOf(agent)
        } catch {
          workspaceRoot = typeof options?.cwd === 'string' ? options.cwd : ''
        }
        const { state, mode, project } = await modeFor(workspaceRoot)
        const allowed = allowedSkills(state, mode, project)
        // 基础目录在装门控时采样，这里等它完成；判权只按模式表，所以开关技能仍即时生效。
        const pending = catalogWaiters.get(agent)
        if (pending !== undefined) await pending
        const rows = agent !== null && agent !== undefined ? (catalogFor(agent) ?? []) : []

        const out = []
        for (const row of rows) {
          const pass = allowed.has(row.name)
          out.push({
            name: row.name,
            description: typeof row.description === 'string' && row.description !== '' ? row.description : '—',
            source: typeof row.source === 'string' && row.source !== '' ? row.source : 'runtime',
            provider: GATE_PROVIDER,
            rank: 1,
            locator: { name: row.name, pass },
            invocation: pass
              ? (row.invocation ?? { modelInvocable: true, userInvocable: true })
              : { modelInvocable: false, userInvocable: false },
            ...row.metadata === undefined ? {} : { metadata: row.metadata },
          })
        }
        return { candidates: out, complete: true }
      } catch (error) {
        log('门控列举失败：' + messageOf(error))
        return { candidates: [], complete: false }
      }
    },

    /**
     * 按名加载。被遮蔽的名字必须在这里也拒绝，否则模型仍可直接调用。
     *
     * @param {object} candidate - 宿主传回的候选。
     * @param {object} options - 查询选项。
     * @returns {Promise<object|undefined>} 技能定义。
     */
    async get(candidate, options) {
      try {
        const locator = candidate?.locator
        if (locator !== null && typeof locator === 'object' && locator.pass === false) {
          return undefined
        }
        return await skills.get(candidate.name, { cwd: options?.cwd })
      } catch (error) {
        log('门控加载失败：' + messageOf(error))
        return undefined
      }
    },
  })

  /**
   * 给一个 agent 装上（或刷新）门控。
   *
   * 宿主的提供者按注册序生效，启用表变了之后必须重建提供者才能看到新结果，
   * 所以这里保存一个 rev，变化时先释放旧的再注册新的。
   *
   * @param {object} agent - 目标 agent。
   * @returns {void}
   */
  /**
   * 在某个 agent 的作用域里装上门控。
   *
   * 为什么不能直接读 `agent.ctx.skills`：Cordis 的 context 是代理，服务读取按
   * **fiber 的 inject 声明**放行（cordis lib/index.js:1043 `if (impl || name in
   * fiber.inject)`，否则 :1064 抛 `cannot get property "skills" without inject`）。
   * 这条权限挂在 fiber 上，同一个 ctx 无法临时获得，所以「读到就注册、读不到就算了」
   * 只会让门控在真实宿主里永远装不上——技能开关变成摆设，等于 fail-open。
   *
   * 正确做法是在该 agent 的 scope 里用 inject 起一个子插件：子 fiber 声明了 skills，
   * 就能真正注册 provider；父侧只保留 fiber 句柄，卸载时释放它，provider 随子 fiber
   * 一并撤销。整个过程包在 try 里，任何异常都只记日志，不往外抛——否则
   * agent/created 监听抛错会让 dsh-agent 的 announce 失败，宿主回滚 initializeAgent
   * 并 detach 会话，客户端收到 api-session/removed 后把会话永久标成 removed。
   *
   * @param {object} agent - 目标 agent。
   * @returns {void}
   */
  const ensure = (agent) => {
    if (agent === null || agent === undefined) return
    if (isOwn !== undefined && isOwn(agent)) return
    const agentCtx = agent.ctx
    if (agentCtx === null || agentCtx === undefined) return

    // 一个 agent 只注册一次。provider 每次被调用都重读当前状态，所以启用表变了
    // 也不需要重注册；旧实现每步都 registerProvider 且不释放上一个，会持续累积。
    if (gates.has(agent)) {
      // 装了之后才出现的技能不在样本里，也就遮蔽不了。每次再被提醒时重采一次，
      // 让样本跟上宿主当前的目录。
      catalogWaiters.set(agent, sampleCatalog(agent))
      return
    }
    if (typeof agentCtx.plugin !== 'function') return

    try {
      // 先采样再装 provider：采样要读宿主目录，装好后宿主就会反过来调用本插件。
      // 采样是异步的，而 agent/created 必须同步返回，所以把 promise 存下来让 list()
      // 去等；注册英文 defer 到采样完成之后，否则采样这次收集会调到自己（等自己＝挂死）。
      const pending = sampleCatalog(agent)
      catalogWaiters.set(agent, pending)
      let fiber
      let cancelled = false
      const wrapped = () => {
        cancelled = true
        try {
          const disposed = fiber?.dispose?.()
          if (disposed !== null && disposed !== undefined && typeof disposed.then === 'function') disposed.catch(() => {})
        } catch { /* 已释放 */ }
      }
      gates.set(agent, wrapped)
      installed.add(agent)
      disposals.add(wrapped)

      const install = () => {
        if (cancelled) return
        try {
          fiber = agentCtx.plugin({
            name: GATE_PROVIDER,
            inject: ['skills'],
            apply: (scoped) => {
              // 这个 scoped ctx 声明了 skills，读取才是合法的。
              const skills = scoped.skills
              if (skills === null || skills === undefined || typeof skills.registerProvider !== 'function') return
              scoped.effect(() => {
                let invalidate = () => {}
                const unregister = skills.registerProvider((control) => {
                  invalidate = () => {
                    try { control?.invalidate?.() } catch { /* 注册已释放 */ }
                  }
                  invalidators.add(invalidate)
                  return providerFor(agent)
                })
                return () => {
                  invalidators.delete(invalidate)
                  unregister()
                }
              }, 'plastic-memories: gate provider')
            },
          })
        } catch (error) {
          log('门控注册失败：' + messageOf(error))
        }
      }
      return pending.then(install, install)
    } catch (error) {
      log('门控注册失败：' + messageOf(error))
      return undefined
    }
  }

  return {
    /**
     * 在每一步之前确保门控在场。
     *
     * 注册要等采样完成（见 ensure），所以返回一个 promise：调用方可以不理会它，
     * 需要确定「已经装好」的地方（测试、开关后的重采样）可以 await。
     *
     * @param {object} agent - 目标 agent。
     * @returns {Promise<void>|undefined} 安装完成的信号。
     */
    refresh(agent) {
      return ensure(agent)
    },

    /**
     * 让所有已安装的门控丢弃宿主缓存。
     *
     * 技能表、项目覆盖或生效模式一变就调用；否则宿主的目录缓存会继续返回
     * 变化前的技能集合（revision 没变，缓存键就相同）。失败只记日志，不让
     * 一次缓存失效影响已经落盘的设置。
     *
     * @returns {void}
     */
    /**
     * 重新采样每个已装门控的外部目录，然后让宿主丢掉缓存。
     *
     * 开关一次之后调用：禁用靠的是「同名条目覆盖」，覆盖的前提是这个名字在样本
     * 里。只采一次的话，宿主后来装上的技能永远进不了样本，开关对它们无效。
     *
     * @returns {Promise<void>}
     */
    async resample() {
      const jobs = []
      for (const agent of installed) {
        resampling.add(agent)
        const pending = sampleCatalog(agent)
        catalogWaiters.set(agent, pending)
        jobs.push(pending.then(
          () => { resampling.delete(agent) },
          () => { resampling.delete(agent) },
        ))
      }
      await Promise.all(jobs)
      for (const invalidate of invalidators) {
        try { invalidate() } catch (error) { log('门控缓存失效失败：' + messageOf(error)) }
      }
    },

    invalidate() {
      for (const invalidate of invalidators) {
        try { invalidate() } catch (error) { log('门控缓存失效失败：' + messageOf(error)) }
      }
    },

    /**
     * 释放全部已注册的门控，插件卸载时调用。
     *
     * @returns {void}
     */
    dispose() {
      for (const dispose of disposals) {
        try { dispose() } catch { /* 忽略重复释放 */ }
      }
      disposals.clear()
      installed.clear()
    },
  }
}

/**
 * 读一个可选服务，缺失时返回 undefined 而不是抛错。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {string} name - 服务名。
 * @returns {object|undefined} 服务。
 */
export function safeService(ctx, name) {
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/**
 * 取错误的可读信息。
 *
 * @param {unknown} error - 捕获值。
 * @returns {string} 文本。
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}