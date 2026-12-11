/**
 * 浏览器侧：deepseek-plastic-memories 的「记忆」面板。
 *
 * 三条来自第一版审查的硬约束：
 *
 * 1. 事件契约统一为「返回 Promise 的惰性函数」：点击永远传 () => Promise，
 *    不会把 Promise 当函数调用（第一版的 action() 会直接抛 TypeError）。
 * 2. 分页是累计的：点「加载更多」（便签、组合成员、项目便签是同一个动作）是在把窗口
 *    （要取的行数）拉大，之后每一次重取——首屏、写入之后、加载更多——都取回整个窗口。
 *    列表只会变长，不会缩回首屏那一页；换位之后被拖的那一张便签一定还在列表里。
 * 3. 正文按需取：列表只拿标题与预览，点开某一条才请求正文。
 */
window.__ModuleLoader__.load({
  id: 'deepseek-plastic-memories',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    // 下拉菜单要挂到 body 上：面板自己是滚动容器，菜单在容器里展开会被裁掉。
    // 加载器的静态模块表里有 react-dom，Better Sidebar 也这样用。
    var ReactDOM = require('react-dom')

    var e = React.createElement
    var PANEL_ID = 'plastic-memories'
    var PAGE_SIZE = 8
    // 服务端单页的上限（index.mjs 的 pageOf 把 limit 夹到 200）。窗口比它大就分几次取。
    var MAX_PAGE = 200

    /**
     * 调一个插件路由；失败抛出带 code 的错误。
     */
    function call(path, body) {
      return fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body || {}),
      }).then(function (response) {
        return response.json().catch(function () { return {} }).then(function (payload) {
          if (response.ok) return payload
          var error = new Error(payload.message || response.status + ' ' + response.statusText)
          error.code = payload.code
          throw error
        })
      })
    }

    /**
     * 读一页快照；session 决定后端管理哪个工作区，limit 是这一页最多几行。
     * 服务端拿同一个 limit 决定每个组合预带几名成员、项目便签带几条，所以便签行、
     * 组合成员、项目便签共用面板里的那一个窗口。
     */
    function snapshot(sessionId, offset, limit) {
      var params = new URLSearchParams({ offset: String(offset), limit: String(limit) })
      if (sessionId) params.set('session', sessionId)
      return fetch('/plastic-memories/snapshot?' + params.toString(), { credentials: 'same-origin' })
        .then(function (response) {
          return response.json().catch(function () { return {} }).then(function (payload) {
            if (!response.ok) throw new Error(payload.message || '读取记忆失败')
            return payload
          })
        })
    }

    /**
     * 取回列表从 offset 起的 count 行，拼成一份和单页快照同形的快照。
     *
     * 「加载更多」不把新一页接在前端旧列表后面，而是把窗口加大一页再整取：任何一次
     * 重取走的都是同一条路，用户展开到哪儿，写入之后还在哪儿。原先重取固定取第一页，
     * 拖一下便签，展开过的列表就缩回首屏那几条。
     *
     * count 不超过一页时就是一次请求，和单页快照完全一样。超过时按页续取，行按 id
     * 去重：两页之间恰好有写入落下时，同一条便签可能挪过页界，在两页里各出现一次。
     *
     * @param {function(string|null, number, number): Promise<object>} read - 取一页快照。
     * @param {string|null} sessionId - 会话标识。
     * @param {number} offset - 从第几行起。
     * @param {number} count - 最多取几行。
     * @returns {Promise<object>} notes.items 是取回的行，hasMore 表示后面还有。
     */
    function readWindow(read, sessionId, offset, count) {
      var start = offset || 0
      var want = Number.isInteger(count) && count > 0 ? count : PAGE_SIZE
      var rows = []
      var seen = new Set()
      var first = null
      function next() {
        return read(sessionId, start + rows.length, Math.min(want - rows.length, MAX_PAGE)).then(function (p) {
          if (first === null) first = p
          var notes = p.notes || {}
          var page = notes.items || []
          var before = rows.length
          for (var i = 0; i < page.length; i += 1) {
            if (seen.has(page[i].id)) continue
            seen.add(page[i].id)
            rows.push(page[i])
          }
          // 这一页一条新行都没添就停：再请求一次还是同一批，续取会停不下来。
          if (notes.hasMore !== true || rows.length >= want || rows.length === before) {
            var out = Object.assign({}, first)
            out.notes = Object.assign({}, notes, { items: rows, offset: start, hasMore: start + rows.length < notes.total })
            return out
          }
          return next()
        })
      }
      return next()
    }

    var STYLE_ID = 'plastic-memories-style'

    /** 面板偏好的存储键。只放 UI 偏好，不放记忆正文。 */
    var SETTINGS_KEY = 'plastic-memories:settings:v1'

    /**
     * 读面板偏好。坏 JSON / 隐私模式都按默认值处理，不让一个设置把面板弄挂。
     *
     * @returns {{ easeScroll: boolean, hideUnusedNotes: boolean, hideUnusedSources: boolean }} 偏好。
     */
    function readSettings() {
      try {
        var raw = window.localStorage.getItem(SETTINGS_KEY)
        if (raw === null || raw === '') return { easeScroll: true, hideUnusedNotes: false, hideUnusedSources: false }
        var parsed = JSON.parse(raw)
        return {
          easeScroll: parsed?.easeScroll !== false,
          // 两个页面各记各的：有人只想在系统页隐藏未启用段，不想把便签也一起藏掉。
          hideUnusedNotes: parsed?.hideUnusedNotes === true,
          hideUnusedSources: parsed?.hideUnusedSources === true,
        }
      } catch {
        return { easeScroll: true, hideUnusedNotes: false, hideUnusedSources: false }
      }
    }

    /**
     * 写面板偏好。
     *
     * @param {object} value - 新偏好。
     * @returns {void}
     */
    function writeSettings(value) {
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(value))
      } catch {
        // 存不下就算了，本次会话仍然按当前 state 工作。
      }
    }

    /** 每个滚动容器同时只跑一个缓动；新的一次高亮直接接管。 */
    var scrollAnimations = new WeakMap()

    /**
     * 系统是否要求减少动态效果。
     *
     * @returns {boolean} 是否减少。
     */
    function reducedMotion() {
      try {
        return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      } catch {
        return false
      }
    }

    /**
     * 把滚动容器缓动到目标位置。
     *
     * 不是 `scrollIntoView({ behavior: 'smooth' })`：那个的时长和曲线由浏览器定，
     * 一段长提示词里高亮从底部跳到顶部时仍然像瞬移。这里用 easeOutCubic 自己跑
     * 320ms，既能看清方向，又不会拖住下一次悬停。
     *
     * @param {HTMLElement} host - 滚动容器。
     * @param {number} target - 目标 scrollTop。
     * @param {boolean} smooth - 是否缓动。
     * @param {number} [duration] - 时长（毫秒）。
     * @returns {void}
     */
    function scrollToEased(host, target, smooth, duration) {
      if (host === null || host === undefined) return
      var max = Math.max(0, host.scrollHeight - host.clientHeight)
      var to = Math.max(0, Math.min(max, target))
      var running = scrollAnimations.get(host)
      if (running !== undefined) {
        cancelAnimationFrame(running)
        scrollAnimations.delete(host)
      }
      if (smooth !== true || reducedMotion()) {
        host.scrollTop = to
        return
      }
      var from = host.scrollTop
      if (Math.abs(to - from) < 1) return
      var started = (typeof performance !== 'undefined' ? performance.now() : Date.now())
      var span = Number(duration) > 0 ? Number(duration) : 320
      function tick(now) {
        var t = Math.min(1, (now - started) / span)
        var eased = 1 - Math.pow(1 - t, 3)
        host.scrollTop = from + (to - from) * eased
        if (t < 1) scrollAnimations.set(host, requestAnimationFrame(tick))
        else scrollAnimations.delete(host)
      }
      scrollAnimations.set(host, requestAnimationFrame(tick))
    }

    /**
     * 让节点在滚动容器里露出来；已经完整可见时不动。
     *
     * @param {HTMLElement} host - 滚动容器。
     * @param {HTMLElement} node - 目标节点。
     * @param {boolean} smooth - 是否缓动。
     * @returns {void}
     */
    function revealInScroller(host, node, smooth) {
      if (host === null || host === undefined || node === null || node === undefined) return
      var hostRect = host.getBoundingClientRect()
      var nodeRect = node.getBoundingClientRect()
      var margin = 26
      if (nodeRect.top >= hostRect.top + margin && nodeRect.bottom <= hostRect.bottom - margin) return
      // 高亮段在长提示词里可能只有一两行；把它放在视口中线偏上一点，
      // 上下都留出上下文，比贴边更容易读。
      var target = host.scrollTop + (nodeRect.top - hostRect.top) - Math.max(margin, (host.clientHeight - nodeRect.height) / 2)
      scrollToEased(host, target, smooth)
    }

    /**
     * 宿主对话里第 N 轮的节点。
     *
     * 宿主给每个消息节点标了 `data-chat-turn`（dsh-client-ui-chat 的节点视图），
     * 所以定位不靠文本匹配、也不猜 class。虚拟化只渲染已加载的那一页：找不到就是
     * 还没翻到，交给宿主的轮次导航或向上翻页。
     *
     * @param {number} turn - 轮次号。
     * @returns {HTMLElement|null} 可见的那个节点。
     */
    function hostTurnNode(turn) {
      var nodes = document.querySelectorAll('[data-chat-turn="' + String(turn) + '"]')
      for (var i = 0; i < nodes.length; i += 1) {
        if (nodes[i].getClientRects().length > 0) return nodes[i]
      }
      return nodes.length > 0 ? nodes[0] : null
    }

    /**
     * 宿主对话的滚动容器。
     *
     * @param {HTMLElement|null} node - 对话里的任意节点。
     * @returns {HTMLElement|null} 滚动容器。
     */
    function hostScroller(node) {
      if (node === null || node === undefined) return document.querySelector('[data-conversation-scroll]')
      var found = typeof node.closest === 'function' ? node.closest('[data-conversation-scroll]') : null
      return found !== null ? found : document.querySelector('[data-conversation-scroll]')
    }

    /**
     * 闪一下，让人看清落在哪。
     *
     * 只加一个属性、1.5 秒后去掉；不改宿主的 class，也不改布局。
     *
     * @param {HTMLElement} node - 目标节点。
     * @returns {void}
     */
    function flashNode(node) {
      node.setAttribute('data-pm-flash', 'true')
      window.setTimeout(function () {
        try { node.removeAttribute('data-pm-flash') } catch { /* 节点已卸载 */ }
      }, 1500)
    }

    /**
     * 宿主轮次导航上的刻度。
     *
     * 每个刻度是一个 `button[data-index]`，`aria-label` 里带轮次号（「跳到第 N 轮」/
     * 「Jump to turn N」）。点它就是宿主自己的跳转：先把历史分页拉到该轮的
     * `turn/start`，再落到那一行。只按完整数字匹配，避免 3 命中 13。
     *
     * @param {number} turn - 轮次号。
     * @returns {HTMLElement|null} 刻度。
     */
    function hostTurnMark(turn) {
      var marks = document.querySelectorAll('button[data-index][aria-label]')
      var pattern = new RegExp('(^|[^0-9])' + String(turn) + '([^0-9]|$)')
      for (var i = 0; i < marks.length; i += 1) {
        var label = marks[i].getAttribute('aria-label') || ''
        // 只认带「轮 / turn」的按钮：别的按钮的 aria-label 里也可能有数字，点错了
        // 会比找不到更糟。
        if (!/轮|turn/i.test(label)) continue
        if (pattern.test(label)) return marks[i]
      }
      return null
    }

    /**
     * 等某一轮被渲染出来。
     *
     * @param {number} turn - 轮次号。
     * @param {number} budget - 最多等多久（毫秒）。
     * @returns {Promise<HTMLElement|null>} 节点。
     */
    function waitForTurn(turn, budget) {
      return new Promise(function (resolve) {
        var deadline = Date.now() + Math.max(600, Number(budget) || 3000)
        function step() {
          var node = hostTurnNode(turn)
          if (node !== null) { resolve(node); return }
          if (Date.now() >= deadline) { resolve(null); return }
          window.setTimeout(step, 180)
        }
        step()
      })
    }

    /**
     * 往上翻，直到某一轮出现。
     *
     * 只在宿主没有轮次导航时用：把对话滚到顶部，宿主会加载更早的一页；来回拨一像素
     * 是为了真的发一次 scroll 事件。次数有上限，翻不到就如实说找不到。
     *
     * @param {number} turn - 轮次号。
     * @param {number} tries - 最多翻几次。
     * @returns {Promise<HTMLElement|null>} 节点。
     */
    function pageBackTo(turn, tries) {
      return new Promise(function (resolve) {
        var host = hostScroller(null)
        if (host === null) { resolve(null); return }
        var left = Math.max(0, Number(tries) || 0)
        function step() {
          var node = hostTurnNode(turn)
          if (node !== null || left <= 0) { resolve(node); return }
          left -= 1
          host.scrollTop = left % 2 === 0 ? 0 : 1
          window.setTimeout(step, 520)
        }
        step()
      })
    }

    /**
     * 等一个条件成立。
     *
     * @param {Function} predicate - 返回 true 即结束。
     * @param {number} budget - 最多等多久（毫秒）。
     * @returns {Promise<boolean>} 是否等到。
     */
    function waitUntil(predicate, budget) {
      return new Promise(function (resolve) {
        var deadline = Date.now() + Math.max(300, Number(budget) || 3000)
        function step() {
          var value = false
          try { value = predicate() === true } catch { value = false }
          if (value) { resolve(true); return }
          if (Date.now() >= deadline) { resolve(false); return }
          window.setTimeout(step, 120)
        }
        step()
      })
    }

    /**
     * 把某一场对话打开。
     *
     * 记忆页是一个整页视图，打开它时对话并不在 DOM 里——这正是「点消息转到该轮」
     * 最常撞上的情况。左边会话树的行上带着 `data-row-key`（就是会话 id），点它就
     * 是宿主自己的「打开这场对话」；找不到就退回当前选中的那一行。
     *
     * @param {string} session - 会话 id。
     * @returns {boolean} 是否点了。
     */
    function openHostSession(session) {
      var rows = document.querySelectorAll('[role="treeitem"][data-row-key]')
      if (typeof session === 'string' && session !== '') {
        for (var i = 0; i < rows.length; i += 1) {
          // 行键是「类型:id」（`session:session-xxx`），会话 id 自身也带前缀，
          // 所以三种写法都认：原样、`session:` 前缀、以及冒号后的尾巴。
          var key = rows[i].getAttribute('data-row-key') || ''
          if (key === session || key === 'session:' + session || key.slice(-(session.length + 1)) === ':' + session) {
            rows[i].click()
            return true
          }
        }
      }
      var selected = document.querySelector('[role="treeitem"][aria-selected="true"]')
      if (selected !== null) {
        selected.click()
        return true
      }
      return false
    }

    /**
     * 转到宿主对话里的某一轮。
     *
     * 三条路，从准到糙：已经渲染就直接滚过去并闪一下；没渲染就点宿主的轮次刻度，
     * 让它自己分页；连刻度都没有就向上翻页找。对话根本不在页面上（正停在记忆页）
     * 时，先把这场对话打开再找。找不到不假装成功，交给调用方提示。
     *
     * @param {number} turn - 轮次号。
     * @param {boolean} smooth - 是否缓动。
     * @param {string} session - 当前会话 id，用于把对话打开。
     * @param {Function} [onMiss] - 找不到时的回调。
     * @returns {void}
     */
    function jumpToHostTurn(turn, smooth, session, onMiss) {
      var number = Number(turn)
      if (!Number.isInteger(number) || number <= 0) return
      function land(node) {
        revealInScroller(hostScroller(node), node, smooth)
        flashNode(node)
      }
      function miss() {
        if (typeof onMiss === 'function') onMiss(number)
      }
      function chase() {
        var node = hostTurnNode(number)
        if (node !== null) { land(node); return }
        var mark = hostTurnMark(number)
        if (mark !== null) {
          mark.click()
          waitForTurn(number, 4200).then(function (found) {
            if (found !== null) { land(found); return }
            pageBackTo(number, 6).then(function (later) {
              if (later !== null) land(later)
              else miss()
            })
          })
          return
        }
        pageBackTo(number, 8).then(function (later) {
          if (later !== null) land(later)
          else miss()
        })
      }

      if (hostTurnNode(number) !== null) { land(hostTurnNode(number)); return }
      if (hostTurnMark(number) !== null || hostScroller(null) !== null) { chase(); return }

      // 对话不在页面上：先打开它，等它挂好再定位。
      if (!openHostSession(session)) { miss(); return }
      waitUntil(function () {
        return hostTurnNode(number) !== null || hostScroller(null) !== null
      }, 6000).then(function (ready) {
        if (ready !== true) { miss(); return }
        chase()
      })
    }

    /**
     * 时间戳给面板读。
     *
     * @param {number} value - 毫秒。
     * @returns {string} 本地时间。
     */
    function clockOf(value) {
      var ms = Number(value) || 0
      if (ms <= 0) return ''
      try {
        return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }


    /**
     * 视觉层：一块样式表，挂在文档头上。
     *
     * 内联样式表达不了 hover、focus-visible、伪元素和关键帧，而面板的质感就靠这些。
     * 所有类名带 pm- 前缀，颜色只在这里出现一次；React 侧只切类名与 data-*，不在
     * 组件里散落颜色。浅色/深色靠宿主 token 与半透明色块自己适配，没有在启动时
     * 读一次主题——那会在主题切换后停在上一种颜色上。
     */
    var CSS = `
      .pm-root, .pm-menu {
        --pm-violet: #7c5cff;
        --pm-violet-soft: rgba(124, 92, 255, .13);
        --pm-violet-line: rgba(124, 92, 255, .42);
        --pm-blue: #4f8dff;
        --pm-blue-soft: rgba(79, 141, 255, .13);
        --pm-blue-line: rgba(79, 141, 255, .42);
        --pm-cyan: #35c6f4;
        --pm-cyan-soft: rgba(53, 198, 244, .13);
        --pm-mint: #22d3a5;
        --pm-mint-bright: #2ee6b8;
        --pm-mint-soft: rgba(46, 230, 184, .14);
        --pm-amber: #f5a524;
        --pm-amber-soft: rgba(245, 165, 36, .15);
        --pm-magenta: #f45bc8;
        --pm-magenta-soft: rgba(244, 91, 200, .13);
        --pm-rose: #f2556f;
        --pm-rose-soft: rgba(242, 85, 111, .12);
        --pm-slate: #8b93a7;
        --pm-ink: var(--dsw-alias-label-primary, #1b1b22);
        --pm-dim: var(--dsw-alias-label-tertiary, rgba(27, 27, 34, .62));
        --pm-faint: var(--dsw-alias-label-tertiary, rgba(27, 27, 34, .46));
        --pm-hairline: var(--dsw-alias-border-l2, rgba(127, 127, 127, .24));
        --pm-surface: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, .07));
        --pm-surface-2: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12));
        --pm-sheen: linear-gradient(100deg, #7c5cff 0%, #35c6f4 46%, #2ee6b8 100%);
        --pm-shadow: 0 10px 30px rgba(18, 18, 34, .16);
        --pm-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
        box-sizing: border-box;
      }
      .pm-root *, .pm-menu * { box-sizing: border-box; }

      /* 面板根：两团极淡的光，像一层塑料膜的反光；不拦截指针。 */
      .pm-root {
        position: relative;
        display: flex; flex-direction: column; height: 100%; min-height: 0;
        font-size: 13px; color: var(--pm-ink);
        background:
          radial-gradient(120% 70% at 0% 0%, rgba(124, 92, 255, .075), transparent 55%),
          radial-gradient(90% 60% at 100% 0%, rgba(46, 230, 184, .05), transparent 60%);
      }
      .pm-root button { font-family: inherit; }

      /* 品牌头 */
      .pm-top { display: flex; align-items: center; gap: 9px; padding: 11px 12px 9px; flex: none; }
      .pm-brand { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .pm-brand__mark {
        flex: none; width: 20px; height: 20px; border-radius: 6px;
        background: var(--pm-sheen);
        box-shadow: 0 2px 10px rgba(124, 92, 255, .35);
        position: relative; overflow: hidden;
      }
      .pm-brand__mark::after {
        content: ''; position: absolute; left: 5px; right: 5px; top: 7px; height: 2px;
        border-radius: 2px; background: rgba(255, 255, 255, .85);
        box-shadow: 0 4px 0 0 rgba(255, 255, 255, .55);
      }
      .pm-brand__text { min-width: 0; }
      .pm-brand__name {
        font-size: 10px; line-height: 12px; font-weight: 700; letter-spacing: .15em;
        text-transform: uppercase; color: var(--pm-ink); white-space: nowrap;
      }
      .pm-brand__sub {
        font-size: 11px; line-height: 14px; color: var(--pm-dim);
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .pm-status {
        flex: none; display: inline-flex; align-items: center; gap: 5px;
        padding: 2px 8px; border-radius: 999px; border: 1px solid var(--pm-hairline);
        background: var(--pm-surface); font-size: 10.5px; color: var(--pm-dim);
        white-space: nowrap;
      }
      .pm-status i {
        width: 6px; height: 6px; border-radius: 50%; background: var(--pm-mint);
        box-shadow: 0 0 0 3px rgba(46, 230, 184, .14);
      }
      .pm-status[data-state="busy"] i { background: var(--pm-amber); animation: pm-pulse 1.2s ease-in-out infinite; }
      .pm-status[data-state="sync"] i { background: var(--pm-violet); animation: pm-pulse 1.4s ease-in-out infinite; }

      /* 小标签：策略、状态、计数。底色是半透明的强调色，深浅主题都不会白底白字。 */
      .pm-chip {
        flex: none; display: inline-flex; align-items: center; gap: 4px;
        padding: 0 6px; border-radius: 999px; font-size: 10.5px; line-height: 17px;
        border: 1px solid var(--pm-hairline); background: var(--pm-surface);
        color: var(--pm-dim); white-space: nowrap; font-weight: 500;
      }
      .pm-chip__dot { width: 5px; height: 5px; border-radius: 50%; background: var(--pm-slate); }
      .pm-chip[data-tone="violet"] { border-color: var(--pm-violet-line); background: var(--pm-violet-soft); }
      .pm-chip[data-tone="violet"] .pm-chip__dot { background: var(--pm-violet); }
      .pm-chip[data-tone="blue"] { border-color: var(--pm-blue-line); background: var(--pm-blue-soft); }
      .pm-chip[data-tone="blue"] .pm-chip__dot { background: var(--pm-blue); }
      .pm-chip[data-tone="cyan"] { border-color: rgba(53, 198, 244, .42); background: var(--pm-cyan-soft); }
      .pm-chip[data-tone="cyan"] .pm-chip__dot { background: var(--pm-cyan); }
      .pm-chip[data-tone="mint"] { border-color: rgba(46, 230, 184, .42); background: var(--pm-mint-soft); }
      .pm-chip[data-tone="mint"] .pm-chip__dot { background: var(--pm-mint); }
      .pm-chip[data-tone="amber"] { border-color: rgba(245, 165, 36, .42); background: var(--pm-amber-soft); }
      .pm-chip[data-tone="amber"] .pm-chip__dot { background: var(--pm-amber); }
      .pm-chip[data-tone="magenta"] { border-color: rgba(244, 91, 200, .4); background: var(--pm-magenta-soft); }
      .pm-chip[data-tone="magenta"] .pm-chip__dot { background: var(--pm-magenta); }
      .pm-chip[data-tone="rose"] { border-color: rgba(242, 85, 111, .4); background: var(--pm-rose-soft); }
      .pm-chip[data-tone="rose"] .pm-chip__dot { background: var(--pm-rose); }
      /* 便签位置徽标现在也是开关：点一下在前缀/后缀之间切换。 */
      button.pm-chip { font: inherit; line-height: inherit; cursor: pointer; }
      button.pm-chip:hover { filter: brightness(1.08); }
      button.pm-chip:focus-visible { outline: 1px solid var(--pm-violet-line); outline-offset: 1px; }

      /* 顶部那条会反光的塑料膜；只在挂载时扫一次，不做常驻动画。 */
      .pm-iridescent { height: 2px; flex: none; background: var(--pm-sheen); opacity: .8; position: relative; overflow: hidden; }
      .pm-iridescent::after {
        content: ''; position: absolute; inset: 0;
        background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .9), transparent);
        transform: translateX(-110%); animation: pm-sweep 1.5s ease-out .15s 1;
      }

      /* 分段页签：滑块用 transform 走，宽度不变、不触发布局。 */
      .pm-seg {
        display: grid; grid-template-columns: repeat(var(--pm-tabs, 2), minmax(0, 1fr)); gap: 2px;
        margin: 9px 12px 0; padding: 3px; border-radius: 9px;
        background: var(--pm-surface-2); position: relative; flex: none;
        border: 1px solid var(--pm-hairline);
      }
      .pm-seg__pill {
        position: absolute; top: 3px; bottom: 3px; left: 3px;
        width: calc((100% - 6px) / var(--pm-tabs, 2));
        border-radius: 7px;
        background: linear-gradient(100deg, rgba(124, 92, 255, .22), rgba(46, 230, 184, .17));
        box-shadow: 0 1px 3px rgba(18, 18, 34, .14), inset 0 0 0 1px rgba(124, 92, 255, .38);
        transition: transform .22s cubic-bezier(.22, .8, .28, 1);
      }
      .pm-seg__tab {
        position: relative; z-index: 1; padding: 5px 4px; border: 0; border-radius: 7px;
        background: none; font: inherit; font-size: 12.5px; color: var(--pm-dim);
        cursor: pointer; transition: color .18s ease; min-width: 0; white-space: nowrap;
      }
      .pm-seg__tab[aria-pressed="true"] { color: var(--pm-ink); font-weight: 600; }

      /* 通用按钮 */
      .pm-btn {
        display: inline-flex; align-items: center; justify-content: center; gap: 4px;
        padding: 3px 9px; border-radius: 7px; border: 1px solid var(--pm-hairline);
        background: transparent; color: var(--pm-ink); font: inherit; font-size: 12px;
        line-height: 1.5; cursor: pointer; white-space: nowrap;
        transition: background .15s ease, border-color .15s ease, color .15s ease, transform .08s ease;
      }
      .pm-btn:hover:not(:disabled) { border-color: var(--pm-violet-line); background: var(--pm-violet-soft); }
      .pm-btn:active:not(:disabled) { transform: scale(.965); }
      .pm-btn:disabled { opacity: .45; cursor: default; }
      .pm-btn:focus-visible { outline: 2px solid var(--pm-mint); outline-offset: 1px; }
      .pm-btn--primary {
        border-color: transparent; background: var(--pm-sheen); color: #101018;
        font-weight: 600; box-shadow: 0 2px 12px rgba(124, 92, 255, .3);
      }
      .pm-btn--primary:hover:not(:disabled) { box-shadow: 0 3px 16px rgba(124, 92, 255, .42); background: var(--pm-sheen); }
      .pm-btn--ghost { border-color: transparent; color: var(--pm-dim); }
      .pm-btn--ghost:hover:not(:disabled) { color: var(--pm-ink); background: var(--pm-surface-2); }
      .pm-btn--danger { color: var(--pm-rose); border-color: rgba(242, 85, 111, .3); }
      .pm-btn--danger:hover:not(:disabled) { background: var(--pm-rose-soft); border-color: rgba(242, 85, 111, .55); }
      .pm-btn--xs { padding: 1px 6px; font-size: 11px; border-radius: 6px; }

      /* 折叠块 */
      .pm-block {
        border: 1px solid var(--pm-hairline); border-radius: 12px;
        margin: 0 0 10px; background: var(--pm-surface); overflow: hidden;
      }
      .pm-block__head { display: flex; align-items: center; gap: 7px; padding: 8px 10px; }
      .pm-block__toggle {
        flex: 1; min-width: 0; display: flex; align-items: center; gap: 7px;
        padding: 0; border: 0; background: none; color: inherit; font: inherit;
        text-align: left; cursor: pointer;
      }
      .pm-block__title {
        font-size: 12px; font-weight: 600; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      .pm-block__meta {
        font-size: 11px; color: var(--pm-dim); white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0;
      }
      .pm-block__acts { display: flex; align-items: center; gap: 2px; flex: none; }
      .pm-block__chev {
        flex: none; width: 6px; height: 6px; margin-left: 3px;
        border-right: 1.5px solid var(--pm-faint); border-bottom: 1.5px solid var(--pm-faint);
        transform: rotate(45deg); transition: transform .18s ease;
      }
      .pm-block[data-open="false"] .pm-block__chev { transform: rotate(-45deg); }
      .pm-block__body { padding: 0 10px 9px; }
      .pm-block__body--flush { padding: 0 10px 4px; }
      .pm-flowhead { display: flex; align-items: center; gap: 7px; padding: 2px 2px 7px; }

      /* 滚动区与两栏 */
      .pm-cols { flex: 1; min-height: 0; display: flex; }
      .pm-col { display: flex; flex-direction: column; flex: 1 1 0; min-width: 0; min-height: 0; }
      .pm-col--left { border-right: 1px solid var(--pm-hairline); }
      .pm-col--stack-left {
        min-height: 220px; border-right: 0; border-bottom: 1px solid var(--pm-hairline);
        box-shadow: 0 10px 18px -16px rgba(0, 0, 0, .5);
      }
      .pm-col--stack-right { min-height: 200px; }
      .pm-colhead { display: flex; align-items: center; gap: 8px; padding: 10px 12px 6px; flex: none; }
      .pm-colhead__title {
        flex: 1; min-width: 0; font-size: 12px; font-weight: 600;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pm-scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 2px 12px 18px; }
      .pm-hint { padding: 0 0 8px; font-size: 11px; line-height: 1.6; color: var(--pm-dim); }
      .pm-dim { color: var(--pm-dim); font-size: 12px; line-height: 1.55; }
      .pm-tiny { font-size: 10.5px; color: var(--pm-faint); }
      .pm-mono { font-family: var(--pm-mono); }
      .pm-warn { color: var(--pm-rose); font-size: 11.5px; line-height: 1.5; }

      /* 预设芯片 */
      .pm-modes { display: flex; flex-wrap: wrap; gap: 6px; padding: 1px 0 2px; }
      .pm-mode {
        display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
        padding: 4px 9px; border-radius: 999px; border: 1px solid var(--pm-hairline);
        background: transparent; color: var(--pm-dim); font: inherit; font-size: 12px;
        cursor: pointer; transition: background .16s ease, border-color .16s ease, color .16s ease, transform .1s ease;
      }
      .pm-mode:hover { border-color: var(--pm-violet-line); background: var(--pm-violet-soft); color: var(--pm-ink); }
      .pm-mode:active { transform: scale(.97); }
      .pm-mode.is-active {
        border-color: transparent; color: var(--pm-ink);
        background: linear-gradient(100deg, rgba(124, 92, 255, .18), rgba(46, 230, 184, .15));
        box-shadow: inset 0 0 0 1px rgba(124, 92, 255, .38);
      }
      .pm-mode__dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--pm-slate); }
      .pm-mode.is-active .pm-mode__dot { background: var(--pm-mint); box-shadow: 0 0 0 3px rgba(46, 230, 184, .15); }
      .pm-mode__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pm-mode__tag {
        flex: none; font-size: 9.5px; line-height: 15px; padding: 0 5px;
        border-radius: 999px; background: var(--pm-surface-2); color: var(--pm-dim);
      }
      .pm-mode.is-active .pm-mode__tag--on { background: rgba(46, 230, 184, .2); color: var(--pm-ink); }
      .pm-modebar {
        display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
        margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--pm-hairline);
      }

      /* 便签与组合卡片 */
      .pm-card {
        position: relative; border: 1px solid var(--pm-hairline); border-radius: 10px;
        background: var(--pm-surface); padding: 8px 9px 8px 13px; margin-bottom: 8px;
        transition: border-color .16s ease, box-shadow .16s ease, transform .16s ease, background .16s ease;
      }
      .pm-card::before {
        content: ''; position: absolute; left: 4px; top: 9px; bottom: 9px; width: 3px;
        border-radius: 2px; background: var(--pm-accent, var(--pm-hairline));
        opacity: .9; transition: opacity .16s ease;
      }
      .pm-card[data-tone="violet"] { --pm-accent: var(--pm-violet); }
      .pm-card[data-tone="blue"] { --pm-accent: var(--pm-blue); }
      .pm-card[data-tone="cyan"] { --pm-accent: var(--pm-cyan); }
      .pm-card[data-tone="mint"] { --pm-accent: var(--pm-mint); }
      .pm-card[data-tone="amber"] { --pm-accent: var(--pm-amber); }
      .pm-card[data-tone="magenta"] { --pm-accent: var(--pm-magenta); }
      .pm-card[data-tone="rose"] { --pm-accent: var(--pm-rose); }
      .pm-card[data-tone="slate"] { --pm-accent: var(--pm-slate); }
      .pm-note { --pm-accent: var(--pm-slate); }
      .pm-note[data-policy="prefix"] { --pm-accent: var(--pm-violet); }
      .pm-note[data-policy="suffix"] { --pm-accent: var(--pm-mint); }
      .pm-note[data-on="false"] { --pm-accent: var(--pm-hairline); }
      .pm-note[data-on="false"] .pm-note__title { color: var(--pm-dim); font-weight: 400; }
      @media (hover: hover) {
        .pm-note:hover {
          transform: translateY(-1px); border-color: var(--pm-violet-line);
          box-shadow: 0 5px 16px rgba(18, 18, 34, .1);
        }
      }
      .pm-note.is-editing { background: var(--pm-violet-soft); }
      .pm-note.is-editing .pm-note__title { cursor: default; }
      /* 拖动：源行立即脱离文档流，浮卡跟手；列表直接补位，只留一条落点线。
         不再保留虚线占位——占位会让用户觉得被拖的那一条还留在原位。 */
      .pm-note, .pm-group, .pm-member { position: relative; }
      .pm-note.is-drag-source, .pm-group.is-drag-source, .pm-member.is-drag-source {
        display: none;
      }
      .pm-note.is-drop, .pm-group.is-drop, .pm-member.is-drop {
        animation: pm-drop-pulse 460ms cubic-bezier(.22,.86,.26,1);
      }
      @keyframes pm-drop-pulse {
        0% { box-shadow: 0 0 0 0 rgba(46, 230, 184, 0); }
        32% { box-shadow: 0 0 0 3px rgba(46, 230, 184, .18), 0 7px 22px rgba(18, 18, 34, .10); }
        100% { box-shadow: 0 0 0 0 rgba(46, 230, 184, 0); }
      }
      .pm-drag-float {
        position: fixed; left: 0; top: 0; margin: 0 !important; z-index: 80;
        pointer-events: none; will-change: transform, opacity;
        box-shadow: 0 18px 42px rgba(18, 18, 34, .24), 0 2px 8px rgba(18, 18, 34, .12) !important;
        border-color: var(--pm-violet-line) !important;
        transition: opacity 120ms ease;
      }
      .pm-drag-float * { pointer-events: none !important; }
      @media (prefers-reduced-motion: reduce) {
        .pm-note.is-shifting, .pm-group.is-shifting, .pm-member.is-shifting { transition: none !important; }
        .pm-note.is-drop, .pm-group.is-drop, .pm-member.is-drop { animation: none !important; }
        .pm-drag-float { transition: none !important; }
      }
      .pm-group { --pm-accent: linear-gradient(180deg, var(--pm-violet), var(--pm-mint)); }
      .pm-group.is-open { background: linear-gradient(180deg, rgba(124, 92, 255, .06), transparent 70%), var(--pm-surface); }
      .pm-note__head { display: flex; align-items: center; gap: 7px; min-width: 0; }
      .pm-grip {
        flex: none; width: 10px; height: 14px; cursor: grab; opacity: .38;
        user-select: none; touch-action: none;
        background-image: radial-gradient(circle, currentColor 1px, transparent 1.15px);
        background-size: 5px 5px; background-position: 1px 2px;
        transition: opacity .15s ease;
      }
      .pm-note:hover .pm-grip, .pm-group:hover .pm-grip, .pm-source:hover .pm-grip { opacity: .7; }
      .pm-grip:active { cursor: grabbing; }
      .pm-note__title {
        flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        cursor: pointer; font-weight: 500; font-size: 13px;
      }
      .pm-note__acts { display: flex; gap: 2px; flex: none; opacity: 0; transition: opacity .14s ease; }
      .pm-note:hover .pm-note__acts, .pm-note:focus-within .pm-note__acts,
      .pm-note.is-editing .pm-note__acts, .pm-group:hover .pm-note__acts { opacity: 1; }
      @media (hover: none) { .pm-note__acts { opacity: 1; } }
      .pm-note__body {
        margin-top: 6px; padding: 7px 9px; border-radius: 7px;
        background: var(--pm-surface-2); border: 1px solid var(--pm-hairline);
      }
      .pm-note__edit { margin-top: 7px; }
      .pm-note__title[role="button"] { cursor: pointer; }
      .pm-note__title[role="button"]:hover { color: var(--pm-ink); }
      .pm-project-entry {
        display: flex; align-items: center; gap: 7px; width: 100%; margin: 0 0 8px;
        padding: 7px 9px; border: 1px dashed var(--pm-line); border-radius: 10px;
        background: var(--pm-surface); color: var(--pm-dim);
        font: inherit; font-size: 11.5px; line-height: 1.5; text-align: left; cursor: pointer;
      }
      .pm-project-entry:hover { color: var(--pm-ink); border-color: var(--pm-violet-line); }
      .pm-project-entry b { color: var(--pm-ink); font-weight: 600; }
      .pm-refs { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
      .pm-ref {
        max-width: 100%; padding: 1px 6px; border-radius: 5px; cursor: pointer;
        border: 1px solid var(--pm-hairline); background: var(--pm-surface-2);
        color: var(--pm-dim); font: inherit; font-size: 11px; line-height: 1.5;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pm-ref:hover { color: var(--pm-ink); border-color: var(--pm-cyan); }
      .pm-ref--back { color: var(--pm-cyan); }
      .pm-code {
        overflow: auto; max-height: 260px; border-radius: 6px;
        background: var(--pm-surface-2); border: 1px solid var(--pm-hairline);
        padding: 4px 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11.5px; line-height: 1.6;
      }
      .pm-code__line { display: flex; gap: 8px; padding: 0 8px; white-space: pre; }
      .pm-code__line.is-hit { background: var(--pm-cyan-soft, rgba(56, 189, 248, .12)); }
      .pm-code__n { flex: none; width: 3.2em; text-align: right; color: var(--pm-dim); user-select: none; }
      .pm-code__t { flex: 1; min-width: 0; }
      .pm-linkrow {
        display: flex; gap: 8px; align-items: baseline; width: 100%; text-align: left;
        padding: 4px 6px; border-radius: 5px; cursor: pointer; border: 1px solid transparent;
        background: transparent; color: var(--pm-ink); font: inherit; font-size: 12px;
      }
      .pm-linkrow:hover { background: var(--pm-surface-2); border-color: var(--pm-hairline); }
      .pm-linkrow__path { flex: none; color: var(--pm-cyan); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
      .pm-linkrow__note { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pm-dim); }
      .pm-note__edit { display: grid; gap: 5px; margin-top: 6px; min-width: 0; }
      .pm-note input[type="checkbox"], .pm-skill input[type="checkbox"] {
        flex: none; accent-color: var(--pm-violet); cursor: pointer;
      }
      .pm-pick {
        flex: none; width: 15px; height: 15px; border-radius: 4px; border: 1px solid var(--pm-hairline);
        display: inline-flex; align-items: center; justify-content: center;
        font-size: 10px; color: var(--pm-ink); background: var(--pm-surface);
      }
      .pm-pick.is-on { border-color: var(--pm-mint); background: var(--pm-mint-soft); }

      /* 组合成员：缩进 + 虚线树线，比再套一层卡片轻。 */
      .pm-members { margin: 4px 0 4px 9px; padding-left: 11px; border-left: 1px dashed var(--pm-hairline); display: grid; gap: 1px; }
      .pm-member {
        display: flex; align-items: center; gap: 7px; min-width: 0;
        padding: 4px 6px 4px 7px; border-radius: 7px; transition: background .15s ease;
      }
      .pm-member:hover { background: var(--pm-surface-2); }
      .pm-member[data-on="false"] .pm-member__name { color: var(--pm-dim); }
      .pm-member__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
      .pm-member__acts { display: flex; gap: 2px; flex: none; opacity: 0; transition: opacity .14s ease; }
      .pm-member:hover .pm-member__acts, .pm-member:focus-within .pm-member__acts { opacity: 1; }
      @media (hover: none) { .pm-member__acts { opacity: 1; } }
      .pm-group__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; cursor: default; }
      .pm-group__count { font-size: 10.5px; color: var(--pm-dim); font-variant-numeric: tabular-nums; }

      /* 合并条 */
      .pm-mergebar {
        display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
        margin: 0 0 8px; padding: 7px 9px; border-radius: 9px;
        border: 1px dashed rgba(46, 230, 184, .55); background: var(--pm-mint-soft);
      }

      /* 表单 */
      .pm-input, .pm-area {
        width: 100%; padding: 5px 8px; border-radius: 7px;
        border: 1px solid var(--pm-hairline); background: var(--pm-surface);
        color: var(--pm-ink); font: inherit; font-size: 12.5px;
        transition: border-color .15s ease, box-shadow .15s ease;
      }
      .pm-input::placeholder, .pm-area::placeholder { color: var(--pm-faint); }
      .pm-input:focus, .pm-area:focus {
        outline: none; border-color: var(--pm-violet);
        box-shadow: 0 0 0 3px rgba(124, 92, 255, .16);
      }
      .pm-area { min-height: 72px; resize: vertical; line-height: 1.55; font-family: inherit; }
      .pm-form { display: grid; gap: 5px; margin-bottom: 2px; }

      /* 自绘下拉 */
      .pm-select {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        width: 100%; min-height: 30px; padding: 4px 8px; border-radius: 7px;
        border: 1px solid var(--pm-hairline); background: var(--pm-surface);
        color: var(--pm-ink); font: inherit; font-size: 12.5px; text-align: left;
        cursor: pointer; color-scheme: inherit;
        transition: border-color .15s ease, box-shadow .15s ease;
      }
      .pm-select:hover { border-color: var(--pm-violet-line); }
      .pm-select:focus-visible { outline: none; border-color: var(--pm-violet); box-shadow: 0 0 0 3px rgba(124, 92, 255, .16); }
      .pm-select.is-open { border-color: var(--pm-violet); }
      .pm-select:disabled { opacity: .55; cursor: default; }
      .pm-select__value { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pm-select__chev { flex: none; font-size: 10px; opacity: .6; }
      .pm-menu {
        position: fixed; z-index: 2200; overflow-y: auto; padding: 4px; border-radius: 9px;
        border: 1px solid var(--pm-hairline);
        background: var(--dsw-alias-bg-layer-2, #fff);
        color: var(--pm-ink);
        box-shadow: var(--dsw-elevation-prominent, 0 10px 30px rgba(0, 0, 0, .18));
        color-scheme: inherit; animation: pm-rise .14s ease-out both;
      }
      .pm-option {
        display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 6px;
        cursor: pointer; font-size: 12.5px; color: var(--pm-ink); transition: background .12s ease;
      }
      .pm-option.is-on { background: var(--pm-violet-soft); }
      .pm-option.is-active { background: var(--pm-surface-2); }
      .pm-option.is-disabled { opacity: .45; cursor: default; }
      .pm-option__text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pm-option__check { flex: none; font-size: 12px; color: var(--pm-violet); }

      /* 技能开关：窄栏自动一列，宽栏两列 */
      .pm-skills { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 2px 8px; }
      .pm-skill {
        display: flex; align-items: center; gap: 7px; min-width: 0;
        padding: 4px 6px; border-radius: 7px; cursor: pointer; transition: background .15s ease;
      }
      .pm-skill:hover { background: var(--pm-surface-2); }
      .pm-skill__name {
        font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        color: var(--pm-dim); transition: color .15s ease;
      }
      .pm-skill[data-on="true"] .pm-skill__name { color: var(--pm-ink); }

      /* 开关 */
      .pm-switch {
        flex: none; width: 36px; height: 20px; padding: 0; border-radius: 999px;
        border: 1px solid var(--pm-hairline); background: var(--pm-surface-2);
        position: relative; cursor: pointer;
        transition: background .2s ease, border-color .2s ease, box-shadow .2s ease;
      }
      .pm-switch[aria-checked="true"] {
        border-color: transparent;
        background: linear-gradient(100deg, var(--pm-violet), var(--pm-mint-bright));
        box-shadow: 0 0 0 3px rgba(124, 92, 255, .12);
      }
      .pm-switch:disabled { opacity: .5; cursor: default; }
      .pm-switch__knob {
        position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%;
        background: #fff; box-shadow: 0 1px 3px rgba(0, 0, 0, .28);
        transition: transform .22s cubic-bezier(.34, 1.45, .64, 1);
      }
      .pm-switch[aria-checked="true"] .pm-switch__knob { transform: translateX(16px); }

      /* 生成队列 */
      .pm-queue { display: grid; gap: 5px; margin-top: 6px; }
      .pm-queue__row {
        display: flex; align-items: center; gap: 7px; min-width: 0;
        padding: 5px 8px; border: 1px solid var(--pm-hairline); border-radius: 8px;
        background: var(--pm-surface); font-size: 12px;
      }
      .pm-queue__state {
        flex: none; display: inline-flex; align-items: center; gap: 5px;
        padding: 1px 7px; border-radius: 999px; background: var(--pm-surface-2);
        color: var(--pm-dim); font-size: 10.5px; white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .pm-queue__state i { width: 5px; height: 5px; border-radius: 50%; background: var(--pm-slate); }
      .pm-queue__row[data-status="running"] .pm-queue__state i { background: var(--pm-amber); animation: pm-pulse 1.2s ease-in-out infinite; }
      .pm-queue__row[data-status="running"] .pm-chip__dot { animation: pm-pulse 1.2s ease-in-out infinite; }
      .pm-queue .pm-chip { font-variant-numeric: tabular-nums; }
      .pm-queue__row[data-status="queued"] .pm-queue__state i { background: var(--pm-violet); }
      .pm-queue__row[data-status="done"] .pm-queue__state i { background: var(--pm-mint); }
      .pm-queue__row[data-status="failed"] .pm-queue__state i { background: var(--pm-rose); }
      .pm-queue__text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--pm-dim); }

      /* 透视：请求剖面 */
      .pm-profile {
        margin: 2px 0 10px; padding: 9px 10px 8px; border: 1px solid var(--pm-hairline);
        border-radius: 12px;
        background: linear-gradient(180deg, rgba(124, 92, 255, .07), transparent 70%), var(--pm-surface);
      }
      .pm-profile__top { display: flex; align-items: center; gap: 8px; margin-bottom: 7px; }
      .pm-profile__title { font-size: 10.5px; font-weight: 600; letter-spacing: .08em; color: var(--pm-dim); }
      .pm-profile__total { margin-left: auto; font-size: 10.5px; color: var(--pm-dim); font-variant-numeric: tabular-nums; }
      .pm-profile__bar { display: flex; height: 7px; gap: 1px; border-radius: 999px; overflow: hidden; background: var(--pm-surface-2); }
      .pm-profile__seg {
        height: 100%; min-width: 3px; padding: 0; border: 0; cursor: pointer;
        opacity: .92; transition: opacity .15s ease;
      }
      .pm-profile__seg:hover { opacity: 1; }
      .pm-profile__seg[data-tone="violet"] { background: var(--pm-violet); }
      .pm-profile__seg[data-tone="blue"] { background: var(--pm-blue); }
      .pm-profile__seg[data-tone="cyan"] { background: var(--pm-cyan); }
      .pm-profile__seg[data-tone="mint"] { background: var(--pm-mint); }
      .pm-profile__seg[data-tone="amber"] { background: var(--pm-amber); }
      .pm-profile__seg[data-tone="magenta"] { background: var(--pm-magenta); }
      .pm-profile__seg[data-tone="slate"] { background: var(--pm-slate); }
      .pm-profile__legend { display: flex; flex-wrap: wrap; gap: 3px 11px; margin-top: 7px; }
      .pm-legend {
        display: inline-flex; align-items: center; gap: 4px; padding: 1px 0; border: 0;
        background: none; font: inherit; font-size: 10px; color: var(--pm-dim);
        white-space: nowrap; cursor: pointer;
      }
      .pm-legend:hover { color: var(--pm-ink); }
      .pm-legend i { width: 6px; height: 6px; border-radius: 2px; }
      .pm-legend i[data-tone="violet"] { background: var(--pm-violet); }
      .pm-legend i[data-tone="blue"] { background: var(--pm-blue); }
      .pm-legend i[data-tone="cyan"] { background: var(--pm-cyan); }
      .pm-legend i[data-tone="mint"] { background: var(--pm-mint); }
      .pm-legend i[data-tone="amber"] { background: var(--pm-amber); }
      .pm-legend i[data-tone="magenta"] { background: var(--pm-magenta); }
      .pm-legend i[data-tone="slate"] { background: var(--pm-slate); }
      .pm-profile__note { margin-top: 5px; font-size: 10px; color: var(--pm-faint); }

      /* 预演/实发的小切换：只换文案与边框，不做成第二个页签，避免和右栏页签打架 */
      .pm-lens { display: inline-flex; gap: 1px; padding: 2px; border-radius: 7px; background: var(--pm-surface-2); }
      .pm-lens__btn {
        padding: 2px 7px; border: 0; border-radius: 5px; background: none; font: inherit;
        font-size: 10.5px; color: var(--pm-dim); cursor: pointer; white-space: nowrap;
      }
      .pm-lens__btn[data-on="true"] { background: var(--pm-violet-soft); color: var(--pm-ink); font-weight: 600; }
      .pm-lens__btn:hover { color: var(--pm-ink); }

      /* 上游内容：它是报文之外的一层，卡片用虚线边，提醒别把它当本地正文 */
      .pm-upstream { border-style: dashed; }
      .pm-upstream__raw { margin-top: 5px; }
      .pm-upstream__raw summary { font-size: 10.5px; color: var(--pm-faint); cursor: pointer; }
      .pm-upstream__raw pre {
        margin: 4px 0 0; max-height: 180px; overflow: auto; padding: 6px 8px;
        border-radius: 7px; background: var(--pm-surface); font-size: 10.5px; line-height: 1.55;
        white-space: pre-wrap; overflow-wrap: anywhere; color: var(--pm-dim);
      }

      /* 完整报文：唯一允许横向滚动的地方，保留等宽与原始换行 */
      .pm-wire__bar { display: flex; align-items: center; gap: 7px; margin: 0 0 7px; flex-wrap: wrap; }
      .pm-wire__total { font-size: 10.5px; color: var(--pm-dim); font-variant-numeric: tabular-nums; }
      .pm-wire__segs { display: flex; flex-wrap: wrap; gap: 3px 9px; margin-bottom: 7px; }
      .pm-wire__seg { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; color: var(--pm-faint); white-space: nowrap; }
      .pm-wire__seg i { width: 6px; height: 6px; border-radius: 2px; background: var(--pm-slate); }
      .pm-wire__seg i[data-tone="violet"] { background: var(--pm-violet); }
      .pm-wire__seg i[data-tone="blue"] { background: var(--pm-blue); }
      .pm-wire__seg i[data-tone="cyan"] { background: var(--pm-cyan); }
      .pm-wire__seg i[data-tone="mint"] { background: var(--pm-mint); }
      .pm-wire__seg i[data-tone="amber"] { background: var(--pm-amber); }
      .pm-wire__seg i[data-tone="magenta"] { background: var(--pm-magenta); }
      .pm-wire__seg i[data-tone="rose"] { background: var(--pm-rose); }
      .pm-wire {
        margin: 0; padding: 10px 11px; border-radius: 10px; border: 1px solid var(--pm-hairline);
        background: var(--pm-surface); font-family: var(--pm-mono); font-size: 10.5px;
        line-height: 1.62; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--pm-ink);
        max-height: none;
      }
      /* 请求概要：报文页与发送页共用；实测与估算分列，不混成一句 */
      .pm-req { padding: 8px 9px 8px 12px; }
      .pm-req__grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 4px 9px; margin-top: 5px; }
      .pm-req__item { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .pm-req__name { font-size: 9.5px; color: var(--pm-faint); letter-spacing: .02em; }
      .pm-req__value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--pm-mono); font-size: 10.5px; font-weight: 500; color: var(--pm-ink); }
      .pm-wire__segments { display: grid; gap: 4px; }
      .pm-wire__segment { border: 1px solid var(--pm-hairline); border-radius: 9px; background: var(--pm-surface); overflow: hidden; }
      .pm-wire__seghead { width: 100%; display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: transparent; border: 0; cursor: pointer; text-align: left; color: inherit; }
      .pm-wire__seghead:hover { background: var(--pm-surface-2); }
      .pm-wire__segdot { flex: none; width: 7px; height: 7px; border-radius: 2px; background: var(--pm-slate); }
      .pm-wire__segdot[data-tone="violet"] { background: var(--pm-violet); }
      .pm-wire__segdot[data-tone="blue"] { background: var(--pm-blue); }
      .pm-wire__segdot[data-tone="cyan"] { background: var(--pm-cyan); }
      .pm-wire__segdot[data-tone="mint"] { background: var(--pm-mint); }
      .pm-wire__segdot[data-tone="amber"] { background: var(--pm-amber); }
      .pm-wire__segdot[data-tone="magenta"] { background: var(--pm-magenta); }
      .pm-wire__segdot[data-tone="rose"] { background: var(--pm-rose); }
      .pm-wire__segtitle { flex: none; max-width: 58%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11.5px; font-weight: 600; }
      .pm-wire__segrole { font-family: var(--pm-mono); font-size: 9.5px; color: var(--pm-faint); }
      .pm-wire__segmeta { flex: 1; text-align: right; font-size: 10px; color: var(--pm-faint); font-variant-numeric: tabular-nums; }
      .pm-wire__chev { flex: none; width: 12px; text-align: center; color: var(--pm-dim); font-size: 10px; }
      .pm-wire__segbody { padding: 0 8px 8px; }
      .pm-wire__segpre { margin: 0; padding: 7px 8px; border-radius: 7px; background: var(--pm-surface-2); font-family: var(--pm-mono); font-size: 10px; line-height: 1.58; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 280px; overflow: auto; }
      .pm-wire__msg { padding: 5px 0; border-top: 1px dashed var(--pm-hairline); }
      .pm-wire__msg:first-child { border-top: 0; }
      .pm-wire__msghead { display: flex; align-items: center; gap: 5px; min-width: 0; }
      .pm-wire__msgtitle { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: var(--pm-dim); }
      .pm-wire__tags { display: flex; flex-wrap: wrap; gap: 3px; margin: 3px 0; }
      .pm-wire__tag { padding: 1px 5px; border-radius: 999px; background: var(--pm-surface-2); color: var(--pm-dim); font-size: 9.5px; }
      .pm-wire__msgbody { margin: 3px 0 0; font-family: var(--pm-mono); font-size: 10px; line-height: 1.58; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto; }
      .pm-wire__full { margin-top: 7px; }
      .pm-wire__full summary { cursor: pointer; color: var(--pm-dim); }

      /* 透视：每一部分一张卡，左轨按来源着色 */
      .pm-part { padding: 8px 9px 8px 13px; }
      .pm-part[data-tone="violet"] { --pm-accent: var(--pm-violet); }
      .pm-part[data-tone="blue"] { --pm-accent: var(--pm-blue); }
      .pm-part[data-tone="cyan"] { --pm-accent: var(--pm-cyan); }
      .pm-part[data-tone="mint"] { --pm-accent: var(--pm-mint); }
      .pm-part[data-tone="amber"] { --pm-accent: var(--pm-amber); }
      .pm-part[data-tone="magenta"] { --pm-accent: var(--pm-magenta); }
      .pm-part[data-tone="slate"] { --pm-accent: var(--pm-slate); }
      .pm-part__head { display: flex; align-items: center; gap: 7px; min-width: 0; }
      .pm-part__title {
        flex: none; max-width: 62%; font-size: 12px; font-weight: 600;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pm-part__meta {
        flex: 1; min-width: 0; text-align: right; font-size: 10.5px; color: var(--pm-dim);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pm-part__bytes { flex: none; font-size: 10.5px; color: var(--pm-faint); font-variant-numeric: tabular-nums; }
      .pm-preview { margin-top: 5px; font-size: 11px; line-height: 1.6; color: var(--pm-dim); white-space: pre-wrap; overflow-wrap: anywhere; }
      .pm-pre { margin: 5px 0 0; font-size: 12px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; font-family: inherit; }
      .pm-pre--mono { font-family: var(--pm-mono); font-size: 11.5px; }
      /* 目录默认只露一屏，底部用遮罩收口，避免一次铺开十几条技能形成字墙。 */
      .pm-clamp {
        max-height: 132px; overflow: hidden;
        -webkit-mask-image: linear-gradient(180deg, #000 70%, transparent);
        mask-image: linear-gradient(180deg, #000 70%, transparent);
      }
      .pm-clamp.is-open { max-height: none; -webkit-mask-image: none; mask-image: none; }
      .pm-card__foot { display: flex; justify-content: center; padding-top: 7px; }

      /* 系统提示词的段列表：行，不是卡片墙 */
      .pm-system {
        margin: 0 0 10px; padding: 9px 10px 5px; border-radius: 12px;
        border: 1px solid var(--pm-hairline);
        background: linear-gradient(180deg, rgba(124, 92, 255, .06), transparent 60%), var(--pm-surface);
      }
      .pm-system__head { display: flex; align-items: baseline; gap: 7px; margin-bottom: 4px; }
      .pm-system__title { font-size: 12px; font-weight: 600; }
      .pm-system__meta { font-size: 10.5px; color: var(--pm-dim); }
      .pm-sec {
        position: relative; margin-bottom: 1px; padding: 5px 6px 5px 10px;
        border-radius: 7px; transition: background .15s ease;
      }
      .pm-sec:hover { background: var(--pm-surface-2); }
      .pm-sec .pm-pre { margin: 0; }
      .pm-sec::before {
        content: ''; position: absolute; left: 1px; top: 6px; bottom: 6px; width: 2px;
        border-radius: 2px; background: var(--pm-violet); opacity: .42;
      }
      .pm-sec[data-overwritten="true"] { opacity: .45; }
      /* 系统页悬停/定位到的那一段：和便签悬停同一套高亮，不改变布局。 */
      .pm-sec[data-lit="true"] {
        background: linear-gradient(90deg, rgba(124, 92, 255, .14), rgba(46, 230, 184, .08));
        box-shadow: inset 0 0 0 1px var(--pm-violet-line);
      }
      /* 工具声明与 AGENTS.md 不再整卡换色：命中的小节和系统提示词共用上面
         这条 .pm-sec[data-lit] 规则，底色、内描边与左轨完全一致。整卡 data-lit
         已经移除，所以滚动时只有当前小节亮，不会出现整块闪一下的观感。 */
      /* 容器折叠：只藏正文，标题与体积仍在。 */
      .pm-fold {
        flex: none; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 5px;
        display: inline-flex; align-items: center; justify-content: center;
        background: transparent; color: var(--pm-dim); font: inherit; font-size: 10px;
        line-height: 1; cursor: pointer; transition: color .12s ease, background .12s ease;
      }
      .pm-fold:hover { color: var(--pm-ink); background: var(--pm-surface-2); }
      .pm-fold:focus-visible { outline: 1px solid var(--pm-violet-line); outline-offset: 1px; }
      /* 项目便签的「编辑 / 删除」挂在卡片头上；卡片本身不是 .pm-note，补一条
         悬停 / 聚焦显示规则，否则按钮永远 opacity:0，看起来像不能编辑。 */
      .pm-card:hover .pm-note__acts, .pm-card:focus-within .pm-note__acts { opacity: 1; }
      .pm-card[data-off="true"] .pm-note__title,
      .pm-card[data-off="true"] .pm-note__body,
      .pm-card[data-off="true"] .pm-refs { opacity: .5; }
      .pm-note__sw { flex: none; display: inline-flex; align-items: center; }
      .pm-sec__row { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .pm-sec__name {
        flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        font-family: var(--pm-mono); font-size: 11.5px; cursor: pointer;
      }
      .pm-order {
        flex: none; min-width: 23px; padding: 0 4px; text-align: center;
        font-family: var(--pm-mono); font-size: 10px; line-height: 16px;
        border-radius: 5px; background: var(--pm-surface-2); color: var(--pm-dim);
      }
      .pm-scope { padding: 4px 0; border-top: 1px dashed var(--pm-line); }
      .pm-scope:first-of-type { border-top: 0; }
      .pm-scope__row { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .pm-scope__name {
        min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        font-family: var(--pm-mono); font-size: 11px;
      }
      .pm-scope__path {
        margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        font-family: var(--pm-mono); font-size: 10px; color: var(--pm-dim);
      }

      /* 记忆载荷：这一块是「塑料」本体，品红到紫的轨道 */
      .pm-memory {
        --pm-accent: linear-gradient(180deg, var(--pm-magenta), var(--pm-violet));
        background: linear-gradient(180deg, rgba(244, 91, 200, .06), transparent 60%), var(--pm-surface);
      }
      .pm-memory .pm-pre { font-size: 12px; line-height: 1.66; }
      .pm-candidates > summary { cursor: pointer; color: var(--pm-dim); }
      .pm-candidates__row {
        display: flex; align-items: baseline; gap: 5px; min-width: 0;
        padding: 2px 0; font-size: 10.5px; color: var(--pm-faint);
      }
      .pm-candidates__dot {
        flex: none; width: 5px; height: 5px; border-radius: 50%;
        background: var(--pm-faint); opacity: .5;
      }
      .pm-candidates__row[data-due="true"] { color: var(--pm-text); }
      .pm-candidates__row[data-due="true"] .pm-candidates__dot { background: var(--pm-mint); opacity: 1; }
      .pm-candidates__title { flex: none; max-width: 46%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pm-candidates__why { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

      /* 切分建议：每一条是一行可选中的卡 */
      .pm-slice {
        display: flex; align-items: flex-start; gap: 7px; min-width: 0;
        padding: 6px 7px; margin-bottom: 3px; border-radius: 8px;
        border: 1px solid transparent; cursor: pointer;
        transition: background .15s ease, border-color .15s ease;
      }
      .pm-slice:hover { background: var(--pm-surface-2); }
      .pm-slice[data-on="true"] { border-color: rgba(46, 230, 184, .4); background: var(--pm-mint-soft); }
      .pm-slice input[type="checkbox"] { flex: none; margin-top: 2px; accent-color: var(--pm-mint); cursor: pointer; }
      .pm-slice__main { flex: 1; min-width: 0; display: grid; gap: 2px; }
      .pm-slice__title { font-size: 12px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pm-slice__preview { font-size: 11px; line-height: 1.5; color: var(--pm-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

      /* 状态：空、骨架、提示条 */
      .pm-empty {
        padding: 18px 14px; border: 1px dashed var(--pm-hairline); border-radius: 12px;
        text-align: center; color: var(--pm-dim); font-size: 12px; line-height: 1.65;
      }
      .pm-empty__mark {
        width: 26px; height: 26px; margin: 0 auto 8px; border-radius: 9px;
        background: var(--pm-sheen); opacity: .7;
      }
      .pm-skel { padding: 10px 11px; margin-bottom: 8px; border: 1px solid var(--pm-hairline); border-radius: 10px; }
      .pm-skel__line {
        height: 9px; border-radius: 999px;
        background: linear-gradient(90deg, var(--pm-surface-2) 25%, rgba(124, 92, 255, .16) 45%, var(--pm-surface-2) 65%);
        background-size: 300% 100%; animation: pm-shimmer 1.5s ease-in-out infinite;
      }
      .pm-skel__line + .pm-skel__line { margin-top: 7px; }
      .pm-toast {
        position: absolute; left: 12px; right: 12px; bottom: 12px; z-index: 20;
        display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px;
        border-radius: 10px; border: 1px solid rgba(242, 85, 111, .4);
        background: var(--dsw-alias-bg-layer-2, #fff); color: var(--pm-ink);
        box-shadow: var(--pm-shadow); font-size: 12px; line-height: 1.5;
        animation: pm-rise .2s ease-out both;
      }
      .pm-toast__dot { flex: none; width: 6px; height: 6px; margin-top: 5px; border-radius: 50%; background: var(--pm-rose); }
      .pm-toast__text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
      .pm-toast__x {
        flex: none; padding: 0 2px; border: 0; background: none; color: var(--pm-dim);
        font-size: 14px; line-height: 1; cursor: pointer;
      }

      /* 本机便签：AGENTS.md 与系统提示词共用一张纸的质感 */
      .pm-memo { padding: 9px 10px 10px; margin-bottom: 7px; }
      /* 项目页只留标题的一行纸：折叠态压低上下留白，展开后再恢复正文与操作。 */
      .pm-memo.is-compact { padding: 4px 8px; margin-bottom: 4px; border-radius: 7px; }
      .pm-memo.is-compact[data-open="false"] { cursor: pointer; }
      .pm-memo.is-compact[data-open="false"] .pm-memo__head { flex-wrap: nowrap; gap: 4px; }
      .pm-memo.is-compact .pm-memo__title {
        font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .pm-memo.is-compact[data-open="true"] { padding: 8px 10px 10px; margin-bottom: 7px; }
      .pm-memo.is-compact[data-open="true"] .pm-memo__title {
        overflow-wrap: anywhere; white-space: normal; overflow: visible; text-overflow: clip;
      }
      .pm-memo__hint {
        display: inline-block; flex: none; margin-left: 5px; padding: 0 4px;
        border: 1px solid var(--pm-violet-line); border-radius: 4px;
        background: var(--pm-violet-soft); color: var(--pm-violet);
        font-family: inherit; font-size: 9.5px; font-weight: 500; line-height: 1.5;
        vertical-align: 1px; cursor: pointer;
      }
      .pm-memo__hint:focus-visible { outline: 1px solid var(--pm-violet-line); outline-offset: 2px; }
      .pm-memo[data-missing="true"] { border-style: dashed; opacity: .84; }
      .pm-memo__head { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; min-width: 0; }
      .pm-memo__title {
        font-family: var(--pm-mono); font-size: 11.5px; font-weight: 600;
        overflow-wrap: anywhere; min-width: 0;
      }
      .pm-memo__bytes { font-size: 10.5px; color: var(--pm-faint); white-space: nowrap; }
      .pm-memo__path {
        margin-top: 3px; font-family: var(--pm-mono); font-size: 10px; line-height: 1.45;
        color: var(--pm-faint); overflow-wrap: anywhere; word-break: break-all;
      }
      .pm-memo__body {
        margin-top: 6px; font-size: 11.5px; line-height: 1.6; color: var(--pm-dim);
        white-space: pre-wrap; overflow-wrap: anywhere; max-height: 190px; overflow: auto;
        padding-right: 2px;
      }
      .pm-memo__foot { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
      .pm-textarea {
        width: 100%; min-height: 112px; resize: vertical; padding: 7px 8px;
        border: 1px solid var(--pm-hairline); border-radius: 8px;
        background: var(--pm-surface); color: var(--pm-ink);
        font: inherit; font-size: 12px; line-height: 1.6; outline: none;
      }
      .pm-textarea:focus { border-color: rgba(124, 92, 255, .5); box-shadow: 0 0 0 2px var(--pm-violet-soft); }
      .pm-memo__text { margin-top: 6px; min-height: 220px; font-family: var(--pm-mono); font-size: 11.5px; }
      .pm-tiny--ok { color: var(--pm-mint); }

      /* 来源便签：来历徽标（内核 / 插件 / 自定义）、筛选与扫描条 */
      .pm-origin {
        display: inline-flex; align-items: center; gap: 4px; flex: none;
        max-width: 170px; height: 18px; padding: 0 6px 0 5px;
        border: 1px solid var(--pm-hairline); border-radius: 6px;
        background: var(--pm-surface-2); color: var(--pm-ink);
        font-size: 10.5px; line-height: 1; white-space: nowrap;
      }
      .pm-origin[data-kind="kernel"] { border-color: var(--pm-violet-line); background: var(--pm-violet-soft); }
      .pm-origin[data-kind="plugin"] { border-color: rgba(53, 198, 244, .42); background: var(--pm-cyan-soft); }
      .pm-origin[data-kind="custom"] { border-color: rgba(46, 230, 184, .42); background: var(--pm-mint-soft); }
      .pm-origin__icon { flex: none; }
      .pm-origin[data-kind="kernel"] .pm-origin__icon { color: var(--pm-violet); }
      .pm-origin[data-kind="plugin"] .pm-origin__icon { color: var(--pm-cyan); }
      .pm-origin[data-kind="custom"] .pm-origin__icon { color: var(--pm-mint); }
      .pm-origin__text { overflow: hidden; text-overflow: ellipsis; }
      .pm-origin__lock { flex: none; color: var(--pm-violet); opacity: .85; margin-left: 1px; }
      .pm-source__acts { display: flex; align-items: center; gap: 3px; flex: none; margin-left: auto; }
      .pm-source__meta { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; font-size: 10.5px; color: var(--pm-faint); }
      .pm-memo__chev {
        flex: none; width: 6px; height: 6px; margin-right: 1px; align-self: center;
        border-right: 1.5px solid var(--pm-faint); border-bottom: 1.5px solid var(--pm-faint);
        transform: rotate(-45deg); transition: transform .18s ease;
      }
      .pm-memo__chev[data-open="true"] { transform: rotate(45deg); }
      .pm-source .pm-memo__title:focus-visible { outline: 1px solid var(--pm-violet-line); outline-offset: 2px; border-radius: 4px; }
      .pm-source__hint { margin: 6px 0 4px; font-size: 10.5px; line-height: 1.55; color: var(--pm-faint); }
      .pm-source[data-on="false"] { opacity: .68; }
      .pm-source[data-missing="true"] { border-style: dashed; }
      .pm-source__grouphead { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; padding: 8px 2px 5px; }
      button.pm-source__grouphead {
        width: 100%; margin: 0; border: 0; background: none; color: inherit;
        font: inherit; text-align: left; cursor: pointer;
      }
      button.pm-source__grouphead:focus-visible { outline: 1px solid var(--pm-mint); outline-offset: 2px; }
      .pm-source__grouphead .pm-block__chev { align-self: center; flex: none; }
      .pm-source__grouphead[data-open="false"] .pm-block__chev { transform: rotate(-45deg); }
      .pm-source__grouptitle { font-size: 11.5px; font-weight: 600; letter-spacing: .01em; }
      .pm-source__groupmeta { font-size: 10.5px; color: var(--pm-faint); }
      .pm-filter { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
      .pm-filter__btn {
        border: 1px solid var(--pm-hairline); border-radius: 999px; background: transparent;
        color: var(--pm-dim); font: inherit; font-size: 10.5px; line-height: 1; padding: 4px 8px;
        cursor: pointer; transition: background .14s ease, border-color .14s ease, color .14s ease;
      }
      .pm-filter__btn:hover { background: var(--pm-surface-2); color: var(--pm-ink); }
      .pm-filter__btn[data-on="true"] { border-color: var(--pm-violet-line); background: var(--pm-violet-soft); color: var(--pm-ink); }
      .pm-filter__count { margin-left: 3px; color: var(--pm-faint); font-variant-numeric: tabular-nums; }
      .pm-scan {
        display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px;
        margin: 6px 0 7px; padding: 7px 9px; border: 1px solid var(--pm-hairline);
        border-radius: 9px; background: var(--pm-surface); font-size: 10.5px; color: var(--pm-dim);
      }
      .pm-scan__stat { color: var(--pm-ink); font-variant-numeric: tabular-nums; }
      .pm-scan__sep { color: var(--pm-faint); }
      .pm-scan__dot { width: 5px; height: 5px; border-radius: 50%; background: var(--pm-mint); flex: none; }
      .pm-mono { font-family: var(--pm-mono); }
      .pm-linkbtn {
        margin-top: 4px; padding: 0; border: 0; background: none; color: var(--pm-violet);
        font: inherit; font-size: 11px; cursor: pointer;
      }

      /* 对话历史 */
      .pm-history { margin: 8px 0; }
      .pm-hist { display: grid; gap: 9px; }
      .pm-hist__hint { font-size: 11px; line-height: 1.55; color: var(--pm-faint); }
      .pm-hist__turn { border-left: 2px solid var(--pm-hairline); padding-left: 8px; }
      .pm-hist__turn[data-open="true"] { border-left-color: var(--pm-violet-line); }
      .pm-hist__head { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .pm-hist__meta { font-size: 10.5px; color: var(--pm-faint); overflow-wrap: anywhere; }
      .pm-hist__toggle {
        margin-left: auto; padding: 0; border: 0; background: none; color: var(--pm-dim);
        font: inherit; font-size: 11px; cursor: pointer;
      }
      .pm-hist__toggle:hover { color: var(--pm-violet); }
      .pm-hist__preview { display: grid; gap: 2px; margin-top: 4px; }
      .pm-hist__line {
        font-size: 11.5px; line-height: 1.5; color: var(--pm-dim);
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .pm-hist__who { color: var(--pm-ink); margin-right: 5px; font-size: 10.5px; }
      .pm-hist__msg {
        margin-top: 6px; padding: 5px 7px; border-radius: 8px;
        background: var(--pm-surface); border: 1px solid transparent;
      }
      .pm-hist__msg[data-role="user"] { border-color: rgba(53, 198, 244, .25); background: var(--pm-cyan-soft); }
      .pm-hist__msg[data-role="tool"] { background: var(--pm-mint-soft); }
      .pm-hist__msghead { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .pm-hist__name { font-family: var(--pm-mono); font-size: 10.5px; color: var(--pm-dim); }
      .pm-hist__chars, .pm-hist__time { font-size: 10.5px; color: var(--pm-faint); }
      .pm-hist__text {
        margin-top: 4px; font-size: 11.5px; line-height: 1.55; white-space: pre-wrap;
        overflow-wrap: anywhere; cursor: pointer;
        display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
      }
      .pm-hist__text[data-open="true"] { display: block; max-height: 420px; overflow: auto; }
      .pm-hist__reason, .pm-hist__tool { margin-top: 4px; font-size: 11px; }
      .pm-hist__reason summary, .pm-hist__tool summary { cursor: pointer; color: var(--pm-dim); }
      .pm-hist__reason pre, .pm-hist__tool pre {
        margin: 4px 0 0; padding: 6px; border-radius: 6px; background: var(--pm-surface-2);
        white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto;
        font-family: var(--pm-mono); font-size: 10.5px; line-height: 1.55;
      }
      .pm-hist__tools { display: grid; gap: 4px; }

      /* 右栏两页：发送 / 历史 */
      .pm-rail { display: flex; flex-direction: column; flex: 1; min-height: 0; }
      .pm-rail__seg { margin: 0 12px 4px; }
      .pm-rail__body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
      .pm-rail__page { flex: 1; min-height: 0; display: flex; flex-direction: column; }
      .pm-histpage { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 2px 12px 10px; }

      /* 历史页：勾选、标签、转到对话 */
      .pm-hist__pick {
        flex: none; width: 15px; height: 15px; border-radius: 4px; cursor: pointer;
        border: 1px solid var(--pm-hairline); background: var(--pm-surface);
        display: inline-flex; align-items: center; justify-content: center;
        font-size: 10px; color: var(--pm-ink); padding: 0;
      }
      .pm-hist__pick.is-on { border-color: var(--pm-mint); background: var(--pm-mint-soft); }
      .pm-hist__turn[data-picked="true"] { border-left-color: var(--pm-mint); }
      .pm-hist__acts { display: flex; align-items: center; gap: 3px; margin-left: auto; flex: none; }
      .pm-hist__jump {
        padding: 0 5px; border: 1px solid var(--pm-hairline); border-radius: 6px;
        background: none; color: var(--pm-dim); font: inherit; font-size: 10.5px;
        line-height: 16px; cursor: pointer; white-space: nowrap;
      }
      .pm-hist__jump:hover { color: var(--pm-ink); border-color: var(--pm-cyan); background: var(--pm-cyan-soft); }
      .pm-tagbar {
        display: flex; flex-wrap: wrap; align-items: center; gap: 5px;
        margin: 2px 0 8px; padding: 7px 8px; border-radius: 9px;
        border: 1px dashed rgba(244, 91, 200, .38); background: rgba(244, 91, 200, .07);
      }
      .pm-tagbar__lead { font-size: 10.5px; color: var(--pm-dim); flex: none; }
      .pm-tag {
        display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
        padding: 1px 7px; border-radius: 999px; cursor: pointer;
        border: 1px solid rgba(244, 91, 200, .42); background: var(--pm-magenta-soft);
        color: var(--pm-ink); font: inherit; font-size: 11px; line-height: 17px;
      }
      .pm-tag:hover { border-color: var(--pm-magenta); }
      .pm-tag__range { font-size: 9.5px; color: var(--pm-dim); }
      .pm-tag__x {
        border: 0; background: none; padding: 0 0 0 1px; color: var(--pm-dim);
        font: inherit; font-size: 11px; line-height: 1; cursor: pointer;
      }
      .pm-tag__x:hover { color: var(--pm-rose); }
      .pm-hist__tagrow { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
      .pm-hist__msgacts { display: flex; align-items: center; gap: 4px; flex: none; }
      .pm-hist__msgbody { cursor: pointer; }
      .pm-labelbar {
        flex: none; display: grid; gap: 5px; padding: 7px 12px 9px;
        border-top: 1px solid var(--pm-hairline); background: var(--pm-surface);
      }
      .pm-labelbar__row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .pm-labelbar__row .pm-input { flex: 1; min-width: 110px; }
      .pm-labelbar__note { font-size: 10.5px; line-height: 1.5; color: var(--pm-dim); }
      .pm-labelbar__note[data-tone="warn"] { color: var(--pm-rose); }
      .pm-labelbar__note[data-tone="ok"] { color: var(--pm-mint); }
      @keyframes pm-flash {
        0% { box-shadow: 0 0 0 2px rgba(46, 230, 184, .8), 0 0 24px rgba(46, 230, 184, .35); }
        100% { box-shadow: 0 0 0 2px rgba(46, 230, 184, 0), 0 0 24px rgba(46, 230, 184, 0); }
      }
      [data-pm-flash="true"] { animation: pm-flash 1.5s ease-out 1; }

      /* 上游探测 */
      .pm-probe__row { display: flex; align-items: center; gap: 6px; margin-top: 7px; flex-wrap: wrap; }
      .pm-probe__row > :first-child { flex: 1; min-width: 150px; }
      .pm-probe__running {
        display: flex; align-items: center; gap: 7px; margin-top: 9px; padding: 8px 9px;
        border-radius: 9px; background: var(--pm-amber-soft); font-size: 11.5px;
      }
      .pm-spin {
        width: 11px; height: 11px; border-radius: 50%; flex: none;
        border: 2px solid rgba(245, 165, 36, .3); border-top-color: var(--pm-amber);
        animation: pm-turn .8s linear infinite;
      }
      .pm-probe__result { margin-top: 9px; display: grid; gap: 7px; }
      .pm-probe__verdict { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
      .pm-probe__model { font-family: var(--pm-mono); font-size: 10.5px; color: var(--pm-faint); }
      .pm-probe__message { font-size: 11.5px; line-height: 1.6; }
      .pm-probe__nums { font-size: 10.5px; color: var(--pm-dim); font-family: var(--pm-mono); }
      .pm-probe__answer {
        padding: 8px 9px; border-radius: 9px; background: var(--pm-surface);
        border: 1px solid var(--pm-hairline);
      }
      .pm-probe__answer pre {
        margin: 5px 0 0; white-space: pre-wrap; overflow-wrap: anywhere;
        font-family: inherit; font-size: 11.5px; line-height: 1.6;
        max-height: 210px; overflow: auto;
      }
      .pm-probe__answer pre.is-open { max-height: 520px; }
      .pm-probe__evidence { display: grid; gap: 4px; }
      .pm-probe__sections { display: grid; gap: 3px; margin-top: 4px; }
      .pm-probe__section {
        display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 8px;
        padding: 5px 6px; border-radius: 7px; background: var(--pm-surface);
        font-size: 10.5px; color: var(--pm-dim);
      }
      .pm-probe__section > span:first-child { font-family: var(--pm-mono); color: var(--pm-ink); overflow-wrap: anywhere; }
      .pm-probe__section > span:last-child { grid-column: 1 / -1; overflow-wrap: anywhere; }
      .pm-probe__raw { margin-top: 4px; font-size: 11px; }
      .pm-probe__raw summary { cursor: pointer; color: var(--pm-dim); }
      .pm-probe__raw pre {
        margin: 5px 0 0; padding: 7px; border-radius: 7px; background: var(--pm-surface-2);
        white-space: pre-wrap; overflow-wrap: anywhere; max-height: 280px; overflow: auto;
        font-family: var(--pm-mono); font-size: 10.5px; line-height: 1.55;
      }

      /* 动效：只碰 transform / opacity / background-position，且都能被减少动态关掉。 */
      .pm-rise { animation: pm-rise .28s cubic-bezier(.22, .8, .28, 1) both; animation-delay: calc(var(--pm-i, 0) * 16ms); }
      @keyframes pm-rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
      @keyframes pm-pulse { 0%, 100% { opacity: .45; transform: scale(.85); } 50% { opacity: 1; transform: scale(1.12); } }
      @keyframes pm-shimmer { from { background-position: 130% 0; } to { background-position: -130% 0; } }
      @keyframes pm-sweep { from { transform: translateX(-110%); } to { transform: translateX(110%); } }
      @keyframes pm-turn { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) {
        .pm-root *, .pm-menu * { animation: none !important; transition: none !important; }
      }
    `

    /** 把样式表挂到文档头上；同一页面只挂一份。 */
    function ensureStyles() {
      if (typeof document === 'undefined' || document === null) return
      if (typeof document.getElementById === 'function' && document.getElementById(STYLE_ID) !== null) return
      var node = document.createElement('style')
      node.id = STYLE_ID
      node.textContent = CSS
      var host = document.head || document.documentElement
      if (host && typeof host.appendChild === 'function') host.appendChild(node)
    }

    /**
     * 只保留结构性的内联样式。
     *
     * 颜色、圆角、阴影、过渡全在 CSS 里：内联样式表达不了 hover / focus-visible /
     * 伪元素，也没法让 prefers-reduced-motion 一次关掉。这里剩下的都是「位置和
     * 尺寸」——拖动的落点线、编辑描边这类必须跟状态一起走的东西。
     */
    var S = {
      row: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 },
      title: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      mark: {
        background: 'rgba(46, 230, 184, 0.16)',
        boxShadow: '0 0 0 1px rgba(46, 230, 184, 0.55), 0 0 14px rgba(46, 230, 184, 0.18)',
        borderRadius: 3, boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone',
      },
      // 落点提示不占布局：内阴影画线，行高不变，指针底下那一行不会上下跳。
      dropBefore: { boxShadow: 'inset 0 2px 0 0 var(--pm-mint, #2ee6b8)' },
      dropAfter: { boxShadow: 'inset 0 -2px 0 0 var(--pm-mint, #2ee6b8)' },
      dragSource: { opacity: 0.5 },
      cardEditing: {
        borderColor: 'rgba(124, 92, 255, .75)',
        boxShadow: '0 0 0 1px rgba(124, 92, 255, .35), 0 8px 24px rgba(124, 92, 255, .18)',
      },
      cardPicked: {
        borderColor: 'rgba(46, 230, 184, .7)',
        borderStyle: 'dashed',
        boxShadow: '0 0 0 1px rgba(46, 230, 184, .25) inset',
      },
    }

    // 便签现在只有两种位置：前缀拼在用户输入前，后缀拼在输入后。它们不再按
    // 首轮/每轮/每步注入上下文，所以旧文案里的「插件上下文」全部去掉。
    var POLICY = {
      prefix: '前缀标签 · 拼在输入前',
      suffix: '后缀标签 · 拼在输入后',
    }
    // 行内的徽标放不下全名，用简称；完整名字挂在 title 上。
    var POLICY_SHORT = { prefix: '前缀', suffix: '后缀' }
    // 紫=前缀、青=后缀；颜色只出现在圆点与卡片左轨上，文字仍用主题前景色。
    var POLICY_TONE = { prefix: 'violet', suffix: 'cyan' }
    var POLICY_HINT = '标签只修饰你发出的这句话：前缀按列表顺序拼在输入前，后缀拼在输入后，不再按轮次注入上下文。'
    var NEXT_POLICY = { prefix: 'suffix', suffix: 'prefix' }

    function Btn(props) {
      var variant = props.variant || (props.primary === true ? 'primary' : '')
      var className = 'pm-btn' + (variant === '' ? '' : ' pm-btn--' + variant) + (props.small === true ? ' pm-btn--xs' : '')
      return e('button', {
        type: 'button',
        className: props.className === undefined ? className : className + ' ' + props.className,
        onClick: props.onClick,
        disabled: props.disabled,
        title: props.title,
        'aria-label': props.ariaLabel,
      }, props.children)
    }

    /** 一行小标签：圆点 + 短词。颜色只由 data-tone 决定。 */
    function Chip(props) {
      return e('span', {
        className: 'pm-chip',
        'data-tone': props.tone || 'slate',
        title: props.title,
      }, props.dot === false ? null : e('i', { className: 'pm-chip__dot' }), props.children)
    }

    /** 开关：按钮 + 轨道 + 滑块，状态只走 aria-checked，样式由 CSS 接。 */
    function Switch(props) {
      return e('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked === true ? 'true' : 'false',
        'aria-label': props.label,
        className: 'pm-switch',
        disabled: props.disabled === true,
        onClick: props.onChange,
      }, e('span', { className: 'pm-switch__knob' }))
    }

    /**
     * 可折叠的块。
     *
     * 折叠时内容直接卸载（这些块里的草稿都在父组件里，卸载不会丢），换来的是一屏
     * 只留标题、计数和状态。展开只做淡入位移，不补间高度：高度动画每帧都要重排，
     * 面板挂在很窄的侧栏里时最容易卡。
     */
    function Fold(props) {
      var openS = React.useState(props.open === true)
      var open = openS[0], setOpen = openS[1]
      return e('section', { className: 'pm-block', 'data-open': open ? 'true' : 'false' },
        e('div', { className: 'pm-block__head' },
          e('button', {
            type: 'button', className: 'pm-block__toggle',
            'aria-expanded': open ? 'true' : 'false',
            onClick: function () { setOpen(!open) },
          },
            e('span', { className: 'pm-block__title' }, props.title),
            props.meta === undefined || props.meta === '' ? null : e('span', { className: 'pm-block__meta' }, props.meta),
            e('span', { className: 'pm-block__chev', 'aria-hidden': 'true' })),
          props.actions === undefined ? null : e('div', { className: 'pm-block__acts' }, props.actions)),
        open ? e('div', { className: 'pm-block__body' }, props.children) : null)
    }

    /** 加载骨架：三条线，只在真的没有数据时出现。 */
    function Skeleton() {
      return e('div', { className: 'pm-skel' },
        e('div', { className: 'pm-skel__line', style: { width: '46%' } }),
        e('div', { className: 'pm-skel__line', style: { width: '82%' } }),
        e('div', { className: 'pm-skel__line', style: { width: '64%' } }))
    }

    /** 空态：一块虚线区，给下一步该做什么。 */
    function Empty(props) {
      return e('div', { className: 'pm-empty' },
        e('div', { className: 'pm-empty__mark', 'aria-hidden': 'true' }),
        e('div', null, props.children))
    }

    /**
     * AGENTS.md 作用域清单：发送页与系统页共用。
     *
     * 宿主只读「存在且非空」的文件，未创建的作用域本来就会被跳过。过去面板只
     * 显示已存在的那几个，看起来像全局和共享全局「不见了」。这里把候选全部
     * 列出来，并明确标注「未创建」，不替用户写任何文件。
     *
     * @param {object} props - files: 候选数组。
     * @returns {object|null} 卡片。
     */
    function AgentsScopeCard(props) {
      var files = Array.isArray(props.files) ? props.files : []
      if (files.length === 0) return null
      var existsCount = 0
      for (var ci = 0; ci < files.length; ci += 1) if (files[ci].exists === true) existsCount += 1
      return e('section', {
        className: 'pm-card pm-rise', 'data-tone': 'slate',
      },
        e('div', { className: 'pm-part__head' },
          e('span', { className: 'pm-part__title' }, 'AGENTS.md 作用域'),
          e('span', { className: 'pm-part__meta' }, existsCount + ' / ' + files.length + ' 个已创建'),
          e('span', { style: { flex: 1 } }),
          e(Chip, { tone: 'slate', dot: false }, '宿主按存在与否读取')),
        e('div', { className: 'pm-tiny', style: { margin: '3px 0 5px' } },
          '未创建的作用域不是被隐藏，而是宿主读不到；这里只列出来，不会自动写盘。'),
        files.map(function (file, index) {
          var item = file !== null && typeof file === 'object' ? file : {}
          var path = typeof item.path === 'string' ? item.path : ''
          var name = item.display || item.label || item.scope || 'AGENTS.md'
          return e('div', { key: 'sc' + index, className: 'pm-scope' },
            e('div', { className: 'pm-scope__row' },
              e('span', { className: 'pm-scope__name', title: path }, name),
              e(Chip, { tone: item.exists === true ? 'mint' : 'slate', dot: false }, item.label || item.scope || '作用域'),
              e('span', { style: { flex: 1 } }),
              e('span', { className: 'pm-part__bytes' }, item.exists === true ? kb(item.bytes || 0) : '未创建')),
            path === '' ? null : e('div', { className: 'pm-scope__path', title: path }, path))
        }))
    }

    /**
     * 下拉选择器。
     *
     * 不用原生 `<select>`：它的展开列表由浏览器/系统绘制，页面 CSS 管不到，
     * 深色主题下就会出现「白底白字」。这里自绘列表，颜色全部取宿主的 token，
     * 主题切换时变量自己变；`colorScheme` 跟着根元素走，深色下滚动条也是深的。
     *
     * 菜单挂到 body：面板是滚动容器，菜单留在里面会被裁掉。定位用 fixed，
     * 打开、窗口尺寸变化和滚动时都重新量一次。
     *
     * @param {object} props - value/options/onChange/disabled/placeholder/ariaLabel。
     * @returns {object} React 元素。
     */
    function Select(props) {
      var options = Array.isArray(props.options) ? props.options : []
      var openS = React.useState(false)
      var activeS = React.useState(-1)
      var rectS = React.useState(null)
      var open = openS[0], setOpen = openS[1]
      var active = activeS[0], setActive = activeS[1]
      var rect = rectS[0], setRect = rectS[1]
      var triggerS = React.useRef(null)
      var menuS = React.useRef(null)
      var disabled = props.disabled === true
      var current = -1
      for (var i = 0; i < options.length; i += 1) {
        if (options[i].value === props.value) { current = i; break }
      }
      var currentLabel = current >= 0 ? options[current].label : (props.placeholder || '')

      function enabledFrom(start, step) {
        if (options.length === 0) return -1
        var at = start
        for (var n = 0; n < options.length; n += 1) {
          at = (at + step + options.length) % options.length
          if (options[at].disabled !== true) return at
        }
        return -1
      }

      function openMenu() {
        if (disabled) return
        var node = triggerS.current
        if (node === null) return
        var box = node.getBoundingClientRect()
        setRect({ left: box.left, top: box.bottom, width: box.width, height: box.height })
        setActive(current >= 0 ? current : enabledFrom(-1, 1))
        setOpen(true)
      }

      function closeMenu(refocus) {
        setOpen(false)
        if (refocus === true && triggerS.current !== null) {
          try { triggerS.current.focus() } catch (_) { /* 元素可能已卸载 */ }
        }
      }

      function choose(at) {
        if (disabled) return
        var row = options[at]
        if (row === undefined || row.disabled === true) return
        closeMenu(true)
        if (row.value !== props.value && typeof props.onChange === 'function') props.onChange(row.value)
      }

      // 触发器被禁用时，已经展开的菜单也必须收起：辅助技术可以绕过
      // pointerdown 直接激活选项，靠 mousedown 收菜单并不可靠。
      React.useEffect(function () {
        if (disabled && open) setOpen(false)
      }, [disabled, open])

      // 打开期间：窗口变化时重算位置；点到外面或按 Esc 就收起。
      React.useEffect(function () {
        if (!open) return undefined
        function place() {
          var node = triggerS.current
          if (node === null) return
          var box = node.getBoundingClientRect()
          setRect({ left: box.left, top: box.bottom, width: box.width, height: box.height })
        }
        function away(event) {
          var target = event.target
          if (triggerS.current !== null && triggerS.current.contains(target)) return
          if (menuS.current !== null && menuS.current.contains(target)) return
          closeMenu(false)
        }
        // 菜单在 body 上，键盘焦点可能仍在页面其它位置：Esc 必须在文档级也生效，
        // 否则点开后再按 Esc 收不起来。
        function escape(event) {
          if (event.key !== 'Escape') return
          event.preventDefault()
          closeMenu(true)
        }
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        document.addEventListener('mousedown', away, true)
        document.addEventListener('keydown', escape, true)
        return function () {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
          document.removeEventListener('mousedown', away, true)
          document.removeEventListener('keydown', escape, true)
        }
      }, [open])

      // 键盘选中项滚进可视区。
      React.useEffect(function () {
        if (!open || menuS.current === null) return
        var row = menuS.current.querySelector('[data-active="true"]')
        if (row !== null && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
      }, [open, active])

      function onKeyDown(event) {
        var key = event.key
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          event.preventDefault()
          if (!open) { openMenu(); return }
          setActive(enabledFrom(active, key === 'ArrowDown' ? 1 : -1))
        } else if (key === 'Home' || key === 'End') {
          if (!open) return
          event.preventDefault()
          setActive(enabledFrom(key === 'Home' ? -1 : 0, 1))
          if (key === 'End') {
            for (var at = options.length - 1; at >= 0; at -= 1) {
              if (options[at].disabled !== true) { setActive(at); break }
            }
          }
        } else if (key === 'Enter' || key === ' ') {
          if (!open) { event.preventDefault(); openMenu(); return }
          event.preventDefault()
          choose(active)
        } else if (key === 'Escape') {
          if (open) { event.preventDefault(); closeMenu(true) }
        } else if (key === 'Tab') {
          if (open) closeMenu(false)
        }
      }

      var trigger = e('button', {
        ref: triggerS,
        type: 'button',
        role: 'combobox',
        'aria-haspopup': 'listbox',
        'aria-expanded': open ? 'true' : 'false',
        'aria-label': props.ariaLabel,
        disabled: disabled,
        className: 'pm-select' + (open ? ' is-open' : ''),
        onClick: function () { if (open) closeMenu(false); else openMenu() },
        onKeyDown: onKeyDown,
      },
        e('span', { className: 'pm-select__value', title: currentLabel }, currentLabel),
        e('span', { className: 'pm-select__chev', 'aria-hidden': 'true' }, '▾'))

      if (!open || rect === null) return trigger

      // 空间不够就向上翻；再不够就矮一点，至少还能滚。
      var margin = 8
      var viewportH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800
      var viewportW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1200
      var width = Math.max(rect.width, 160)
      var maxHeight = Math.min(280, Math.max(120, viewportH - rect.top - margin))
      var below = rect.height + 4 + Math.min(maxHeight, options.length * 30 + 8) + margin <= viewportH
      var top = below ? rect.top + rect.height + 4 : Math.max(margin, rect.top - Math.min(maxHeight, options.length * 30 + 8) - 4)
      var left = Math.min(Math.max(margin, rect.left), Math.max(margin, viewportW - width - margin))
      var menuStyle = { left: left, top: top, width: width, maxHeight: maxHeight }

      var rows = options.map(function (row, index) {
        var selected = index === current
        var isActive = index === active
        return e('div', {
          key: 'o' + index + ':' + String(row.value),
          role: 'option',
          'aria-selected': selected ? 'true' : 'false',
          'aria-disabled': row.disabled === true ? 'true' : undefined,
          'data-active': isActive ? 'true' : 'false',
          className: 'pm-option'
            + (selected ? ' is-on' : '')
            + (isActive ? ' is-active' : '')
            + (row.disabled === true ? ' is-disabled' : ''),
          onMouseEnter: function () { if (row.disabled !== true) setActive(index) },
          onMouseDown: function (event) { event.preventDefault() },
          onClick: function () { choose(index) },
        },
          e('span', { className: 'pm-option__text' }, row.label),
          selected ? e('span', { className: 'pm-option__check', 'aria-hidden': 'true' }, '✓') : null)
      })

      var menu = e('div', {
        ref: menuS,
        role: 'listbox',
        'aria-label': props.ariaLabel,
        className: 'pm-menu',
        style: menuStyle,
        onKeyDown: onKeyDown,
      }, rows)

      if (typeof ReactDOM !== 'undefined' && ReactDOM !== null && typeof ReactDOM.createPortal === 'function') {
        return e(React.Fragment, null, trigger, ReactDOM.createPortal(menu, document.body))
      }
      return e(React.Fragment, null, trigger, menu)
    }

    /**
     * 落点线画在行的上沿还是下沿。用内阴影而不是另插一条 div：落点提示不能占
     * 布局，否则行高一变，指针底下那一行就跟着跳。
     */
    function dropLine(side) {
      return side === 'before' ? S.dropBefore : side === 'after' ? S.dropAfter : null
    }

    /**
     * 让位位移：目标缝打开时，挡在前面的行整体挪开一个被拖行的高度。
     *
     * 只用 transform，不改文档流——`slotAt` 量的是拖动开始时的原始矩形，
     * 行如果真被撑开，中线会跟着变，落点就会在两条缝之间来回跳。
     *
     * @param {number} shift - 像素；正数向下、负数向上。
     * @returns {object|null} 内联样式。
     */
    function shiftStyle(shift) {
      if (!shift) return null
      return {
        transform: 'translate3d(0,' + shift + 'px,0)',
        transition: 'transform 190ms cubic-bezier(.22,.86,.26,1)',
      }
    }

    /**
     * 某一行该让多少：在「被拖行」与「落点」之间的行整体让开，其余不动。
     *
     * @param {number} index - 这一行在作用域里的下标。
     * @param {number} from - 被拖行原来的下标。
     * @param {number} to - 松手后它会落到的下标。
     * @param {number} gap - 一行的高度加行距。
     * @returns {number} 位移像素。
     */
    function shiftForIndex(index, from, to, gap) {
      if (!gap || from < 0 || to < 0 || to === from) return 0
      // 往上拖：落点以上的行整体下移，补上被拖行走后留下的空。
      if (to < from && index >= to && index < from) return gap
      // 往下拖：落点以下的行整体上移。
      if (to > from && index > from && index <= to) return -gap
      return 0
    }

    /**
     * 指针落在第几条缝上：返回「要插到第几行前面」的下标，停在所有行中线之下时
     * 返回行数（即最后一行后面）。
     *
     * 只看竖直方向：指针落在哪两条中线之间就是哪条缝，行与行之间的空白同样有
     * 归属，不必正好压在某一行的上半或下半。
     *
     * @param {number[]} mids - 各行中线的纵坐标，从小到大。
     * @param {number} y - 指针的视口纵坐标。
     * @returns {number} 插入位置的下标。
     */
    function slotIndex(mids, y) {
      var index = 0
      while (index < mids.length && y >= mids[index]) index += 1
      return index
    }

    /**
     * 把「插到第 index 行前面」换算成被拖的那一项挪走之后的位置，用来判断这一放
     * 是不是回到了原位。
     *
     * @param {number} index - {@link slotIndex} 的结果。
     * @param {number} from - 被拖那一项原来的下标。
     * @returns {number} 它在新列表里的下标。
     */
    function landsAt(index, from) {
      return index <= from ? index : index - 1
    }

    /**
     * 指针是否进了滚动容器的边缘带，该往哪边滚、滚多快。
     *
     * 拖到列表上/下边缘时列表要自己滚起来，否则够不着视口外的那几行。离边越近
     * 滚得越快：ratio 在带的内沿为 0，在容器边上为 1。指针不在容器里就不滚。
     *
     * @param {{ top: number, bottom: number }} rect - 滚动容器的视口矩形。
     * @param {number} y - 指针的视口纵坐标。
     * @param {number} edge - 边缘带宽度（像素）。
     * @returns {{ dir: number, ratio: number }} dir 为 -1（向上）、0（不动）或 1（向下）。
     */
    function edgeScroll(rect, y, edge) {
      if (y < rect.top || y > rect.bottom) return { dir: 0, ratio: 0 }
      if (y < rect.top + edge) return { dir: -1, ratio: 1 - (y - rect.top) / edge }
      if (y > rect.bottom - edge) return { dir: 1, ratio: (y - (rect.bottom - edge)) / edge }
      return { dir: 0, ratio: 0 }
    }

    /** 悬停时要告诉透视的东西：这条便签是谁、这一轮它开没开。 */
    function focusOf(row) {
      return { noteId: row.id, title: row.title, policy: row.policy, enabled: row.enabled === true, empty: !row.preview, origin: 'global' }
    }

    /** 一条便签：勾选、点开取正文、编辑标题正文（标题行上的按钮改为「保存」）、拖动换位。 */
    function NoteRow(props) {
      var row = props.row
      var openS = React.useState(false)
      var bodyS = React.useState(null)
      var revRef = React.useRef(props.rev)
      var open = openS[0], setOpen = openS[1]
      var body = bodyS[0], setBody = bodyS[1]
      var editing = props.editing === true
      var draft = editing ? props.draft : null

      // 面板在空闲时会跟随磁盘；整份数据换了新 revision 之后，已经展开的正文
      // 不能继续显示旧缓存，否则列表变了、展开的还是上一版。
      React.useEffect(function () {
        if (revRef.current === props.rev) return
        revRef.current = props.rev
        setBody(null)
        if (open) {
          props.loadBody(row.id).then(function (text) { setBody(text) }).catch(function () {})
        }
      }, [props.rev])

      // 进入编辑时把已展开的只读正文收起来：否则标题还能点开旧正文，同一段内容
      // 会同时出现在上方（只读）和编辑框里，看起来像复制了一份。
      React.useEffect(function () {
        if (editing) setOpen(false)
      }, [editing])

      function toggle() {
        if (editing) return
        if (open) { setOpen(false); return }
        if (body !== null) { setOpen(true); return }
        props.loadBody(row.id).then(function (text) { setBody(text); setOpen(true) })
      }

      var out = [
        e('div', { key: 'h', className: 'pm-note__head' },
          e('span', {
            key: 'g',
            className: 'pm-grip',
            'aria-hidden': 'true',
            title: editing ? '编辑中不能拖动' : (props.merging === true ? '合并模式下不拖动' : '按住拖动换位'),
            onMouseDown: function (ev) {
              if (editing || props.merging === true) return
              props.onGripDown(ev)
            },
          }),
          // 合并模式下勾选取代「打开正文」：此时点标题是选择，不是阅读。
          props.merging === true
            ? e('span', {
              key: 'pick',
              className: 'pm-pick' + (props.picked === true ? ' is-on' : ''),
              'aria-hidden': 'true',
            }, props.picked === true ? '✓' : '')
            : e('input', {
              key: 'cb', type: 'checkbox', checked: row.enabled === true, disabled: props.busy,
              onChange: function () { props.onToggle(row) },
            }),
          e('span', {
            key: 't', className: 'pm-note__title', title: editing ? '编辑中，先保存或取消' : row.title,
            onClick: function () {
              if (props.merging === true) props.onPick()
              else if (!editing) toggle()
            },
          }, row.title),
          e('button', {
            key: 'p', type: 'button', className: 'pm-chip',
            'data-tone': POLICY_TONE[row.policy] || 'slate',
            title: (POLICY[row.policy] || row.policy) + '：点一下切换到' + (row.policy === 'suffix' ? '前缀' : '后缀') + '。',
            disabled: props.busy === true,
            onClick: function () { props.onCycle(row) },
          }, e('i', { className: 'pm-chip__dot' }), POLICY_SHORT[row.policy] || row.policy),
          e('span', { key: 'a', className: 'pm-note__acts' },
            e(Btn, {
              key: 'e',
              small: true,
              disabled: props.busy,
              onClick: function () { if (editing) props.onSave(); else props.onEdit(row) },
            }, editing ? '保存' : '编辑'),
            e(Btn, { key: 'd', small: true, variant: 'ghost', disabled: props.busy || editing, onClick: function () { props.onDelete(row) } }, '删除'))),
      ]

      if (open && !editing) out.push(e('div', { key: 'b', className: 'pm-note__body' }, e('pre', { className: 'pm-pre' }, body === null ? '加载中…' : body)))

      if (editing) {
        out.push(e('div', {
          key: 'ed',
          className: 'pm-note__edit',
          "data-edit-body": row.id,
        },
          e('input', {
            key: 'ti', className: 'pm-input', value: draft.title, placeholder: '标题',
            "data-field": 'title',
            onChange: function (ev) { props.onDraft({ title: ev.target.value }) },
          }),
          e('textarea', {
            key: 'bo', className: 'pm-area', value: draft.body, placeholder: '正文',
            "data-field": 'body',
            onChange: function (ev) { props.onDraft({ body: ev.target.value }) },
          }),
          e('div', { key: 'ac', style: Object.assign({}, S.row, { gap: 6 }) },
            e(Btn, { key: 'c', small: true, disabled: props.busy, onClick: function () { props.onCancel() } }, '取消'),
            e('span', { key: 'h', className: 'pm-tiny' }, '编辑中不能拖拽或合并'))))
      }

      // 悬停不再弹预览浮层：指针停在这条便签上，透视里对应的字段自己亮起来。
      // data-item / data-note-id 是拖动时量行高用的锚点。
      return e('div', {
        "data-note-id": row.id,
        "data-item": 'note',
        "data-editing": editing ? 'true' : 'false',
        "data-on": row.enabled === true ? 'true' : 'false',
        "data-used": row.used === true ? 'true' : 'false',
        "data-policy": row.policy || 'prefix',
        "data-drop-side": props.dropSide || undefined,
        className: 'pm-card pm-note pm-rise' + (editing ? ' is-editing' : '') + (props.dropSide ? ' is-drop' : '') + (props.shift ? ' is-shifting' : '') + (props.dragging ? ' is-drag-source' : ''),
        style: Object.assign({ '--pm-i': String(Math.min(props.at || 0, 8)) },
          editing ? S.cardEditing : {},
          props.merging === true && props.picked === true ? S.cardPicked : {},
          dropLine(props.dropSide) || {},
          shiftStyle(props.shift) || {}),
        onMouseEnter: function () { props.onFocus(focusOf(row)) },
        onMouseLeave: props.onBlur,
      }, out)
    }

    /** 展开后的一句话摘要：已列出几条、还有几条没取。 */
    function shownWord(shown, total) {
      if (shown >= total) return '已全部列出'
      return '已列出 ' + shown + ' 条，其余点「加载更多成员」'
    }

    /**
     * 组合块：标头是一张可拖的卡片（整体换位），展开后成员行各自可在组内换位。
     *
     * 组合自己没有编辑态，但只要有人正在编辑便签，整张面板的拖动都停用。
     */
    function GroupBlock(props) {
      var g = props.group
      // 成员行随展开而挂载，默认折叠；展开状态放在组件里，刷新分组不改。
      var openedS = React.useState(false)
      var opened = openedS[0], setOpened = openedS[1]
      // 成员直接用快照里的那一份：服务端按当前窗口给每个组合预带前 N 名，要看得更多
      // 就点「加载更多成员」把窗口拉大。这里不另存一份——存下来的那份在写入之后不会
      // 更新，改了成员勾选，屏幕上还是旧状态。
      // 成员默认折叠：不展开就按组合整体算一行，展开后占掉好几屏，顺序会说不清。
      var members = opened ? (g.members || []) : []

      var merging = props.merging === true
      var picked = props.picked === true
      // 组合里有正在编辑的那一条：整块不能拖，也不接受组内换位。
      var lockedInside = (g.members || []).some(function (m) { return m.id === props.lockedId })
      // 本组成员之间拖动时，落点线画在成员行上。
      var memberDrop = props.memberDrop

      var head = e('div', {
        key: 'h',
        className: 'pm-note__head',
        // 悬停在标头上：透视里把整个组合的成员一起点亮。
        onMouseEnter: function () { props.onFocus({ groupId: g.id, name: g.name, origin: 'global' }) },
        onMouseLeave: props.onBlur,
      },
        e('span', {
          key: 'g', className: 'pm-grip',
          'aria-hidden': 'true',
          title: lockedInside ? '组合里有正在编辑的便签，不能拖动'
            : (merging ? '合并模式下不拖动' : '按住拖动整个组合'),
          onMouseDown: function (ev) {
            if (lockedInside || merging) return
            props.onGripDown(ev)
          },
        }),
        merging
          ? e('span', {
            key: 'pick',
            className: 'pm-pick' + (picked ? ' is-on' : ''),
            'aria-hidden': 'true',
          }, picked ? '✓' : '')
          : e('input', {
            key: 'cb', type: 'checkbox', disabled: props.busy,
            ref: function (n) { if (n) n.indeterminate = g.state === 'mixed' },
            checked: g.state === 'on',
            onChange: function () { props.onToggle(g) },
          }),
        e('span', {
          key: 'n', className: 'pm-group__name', title: g.name,
          // 合并模式下点名字是选择，不是别的。
          onClick: function () { if (merging) props.onPick() },
        }, g.name),
        e(Chip, { key: 'c', tone: 'violet', dot: false }, g.memberTotal + ' 条'),
        // 改名放在展开体里，与下面的成员行（各有「正文」「移出」）分开；标题行
        // 只剩勾选、展开、解散三个按钮。
        e('span', { key: 'acts', className: 'pm-note__acts' },
          e(Btn, { key: 'o', small: true, variant: 'ghost', onClick: function () { setOpened(!opened) } }, opened ? '收起' : '展开'),
          e(Btn, { key: 'x', small: true, variant: 'ghost', onClick: function () { props.onDissolve(g) } }, '解散')))

      var out = [head]
      if (opened) {
        var memberRows = members.map(function (m, mi) {
          var memberEditing = m.id === props.lockedId
          var side = memberDrop !== null && memberDrop.id === m.id ? memberDrop.side : null
          var memberShift = props.memberShift === null || props.memberShift === undefined
            ? 0
            : shiftForIndex(mi, props.memberShift.from, props.memberShift.to, props.memberShift.gap)
          return e('div', {
            key: 'w:' + m.id,
            "data-item": 'member',
            "data-note-id": m.id,
            "data-on": m.enabled === true ? 'true' : 'false',
            "data-used": m.enabled === true ? 'true' : 'false',
            "data-drop-side": side || undefined,
            className: 'pm-member' + (side ? ' is-drop' : '') + (memberShift ? ' is-shifting' : '') + (m.id === props.draggingMember ? ' is-drag-source' : ''),
            style: Object.assign({}, dropLine(side) || {},
              shiftStyle(memberShift) || {},
              memberEditing ? S.cardEditing : {}),
            onMouseEnter: function () { props.onFocus(focusOf(m)) },
            onMouseLeave: props.onBlur,
          },
            e('span', {
              key: 'g',
              className: 'pm-grip',
              'aria-hidden': 'true',
              title: memberEditing ? '编辑中不能拖动' : (merging ? '合并模式下不拖动' : '同组内上下换位'),
              onMouseDown: function (ev) {
                if (memberEditing || merging || lockedInside) return
                props.onMemberGripDown(m.id, ev)
              },
            }),
            e('input', {
              key: 'cb', type: 'checkbox', checked: m.enabled === true, disabled: props.busy,
              onChange: function () { props.onToggleMember(g, m) },
            }),
            e('span', { key: 't', className: 'pm-member__name', title: m.title }, m.title),
            e('span', { key: 'acts', className: 'pm-member__acts' },
              e(Btn, { key: 'o', small: true, variant: 'ghost', onClick: function () { props.onMemberBody(g, m) } }, '正文'),
              e(Btn, { key: 'x', small: true, variant: 'ghost', disabled: memberEditing, onClick: function () { props.onRemoveMember(g, m) } }, '移出')))
        })

        out.push(e('div', { key: 'members', className: 'pm-members' },
          memberRows.concat([
            e('div', { key: 'tools', style: Object.assign({}, S.row, { gap: 6, padding: '3px 0' }) },
              e(Btn, {
                small: true, variant: 'ghost',
                onClick: function () {
                  var name = window.prompt('组合名称', g.name)
                  if (name) props.onRename(g, name)
                },
              }, '改名'),
              e('span', { key: 'hint', className: 'pm-tiny' }, '共 ' + g.memberTotal + ' 条 · ' + shownWord(members.length, g.memberTotal)),
              e('span', { key: 'sp', style: { flex: 1 } }),
              members.length < g.memberTotal
                ? e(Btn, { key: 'm', small: true, disabled: props.busy, onClick: props.onMoreMembers }, '加载更多成员')
                : null),
          ])))
      }

      if (props.memberBody !== null && props.memberBody !== undefined) {
        out.push(e('div', { key: 'mb', className: 'pm-note__body', style: { marginLeft: 12 } },
          e('pre', { className: 'pm-pre' }, props.memberBody)))
      }

      // 整块是一行：顶层拖动把它整体当作落点，展开的成员跟着组合走。
      // data-item / data-group-id 是拖动时量行高用的锚点。
      return e('div', {
        "data-group-id": g.id,
        "data-item": 'group',
        "data-used": g.used === true ? 'true' : 'false',
        "data-policy": g.policy || 'prefix',
        "data-drop-side": props.dropSide || undefined,
        className: 'pm-card pm-group pm-rise' + (opened ? ' is-open' : '') + (props.dropSide ? ' is-drop' : '') + (props.shift ? ' is-shifting' : '') + (props.dragging ? ' is-drag-source' : ''),
        style: Object.assign({ '--pm-i': String(Math.min(props.at || 0, 8)) },
          merging && picked ? S.cardPicked : {},
          dropLine(props.dropSide) || {},
          shiftStyle(props.shift) || {}),
      }, out)
    }

    /**
     * 便签 + 组合的合并列表，以及编辑、合并、拖动三件事的状态。
     *
     * 一个下拉框、一张拖拽卡片、一次保存都只对应一种状态，这段代码是它们的
     * 唯一拥有者：谁在编辑、草稿是什么、合并选了哪些、指针正指在哪条缝上。
     * 行组件只报告「按了我的把手」「指针停在我身上」，从不自己保存副本。
     */
    function NoteFlow(props) {
      var d = props.data
      var act = props.act
      var editS = React.useState(null)
      var editing = editS[0], setEditing = editS[1]

      // 唯一编辑者：换一条就丢弃上一条的草稿并提示，而不是把两条都留在屏幕上。
      function start(row) {
        if (editing !== null && editing.id === row.id) return
        if (editing !== null && (editing.dirty === true)) {
          if (!window.confirm('「' + editing.title + '」的修改尚未保存，放弃并编辑「' + row.title + '」？')) return
        }
        act.loadNoteBody(row.id).then(function (body) {
          setEditing({ id: row.id, title: row.title, body: body || '', draft: { title: row.title, body: body || '' }, dirty: false })
        })
      }

      function cancel() { setEditing(null) }

      function save() {
        if (editing === null) return Promise.resolve(null)
        var patch = {}
        if (editing.draft.title !== editing.title) patch.title = editing.draft.title
        if (editing.draft.body !== editing.body) patch.body = editing.draft.body
        // 先收起编辑态：保存成功后列表整体重画，编辑框不该还挂在旧那一行上。
        setEditing(null)
        if (Object.keys(patch).length === 0) return Promise.resolve(null)
        return act.updateNote({ id: editing.id, title: editing.title, groupId: null, enabled: false }, patch)
      }

      // 合并模式：拖动只换位，合成组合改由「合并」按钮发起。
      // 选中集合里既有便签 id，也有 `g:` 前缀的组合 id——选中一个组合等于选中
      // 它的全部成员，比让用户逐条勾选成员更接近「把这两组东西并起来」。
      var mergeS = React.useState(null)
      var merge = mergeS[0], setMerge = mergeS[1]

      function pickedOf(id) { return merge !== null && merge.picked[id] === true }

      function togglePick(id) {
        if (merge === null) return
        var next = Object.assign({}, merge.picked)
        if (next[id] === true) delete next[id]
        else next[id] = true
        setMerge({ picked: next })
      }

      /**
       * 结束合并：把选中的便签与组合一次折成一个组合。
       *
       * 只选了零项或一项时不发请求，留在合并模式里等用户继续选——把「选错一个」
       * 变成一次提示，而不是一次失败的写入。
       */
      function finishMerge() {
        if (merge === null) return Promise.resolve(null)
        var liveNotes = new Set((d.notes.items || []).map(function (note) { return note.id }))
        var liveGroups = new Set((d.groups || []).map(function (group) { return group.id }))
        var noteIds = []
        var groupIds = []
        Object.keys(merge.picked).forEach(function (key) {
          if (key.indexOf('g:') === 0) {
            if (liveGroups.has(key.slice(2))) groupIds.push(key.slice(2))
          } else if (liveNotes.has(key)) noteIds.push(key)
        })
        if (noteIds.length + groupIds.length < 2) {
          act.warn('至少选两条仍然存在的便签或组合')
          return Promise.resolve(null)
        }
        var guard = editing === null ? null : editing.id
        return act.merge({ noteIds: noteIds, groupIds: groupIds, lockedNoteId: guard }).then(function (result) {
          setMerge(null)
          return result
        })
      }

      // 编辑期间只有这一条是「冻结」的；面板其余部分照常可拖、可排序、可合并。
      var lockedId = editing === null ? null : editing.id

      // 顶层列表：组合和分页来的散装便签，各按服务端给的序号排。
      // 已启用的便签（前缀和后缀都算）先整体上浮，被禁用/空正文的沉底；
      // 同一启用档内仍按前缀、后缀、服务端序号排。
      var allTop = d.groups
        .map(function (g) { return { kind: 'group', at: g.index, id: g.id, g: g, used: g.used === true } })
        .concat(d.notes.items
          .filter(function (row) { return row.category !== 'group-member' && !row.groupId })
          .map(function (row) { return { kind: 'note', at: row.topIndex, id: row.id, row: row, used: row.used === true } }))
        .sort(function (a, b) {
          var ap = a.kind === 'note' ? a.row.policy : a.g.policy
          var bp = b.kind === 'note' ? b.row.policy : b.g.policy
          return (b.used === true ? 1 : 0) - (a.used === true ? 1 : 0)
            || (ap === 'suffix' ? 1 : 0) - (bp === 'suffix' ? 1 : 0)
            || a.at - b.at
        })

      // 「隐藏未使用」只影响眼前这一层，不改数据：正在编辑的那一条永远保留，
      // 否则刚点开正文，行就被过滤掉，用户会以为便签被删了。
      // 计数按「便签」算，不按行算：一个组合行里可能有三张成员便签。
      var hideUnused = props.hideUnused === true
      var hiddenNotes = 0
      var unusedNotes = 0
      for (var ui = 0; ui < allTop.length; ui += 1) {
        var candidate = allTop[ui]
        var candidateNotes = candidate.kind === 'note' ? 1 : (candidate.g.members || []).length
        var used = candidate.kind === 'note'
          ? candidate.row.used === true
          : candidate.g.used === true
        if (!used) unusedNotes += candidateNotes
      }
      var top = allTop.filter(function (item) {
        if (!hideUnused) return true
        var keep = item.kind === 'note'
          ? item.row.used === true || (editing !== null && editing.id === item.row.id)
          : item.g.used === true || (editing !== null && (item.g.members || []).some(function (m) { return m.id === editing.id }))
        if (!keep) hiddenNotes += item.kind === 'note' ? 1 : (item.g.members || []).length
        return keep
      })

      // --- 拖动换位 ---------------------------------------------------------
      // 一台小状态机：按下把手只是「预备」，指针竖直移动超过 4px 才算拖；拖动中
      // 只记「指针现在指在哪条缝上」，松手时把它发成一次换位。
      // 监听挂在 window 的捕获阶段：面板里别的组件会在冒泡路上 stopPropagation，
      // 挂在冒泡阶段就收不到 mouseup，拖动会「粘住」。
      var dragS = React.useState(null)
      var drag = dragS[0], setDrag = dragS[1]
      var held = React.useRef(null)
      var root = React.useRef(null)
      var stop = React.useRef(null)
      // 跟手的浮卡是真实 DOM 的克隆：便签、组合、成员三种行各不相同，克隆能原样
      // 保留徽标、勾选框和展开体，不用为三种形状各写一份浮层。
      var ghostRef = React.useRef(null)
      // 拖动期间的边缘自动滚动：按下时找到列表所在的滚动容器，指针进入它上/下
      // EDGE 像素之内就按帧滚，行随滚动移动后落点按指针的新相对位置重算。
      var scrollBox = React.useRef(null)
      var lastY = React.useRef(0)
      var lastX = React.useRef(0)
      var frame = React.useRef(0)
      var EDGE = 28
      var SLOW = 4
      var FAST = 18
      // 拖动期间会重渲染，挂在 window 上的监听却是按下那一刻的闭包；它们要读的
      // 最新值放在这个 ref 里，免得用到过期的编辑态和动作表。
      var live = React.useRef(null)
      live.current = { act: act, lockedId: lockedId, blur: props.onBlur }

      /**
       * 从便签列表往上找真正在滚动的那个容器。
       *
       * 便签列表自己不滚（flex:1 的那一层才是），所以要从根往上找第一个 overflow-y
       * 为 auto / scroll 且内容比视口高的祖先；找不到就不自动滚，拖动照旧。
       *
       * @param {Element|null} node - 起点元素。
       * @returns {Element|null} 滚动容器。
       */
      function scrollParentOf(node) {
        for (var cur = node; cur !== null && cur !== undefined && cur !== document.body; cur = cur.parentElement) {
          var overflow = window.getComputedStyle(cur).overflowY
          if ((overflow === 'auto' || overflow === 'scroll') && cur.scrollHeight > cur.clientHeight + 1) return cur
        }
        return null
      }

      /**
       * 这个环境是否要求减少动效。是的话浮卡仍然跟手（不然拖拽没有反馈），
       * 但不做倾斜、缩放和落位补间，松手即消失。
       *
       * @returns {boolean} 是否减弱。
       */
      function reduceMotion() {
        try {
          return window.matchMedia('(prefers-reduced-motion: reduce)').matches
        } catch (_) {
          return false
        }
      }

      /**
       * 把被拖的那一行克隆成跟手的浮卡。
       *
       * 挂到 body 而不是列表里：右栏可能有 overflow 与层叠上下文，挂在里面会被
       * 裁掉。CSS 变量从 `.pm-root` 逐条复制，克隆的颜色、字体才和原行一致。
       *
       * @param {object} session - 拖动会话。
       * @returns {Element|null} 浮卡。
       */
      function liftGhost(session) {
        if (ghostRef.current !== null || session.node === null || session.node === undefined) return ghostRef.current
        var rect = session.origin
        var clone = session.node.cloneNode(true)
        clone.removeAttribute('data-item')
        clone.removeAttribute('data-note-id')
        clone.removeAttribute('data-group-id')
        clone.removeAttribute('data-drop-side')
        var nested = clone.querySelectorAll('[data-item]')
        for (var i = 0; i < nested.length; i += 1) {
          nested[i].removeAttribute('data-item')
          nested[i].removeAttribute('data-note-id')
          nested[i].removeAttribute('data-group-id')
        }
        clone.classList.remove('pm-rise', 'is-drop', 'is-shifting', 'is-drag-source')
        clone.classList.add('pm-drag-float')
        clone.setAttribute('aria-hidden', 'true')
        clone.style.width = rect.width + 'px'
        clone.style.height = rect.height + 'px'
        clone.style.opacity = '0'
        clone.style.transform = 'translate3d(' + rect.left + 'px,' + rect.top + 'px,0) scale(.985)'
        var host = root.current !== null && typeof root.current.closest === 'function'
          ? (root.current.closest('.pm-root') || root.current)
          : null
        if (host !== null) {
          var computed = window.getComputedStyle(host)
          for (var s = 0; s < computed.length; s += 1) {
            var name = computed[s]
            if (name.indexOf('--pm-') === 0) clone.style.setProperty(name, computed.getPropertyValue(name))
          }
        }
        document.body.appendChild(clone)
        ghostRef.current = clone
        // 下一帧再抬起来：直接设最终值会让 transition 从 0 开始，看起来像闪一下。
        window.requestAnimationFrame(function () {
          if (ghostRef.current !== clone) return
          clone.style.opacity = '1'
        })
        return clone
      }

      /**
       * 浮卡跟手。只用 transform，不触发布局。
       *
       * @param {MouseEvent} ev - 指针事件。
       * @returns {void}
       */
      function moveGhost(ev) {
        var session = held.current
        var clone = ghostRef.current
        if (session === null || clone === null) return
        var x = ev.clientX - session.offsetX
        var y = ev.clientY - session.offsetY
        var lean = reduceMotion() ? '' : ' rotate(-1.15deg)'
        var scale = reduceMotion() ? '' : ' scale(1.012)'
        clone.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)' + lean + scale
      }

      /**
       * 松手：浮卡落到目标缝并淡出；取消时原地淡出。
       *
       * @param {Element|null} clone - 浮卡。
       * @param {object|null} target - 落点。
       * @param {object|null} session - 拖动会话。
       * @returns {void}
       */
      function settleGhost(clone, target, session) {
        if (clone === null || clone === undefined) return
        if (reduceMotion()) {
          clone.remove()
          return
        }
        var delta = session !== null && scrollBox.current !== null
          ? scrollBox.current.scrollTop - (session.scrollStart || 0)
          : 0
        var to = null
        if (target !== null && session !== null && session.scope !== null && session.scope !== undefined) {
          for (var i = 0; i < session.scope.rows.length; i += 1) {
            var row = session.scope.rows[i]
            if (row.kind === target.kind && row.id === target.id) {
              to = {
                left: row.left,
                top: row.top - delta + (target.side === 'after' ? row.height : 0) - (session.offsetY || 0),
              }
              break
            }
          }
        }
        clone.style.transition = 'transform 180ms cubic-bezier(.22,.86,.26,1), opacity 150ms ease'
        if (to !== null) {
          clone.style.transform = 'translate3d(' + to.left + 'px,' + to.top + 'px,0) scale(.97)'
        }
        clone.style.opacity = '0'
        window.setTimeout(function () { clone.remove() }, 210)
      }

      /** 立刻清掉浮卡。 */
      function dropGhost() {
        var clone = ghostRef.current
        ghostRef.current = null
        if (clone !== null && clone.parentNode !== null) clone.parentNode.removeChild(clone)
      }
      /**
       * 这次拖动能在哪些行之间落，以及允许落下的范围。
       *
       * 顶层拖动把「组合 / 便签」整块算作一行（展开的成员跟着组合走），组内拖动
       * 只认本组展开的成员行。行的矩形每次都重新量：拖动途中滚动、展开都会让
       * 它们变。
       *
       * @param {{ id: string, groupId: string|null }} item - 正在拖的那一项。
       * @returns {{ rows: object[], top: number, bottom: number }|null} 行与范围。
       */
      function scopeOf(item) {
        var box = root.current
        if (box === null) return null
        var nodes
        var rect
        if (item.groupId === null) {
          nodes = box.querySelectorAll('[data-item="note"], [data-item="group"]')
          rect = box.getBoundingClientRect()
        } else {
          var blocks = box.querySelectorAll('[data-item="group"]')
          var block = null
          for (var i = 0; i < blocks.length && block === null; i += 1) {
            if (blocks[i].getAttribute('data-group-id') === item.groupId) block = blocks[i]
          }
          if (block === null) return null
          nodes = block.querySelectorAll('[data-item="member"]')
          rect = block.getBoundingClientRect()
        }
        var rows = []
        for (var j = 0; j < nodes.length; j += 1) {
          var node = nodes[j]
          // 顶层自动上浮后，激活与未激活分成两档；拖动只在本档内换位，
          // 否则松手后会被排序弹回原处，看起来像没生效。前缀与后缀也在
          // 显示上分成两块，跨块落下同样会弹回，所以一起过滤。
          if (item.groupId === null) {
            if (node.getAttribute('data-used') !== (item.used === true ? 'true' : 'false')) continue
            var nodePolicy = node.getAttribute('data-policy') || 'prefix'
            if (nodePolicy !== (item.policy || 'prefix')) continue
          }
          var r = node.getBoundingClientRect()
          // 被拖的那一行已经 display:none；它的矩形是 0，不能再当成一条缝。
          if (r.width === 0 && r.height === 0) continue
          rows.push({
            kind: node.getAttribute('data-item') === 'group' ? 'group' : 'note',
            id: node.getAttribute('data-note-id') || node.getAttribute('data-group-id'),
            mid: r.top + r.height / 2,
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            width: r.width,
            height: r.height,
            locked: node.getAttribute('data-editing') === 'true',
          })
        }
        return { rows: rows, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }
      }

      /**
       * 指针的竖直位置落在哪条缝上。
       *
       * @param {{ id: string, groupId: string|null }} item - 正在拖的那一项。
       * @param {number} y - 指针的视口纵坐标。
       * @returns {{ kind: string, id: string, side: string }|null} 落点；null 表示这里不放。
       */
      function slotAt(item, y, x) {
        var session = held.current
        // 源行刚隐藏、下一帧还没重新量布局时，行矩形仍是旧几何；这时松手不能提交。
        if (session !== null && session.moved === true && session.remeasured !== true) return null
        var scope = session !== null && session.scope !== null && session.scope !== undefined
          ? session.scope
          : scopeOf(item)
        if (scope === null) return null
        // 横向拖出列表不算落点，避免从侧边拖到别的面板也能换位。
        if (Number.isFinite(x) && (x < scope.left || x > scope.right)) return null
        var scrollBoxNow = scrollBox.current
        var delta = session !== null && scrollBoxNow !== null
          ? scrollBoxNow.scrollTop - (session.scrollStart || 0)
          : 0
        // 源行隐藏后列表底边会抬高一整行；指针还在原来的下方时不能判成「出界」。
        if (y < scope.top - delta || y > scope.bottom - delta + (session === null ? 0 : (session.slack || 0))) return null
        var rows = scope.rows
        var index = slotIndex(rows.map(function (row) { return row.mid - delta }), y)
        var from = session === null ? -1 : session.from
        // 插回原来那条缝不算移动，也不画线。from 是源行隐藏前的下标，正好等于
        // 塌陷后原位置那条缝的下标。
        if (from < 0 || index === from) return null
        // 正在编辑的那一条不当落点：同一条缝改用另一侧的那一行来说。
        var next = index < rows.length && !rows[index].locked ? index : -1
        var previous = index - 1 >= 0 && !rows[index - 1].locked ? index - 1 : -1
        if (next >= 0) return { kind: rows[next].kind, id: rows[next].id, side: 'before' }
        if (previous >= 0) return { kind: rows[previous].kind, id: rows[previous].id, side: 'after' }
        return null
      }

      function sameTarget(left, right) {
        return left === right
          || (left !== null && right !== null && left.kind === right.kind && left.id === right.id && left.side === right.side)
      }

      function applyTarget(target) {
        setDrag(function (prev) {
          if (prev === null || sameTarget(prev.target, target)) return prev
          return {
            item: prev.item,
            target: target,
            from: prev.from,
            gap: prev.gap,
            moved: prev.moved,
          }
        })
      }

      function onDragMove(ev) {
        var session = held.current
        if (session === null) return
        lastY.current = ev.clientY
        lastX.current = ev.clientX
        if (session.moved !== true) {
          if (Math.abs(ev.clientY - session.startY) < 4) return
          session.moved = true
          liftGhost(session)
          // 先把源行从布局里拿掉，再等浏览器合完一帧重新量缝；否则量到的还是
          // 带占位时的旧几何，落点会错一行。
          if (session.node !== null && session.node !== undefined) session.node.style.display = 'none'
          session.slack = session.origin !== null ? session.origin.height : 0
          var originFrom = session.from
          session.remeasured = false
          setDrag(function (prev) {
            return prev === null ? prev : {
              item: prev.item, target: prev.target, from: prev.from, gap: prev.gap, moved: true,
            }
          })
          window.requestAnimationFrame(function () {
            if (held.current !== session) return
            session.from = originFrom
            session.scope = scopeOf(session.item)
            session.scrollStart = scrollBox.current === null ? 0 : scrollBox.current.scrollTop
            session.remeasured = true
            applyTarget(slotAt(session.item, lastY.current, lastX.current))
          })
        }
        moveGhost(ev)
        if (session.remeasured === true) applyTarget(slotAt(session.item, ev.clientY, ev.clientX))
        ensureScrolling()
      }

      /** 边缘带内按帧滚动；离开带、松手或滚到头就停。 */
      function ensureScrolling() {
        if (frame.current !== 0) return
        frame.current = window.requestAnimationFrame(scrollTick)
      }

      function scrollTick() {
        frame.current = 0
        var session = held.current
        var box = scrollBox.current
        if (session === null || session.moved !== true || box === null) return
        var scroll = edgeScroll(box.getBoundingClientRect(), lastY.current, EDGE)
        if (scroll.dir === 0) return
        var before = box.scrollTop
        box.scrollTop = before + scroll.dir * Math.round(SLOW + (FAST - SLOW) * scroll.ratio)
        if (box.scrollTop === before) return
        // 行随滚动移动了，落点线按指针现在指着的行重算；不动指针它也会跟着走。
        applyTarget(slotAt(session.item, lastY.current, lastX.current))
        ensureScrolling()
      }

      /**
       * 收尾。松手成功时浮卡交给 {@link settleGhost} 做落位，这里就不再立刻删；
       * 取消 / 卸载时直接清掉。
       *
       * @param {boolean} [keepGhost] - true 表示浮卡交给落位动画。
       * @returns {void}
       */
      function endDrag(keepGhost) {
        var session = held.current
        // 源行是临时 display:none 隐藏的；取消、失焦或落位后必须把内联样式还回去，
        // 否则同一个 DOM 节点会在下一次渲染里继续隐身。
        if (session !== null && session.node !== null && session.node !== undefined) session.node.style.display = ''
        held.current = null
        if (frame.current !== 0) {
          window.cancelAnimationFrame(frame.current)
          frame.current = 0
        }
        var release = stop.current
        stop.current = null
        if (release !== null) release()
        if (keepGhost !== true) dropGhost()
        setDrag(null)
      }

      function onDragUp(ev) {
        var session = held.current
        // 最后一帧 mousemove 之后指针还可能动过，落点按松手那一刻再算一次。
        var target = session !== null && session.moved === true ? slotAt(session.item, ev.clientY, ev.clientX) : null
        var clone = ghostRef.current
        ghostRef.current = null
        // 收掉监听和滚动帧，但先不清 drag 状态：源行继续保持隐藏，等换位请求回来、
        // 列表重新加载后再一起显形，避免旧位置闪一下又被挪走。
        if (frame.current !== 0) {
          window.cancelAnimationFrame(frame.current)
          frame.current = 0
        }
        var release = stop.current
        stop.current = null
        if (release !== null) release()
        var hiddenNode = session !== null ? session.node : null
        held.current = null
        // 有落点时不先恢复源行：换位请求回来前保持隐藏，避免旧行闪一下再被挪走。
        var keepHidden = session !== null && session.moved === true && target !== null
        if (!keepHidden && hiddenNode !== null && hiddenNode !== undefined) hiddenNode.style.display = ''
        if (session === null || session.moved !== true) {
          dropGhost()
          setDrag(null)
          return
        }
        settleGhost(clone, target, session)
        if (target === null) {
          setDrag(null)
          return
        }
        var moving = live.current.act.move({
          id: session.item.id,
          side: target.side,
          targetId: target.id,
          targetKind: target.kind,
          lockedNoteId: live.current.lockedId,
          // 顶层换位是 null，组内换位是所在组合的 id。
          groupId: session.item.groupId,
        })
        var restore = function () {
          if (hiddenNode !== null && hiddenNode !== undefined) hiddenNode.style.display = ''
          setDrag(null)
        }
        Promise.resolve(moving).then(restore, restore)
      }

      function onDragStop() { endDrag() }

      /**
       * 按下把手。只有把手能发起拖动：在正文上按下鼠标仍然是一次选择或阅读。
       *
       * 用鼠标事件 + 自己算落点，而不是 HTML5 拖放：原生拖放会带一个半透明的
       * 幽灵图，幽灵图和真实插入位置往往差一行，看起来就是「拖完位置和直觉不符」。
       * 这里落点完全由指针坐标和行的中线决定，所见即所得。
       */
      function beginDrag(item, ev) {
        if (ev.button !== 0) return
        ev.preventDefault()
        if (typeof live.current.blur === 'function') live.current.blur()
        lastY.current = ev.clientY
        lastX.current = ev.clientX
        scrollBox.current = scrollParentOf(root.current)
        var node = ev.currentTarget !== null && typeof ev.currentTarget.closest === 'function'
          ? ev.currentTarget.closest('[data-item]')
          : null
        var rect = node === null ? null : node.getBoundingClientRect()
        // 按下时先记原始布局；拖动阈值一过源行会隐藏、列表塌陷，再重新量一次。
        var scope = scopeOf(item)
        var from = -1
        if (scope !== null) {
          for (var i = 0; i < scope.rows.length; i += 1) if (scope.rows[i].id === item.id) from = i
        }
        held.current = {
          item: item,
          startY: ev.clientY,
          moved: false,
          remeasured: false,
          slack: 0,
          scope: scope,
          from: from,
          gap: rect === null ? 0 : rect.height + 6,
          scrollStart: scrollBox.current === null ? 0 : scrollBox.current.scrollTop,
          offsetX: rect === null ? 0 : ev.clientX - rect.left,
          offsetY: rect === null ? 0 : ev.clientY - rect.top,
          origin: rect === null ? { left: 0, top: 0, width: 0, height: 0 } : {
            left: rect.left, top: rect.top, width: rect.width, height: rect.height,
          },
          node: node,
        }
        setDrag({ item: item, target: null, from: from, to: from, gap: held.current.gap, moved: false })
        window.addEventListener('mousemove', onDragMove, true)
        window.addEventListener('mouseup', onDragUp, true)
        window.addEventListener('blur', onDragStop, true)
        window.addEventListener('keydown', onDragKey, true)
        stop.current = function () {
          window.removeEventListener('mousemove', onDragMove, true)
          window.removeEventListener('mouseup', onDragUp, true)
          window.removeEventListener('blur', onDragStop, true)
          window.removeEventListener('keydown', onDragKey, true)
        }
      }

      function onDragKey(ev) {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          endDrag()
        }
      }

      React.useEffect(function () { return function () { endDrag() } }, [])

      var items = top.map(function (item, index) {
        var dragging = drag !== null && drag.moved === true && drag.item.kind === item.kind && drag.item.id === item.id
        // 顶层拖动的落点线画在行上；组内拖动的线只画在本组的成员行上。
        var target = drag !== null && drag.moved === true && drag.item.groupId === null ? drag.target : null
        var dropSide = target !== null && target.kind === item.kind && target.id === item.id ? target.side : null
        // 源行已经脱离文档流，不再需要让位；列表直接补位，只画落点线。
        var topShift = 0
        if (item.kind === 'group') {
          var g = item.g
          // 本组成员之间拖动时，源成员行同样直接消失，落点线画在成员行上。
          var inside = drag !== null && drag.moved === true && drag.item.groupId === g.id
          return e(GroupBlock, {
            key: 'g:' + g.id, group: g, busy: props.busy, lockedId: lockedId, at: index,
            dragging: dragging, dropSide: dropSide, shift: topShift,
            memberDrop: inside ? drag.target : null,
            memberShift: null,
            draggingMember: inside ? drag.item.id : null,
            memberBody: props.memberBody && props.memberBody.groupId === g.id ? props.memberBody.body : null,
            onMoreMembers: act.loadMore, onToggle: act.toggleGroup, onRename: act.renameGroup,
            onDissolve: act.dissolveGroup, onRemoveMember: act.removeMember,
            onToggleMember: act.toggleGroupMember,
            onMemberBody: function (group, m) { act.openMemberBody(group.id, m) },
            onGripDown: function (ev) { beginDrag({ kind: 'group', id: g.id, groupId: null, used: g.used === true, policy: g.policy || 'prefix' }, ev) },
            onMemberGripDown: function (id, ev) { beginDrag({ kind: 'note', id: id, groupId: g.id }, ev) },
            merging: merge !== null,
            picked: pickedOf('g:' + g.id),
            onPick: function () { togglePick('g:' + g.id) },
            onFocus: props.onFocus, onBlur: props.onBlur,
          })
        }
        var row = item.row
        return e(NoteRow, {
          key: 'n:' + row.id, row: row, busy: props.busy, at: index, rev: d.revision,
          editing: editing !== null && editing.id === row.id,
          dragging: dragging, dropSide: dropSide, shift: topShift,
          merging: merge !== null,
          picked: pickedOf(row.id),
          onPick: function () { togglePick(row.id) },
          onGripDown: function (ev) { beginDrag({ kind: 'note', id: row.id, groupId: null, used: row.used === true, policy: row.policy || 'prefix' }, ev) },
          draft: editing !== null && editing.id === row.id ? editing.draft : null,
          onDraft: function (patch) {
            setEditing(function (prev) {
              if (prev === null) return prev
              return Object.assign({}, prev, { draft: Object.assign({}, prev.draft, patch), dirty: true })
            })
          },
          onEdit: start, onSave: save, onCancel: cancel,
          onToggle: act.toggleNote, onDelete: act.deleteNote, loadBody: act.loadNoteBody,
          onCycle: function (row) { act.updateNote(row, { policy: row.policy === 'suffix' ? 'prefix' : 'suffix' }) },
          onFocus: props.onFocus, onBlur: props.onBlur,
        })
      })

      // 「已加载」只数过滤后真正还能看到的便签：组合行按成员数算，散装便签按 1
      // 算。隐藏未使用时如果仍数过滤前的那份，就会出现「已加载 8」但列表只剩
      // 3 行的对不上。
      var loaded = 0
      var inGroupsShown = 0
      for (var li = 0; li < top.length; li += 1) {
        if (top[li].kind === 'note') loaded += 1
        else {
          var shownMembers = (top[li].g.members || []).length
          loaded += shownMembers
          inGroupsShown += shownMembers
        }
      }
      var pickedCount = merge === null ? 0 : Object.keys(merge.picked).filter(function (key) {
        if (key.indexOf('g:') === 0) return (d.groups || []).some(function (group) { return group.id === key.slice(2) })
        return (d.notes.items || []).some(function (note) { return note.id === key })
      }).length
      var head = e('div', { key: 'nh', className: 'pm-flowhead' },
        e('span', {
          key: 't', className: 'pm-block__title',
          title: '便签是整个面板里的同一份，每个预设只决定哪些开关打开',
        }, '便签（已加载 ' + loaded + ' / ' + d.notes.total + (hideUnused && hiddenNotes > 0 ? ' · 已隐藏 ' + hiddenNotes : '') + '）' + (editing !== null ? ' · 编辑中（其余便签仍可拖动）' : '')),
        e('span', { key: 'sp', style: { flex: 1 } }),
        e(Btn, {
          key: 'h',
          small: true,
          variant: 'ghost',
          title: '只隐藏当前预设里没启用的便签；编辑中的那一条会保留',
          onClick: function () { if (typeof props.onHideUnused === 'function') props.onHideUnused(!hideUnused) },
        }, hideUnused ? '显示全部' : '隐藏未使用' + (unusedNotes > 0 ? ' (' + unusedNotes + ')' : '')),
        e(Btn, {
          key: 'm',
          small: true,
          primary: merge !== null,
          disabled: merge !== null && pickedCount < 2,
          onClick: function () { if (merge === null) setMerge({ picked: {} }); else finishMerge() },
        }, merge === null ? '合并' : '保存'),
        merge === null ? null : e(Btn, { key: 'x', small: true, variant: 'ghost', onClick: function () { setMerge(null) } }, '取消'))

      var bar = merge === null ? null : e('div', { key: 'mb', className: 'pm-mergebar' },
        e(Chip, { key: 'tag', tone: 'mint' }, '合并模式'),
        e('span', { key: 't', className: 'pm-dim' }, pickedCount < 2
          ? '已选 ' + pickedCount + ' 项：至少选 2 项才能保存；点「取消」退出合并。'
          : '已选 ' + pickedCount + ' 项：点「保存」合成一个组合。'),
        e('span', { key: 'sp', style: { flex: 1 } }))

      return e('div', { ref: root }, [head, bar,
        e('div', { key: 'policyhint', className: 'pm-tiny', style: { padding: '0 2px 6px', lineHeight: 1.55 } },
          '「前缀 / 后缀」决定这张标签拼在你下一句输入的前面还是后面；前缀组总显示在后缀组之上，组内按列表顺序拼接。')].concat(
        top.length === 0
          ? [e(Empty, { key: 'empty' },
            allTop.length === 0
              ? '还没有便签。在下面新建一条，或从右侧透视里把某一段切成便签。'
              : '当前预设里没有使用中的便签；已隐藏 ' + hiddenNotes + ' 条未使用便签。')]
          : items,
        [
          hiddenNotes > 0
            ? e('div', { key: 'hidden', className: 'pm-tiny', style: { padding: '2px 2px 4px' } },
              '已隐藏 ' + hiddenNotes + ' 条未使用的便签。')
            : null,
          d.notes.hasMore
            ? e('div', { key: 'more', style: { marginBottom: 9 } },
              e(Btn, { disabled: props.busy, onClick: act.loadMore }, '加载更多'))
            : null,
          inGroupsShown > 0
            ? e('div', { key: 'hint', className: 'pm-tiny', style: { padding: '2px 2px 4px' } }, '组合内的 ' + inGroupsShown + ' 条便签已折叠进上面的组合，展开即可看到。')
            : null,
        ]))
    }

    /** 全局页：预设、便签、组合、技能。 */
    function GlobalPage(props) {
      var d = props.data
      var act = props.act
      var modeS = React.useState('')
      var modeName = modeS[0], setModeName = modeS[1]
      var noteS = React.useState({ title: '', body: '', policy: 'prefix' })
      var draft = noteS[0], setDraft = noteS[1]
      // 新建便签的失败与回执留在表单里：顶部错误条在长列表顶端，用户滚到
      // 底部点「创建」时根本看不见，失败后草稿还会被清空，看起来就像没反应。
      var makeS = React.useState(false)
      var making = makeS[0], setMaking = makeS[1]
      var formErrS = React.useState('')
      var formErr = formErrS[0], setFormErr = formErrS[1]
      var receiptS = React.useState('')
      var receipt = receiptS[0], setReceipt = receiptS[1]
      var createdS = React.useState('')
      var created = createdS[0], setCreated = createdS[1]
      var titleRef = React.useRef(null)
      var scrollRef = React.useRef(null)
      var manageS = React.useState(false)
      var manage = manageS[0], setManage = manageS[1]
      var createS = React.useState(false)
      var creating = createS[0], setCreating = createS[1]

      function editDraft(patch) {
        setDraft(Object.assign({}, draft, patch))
        setFormErr('')
        setReceipt('')
      }

      function submitNote() {
        if (making) return
        var title = String(draft.title || '').trim()
        if (title === '') {
          setFormErr('标题不能为空；标题只给你看，但需要它来区分便签。')
          if (titleRef.current !== null) titleRef.current.focus()
          return
        }
        setMaking(true)
        setFormErr('')
        setReceipt('')
        act.createNote(Object.assign({}, draft, { title: title })).then(function (payload) {
          setMaking(false)
          var note = payload !== null && payload !== undefined ? payload.note : null
          if (note === null || note === undefined) {
            setReceipt('已提交；列表刷新后就能看到。')
            return
          }
          setDraft({ title: '', body: '', policy: 'prefix' })
          setReceipt('已创建「' + note.title + '」' + (note.policy === 'suffix'
            ? '；它排在「后缀」组最前，前缀便签之后。'
            : '。'))
          setCreated(String(note.id))
        }).catch(function (failure) {
          // act 的 keepOnError 让列表保持原样；保留草稿，让用户改完再提交。
          setMaking(false)
          setFormErr(failure !== null && failure !== undefined && failure.message ? failure.message : '创建失败')
        })
      }

      // 新建的便签排到列表最前，而用户此刻通常停在底部表单。等列表刷新后
      // 把它滚进视野并闪一下。页面被切走时不要消耗掉这个锚点：隐藏页里的
      // 节点也能被 document 查到，滚完再切回来就什么都不剩了。
      React.useEffect(function () {
        if (created === '') return
        if (props.visible === false) return
        var root = scrollRef.current
        if (root === null) return
        var node = root.querySelector('[data-note-id="' + created + '"]')
        if (node === null) {
          // 已经刷新过一轮还找不到：它不在当前窗口里，回执已经说明了位置。
          setCreated('')
          return
        }
        if (node.getClientRects().length === 0) return
        var host = node.closest('.pm-scroll')
        if (host !== null) revealInScroller(host, node, props.ease !== false)
        flashNode(node)
        setCreated('')
      }, [created, d, props.visible])

      var active = null
      for (var i = 0; i < d.modes.length; i += 1) if (d.modes[i].isActive) active = d.modes[i]

      // 预设：一排芯片，点一下就是切换。改名 / 设为默认 / 删除收进「管理」，
      // 平时不占一行按钮——它们不是高频动作，摆在外面只会把便签挤下去。
      var chips = d.modes.map(function (m) {
        return e('button', {
          key: m.id, type: 'button',
          className: 'pm-mode' + (m.isActive ? ' is-active' : ''),
          title: m.name,
          onClick: function () { act.activate(m.id) },
        },
          e('span', { className: 'pm-mode__dot', 'aria-hidden': 'true' }),
          e('span', { className: 'pm-mode__name' }, m.name),
          m.isDefault ? e('span', { className: 'pm-mode__tag' }, '默认') : null,
          m.isActive ? e('span', { className: 'pm-mode__tag pm-mode__tag--on' }, '当前') : null)
      })

      var modes = e('section', { key: 'modes', className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { className: 'pm-block__toggle', style: { cursor: 'default' } },
            e('span', { className: 'pm-block__title' }, '记忆预设'),
            e('span', { className: 'pm-block__meta' }, active === null ? '没有生效的预设' : '当前 · ' + active.name)),
          e('div', { className: 'pm-block__acts' },
            e(Btn, { key: 'm', small: true, variant: 'ghost', onClick: function () { setManage(!manage) } }, manage ? '收起' : '管理'),
            e(Btn, { key: 'c', small: true, variant: 'ghost', onClick: function () { setCreating(!creating) } }, creating ? '取消' : '+ 新建'))),
        e('div', { className: 'pm-block__body' },
          e('div', { className: 'pm-modes' }, chips),
          creating
            ? e('div', { key: 'new', className: 'pm-modebar' },
              e('input', {
                key: 'i', className: 'pm-input', style: { flex: 1, minWidth: 110 }, placeholder: '新预设名称', value: modeName,
                onChange: function (ev) { setModeName(ev.target.value) },
              }),
              e(Btn, {
                key: 'b', small: true, primary: true, disabled: props.busy,
                onClick: function () { act.createMode(modeName).then(function () { setModeName(''); setCreating(false) }) },
              }, '创建'))
            : null,
          manage && active !== null
            ? e('div', { key: 'manage', className: 'pm-modebar' },
              e(Btn, {
                key: 'r', small: true,
                onClick: function () {
                  var name = window.prompt('预设名称', active.name)
                  if (name) act.renameMode(active.id, name)
                },
              }, '改名'),
              e(Btn, {
                key: 'd', small: true, disabled: active.isDefault === true,
                onClick: function () { act.setDefault(active.id) },
              }, active.isDefault === true ? '已是默认' : '设为默认'),
              e('span', { key: 'sp', style: { flex: 1 } }),
              e(Btn, {
                key: 'x', small: true, variant: 'danger', disabled: props.busy || d.modes.length <= 1,
                onClick: function () {
                  if (window.confirm('删除预设「' + active.name + '」？便签不会跟着删除，其它预设也不受影响。')) act.deleteMode(active.id)
                },
              }, '删除'))
            : null))

      // 便签列表自己持有编辑态、合并选择和拖动状态，所以做成组件而不是直接调用。
      var flow = e(NoteFlow, {
        key: 'flow', data: d, act: act, busy: props.busy, memberBody: props.memberBody,
        hideUnused: props.hideUnused === true,
        onHideUnused: props.onHideUnused,
        onFocus: props.onFocus, onBlur: props.onBlur,
      })

      // 项目便签按工作区作用域存放，不属于全局便签库；这里只给一个入口和计数，
      // 免得用户建完「测试标签」后在便签页翻来翻去找不到。
      var projectNoteCount = d.project !== null && d.project !== undefined && d.project.notes
        ? Number(d.project.notes.total) || 0
        : 0
      var projectEntry = projectNoteCount > 0 && typeof props.onOpenProject === 'function'
        ? e('button', {
          key: 'pj', type: 'button', className: 'pm-project-entry',
          onClick: props.onOpenProject,
          title: '项目便签只对当前工作区生效；点这里去「项目」页查看与编辑',
        },
        e('span', { key: 'i', 'aria-hidden': 'true' }, '◆'),
        e('span', { key: 't' }, '项目便签 · 当前工作区 ', e('b', { key: 'n' }, String(projectNoteCount)), ' 条'),
        e('span', { key: 'sp', style: { flex: 1 } }),
        e('span', { key: 'go' }, '去「项目」页查看 →'))
        : null

      var composeBlock = e(Fold, {
        key: 'compose', title: '新建便签', open: d.notes.total === 0,
        meta: '标题只给你看，注入只用正文',
      },
        e('div', { className: 'pm-form' },
          e('input', {
            key: 't', className: 'pm-input', placeholder: '标题', value: draft.title,
            ref: titleRef, disabled: making,
            onChange: function (ev) { editDraft({ title: ev.target.value }) },
          }),
          e('textarea', {
            key: 'b', className: 'pm-area', placeholder: '正文', value: draft.body, disabled: making,
            onChange: function (ev) { editDraft({ body: ev.target.value }) },
          })),
        e('div', { className: 'pm-modebar', style: { marginTop: 6, borderTop: 0, paddingTop: 0 } },
          e(Select, {
            key: 'p', value: draft.policy, ariaLabel: '拼在输入的哪一侧', disabled: making,
            options: [
              { value: 'prefix', label: '前缀 · 拼在输入前' },
              { value: 'suffix', label: '后缀 · 拼在输入后' },
            ],
            onChange: function (value) { editDraft({ policy: value }) },
          }),
          e(Btn, {
            key: 's', small: true, primary: true, disabled: props.busy || making,
            onClick: submitNote,
          }, making ? '创建中…' : '创建')),
        formErr !== ''
          ? e('div', { key: 'err', className: 'pm-warn', style: { marginTop: 6 }, role: 'alert' }, formErr)
          : null,
        receipt !== ''
          ? e('div', { key: 'ok', className: 'pm-tiny pm-tiny--ok', style: { marginTop: 6 }, role: 'status' }, receipt)
          : null,
        e('div', { key: 'ph', className: 'pm-tiny', style: { marginTop: 6, lineHeight: 1.6 } },
          POLICY_HINT + '便签属于整个面板，不归属任何预设；新建的这条只在当前预设里打开，别的预设可以各自勾上。'))

      // 全选/全不选作用于“当前预设里全部已安装技能”，不是屏幕上渲染出来的那几行。
      // 这一块已迁到「系统」页：技能属于装配，不属于便签流。

      return e('div', { className: 'pm-scroll', ref: scrollRef }, [modes, projectEntry, flow, composeBlock])
    }

    /**
     * 历史页：这一场对话的索引。
     *
     * 三件事挤在一页里：勾轮次、给它们收标签、点消息就转到宿主对话里的那一轮。
     * 每轮先给一行摘要，点开才铺消息——免得一上来把几百条工具结果灌进右栏。
     * 注入消息也在这里：用户要看清「这一轮请求前面到底压了什么」，不能只列用户
     * 和助手。
     *
     * 标签只属于这一场对话，和便签库无关：删标签不会动记忆，改这里的提示词也
     * 不影响便签生成。工单进度靠轮询，跑完这一次就停，不做常驻计时器。
     */
    function HistoryPage(props) {
      var dataS = React.useState(null)
      var data = dataS[0], setData = dataS[1]
      var loadS = React.useState(false)
      var loading = loadS[0], setLoading = loadS[1]
      var errS = React.useState('')
      var error = errS[0], setError = errS[1]
      var turnS = React.useState('')
      var openTurn = turnS[0], setOpenTurn = turnS[1]
      var msgS = React.useState('')
      var openMsg = msgS[0], setOpenMsg = msgS[1]
      var tagsS = React.useState(null)
      var tags = tagsS[0], setTags = tagsS[1]
      var selS = React.useState([])
      var sel = selS[0], setSel = selS[1]
      var promptS = React.useState('')
      var prompt = promptS[0], setPrompt = promptS[1]
      var noteS = React.useState('')
      var note = noteS[0], setNote = noteS[1]
      var toneS = React.useState('')
      var tone = toneS[0], setTone = toneS[1]
      var clockS = React.useState(Date.now())
      var clock = clockS[0], setClock = clockS[1]
      // 跳转会先切回对话页，面板随之卸载；再回调 setState 就是对着卸载的组件说话。
      var aliveS = React.useRef(true)
      // 收下标签后只清一次勾选与提示词：轮询每 1.6 秒还会再进同一条分支。
      var sweptS = React.useRef(false)
      React.useEffect(function () {
        aliveS.current = true
        return function () { aliveS.current = false }
      }, [])

      /** 会话标识：空串表示还没拿到 agent。 */
      function sid() {
        return typeof props.session === 'string' ? props.session : ''
      }

      function load() {
        if (loading) return
        if (sid() === '') {
          setError('还没有会话标识')
          return
        }
        setLoading(true)
        setError('')
        call('/plastic-memories/history', { session: sid() }).then(function (payload) {
          setLoading(false)
          if (payload.ok !== true) {
            setData(null)
            setError(payload.reason || '读取失败')
            return
          }
          setData(payload)
        }).catch(function (failure) {
          setLoading(false)
          setError(failure.message)
        })
      }

      /**
       * 读标签与工单。
       *
       * 和对话历史分开请求：标签是索引，读失败不该让历史一起空掉；反过来也一样。
       * 不设「刷新」按钮——进页面、换会话、记忆写入后自己重读。
       */
      function loadTags() {
        if (sid() === '') return
        call('/plastic-memories/labels', { session: sid(), action: 'list' }).then(function (payload) {
          if (payload.ok !== true) return
          setTags(payload)
        }).catch(function () {
          // 标签读不到就先不显示，历史照常。
        })
      }

      React.useEffect(function () {
        if (sid() === '') return
        load()
        loadTags()
      }, [props.session, props.revision])

      var job = tags === null ? null : tags.job
      var jobActive = job !== null && job !== undefined && (job.status === 'running' || job.status === 'queued')

      // 工单在跑时每 1.6 秒取一次状态，顺带把新标签拿回来；跑完这一次就停。
      React.useEffect(function () {
        if (!jobActive) return undefined
        var timer = window.setInterval(function () {
          setClock(Date.now())
          call('/plastic-memories/label', { action: 'status', session: sid() }).then(function (payload) {
            if (payload.ok !== true) return
            // 收下标签=这一单结束了：把勾选和提示词清掉，下一段对话不用先手动取消勾选。
            // 空结果/失败/取消都保留，用户可以改提示词重来。
            if (payload.job !== null && payload.job !== undefined && payload.job.status === 'done' && sweptS.current !== true) {
              sweptS.current = true
              if (aliveS.current === true) {
                setSel([])
                setPrompt('')
              }
            }
            setTags(function (prev) {
              var base = prev === null ? {} : prev
              return { ...base, tags: payload.tags, job: payload.job }
            })
          }).catch(function () {
            // 下一拍再试；不弹错，免得网络抖一下就刷屏。
          })
        }, 1600)
        return function () { window.clearInterval(timer) }
      }, [jobActive ? job.startedAt : 0, props.session])

      /**
       * 一条提示，落在生成条下面。
       *
       * @param {string} text - 正文。
       * @param {string} [level] - '' | 'ok' | 'warn'。
       * @returns {void}
       */
      function notify(text, level) {
        if (aliveS.current !== true) return
        setNote(text)
        setTone(level || '')
      }

      /**
       * 勾选/取消一轮。
       *
       * @param {number} number - 轮次号。
       * @returns {void}
       */
      function togglePick(number) {
        setSel(function (prev) {
          var next = prev.filter(function (value) { return value !== number })
          if (next.length === prev.length) next.push(number)
          next.sort(function (a, b) { return a - b })
          return next
        })
        setNote('')
      }

      /**
       * 转到宿主对话里的那一轮。
       *
       * @param {number} number - 轮次号。
       * @returns {void}
       */
      function jump(number) {
        jumpToHostTurn(number, props.ease !== false, sid(), function (missed) {
          notify('第 ' + missed + ' 轮还没加载到对话里，先在对话里往上翻一翻。', 'warn')
        })
      }

      /** 提交一单标签。 */
      function run() {
        if (sid() === '') { notify('还没有会话标识', 'warn'); return }
        if (sel.length === 0) { notify('先勾选一轮或多轮对话', 'warn'); return }
        if (jobActive) return
        notify('', '')
        sweptS.current = false
        setClock(Date.now())
        call('/plastic-memories/label', {
          action: 'run', session: sid(), turns: sel, prompt: prompt,
        }).then(function (payload) {
          if (payload.ok !== true) { notify(payload.reason || payload.message || '生成失败', 'warn'); return }
          setTags(function (prev) {
            var base = prev === null ? {} : prev
            return { ...base, job: payload.job }
          })
          if (payload.skipped > 0) notify('已跳过 ' + payload.skipped + ' 轮过早的内容。', '')
        }).catch(function (failure) {
          notify(failure.message, 'warn')
        })
      }

      /** 取消正在跑的一单。 */
      function cancel() {
        call('/plastic-memories/label', { action: 'cancel', session: sid() }).then(function (payload) {
          if (payload.ok !== true) return
          setTags(function (prev) {
            var base = prev === null ? {} : prev
            return { ...base, job: payload.job }
          })
          notify('已取消', '')
        }).catch(function (failure) {
          notify(failure.message, 'warn')
        })
      }

      /**
       * 删一个标签。
       *
       * @param {string} id - 标签 id。
       * @returns {void}
       */
      function removeTag(id) {
        call('/plastic-memories/labels', { action: 'remove', session: sid(), id: id }).then(function (payload) {
          if (payload.ok !== true) return
          setTags(function (prev) {
            var base = prev === null ? {} : prev
            return { ...base, tags: payload.tags }
          })
        }).catch(function (failure) {
          notify(failure.message, 'warn')
        })
      }

      var turns = data === null || Array.isArray(data.turns) !== true ? [] : data.turns
      var tagList = tags === null || Array.isArray(tags.tags) !== true ? [] : tags.tags

      /**
       * 某一轮盖着哪些标签。
       *
       * @param {number} number - 轮次号。
       * @returns {object[]} 标签。
       */
      function tagsOf(number) {
        return tagList.filter(function (tag) {
          return Array.isArray(tag.turns) && tag.turns.indexOf(number) >= 0
        })
      }

      var tagbar = tagList.length === 0 ? null : e('div', { className: 'pm-tagbar' },
        e('span', { className: 'pm-tagbar__lead' }, '标签'),
        tagList.map(function (tag) {
          var covered = Array.isArray(tag.turns) ? tag.turns : []
          var range = covered.length === 0 ? '' : covered.length === 1 ? '第 ' + covered[0] + ' 轮' : '第 ' + covered[0] + '–' + covered[covered.length - 1] + ' 轮'
          return e('span', {
            key: tag.id, className: 'pm-tag',
            title: (tag.summary || '') + (range === '' ? '' : (tag.summary ? ' · ' : '') + range),
            onClick: function () { if (covered.length > 0) jump(covered[0]) },
          },
            range === '' ? null : e('span', { key: 'r', className: 'pm-tag__range' }, range),
            tag.text,
            e('button', {
              key: 'x', type: 'button', className: 'pm-tag__x',
              title: '删除这个标签', 'aria-label': '删除标签 ' + tag.text,
              onClick: function (event) { event.stopPropagation(); removeTag(tag.id) },
            }, '×'))
        }))

      var body = null
      if (loading && data === null) body = e('div', { className: 'pm-dim' }, '读取中…')
      else if (error !== '') body = e('div', { className: 'pm-warn' }, error)
      else if (data !== null && turns.length === 0) body = e('div', { className: 'pm-dim' }, '这个会话还没有可读的轮次。')
      else if (data !== null) {
        body = e('div', { className: 'pm-hist' }, [
          e('div', { key: 'hint', className: 'pm-hist__hint' },
            '点消息转到这一轮；「全文」展开正文。'
            + (data.truncated ? '只显示最近 ' + data.shownTurns + ' 轮（共 ' + data.totalTurns + ' 轮）。' : '')),
          turns.map(function (turn) {
            var key = 't' + turn.turn
            var expanded = openTurn === key
            var picked = sel.indexOf(turn.turn) >= 0
            var lastUser = null
            var lastAssistant = null
            for (var i = 0; i < turn.messages.length; i += 1) {
              if (turn.messages[i].role === 'user') lastUser = turn.messages[i]
              if (turn.messages[i].role === 'assistant') lastAssistant = turn.messages[i]
            }
            var mine = tagsOf(turn.turn)
            var tagrow = mine.length === 0 ? null : e('div', { key: 'tg', className: 'pm-hist__tagrow' },
              mine.map(function (tag) {
                return e('span', {
                  key: tag.id, className: 'pm-tag', title: tag.summary || '',
                  onClick: function () { jump(turn.turn) },
                }, tag.text)
              }))
            var head = e('div', { key: 'h', className: 'pm-hist__head' },
              e('button', {
                key: 'p', type: 'button',
                className: 'pm-hist__pick' + (picked ? ' is-on' : ''),
                'aria-pressed': picked ? 'true' : 'false',
                'aria-label': (picked ? '取消选择第 ' : '选择第 ') + turn.turn + ' 轮',
                title: picked ? '取消选择' : '选中这一轮',
                onClick: function () { togglePick(turn.turn) },
              }, picked ? '✓' : ''),
              e(Chip, { key: 'n', tone: turn.status === 'done' ? 'mint' : 'amber' }, '第 ' + turn.turn + ' 轮'),
              e('span', {
                key: 'm', className: 'pm-hist__meta',
                title: turn.usage
                  ? '输入 ' + turn.usage.inputTokens + ' / 输出 ' + turn.usage.outputTokens + ' / 合计 ' + turn.usage.totalTokens + ' tokens'
                    + (turn.contextWindow > 0 ? '；窗口 ' + Number(turn.contextWindow).toLocaleString('en-US') : '')
                  : (turn.contextWindow > 0 ? '上下文窗口 ' + Number(turn.contextWindow).toLocaleString('en-US') + ' tokens' : ''),
              },
                turn.messages.length + ' 条'
                + (turn.model !== '' ? ' · ' + turn.model : '')
                + (turn.usage ? ' · ' + Number(turn.usage.totalTokens).toLocaleString('en-US') + ' tokens' : '')
                + (clockOf(turn.startedAt) !== '' ? ' · ' + clockOf(turn.startedAt) : '')),
              e('div', { key: 'a', className: 'pm-hist__acts' },
                e('button', {
                  key: 'j', type: 'button', className: 'pm-hist__jump',
                  title: '在对话里定位第 ' + turn.turn + ' 轮',
                  onClick: function () { jump(turn.turn) },
                }, '转到'),
                e('button', {
                  key: 'x', type: 'button', className: 'pm-hist__jump',
                  'aria-expanded': expanded ? 'true' : 'false',
                  onClick: function () { setOpenTurn(expanded ? '' : key) },
                }, expanded ? '收起' : '展开')))
            var preview = e('div', { key: 'p', className: 'pm-hist__preview' },
              lastUser !== null ? e('div', {
                className: 'pm-hist__line', title: '在对话里定位这一轮',
                onClick: function () { jump(turn.turn) },
              }, e('span', { className: 'pm-hist__who' }, '你'), lastUser.preview) : null,
              lastAssistant !== null
                ? e('div', {
                  className: 'pm-hist__line', title: '在对话里定位这一轮',
                  onClick: function () { jump(turn.turn) },
                }, e('span', { className: 'pm-hist__who' }, '助手'), lastAssistant.preview || '（仅有工具调用）')
                : null)
            var rows = expanded ? turn.messages.map(function (message, index) {
              var mkey = key + ':' + index
              var msgOpen = openMsg === mkey
              var roleTone = message.role === 'user' ? 'cyan' : message.role === 'assistant' ? 'violet' : message.role === 'tool' ? 'mint' : 'slate'
              return e('div', { key: mkey, className: 'pm-hist__msg', 'data-role': message.role },
                e('div', { key: 'mh', className: 'pm-hist__msghead' },
                  e(Chip, { key: 'r', tone: roleTone, dot: false }, message.title),
                  message.name ? e('span', { key: 'n', className: 'pm-hist__name' }, message.name) : null,
                  message.isError ? e(Chip, { key: 'e', tone: 'rose', dot: false }, '错误') : null,
                  e('span', { key: 'c', className: 'pm-hist__chars' }, message.chars + ' 字'),
                  clockOf(message.at) !== '' ? e('span', { key: 't', className: 'pm-hist__time' }, clockOf(message.at)) : null,
                  e('div', { key: 'a', className: 'pm-hist__msgacts' },
                    e('button', {
                      key: 'j', type: 'button', className: 'pm-hist__jump',
                      title: '在对话里定位第 ' + turn.turn + ' 轮',
                      onClick: function () { jump(turn.turn) },
                    }, '转到'),
                    e('button', {
                      key: 'e', type: 'button', className: 'pm-hist__jump',
                      'aria-expanded': msgOpen ? 'true' : 'false',
                      onClick: function (event) { event.stopPropagation(); setOpenMsg(msgOpen ? '' : mkey) },
                    }, msgOpen ? '收起' : '全文'))),
                e('div', {
                  key: 'b', className: 'pm-hist__text pm-hist__msgbody', 'data-open': msgOpen ? 'true' : 'false',
                  title: '在对话里定位第 ' + turn.turn + ' 轮',
                  onClick: function () { jump(turn.turn) },
                }, message.text || message.preview || '（无正文）'),
                message.truncated ? e('div', { key: 'tr', className: 'pm-tiny' }, '（已截断，只显示前 ' + message.chars + ' 字）') : null,
                message.reasoning ? e('details', { key: 'rs', className: 'pm-hist__reason' },
                  e('summary', null, '思考过程（' + message.reasoning.length + ' 字）'),
                  e('pre', null, message.reasoning)) : null,
                message.tools && message.tools.length > 0 ? e('div', { key: 'tools', className: 'pm-hist__tools' },
                  message.tools.map(function (tool) {
                    return e('details', { key: tool.callId || tool.name, className: 'pm-hist__tool' },
                      e('summary', null, '调用工具 · ' + (tool.name || '(未命名)')),
                      e('pre', null, tool.arguments))
                  })) : null)
            }) : []
            return e('div', {
              key: key, className: 'pm-hist__turn',
              'data-open': expanded ? 'true' : 'false',
              'data-picked': picked ? 'true' : 'false',
            }, head, tagrow, preview, rows)
          })])
      }

      var jobLine = ''
      var jobTone = ''
      if (job !== null && job !== undefined) {
        if (job.status === 'running' || job.status === 'queued') {
          jobLine = '标注中 · 已 ' + Math.max(0, Math.round(((clock || Date.now()) - job.startedAt) / 1000)) + ' 秒'
        } else if (job.status === 'done') {
          jobLine = '收下 ' + (Array.isArray(job.created) ? job.created.length : 0) + ' 个标签'
          jobTone = 'ok'
        } else if (job.status === 'empty') {
          jobLine = job.reason || '这几轮没有值得标注的内容'
        } else if (job.status === 'failed') {
          jobLine = '失败：' + (job.reason || '未知原因')
          jobTone = 'warn'
        } else if (job.status === 'cancelled') {
          jobLine = '已取消'
        }
      }

      var effectiveDefault = tags === null
        ? ''
        : (tags.settings !== undefined && tags.settings !== null && typeof tags.settings.prompt === 'string' && tags.settings.prompt.trim() !== ''
          ? tags.settings.prompt.trim()
          : (typeof tags.defaultPrompt === 'string' ? tags.defaultPrompt : ''))

      return e('div', { className: 'pm-rail__page' },
        e('div', { className: 'pm-histpage' },
          e('div', { className: 'pm-flowhead' },
            e('span', { className: 'pm-dim' }, data === null ? '对话历史' : '共 ' + data.totalTurns + ' 轮 · ' + tagList.length + ' 个标签')),
          tagbar,
          body),
        e('div', { className: 'pm-labelbar' },
          e('div', { className: 'pm-labelbar__row' },
            e('span', { className: 'pm-tagbar__lead' }, sel.length === 0 ? '勾选轮次后可以收标签' : '已选 ' + sel.length + ' 轮'),
            e('span', { style: { flex: 1 } }),
            sel.length > 0 ? e(Btn, {
              key: 'c', small: true, variant: 'ghost',
              onClick: function () { setSel([]); setNote('') },
            }, '清空') : null,
            jobActive ? e(Btn, { key: 'x', small: true, variant: 'ghost', onClick: cancel }, '取消') : null),
          e('div', { className: 'pm-labelbar__row' },
            e('input', {
              className: 'pm-input', value: prompt,
              placeholder: '提示词（留空用设置里的默认提示词）',
              'aria-label': '标签提示词',
              title: effectiveDefault === '' ? '' : '默认提示词：' + effectiveDefault,
              onChange: function (event) { setPrompt(event.target.value); setNote('') },
              onKeyDown: function (event) {
                if (event.key === 'Enter' && event.nativeEvent?.isComposing !== true) run()
              },
            }),
            e(Btn, {
              primary: true, small: true,
              disabled: sel.length === 0 || jobActive,
              onClick: run,
            }, jobActive ? '生成中' : '生成标签')),
          note === '' ? null : e('div', { className: 'pm-labelbar__note', 'data-tone': tone }, note),
          jobLine === '' ? null : e('div', { className: 'pm-labelbar__note', 'data-tone': jobTone }, jobLine)))
    }

    /**
     * 来源便签的来历图标：内核是芯片，插件是插头，自定义是笔。
     *
     * 图形只描边、不填色，颜色由外层徽标的 data-kind 决定，深浅主题都能跟着
     * 宿主 token 走；不用 emoji，避免不同系统上字体缺失。
     */
    function OriginIcon(props) {
      var common = {
        width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.25, strokeLinecap: 'round', strokeLinejoin: 'round',
        className: 'pm-origin__icon', 'aria-hidden': 'true',
      }
      if (props.kind === 'plugin') {
        return e('svg', common,
          e('path', { key: 'a', d: 'M3.4 1.1v2.2M8.6 1.1v2.2' }),
          e('path', { key: 'b', d: 'M2.3 3.3h7.4v3a3.7 3.7 0 0 1-7.4 0z' }),
          e('path', { key: 'c', d: 'M6 10.2v1.2' }))
      }
      if (props.kind === 'custom') {
        return e('svg', common,
          e('path', { key: 'a', d: 'M8.2 1.5l2.3 2.3-5.7 5.7-3 .6.6-3z' }),
          e('path', { key: 'b', d: 'M7.1 2.6l2.3 2.3' }))
      }
      return e('svg', common,
        e('rect', { key: 'a', x: 2.4, y: 2.4, width: 7.2, height: 7.2, rx: 1.7 }),
        e('path', { key: 'b', d: 'M4.4 1v1.4M7.6 1v1.4M4.4 9.6V11M7.6 9.6V11M1 4.4h1.4M1 7.6h1.4M9.6 4.4H11M9.6 7.6H11' }),
        e('path', { key: 'c', d: 'M4.6 4.6h2.8v2.8H4.6z' }))
    }

    /**
     * 来历徽标：内核 / 插件名 / 自定义。内核便签带一把锁，表示不可删除。
     *
     * @param {object} props - origin、locked。
     * @returns {object} React 元素。
     */
    function OriginBadge(props) {
      var origin = props.origin !== null && props.origin !== undefined ? props.origin : { kind: 'kernel', name: '内核' }
      var label = origin.kind === 'plugin'
        ? (origin.name !== '' ? origin.name : '插件')
        : origin.kind === 'custom' ? '自定义' : '内核'
      var title = origin.detail !== '' && origin.detail !== undefined ? origin.detail : label
      return e('span', { className: 'pm-origin', 'data-kind': origin.kind, title: title },
        e(OriginIcon, { key: 'i', kind: origin.kind }),
        e('span', { key: 't', className: 'pm-origin__text' }, label),
        props.locked === true
          ? e('svg', {
            key: 'l', className: 'pm-origin__lock', width: 10, height: 10, viewBox: '0 0 12 12',
            fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', 'aria-hidden': 'true',
          },
            e('rect', { key: 'r', x: 2.4, y: 5.3, width: 7.2, height: 5.2, rx: 1.2 }),
            e('path', { key: 'p', d: 'M4.2 5.3V4a1.8 1.8 0 0 1 3.6 0v1.3' }))
          : null)
    }

    /**
     * 一张来源便签。
     *
     * 行内只放预览；点标题展开全文。改写时正文进 textarea，保存只提交这一条。
     * 内核便签没有「移除」按钮，徽标上的锁就是原因。
     */
    function SourceRow(props) {
      var row = props.row
      var active = props.editing === true
      // 项目页的 AGENTS.md 卡片默认只留标题一行；系统页仍按原来的密度展示。
      var compact = props.compact === true
      var expanded = props.open === true || active
      // 项目页会扫到工作区之外的子目录 AGENTS.md：它们能被管理，但不会进入
      // 当前会话的注入链。这样的行如果还去触发「发送」页，只会把指令卡展开
      // 却找不到可点的段落，所以从源头关掉定位与悬停。
      var offChain = row.type === 'instructions' && row.inInstructionChain === false
      var tags = []
      tags.push(e(Chip, { key: 't', tone: 'slate', dot: false }, row.typeLabel))
      tags.push(e('span', { key: 'b' }, row.bytes + ' B'))
      if (row.paramsBytes > 0) tags.push(e('span', { key: 'p' }, '参数 ' + row.paramsBytes + ' B'))
      if (row.complete) tags.push(e(Chip, { key: 'c', tone: 'rose', dot: false }, '完整段 · 只读'))
      if (row.edited) tags.push(e(Chip, { key: 'e', tone: 'violet', dot: false }, row.type === 'system' || row.type === 'tool' ? '旧改写已停用' : '已改写'))
      if (row.type === 'system' || row.type === 'tool') tags.push(e(Chip, { key: 'ro', tone: 'slate', dot: false }, '只读 · 只能开关'))
      if (!row.enabled) tags.push(e(Chip, { key: 'o', tone: 'amber', dot: false }, '已关闭'))
      if (row.missing) tags.push(e(Chip, { key: 'm', tone: 'slate', dot: false }, '当前未出现'))
      if (offChain) {
        tags.push(e(Chip, {
          key: 'off', tone: 'slate', dot: false,
          title: '这份 AGENTS.md 在当前工作目录之外；只有工作目录落在该子目录的会话才会注入它。',
        }, '本会话不注入'))
      }

      var hint = offChain
        ? '这一节在项目子目录里，当前会话的工作目录不在它下面，因此不会被注入，也无法在右侧定位；把工作目录切到该子目录后再看。正文仍可改写。'
        : row.native === true
          ? '这一节扫描自 AGENTS.md，是原生便签：只能关闭或改写，不能删除；删光自定义便签后仍会回到原文。'
          : row.type === 'tool'
            ? '工具声明已改为只读：只能启用或禁用；旧改写保留在库里做记录，不再进入请求。'
            : row.type === 'instructions'
              ? '标签名与顺序会改变注入文本；正文改写只在插件运行期间生效，AGENTS.md 文件不改动。'
              : '系统提示词已改为只读：只能启用或禁用；旧改写保留在库里做记录，不再进入请求。'

      var acts = []
      acts.push(e(Btn, {
        key: 'jump', small: true, variant: 'ghost', disabled: props.busy || row.missing === true || row.enabled !== true || offChain,
        onClick: props.onJump,
        title: offChain
          ? '这份 AGENTS.md 在当前工作目录之外，本会话不会注入它；把工作目录切到该子目录后才会生效'
          : row.enabled !== true ? '这张已关闭，发送页没有这一段' : row.missing === true ? '宿主这次没有提供这一段，无法定位' : '在右侧「发送」页定位这一段并高亮',
      }, '定位'))
      if (row.type === 'instructions') {
        acts.push(e(Btn, {
          key: 'rename', small: true, variant: 'ghost', disabled: props.busy,
          onClick: props.onRename, title: '只改标签名与注入标题，不改 AGENTS.md 文件',
        }, '改名'))
        acts.push(e(Btn, { key: 'up', small: true, variant: 'ghost', disabled: props.busy, onClick: props.onMoveUp, title: '上移一位' }, '↑'))
        acts.push(e(Btn, { key: 'down', small: true, variant: 'ghost', disabled: props.busy, onClick: props.onMoveDown, title: '下移一位' }, '↓'))
      }
      if (row.editable) {
        acts.push(e(Btn, {
          key: 'edit', small: true, variant: 'ghost', disabled: props.busy,
          onClick: active ? props.onCancel : props.onBegin,
        }, active ? '收起' : '改写'))
      }
      if (row.edited && row.editable) {
        acts.push(e(Btn, {
          key: 'reset', small: true, variant: 'ghost', disabled: props.busy,
          onClick: props.onReset, title: '恢复成宿主原文',
        }, '恢复原文'))
      }
      if (row.deletable) {
        acts.push(e(Btn, {
          key: 'remove', small: true, variant: 'danger', disabled: props.busy,
          onClick: props.onRemove, title: '彻底删除；文件不会被改动，重新扫描也不会再生成本条',
        }, '移除'))
      }
      acts.push(e(Switch, {
        key: 'sw', checked: row.enabled, disabled: props.busy,
        onChange: props.onToggle, label: row.enabled ? '关闭这张系统便签' : '启用这张系统便签',
      }))

      return e('article', {
        className: 'pm-card pm-memo pm-source pm-rise'
          + (compact ? ' is-compact' : '')
          + (props.dragging === true ? ' is-drag-source' : '')
          + (props.dropSide ? ' is-drop' : ''),
        'data-kind': row.origin.kind,
        'data-on': row.enabled ? 'true' : 'false',
        'data-missing': row.missing ? 'true' : 'false',
        'data-open': expanded ? 'true' : 'false',
        'data-src-key': row.key,
        'data-src-type': row.type,
        'data-src-manual': row.manual === true ? 'true' : undefined,
        'data-src-editing': active ? 'true' : undefined,
        'data-drop-side': props.dropSide || undefined,
        'data-off-chain': offChain ? 'true' : undefined,
        style: dropLine(props.dropSide) || {},
        // 折叠后整张纸只有一行，箭头和留白也是明显的点击目标；只绑标题会让
        // 用户点箭头时以为“打不开”。展开后不再接管点击，避免点操作按钮误收。
        onClick: compact && expanded !== true && props.busy !== true
          ? function () { props.onOpen() }
          : undefined,
        onMouseEnter: offChain ? undefined : props.onFocus,
        onMouseLeave: props.onBlur,
      },
        e('div', { key: 'h', className: 'pm-memo__head' },
          props.grip === true
            ? e('span', {
              key: 'grip', className: 'pm-grip', title: '拖动换位（只改手动新建的系统段顺序）',
              role: 'button', tabIndex: -1, onMouseDown: props.onGripDown,
            }, '⋮⋮')
            : null,
          !compact || expanded
            ? e(OriginBadge, { key: 'o', origin: row.origin, locked: row.locked })
            : null,
          !compact || expanded
            ? (row.native === true
              ? e(Chip, { key: 'native', tone: 'mint', dot: false, title: '扫描自 AGENTS.md 的原生便签，不可删除' }, '原生')
              : null)
            : null,
          e('span', {
            key: 'chev', className: 'pm-memo__chev',
            'data-open': expanded ? 'true' : 'false',
            'aria-hidden': 'true',
          }),
          e('span', {
            key: 't', className: 'pm-memo__title',
            style: row.type === 'instructions' ? { fontFamily: 'inherit', fontSize: '12px' } : undefined,
            title: '点击展开/收起全文',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': expanded ? 'true' : 'false',
            // 保存中不允许折叠：请求已经发出，提前收起会让人以为操作取消了。
            onClick: props.busy ? undefined : function (event) {
              if (event !== null && event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
              props.onOpen()
            },
            onKeyDown: function (event) {
              if (props.busy || event.repeat) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                props.onOpen()
              }
            },
          }, row.label || row.title),
          compact
            ? e('span', {
              key: 'hint', className: 'pm-memo__hint', role: 'button', tabIndex: 0,
              'aria-label': expanded ? '收起这张便签' : '展开这张便签',
              onClick: props.busy ? undefined : function (event) {
                if (event !== null && event !== undefined && typeof event.stopPropagation === 'function') event.stopPropagation()
                props.onOpen()
              },
              onKeyDown: function (event) {
                if (props.busy || event.repeat) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  props.onOpen()
                }
              },
            }, expanded ? '收起' : '展开')
            : null,
          e('span', { key: 'sp', style: { flex: 1 } }),
          !compact || expanded
            ? e('span', { key: 'acts', className: 'pm-source__acts' }, acts)
            : null),
        !compact || expanded
          ? (row.type !== 'system' && row.display !== ''
            ? e('div', { key: 'path', className: 'pm-memo__path' },
              row.type === 'instructions' && row.path !== '' ? row.path : row.display)
            : null)
          : null,
        !compact || expanded
          ? e('div', { key: 'meta', className: 'pm-source__meta' }, tags)
          : null,
        active
          ? e('div', { key: 'edit', className: 'pm-note__edit' },
            e('div', { key: 'hint', className: 'pm-source__hint' }, hint),
            e('textarea', {
              key: 'ta', className: 'pm-textarea', style: { minHeight: 150 },
              value: props.draft, spellCheck: false,
              'aria-label': '改写 ' + row.title,
              onChange: function (event) { props.onDraft(event.target.value) },
            }),
            e('div', { key: 'foot', className: 'pm-memo__foot' },
              e('span', { key: 'n', className: 'pm-tiny' }, props.draft.length + ' 字'),
              e('span', { key: 'sp', style: { flex: 1 } }),
              e(Btn, { key: 'c', small: true, variant: 'ghost', disabled: props.busy, onClick: props.onCancel }, '取消'),
              e(Btn, {
                key: 's', small: true, primary: true,
                disabled: props.busy || props.draft.trim() === '',
                onClick: props.onSave,
              }, props.busy ? '保存中…' : '保存改写')))
          : props.open === true
            ? e('pre', { key: 'body', className: 'pm-pre', style: { marginTop: 6 } }, row.body)
            : null)
    }

    /**
     * 技能开关：从便签页迁到系统页。
     *
     * 技能属于当前预设的装配，不属于便签流；数据仍来自面板快照，写入仍走
     * 原来的 act.toggleSkill / act.setAllSkills。
     */
    function SkillsBlock(props) {
      var skills = props.skills
      if (skills === null || skills === undefined) return null
      var installed = Array.isArray(skills.installed) ? skills.installed : []
      var enabled = Array.isArray(skills.enabled) ? skills.enabled : []
      var missing = Array.isArray(skills.missing) ? skills.missing : []
      var onCount = 0
      for (var i = 0; i < installed.length; i += 1) if (enabled.indexOf(installed[i]) >= 0) onCount += 1
      return e(Fold, {
        key: 'skills', title: '技能开关', open: false,
        meta: onCount + ' / ' + installed.length + ' 已启用',
      },
        missing.length > 0
          ? e('div', { key: 'miss', className: 'pm-warn', style: { marginBottom: 6 } }, '已卸载的技能：' + missing.join('、'))
          : null,
        e('div', { key: 'bulk', className: 'pm-modebar', style: { marginTop: 0, paddingTop: 0, borderTop: 0 } },
          e('span', { key: 't', className: 'pm-tiny' }, '当前预设共 ' + installed.length + ' 个已安装技能'),
          e('span', { key: 'sp', style: { flex: 1 } }),
          e(Btn, { key: 'all', small: true, disabled: props.busy || installed.length === 0, onClick: function () { props.onAll(true) } }, '全选'),
          e(Btn, { key: 'none', small: true, disabled: props.busy || installed.length === 0, onClick: function () { props.onAll(false) } }, '取消全选')),
        installed.length === 0
          ? e('div', { key: 'none', className: 'pm-dim', style: { padding: '4px 0' } }, '当前没有可用技能')
          : e('div', { key: 'grid', className: 'pm-skills' }, installed.map(function (name) {
            var on = enabled.indexOf(name) >= 0
            // 悬停这一行：右边目录里同名的那条亮起来，开关一拨就能看着它消失/回来。
            return e('label', {
              key: name,
              className: 'pm-skill',
              'data-on': on ? 'true' : 'false',
              onMouseEnter: function () { props.onFocus({ skill: name }) },
              onMouseLeave: props.onBlur,
            },
              e('input', {
                key: 'cb', type: 'checkbox', disabled: props.busy, checked: on,
                onChange: function () { props.onToggle(name, !on) },
              }),
              e('span', { key: 'n', className: 'pm-skill__name', title: name }, name))
          })))
    }

    /**
     * 来源页：把系统提示词、AGENTS.md、工具声明拆成的便签摆在一起。
     *
     * 页面只调 `/plastic-memories/sources`；不写记忆库，不碰磁盘上的指令文件。
     * 首次打开自动扫一次，之后按动作的返回结果就地更新。
     */
    function SourcePage(props) {
      var dataS = React.useState(null)
      var data = dataS[0], setData = dataS[1]
      var scanS = React.useState(false)
      var scanning = scanS[0], setScanning = scanS[1]
      var errS = React.useState('')
      var error = errS[0], setError = errS[1]
      var noteS = React.useState('')
      var note = noteS[0], setNote = noteS[1]
      var filterS = React.useState('all')
      var filter = filterS[0], setFilter = filterS[1]
      var typeS = React.useState('all')
      var type = typeS[0], setType = typeS[1]
      var openS = React.useState('')
      var open = openS[0], setOpen = openS[1]
      // 分组折叠：按组键记忆，不落盘。筛选、隐藏未使用、重新扫描后组会重算，
      // 但键是类型或文件路径，稳定的组不会因为行数变化被重新展开。
      var foldS = React.useState({})
      var folded = foldS[0], setFolded = foldS[1]
      // 手动系统段的拖动换位：源行直接隐藏、列表补位，只画落点线。
      var srcDragS = React.useState(null)
      var srcDrag = srcDragS[0], setSrcDrag = srcDragS[1]
      var srcDropS = React.useState(null)
      var srcDrop = srcDropS[0], setSrcDrop = srcDropS[1]
      var srcHeld = React.useRef(null)
      var srcGhost = React.useRef(null)
      var srcStop = React.useRef(null)
      var editS = React.useState('')
      var editing = editS[0], setEditing = editS[1]
      var draftS = React.useState('')
      var draft = draftS[0], setDraft = draftS[1]
      var saveS = React.useState(false)
      var saving = saveS[0], setSaving = saveS[1]
      // 新建来源便签：只剩 AGENTS.md 标签。系统提示词 / 工具声明只读，不再新建。
      var newS = React.useState({ open: false, type: 'instructions', title: '', body: '', fileId: '', toolName: '' })
      var fresh = newS[0], setFresh = newS[1]
      var scrollRef = React.useRef(null)
      var restoreRef = React.useRef(0)
      var inflightRef = React.useRef(false)
      var pendingRef = React.useRef(false)

      function adopt(payload) {
        if (payload !== null && payload !== undefined && payload.ok !== false) {
          // 改写/开关/删除后整页数据会换一份；不记滚动位置的话，操作一行就会跳回顶部。
          restoreRef.current = scrollRef.current !== null ? scrollRef.current.scrollTop : 0
          setData(payload)
        }
        return payload
      }

      React.useLayoutEffect(function () {
        if (restoreRef.current > 0 && scrollRef.current !== null) {
          scrollRef.current.scrollTop = restoreRef.current
          restoreRef.current = 0
        }
      })

      function load(force) {
        // 会话 ref 可能在首次加载后才补上；同一时间只允许一次来源请求，
        // 否则首开会被 effect 重跑成两次全量扫描。
        if (inflightRef.current) {
          pendingRef.current = true
          return
        }
        inflightRef.current = true
        if (force === true) setScanning(true)
        setError('')
        setNote('')
        call('/plastic-memories/sources', {
          action: force === true ? 'scan' : 'list',
          session: props.session || '',
        }).then(function (payload) {
          inflightRef.current = false
          setScanning(false)
          adopt(payload)
          if (pendingRef.current) {
            pendingRef.current = false
            load(false)
          }
        }).catch(function (failure) {
          inflightRef.current = false
          setScanning(false)
          setError(failure.message)
          if (pendingRef.current) {
            pendingRef.current = false
            load(false)
          }
        })
      }

      React.useEffect(function () {
        // 面板挂载不等于用户要看来源页：只有切到这一页才读，第一次读才扫。
        // 其他页改了 AGENTS.md 再切回来会重新读；这里不跟 revision，避免每次
        // 记忆写入都触发一次全量来源扫描。
        if (props.active === true) load(data === null)
      }, [props.active, props.session, props.modeId])

      function begin(row) {
        if (saving) return
        setEditing(row.key)
        setDraft(row.body)
        setNote('')
      }

      function save(row) {
        if (saving) return
        if (draft.trim() === '') { setNote('正文不能为空；要停用请用开关。'); return }
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'update', session: props.session || '', key: row.key, body: draft, enabled: true,
        }).then(function (payload) {
          setSaving(false)
          setEditing(function (current) { return current === row.key ? '' : current })
          setOpen(function (current) { return current === row.key ? '' : current })
          adopt(payload)
          setNote('已保存。下一次请求按新版本拼装。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      function toggle(row) {
        if (saving) return
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'toggle', session: props.session || '', key: row.key, enabled: row.enabled !== true,
        }).then(function (payload) {
          setSaving(false)
          adopt(payload)
          setNote(row.enabled !== true ? '已开启。' : '已关闭；下一次装配/请求不再带这一条。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      function reset(row) {
        if (saving) return
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'reset', session: props.session || '', key: row.key,
        }).then(function (payload) {
          setSaving(false)
          setEditing('')
          adopt(payload)
          setNote('已恢复宿主原文。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      function remove(row) {
        if (saving) return
        if (row.deletable !== true) {
          setNote('内核级便签不可删除；可以关闭或改写，内核文件不会被改动。')
          return
        }
        if (typeof window !== 'undefined' && !window.confirm('彻底删除「' + row.title + '」？\n\n文件不会被删除；重新扫描也不会再生成这一条，删除后不能恢复。')) return
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'delete', session: props.session || '', key: row.key,
        }).then(function (payload) {
          setSaving(false)
          setEditing('')
          adopt(payload)
          setNote('已彻底删除。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      function renameInstruction(row) {
        var manual = row.manual === true
        var name = window.prompt(manual ? '标签名（只给面板识别，不参与注入）' : '标签名（也是注入时的标题）', row.label || row.title)
        if (name === null) return
        name = String(name).trim()
        if (name === '' || name === (row.label || row.title)) return
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'rename-instruction', session: props.session || '', key: row.key, label: name,
        }).then(function (payload) {
          setSaving(false)
          adopt(payload)
          setNote(manual ? '已改名；只影响面板显示，注入正文不变。' : '已改名；下一次请求按新标签拼接。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      function moveInstruction(row, delta) {
        var siblings = (data === null ? [] : data.notes).filter(function (item) {
          return item.type === 'instructions' && item.path === row.path
        })
        var at = siblings.findIndex(function (item) { return item.key === row.key })
        var target = at < 0 ? null : siblings[at + delta]
        if (target === null || target === undefined) return
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'move-instruction', session: props.session || '', key: row.key,
          targetKey: target.key, side: delta < 0 ? 'before' : 'after',
        }).then(function (payload) {
          setSaving(false)
          adopt(payload)
          setNote('已换位；标签按新顺序拼接。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      function create() {
        if (saving) return
        if (fresh.fileId === '') {
          setNote('先选一个 AGENTS.md 目标文件；未创建的作用域也可以选。')
          return
        }
        if (fresh.title.trim() === '' || fresh.body.trim() === '') {
          setNote('标签名和正文都要填；空标签不会注入。')
          return
        }
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'create', session: props.session || '',
          type: 'instructions', title: fresh.title.trim(), body: fresh.body,
          fileId: fresh.fileId,
        }).then(function (payload) {
          setSaving(false)
          adopt(payload)
          setFresh({ open: false, type: 'instructions', title: '', body: '', fileId: '', toolName: '' })
          setNote('已新建 AGENTS.md 标签；只在当前预设里默认开启。')
          if (props.onChanged) props.onChanged()
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        })
      }

      /**
       * 手动系统段的拖动换位。
       *
       * 只允许 `meta.manual === true` 的系统段互相换位：宿主段的 order 由宿主
       * 决定，动了会改变系统提示词的装配顺序，插件不该碰。
       */
      function measureSrcRows() {
        var box = scrollRef.current
        if (box === null) return []
        var nodes = box.querySelectorAll('.pm-source[data-src-type="system"][data-src-manual="true"]')
        var rows = []
        for (var i = 0; i < nodes.length; i += 1) {
          var r = nodes[i].getBoundingClientRect()
          if (r.width === 0 && r.height === 0) continue
          rows.push({
            key: nodes[i].getAttribute('data-src-key'),
            mid: r.top + r.height / 2,
            top: r.top,
            bottom: r.bottom,
            height: r.height,
          })
        }
        return rows
      }

      function srcSlotAt(session, y, x) {
        var box = scrollRef.current
        if (box === null || session === null) return null
        if (session.moved === true && session.remeasured !== true) return null
        var view = box.getBoundingClientRect()
        var delta = box.scrollTop - (session.scrollStart || 0)
        if (y < view.top || y > view.bottom) return null
        if (Number.isFinite(x) && (x < view.left || x > view.right)) return null
        var rows = session.rows
        var index = slotIndex(rows.map(function (row) { return row.mid - delta }), y)
        if (index === session.from) return null
        if (index >= rows.length) {
          var last = rows[rows.length - 1]
          return last === undefined ? null : { key: last.key, side: 'after' }
        }
        return { key: rows[index].key, side: 'before' }
      }

      function setSrcDropIfChanged(next) {
        setSrcDrop(function (prev) {
          if (prev === next) return prev
          if (prev !== null && next !== null && prev.key === next.key && prev.side === next.side) return prev
          return next
        })
      }

      function beginSrcDrag(row, ev) {
        if (ev.button !== 0 || row.type !== 'system' || row.manual !== true) return
        ev.preventDefault()
        var node = ev.currentTarget !== null && typeof ev.currentTarget.closest === 'function'
          ? ev.currentTarget.closest('[data-src-key]')
          : null
        if (node === null) return
        var rect = node.getBoundingClientRect()
        var rows = measureSrcRows()
        var from = -1
        for (var i = 0; i < rows.length; i += 1) if (rows[i].key === row.key) from = i
        srcHeld.current = {
          key: row.key, node: node, rect: rect, startY: ev.clientY,
          offsetX: ev.clientX - rect.left, offsetY: ev.clientY - rect.top,
          moved: false, remeasured: false, rows: rows, from: from,
          scrollStart: scrollRef.current === null ? 0 : scrollRef.current.scrollTop,
        }
        window.addEventListener('mousemove', onSrcMove, true)
        window.addEventListener('mouseup', onSrcUp, true)
        window.addEventListener('blur', onSrcCancel, true)
        window.addEventListener('keydown', onSrcKey, true)
        srcStop.current = function () {
          window.removeEventListener('mousemove', onSrcMove, true)
          window.removeEventListener('mouseup', onSrcUp, true)
          window.removeEventListener('blur', onSrcCancel, true)
          window.removeEventListener('keydown', onSrcKey, true)
        }
      }

      function onSrcKey(ev) {
        if (ev.key === 'Escape') {
          ev.preventDefault()
          clearSrcDrag()
        }
      }

      function liftSrcGhost(session) {
        var clone = session.node.cloneNode(true)
        clone.removeAttribute('data-src-key')
        clone.removeAttribute('data-src-manual')
        clone.removeAttribute('data-drop-side')
        clone.classList.remove('pm-rise', 'is-drop', 'is-drag-source')
        clone.classList.add('pm-drag-float')
        clone.setAttribute('aria-hidden', 'true')
        clone.style.width = session.rect.width + 'px'
        clone.style.height = session.rect.height + 'px'
        clone.style.opacity = '0'
        clone.style.transform = 'translate3d(' + session.rect.left + 'px,' + session.rect.top + 'px,0) scale(.985)'
        document.body.appendChild(clone)
        srcGhost.current = clone
        window.requestAnimationFrame(function () {
          if (srcGhost.current !== clone) return
          clone.style.opacity = '1'
        })
      }

      function moveSrcGhost(ev, session) {
        var clone = srcGhost.current
        if (clone === null) return
        var x = ev.clientX - session.offsetX
        var y = ev.clientY - session.offsetY
        clone.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) rotate(-1deg) scale(1.01)'
      }

      function onSrcMove(ev) {
        var session = srcHeld.current
        if (session === null) return
        if (session.moved !== true) {
          if (Math.abs(ev.clientY - session.startY) < 4) return
          session.moved = true
          liftSrcGhost(session)
          session.node.style.display = 'none'
          session.remeasured = false
          setSrcDrag({ key: session.key })
          var originFrom = session.from
          window.requestAnimationFrame(function () {
            if (srcHeld.current !== session) return
            session.from = originFrom
            session.rows = measureSrcRows()
            session.scrollStart = scrollRef.current === null ? 0 : scrollRef.current.scrollTop
            session.remeasured = true
            setSrcDropIfChanged(srcSlotAt(session, ev.clientY, ev.clientX))
          })
        }
        moveSrcGhost(ev, session)
        if (session.rows.length > 0) setSrcDropIfChanged(srcSlotAt(session, ev.clientY, ev.clientX))
      }

      function clearSrcDrag(keepNode) {
        var session = srcHeld.current
        if (keepNode !== true && session !== null && session.node !== null && session.node !== undefined) session.node.style.display = ''
        srcHeld.current = null
        var release = srcStop.current
        srcStop.current = null
        if (release !== null) release()
        var clone = srcGhost.current
        srcGhost.current = null
        if (clone !== null && clone.parentNode !== null) clone.parentNode.removeChild(clone)
        setSrcDrag(null)
        setSrcDrop(null)
      }

      function onSrcCancel() { clearSrcDrag() }

      function onSrcUp(ev) {
        var session = srcHeld.current
        if (session === null || session.moved !== true) { clearSrcDrag(); return }
        var target = srcSlotAt(session, ev.clientY, ev.clientX)
        var key = session.key
        var node = session.node
        var submit = target !== null && target.key !== key
        // 请求回来前保持源行隐藏，避免旧位置闪回。
        clearSrcDrag(submit)
        if (!submit) return
        setSaving(true)
        setNote('')
        call('/plastic-memories/sources', {
          action: 'move', session: props.session || '', key: key,
          targetKey: target.key, side: target.side,
        }).then(function (payload) {
          setSaving(false)
          adopt(payload)
          setNote('已换位；宿主段顺序不受影响。')
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
        }).then(function () {
          if (node !== null && node !== undefined) node.style.display = ''
        })
      }

      React.useEffect(function () { return function () { clearSrcDrag() } }, [])

      function rowNode(row) {
        return e(SourceRow, {
          key: row.key,
          row: row,
          editing: editing === row.key,
          draft: draft,
          open: open === row.key,
          busy: saving,
          dragging: srcDrag !== null && srcDrag.key === row.key,
          dropSide: srcDrop !== null && srcDrop.key === row.key ? srcDrop.side : null,
          grip: row.type === 'system' && row.manual === true,
          onGripDown: function (ev) { beginSrcDrag(row, ev) },
          onOpen: function () { if (!saving) setOpen(open === row.key ? '' : row.key) },
          onBegin: function () { begin(row) },
          onCancel: function () { setEditing('') },
          onDraft: function (value) { setDraft(value) },
          onSave: function () { save(row) },
          onToggle: function () { toggle(row) },
          onReset: function () { reset(row) },
          onRemove: function () { remove(row) },
          onRename: function () { renameInstruction(row) },
          onMoveUp: function () { moveInstruction(row, -1) },
          onMoveDown: function () { moveInstruction(row, 1) },
          onJump: function () { if (props.onJump) props.onJump(row) },
          onFocus: function () { if (props.onFocus) props.onFocus(row) },
          onBlur: function () { if (props.onBlur) props.onBlur() },
        })
      }

      if (data === null && error === '') {
        return e('div', { className: 'pm-scroll' },
          e('div', { className: 'pm-dim', style: { marginBottom: 8 } }, scanning ? '正在扫描内核 / 插件 / 技能，第一次会慢一点…' : '读取系统便签…'),
          Skeleton(), Skeleton())
      }
      if (error !== '' && data === null) {
        return e('div', { className: 'pm-scroll' },
          e('div', { className: 'pm-warn' }, error),
          e('div', { style: { marginTop: 8 } }, e(Btn, { onClick: function () { load(true) } }, '重试')))
      }

      var hideUnused = props.hideUnused === true
      var unusedCount = 0
      var hiddenProjectRows = 0
      var hiddenProjectByOrigin = {}
      for (var uc = 0; data !== null && uc < data.notes.length; uc += 1) {
        // 项目与子目录的 AGENTS.md 已搬到项目页；系统页的计数也不再把它们算进来。
        if (data.notes[uc].type === 'instructions' && data.notes[uc].scope === 'project') {
          hiddenProjectRows += 1
          var originKind = data.notes[uc].origin?.kind || ''
          hiddenProjectByOrigin[originKind] = (hiddenProjectByOrigin[originKind] || 0) + 1
          continue
        }
        if (data.notes[uc].used !== true) unusedCount += 1
      }
      /** 系统页实际可见的计数：服务端总数要扣掉已经搬到项目页的项目指令。 */
      function visibleFilterCount(item) {
        var base = item.id === 'all' ? data.counts.all : item.count
        return Math.max(0, Number(base) - (item.id === 'all' ? hiddenProjectRows : (hiddenProjectByOrigin[item.id] || 0)))
      }
      function visibleTypeCount(item) {
        if (item.id === 'instructions') return Math.max(0, Number(item.count) - hiddenProjectRows)
        if (item.id === 'all') return Math.max(0, Number(data.counts.all) - hiddenProjectRows)
        return Number(item.count)
      }
      var visible = data === null ? [] : data.notes.filter(function (row) {
        if (row.type === 'instructions' && row.scope === 'project') return false
        if (filter !== 'all' && row.origin.kind !== filter) return false
        if (type !== 'all' && row.type !== type) return false
        // 「隐藏未使用」时保留正在编辑的那一行：隐藏只是这个开关的视图，
        // 来源/类型筛选仍然照常生效，不把用户手里的草稿藏掉。
        if (hideUnused && row.used !== true && row.key !== editing) return false
        return true
      })

      var groups = []
      if (data !== null) {
        var types = type === 'all' ? ['system', 'instructions', 'tool'] : [type]
        for (var ti = 0; ti < types.length; ti += 1) {
          var kind = types[ti]
          var rows = visible.filter(function (row) { return row.type === kind })
          if (rows.length === 0) continue
          if (kind === 'instructions') {
            var byPath = {}
            var order = []
            for (var ri = 0; ri < rows.length; ri += 1) {
              var row = rows[ri]
              var path = row.path !== '' ? row.path : (row.display !== '' ? row.display : '其他')
              if (byPath[path] === undefined) {
                byPath[path] = []
                order.push(path)
              }
              byPath[path].push(row)
            }
            for (var pi = 0; pi < order.length; pi += 1) {
              var pathKeyValue = order[pi]
              var items = byPath[pathKeyValue]
              var scope = items[0].scope === 'user' ? '本机全局' : items[0].scope === 'shared' ? '共享全局' : '项目'
              groups.push({
                key: 'ins:' + pathKeyValue,
                title: items[0].display !== '' ? items[0].display : pathKeyValue,
                meta: scope + ' · ' + items.length + ' 节',
                rows: items,
              })
            }
          } else {
            var label = kind === 'system' ? '系统提示词' : '工具声明'
            groups.push({ key: kind, title: label, meta: rows.length + ' 张', rows: rows })
          }
        }
      }

      function originSummary(rows) {
        var counts = { kernel: 0, plugin: 0, custom: 0 }
        for (var i = 0; i < rows.length; i += 1) counts[rows[i].origin.kind] += 1
        var parts = []
        if (counts.kernel > 0) parts.push('内核 ' + counts.kernel)
        if (counts.plugin > 0) parts.push('插件 ' + counts.plugin)
        if (counts.custom > 0) parts.push('自定义 ' + counts.custom)
        return parts.join(' · ')
      }

      var body = []
      if (data !== null) {
        body.push(e('div', { key: 'scan', className: 'pm-scan' },
          e('span', { key: 'dot', className: 'pm-scan__dot' }),
          e('span', { key: 'at' }, scanning ? '扫描中…' : '上次扫描 ' + (data.lastScan !== null && data.lastScan !== undefined && data.lastScan.at ? clockOf(data.lastScan.at) : '—')),
          data.scanSummary !== '' && data.scanSummary !== undefined ? e('span', { key: 'sum' }, '· ' + data.scanSummary) : null,
          e('span', { key: 'k' }, '· 内核 ', e('b', { className: 'pm-scan__stat' }, String(data.counts.kernel))),
          e('span', { key: 'p' }, '· 插件 ', e('b', { className: 'pm-scan__stat' }, String(data.counts.plugin))),
          e('span', { key: 'c' }, '· 自定义 ', e('b', { className: 'pm-scan__stat' }, String(data.counts.custom))),
          data.lastScan !== null && data.lastScan !== undefined && data.lastScan.summary !== undefined && data.lastScan.summary.duplicates > 0
            ? e('span', { key: 'd' }, '· 去重 ', e('b', { className: 'pm-scan__stat' }, String(data.lastScan.summary.duplicates)))
            : null,
          e('span', { key: 'sp', style: { flex: 1 } }),
          groups.length > 0 ? e(Btn, {
            key: 'fold', small: true, variant: 'ghost',
            title: '收起或展开下面所有分组',
            onClick: function () {
              var allClosed = true
              for (var fi = 0; fi < groups.length; fi += 1) if (folded[groups[fi].key] !== true) { allClosed = false; break }
              var next = {}
              if (allClosed !== true) for (var fj = 0; fj < groups.length; fj += 1) next[groups[fj].key] = true
              setFolded(next)
            },
          }, (function () {
            for (var fk = 0; fk < groups.length; fk += 1) if (folded[groups[fk].key] !== true) return '全部收起'
            return '全部展开'
          })()) : null,
          e(Btn, {
            key: 'fresh', small: true, variant: 'ghost', disabled: scanning || saving,
            onClick: function () { setNote(''); setFresh(Object.assign({}, fresh, { open: !fresh.open })) },
          }, fresh.open ? '收起新建' : '+ 新建便签'),
          e(Btn, {
            key: 'rescan', small: true, variant: 'ghost', disabled: scanning,
            onClick: function () { load(true) },
          }, scanning ? '扫描中…' : '重新扫描')))
        if (fresh.open === true) {
          var globalFiles = Array.isArray(data.instructionFiles)
            ? data.instructionFiles.filter(function (file) { return file.scope !== 'project' })
            : []
          var createReady = saving !== true && fresh.body.trim() !== ''
            && fresh.fileId !== '' && fresh.title.trim() !== ''
          var titleInput = e('input', {
            key: 'title', className: 'pm-input', placeholder: '标签名（只给面板识别，不参与注入）', value: fresh.title,
            onChange: function (event) { setFresh(Object.assign({}, fresh, { title: event.target.value })) },
          })
          var bodyInput = e('textarea', {
            key: 'body', className: 'pm-area', style: { marginTop: 5, minHeight: 90 },
            placeholder: '这个标签要模型遵守的内容',
            value: fresh.body,
            onChange: function (event) { setFresh(Object.assign({}, fresh, { body: event.target.value })) },
          })
          var fileRow = e('div', { key: 'file', style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 } },
            e('span', { className: 'pm-tiny', style: { whiteSpace: 'nowrap' } }, '目标'),
            e(Select, {
              value: fresh.fileId,
              ariaLabel: '目标 AGENTS.md',
              placeholder: globalFiles.length === 0 ? '没有可用的本机 / 共享 AGENTS.md' : '选择一个 AGENTS.md',
              options: globalFiles.map(function (file) {
                return {
                  value: file.id,
                  label: (file.display || file.path) + (file.exists === true ? '' : '（未创建）'),
                }
              }),
              onChange: function (value) { setFresh(Object.assign({}, fresh, { fileId: value })) },
            }))
          body.push(e('div', { key: 'fresh', className: 'pm-card', style: { margin: '4px 0 8px', padding: '8px 9px' } },
            e('div', { className: 'pm-tiny', style: { marginBottom: 5, lineHeight: 1.55 } },
              '给一个 AGENTS.md 追加一个标签。标签按顺序拼接成指令，可改名、改正文、删除；文件不存在也能先生效，不写磁盘。'),
            fileRow,
            titleInput,
            bodyInput,
            e('div', { className: 'pm-modebar', style: { marginTop: 5, borderTop: 0, paddingTop: 0 } },
              e('span', { className: 'pm-tiny' }, fresh.body.length + ' 字'),
              e('span', { style: { flex: 1 } }),
              e(Btn, {
                small: true, variant: 'ghost',
                onClick: function () { setFresh({ open: false, type: 'instructions', title: '', body: '', fileId: '', toolName: '' }) },
              }, '取消'),
              e(Btn, {
                small: true, primary: true, disabled: !createReady,
                onClick: create,
              }, saving ? '创建中…' : '创建'))))
        }
        body.push(e('div', { key: 'f1', className: 'pm-filter' },
          data.filters.map(function (item) {
            return e('button', {
              key: item.id, type: 'button', className: 'pm-filter__btn',
              'data-on': filter === item.id ? 'true' : 'false',
              'aria-pressed': filter === item.id ? 'true' : 'false',
              onClick: function () { setNote(''); setFilter(item.id) },
            }, item.label, e('span', { className: 'pm-filter__count' }, String(visibleFilterCount(item))))
          })))
        body.push(e('div', { key: 'f2', className: 'pm-filter', style: { marginTop: 4 } },
          e('button', {
            key: 'all', type: 'button', className: 'pm-filter__btn',
            'data-on': type === 'all' ? 'true' : 'false',
            'aria-pressed': type === 'all' ? 'true' : 'false',
            onClick: function () { setNote(''); setType('all') },
          }, '全部类型', e('span', { className: 'pm-filter__count' }, String(visibleTypeCount({ id: 'all', count: data.counts.all })))),
          data.types.map(function (item) {
            return e('button', {
              key: item.id, type: 'button', className: 'pm-filter__btn',
              'data-on': type === item.id ? 'true' : 'false',
              'aria-pressed': type === item.id ? 'true' : 'false',
              onClick: function () { setNote(''); setType(item.id) },
            }, item.label, e('span', { className: 'pm-filter__count' }, String(visibleTypeCount(item))))
          }),
          e('span', { key: 'sp', style: { flex: 1 } }),
          e(Btn, {
            key: 'hide', small: true, variant: 'ghost',
            title: '只隐藏未启用、来源缺失或正文为空的便签；编辑中的那一条会保留',
            onClick: function () { if (typeof props.onHideUnused === 'function') props.onHideUnused(!hideUnused) },
          }, hideUnused ? '显示全部' : '隐藏未使用' + (unusedCount > 0 ? ' (' + unusedCount + ')' : ''))))
        if (note !== '') {
          body.push(e('div', {
            key: 'note',
            className: note.indexOf('已') === 0 ? 'pm-tiny pm-tiny--ok' : 'pm-warn',
            style: { margin: '2px 0 6px' },
          }, note))
        }
        if (error !== '') body.push(e('div', { key: 'err', className: 'pm-warn', style: { marginBottom: 6 } }, error))
        var caps = data.capabilities || {}
        if (caps.system !== true || caps.tools !== true) {
          body.push(e('div', { key: 'cap', className: 'pm-tiny', style: { lineHeight: 1.6, marginBottom: 6 } },
            caps.system !== true ? '本次没有读到系统提示词基线，下面是上次扫描的缓存；发一条消息后再扫会更新。' : '',
            caps.tools !== true ? ' 本次没有读到工具表，下面是上次扫描的缓存；发一条消息后再扫会更新。' : ''))
        }
        // 作用域清单：项目与子目录的 AGENTS.md 已搬到项目页；系统页只列本机全局
        // 与共享全局，避免同一个文件在两个页面重复出现。
        if (Array.isArray(data.instructionFiles) && data.instructionFiles.length > 0) {
          var globalFiles = data.instructionFiles.filter(function (file) { return file.scope !== 'project' })
          if (globalFiles.length > 0) body.push(e(AgentsScopeCard, { key: 'agents-scopes', files: globalFiles }))
        }
        if (groups.length === 0) {
          body.push(e(Empty, { key: 'empty' },
            data.notes.length === 0
              ? '还没有系统便签。发一条消息让宿主装配一次，再点「重新扫描」。'
              : hideUnused && unusedCount > 0
                ? '当前筛选下没有使用中的便签；已隐藏 ' + unusedCount + ' 条未使用项。'
                : '当前筛选下没有便签。'))
        } else {
          for (var gi = 0; gi < groups.length; gi += 1) {
            var group = groups[gi]
            var isFolded = folded[group.key] === true
            body.push(e('button', {
              key: 'g' + group.key,
              type: 'button',
              className: 'pm-source__grouphead',
              'data-open': isFolded ? 'false' : 'true',
              'aria-expanded': isFolded ? 'false' : 'true',
              title: isFolded ? '展开这一组' : '收起这一组',
              onClick: function (key) {
                return function () {
                  setFolded(function (prev) {
                    var next = Object.assign({}, prev)
                    if (next[key] === true) delete next[key]
                    else next[key] = true
                    return next
                  })
                }
              }(group.key),
            },
              e('span', { className: 'pm-block__chev', 'aria-hidden': 'true' }),
              e('span', { className: 'pm-source__grouptitle' }, group.title),
              e('span', { className: 'pm-source__groupmeta' }, group.meta),
              e('span', { className: 'pm-source__groupmeta' }, '· ' + originSummary(group.rows))))
            if (isFolded) continue
            for (var gj = 0; gj < group.rows.length; gj += 1) {
              body.push(rowNode(group.rows[gj]))
            }
          }
        }
      }

      return e('div', { className: 'pm-scroll', ref: scrollRef },
        e('div', { key: 'head', className: 'pm-colhead', style: { padding: '10px 0 4px' } },
          e('span', { className: 'pm-colhead__title' }, '系统'),
          e(Chip, { key: 'c', tone: 'cyan', dot: false }, data !== null && data.presetName ? '跟随预设 · ' + data.presetName : '拆成便签再拼装')),
        e('div', { key: 'hint', className: 'pm-hint' },
          '把系统提示词、AGENTS.md 与工具声明拆成一张张便签。系统提示词与工具声明只读，只能启用或禁用；AGENTS.md 的标签可以改名、换位、改写与删除，注入文本按标签顺序拼接，不改磁盘文件。'),
        e(SkillsBlock, {
          key: 'skills', skills: props.skills, busy: props.skillsBusy,
          onToggle: props.onToggleSkill, onAll: props.onAllSkills,
          onFocus: function (focus) { if (props.onFocus) props.onFocus(focus) },
          onBlur: function () { if (props.onBlur) props.onBlur() },
        }),
        body)
    }


    /**
     * 上游探测面板。
     *
     * 两次证据分开摆：左边是模型自述（会编），右边是 prompt token 对照（硬）。
     * 被拒时也照样给用量判断，不把「拒答」当成「干净」。
     */
    function ProbePanel(props) {
      var statusS = React.useState(null)
      var status = statusS[0], setStatus = statusS[1]
      var modelsS = React.useState([])
      var models = modelsS[0], setModels = modelsS[1]
      var promptS = React.useState('')
      var prompt = promptS[0], setPrompt = promptS[1]
      var selS = React.useState('')
      var selection = selS[0], setSelection = selS[1]
      var busyS = React.useState(false)
      var busy = busyS[0], setBusy = busyS[1]
      var errS = React.useState('')
      var error = errS[0], setError = errS[1]
      var noteS = React.useState('')
      var note = noteS[0], setNote = noteS[1]
      var openS = React.useState(false)
      var open = openS[0], setOpen = openS[1]
      var nowS = React.useState(Date.now())
      var now = nowS[0], setNow = nowS[1]

      function load() {
        call('/plastic-memories/probe', { action: 'status' }).then(function (payload) {
          setStatus(payload)
          if (prompt === '') setPrompt(payload.config.prompt)
          if (selection === '') setSelection(payload.config.provider !== '' && payload.config.model !== ''
            ? payload.config.provider + '|' + payload.config.model : '')
        }).catch(function (failure) { setError(failure.message) })
        call('/plastic-memories/models').then(function (payload) {
          setModels(payload.models || [])
        }).catch(function () {})
      }

      React.useEffect(function () { load() }, [])
      React.useEffect(function () {
        if (status === null || status.running === null) return undefined
        var timer = setInterval(function () {
          setNow(Date.now())
          call('/plastic-memories/probe', { action: 'status' }).then(function (payload) {
            setStatus(payload)
          }).catch(function () {})
        }, 1600)
        return function () { clearInterval(timer) }
      }, [status === null ? '' : status.running === null ? '' : status.running.id])

      function run() {
        if (busy) return
        setBusy(true)
        setError('')
        setNote('')
        var parts = selection.split('|')
        call('/plastic-memories/probe', {
          action: 'run', prompt: prompt,
          provider: parts[0] || '', model: parts[1] || '',
        }).then(function (payload) {
          setBusy(false)
          setStatus(payload)
          if (payload.alreadyRunning === true) setNote('已经有一次探测在跑，等它结束。')
        }).catch(function (failure) {
          setBusy(false)
          setError(failure.message)
        })
      }

      function cancel() {
        call('/plastic-memories/probe', { action: 'cancel' }).then(function (payload) {
          setStatus(payload)
        }).catch(function (failure) { setError(failure.message) })
      }

      function saveConfig() {
        var parts = selection.split('|')
        call('/plastic-memories/probe', {
          action: 'configure', prompt: prompt, provider: parts[0] || '', model: parts[1] || '',
        }).then(function (payload) {
          setStatus(payload)
          setNote('设置已保存')
        }).catch(function (failure) { setError(failure.message) })
      }

      var last = status === null ? null : status.last
      var running = status === null ? null : status.running
      var verdict = last !== null && last.verdict !== undefined ? last.verdict : null
      var tone = verdict === null ? 'slate' : verdict.state === 'clean' ? 'mint' : verdict.state === 'injected' ? 'rose' : 'amber'
      var label = verdict === null ? '未运行' : verdict.state === 'clean' ? '上游干净' : verdict.state === 'injected' ? '疑似上游注入' : '无法判断'

      var result = null
      if (running !== null) {
        result = e('div', { className: 'pm-probe__running' },
          e('span', { className: 'pm-spin', 'aria-hidden': 'true' }),
          '探测中… 已 ' + Math.max(0, Math.round((now - running.startedAt) / 1000)) + ' 秒',
          e('span', { style: { flex: 1 } }),
          e(Btn, { small: true, variant: 'ghost', onClick: cancel }, '取消'))
      } else if (last !== null) {
        var usage = last.usage
        var estimate = last.estimate
        var actual = usage === null || usage === undefined
          ? null
          : (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0)
        var evidence = last.evidence
        var blanked = evidence !== null && evidence !== undefined && evidence.blank === true
        result = e('div', { className: 'pm-probe__result' },
          e('div', { key: 'v', className: 'pm-probe__verdict' },
            e(Chip, { tone: tone }, label),
            last.status === 'failed' ? e(Chip, { tone: 'rose', dot: false }, '运行失败') : null,
            last.status === 'cancelled' ? e(Chip, { tone: 'slate', dot: false }, '已取消') : null,
            verdict !== null && verdict.refused === true ? e(Chip, { tone: 'amber', dot: false }, '疑似拒绝作答') : null,
            e('span', { key: 'sp', style: { flex: 1 } }),
            e('span', { key: 'm', className: 'pm-probe__model' }, (last.provider || '') + (last.model ? ' / ' + last.model : ''))),
          last.status === 'failed'
            ? e('div', { key: 'f', className: 'pm-warn' }, last.reason || '探测失败')
            : e('div', { key: 'body' },
              verdict !== null ? e('div', { key: 'vm', className: 'pm-probe__message' }, verdict.message) : null,
              e('div', { key: 'nums', className: 'pm-probe__nums' },
                actual === null ? '上游未回报 prompt 用量' : '实测 prompt ' + actual + ' tokens',
                estimate ? ' · 本地估算 ' + estimate.low + '–' + estimate.high : '',
                verdict !== null && verdict.extraTokens !== null && verdict.extraTokens > 0 ? ' · 多出约 ' + verdict.extraTokens : ''),
              last.answer ? e('div', { key: 'a', className: 'pm-probe__answer' },
                e('div', { key: 't', className: 'pm-part__title' }, '模型自述'),
                e('pre', { key: 'p', className: open ? 'is-open' : '' }, last.answer),
                last.answer.length > 900 ? e('button', {
                  key: 'x', type: 'button', className: 'pm-linkbtn', onClick: function () { setOpen(!open) },
                }, open ? '收起' : '展开全文') : null) : null,
              last.evidence ? e('div', { key: 'e', className: 'pm-probe__evidence' },
                e('div', { key: 't', className: 'pm-part__title' }, '子会话实际收到'),
                e('div', { key: 's', className: 'pm-tiny' },
                  '系统提示词：' + (blanked
                    ? '空（探测会话已置空，' + last.evidence.systemSections.length + ' 段空占位）'
                    : last.evidence.systemSections.length === 0 ? '空（符合纯净环境预期）' : last.evidence.systemSections.length + ' 段')
                  + ' · 工具：' + last.evidence.toolCount + ' 个'
                  + ' · 隔离模式：' + last.evidence.preset),
                blanked === false && last.evidence.blankError
                  ? e('div', { key: 'be', className: 'pm-warn', style: { marginTop: 4 } }, '基线没有置空：' + last.evidence.blankError)
                  : null,
                blanked === false && last.evidence.systemSections.length > 0
                  ? e('div', { key: 'rows', className: 'pm-probe__sections' }, last.evidence.systemSections.map(function (section) {
                    return e('div', { key: section.name, className: 'pm-probe__section' },
                      e('span', { key: 'n', className: 'pm-mono' }, section.name),
                      e('span', { key: 'c' }, section.chars + ' 字'),
                      e('span', { key: 'p' }, section.preview))
                  }))
                  : null,
                last.evidence.systemText ? e('details', { key: 'raw', className: 'pm-probe__raw' },
                  e('summary', null, '看完整系统提示词'),
                  e('pre', null, last.evidence.systemText)) : null) : null))
      }

      return e('section', { className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { key: 't', className: 'pm-block__toggle', style: { cursor: 'default' } },
            e('span', { className: 'pm-block__title' }, '上游探测'),
            e('span', { className: 'pm-block__meta' }, '干净子会话 · token 对照'))),
        e('div', { className: 'pm-block__body' },
          e('div', { key: 'hint', className: 'pm-tiny', style: { lineHeight: 1.6, marginBottom: 8 } },
            '在一个没有插件、没有技能、没有 AGENTS.md、系统提示词为空的子会话里发一段报文。模型自述只是线索；上游回报的 prompt tokens 与本地按原文估算的区间对照，才是额外注入的证据。'),
          e('textarea', {
            key: 'p', className: 'pm-textarea', value: prompt, spellCheck: false,
            'aria-label': '探测报文', rows: 4,
            onChange: function (event) { setPrompt(event.target.value) },
          }),
          e('div', { key: 'row', className: 'pm-probe__row' },
            e(Select, {
              key: 'm', value: selection, ariaLabel: '探测模型',
              options: [{ value: '', label: '跟随默认模型' }].concat(models.map(function (m) {
                return { value: m.provider + '|' + m.model, label: m.provider + ' / ' + m.model }
              })),
              onChange: function (value) { setSelection(value) },
            }),
            e(Btn, { key: 's', small: true, variant: 'ghost', onClick: saveConfig }, '保存设置'),
            e(Btn, {
              key: 'r', small: true, primary: true, disabled: busy || prompt.trim() === '',
              onClick: running !== null ? cancel : run,
            }, running !== null ? '取消探测' : busy ? '启动中…' : '开始探测')),
          error !== '' ? e('div', { key: 'e', className: 'pm-warn', style: { marginTop: 6 } }, error) : null,
          note !== '' ? e('div', { key: 'n', className: 'pm-tiny', style: { marginTop: 6 } }, note) : null,
          result,
          e('div', { key: 'policy', className: 'pm-tiny', style: { marginTop: 8, lineHeight: 1.6 } },
            '判断口径：实测 = input + cacheRead + cacheWrite；本地估算按 CJK 一字一 token、ASCII 三到四字符一 token，再加消息框架开销。超出上限一个阈值才报「疑似注入」；上游不回报用量时只报「无法判断」。')))
    }

    /** 设置页：外观偏好与诊断工具。 */
    /**
     * 设置里的标签提示词。
     *
     * 默认值只有一份，在插件的 skill 文件里；这里存的是覆盖，留空就回到那份默认。
     * 与缓动开关不同，它随记忆库走——换机器、换客户端，标签该按同一套规矩收。
     */
    function LabelSettingsPanel() {
      var loadS = React.useState({ loading: true, error: '', settings: { prompt: '' }, defaultPrompt: '', skill: null })
      var list = loadS[0], setList = loadS[1]
      var draftS = React.useState(null)
      var draft = draftS[0], setDraft = draftS[1]
      var busyS = React.useState(false)
      var busy = busyS[0], setBusy = busyS[1]
      var noteS = React.useState('')
      var note = noteS[0], setNote = noteS[1]

      function load() {
        call('/plastic-memories/labels', { action: 'settings' }).then(function (payload) {
          setList({ loading: false, error: '', settings: payload.settings || { prompt: '' }, defaultPrompt: payload.defaultPrompt || '', skill: payload.skill || null })
          setDraft(payload.settings && typeof payload.settings.prompt === 'string' ? payload.settings.prompt : '')
        }).catch(function (failure) {
          setList({ loading: false, error: failure.message, settings: { prompt: '' }, defaultPrompt: '', skill: null })
        })
      }

      React.useEffect(function () { load() }, [])

      var saved = list.settings && typeof list.settings.prompt === 'string' ? list.settings.prompt : ''
      var dirty = draft !== null && draft !== saved
      var effective = draft !== null && draft.trim() !== '' ? '' : list.defaultPrompt

      function save(text) {
        setBusy(true)
        setNote('')
        call('/plastic-memories/labels', { action: 'save-settings', prompt: text }).then(function (payload) {
          setBusy(false)
          if (payload.ok !== true) { setNote(payload.reason || payload.message || '保存失败'); return }
          var next = payload.settings && typeof payload.settings.prompt === 'string' ? payload.settings.prompt : ''
          setList(function (prev) { return { ...prev, settings: payload.settings || { prompt: next }, defaultPrompt: payload.defaultPrompt || prev.defaultPrompt } })
          setDraft(next)
          setNote(next.trim() === '' ? '已恢复默认' : '已保存')
        }).catch(function (failure) {
          setBusy(false)
          setNote(failure.message)
        })
      }

      return e('section', { key: 'label', className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { key: 't', className: 'pm-block__toggle', style: { cursor: 'default', alignItems: 'flex-start' } },
            e('span', { className: 'pm-block__title' }, '标签提示词'),
            e('span', { className: 'pm-block__meta' }, saved.trim() === '' ? '默认' : '已改过')),
          e(Chip, { key: 'c', tone: 'magenta', dot: false }, '随记忆库')),
        e('div', { className: 'pm-block__body' },
          e('div', { key: 'd', className: 'pm-tiny', style: { lineHeight: 1.6 } },
            '历史页生成标签时用这段；留空就用插件自带的默认提示词。输出格式由 skill 固定，不受这里影响。'),
          list.loading
            ? e('div', { key: 'l', className: 'pm-dim', style: { marginTop: 6 } }, '读取中…')
            : list.error !== ''
              ? e('div', { key: 'e', className: 'pm-warn', style: { marginTop: 6 } }, list.error)
              : e('div', { key: 'f', style: { marginTop: 7, display: 'grid', gap: 6 } },
                e('textarea', {
                  key: 'a', className: 'pm-area', rows: 5, value: draft === null ? '' : draft,
                  placeholder: list.defaultPrompt,
                  'aria-label': '标签默认提示词',
                  onChange: function (event) { setDraft(event.target.value); setNote('') },
                }),
                e('div', { key: 'r', style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                  e(Btn, { key: 's', primary: true, small: true, disabled: busy || !dirty, onClick: function () { save(draft === null ? '' : draft) } }, busy ? '保存中…' : '保存'),
                  e(Btn, { key: 'd', small: true, variant: 'ghost', disabled: busy || saved.trim() === '', onClick: function () { save('') } }, '恢复默认'),
                  note === '' ? null : e('span', { key: 'n', className: 'pm-tiny' }, note)),
                e('details', { key: 'p', className: 'pm-hist__reason' },
                  e('summary', null, effective === '' ? '看当前默认提示词' : '看插件自带默认'),
                  e('pre', null, (draft !== null && draft.trim() !== '' ? draft : list.defaultPrompt) || '（读不到 skill 里的默认提示词）')))))
    }

    function SettingsPage(props) {
      var settings = props.settings
      return e('div', { className: 'pm-scroll' },
        e('div', { key: 'head', className: 'pm-colhead', style: { padding: '10px 0 4px' } },
          e('span', { className: 'pm-colhead__title' }, '设置'),
          e(Chip, { key: 'c', tone: 'violet' }, '偏好')),
        e('section', { key: 'look', className: 'pm-block', 'data-open': 'true' },
          e('div', { className: 'pm-block__head' },
            e('div', { key: 't', className: 'pm-block__toggle', style: { cursor: 'default', alignItems: 'flex-start' } },
              e('span', { className: 'pm-block__title' }, '高亮缓动'),
              e('span', { className: 'pm-block__meta' }, settings.easeScroll ? '平滑滚动' : '瞬时跳转')),
            e(Switch, {
              key: 'sw', checked: settings.easeScroll, label: '高亮缓动动画',
              onChange: function (checked) { props.setSettings({ easeScroll: checked }) },
            })),
          e('div', { className: 'pm-block__body' },
            e('div', { key: 'd', className: 'pm-tiny', style: { lineHeight: 1.6 } },
              '悬停便签、技能或组合时，透视区会滚到对应段落。开启后用 320ms 的 easeOutCubic 缓动，能看清是从哪里滚到哪里；关闭则瞬移。系统开启「减少动态效果」时始终瞬移。'))),
        e(LabelSettingsPanel, { key: 'label' }),
        e('div', { key: 'probe', style: { marginTop: 4 } }, e(ProbePanel, { session: props.session })))
    }

    /**
     * 项目页里的 AGENTS.md：项目根与子目录的指令文件从系统页搬过来。
     *
     * 和系统页共用同一个 `/plastic-memories/sources` 视图：扫描仍然只有服务端
     * 一份，项目页只筛 `scope === 'project'` 的行。项目记忆总开关关闭时也显示，
     * 因为 AGENTS.md 是否存在与「要不要项目记忆」是两件事。
     *
     * @param {object} props - session/active/modeId/onChanged/onJump/onFocus/onBlur。
     * @returns {object} 卡片。
     */
    function ProjectAgentsCard(props) {
      var dataS = React.useState(null)
      var data = dataS[0], setData = dataS[1]
      var errS = React.useState('')
      var error = errS[0], setError = errS[1]
      var saveS = React.useState(false)
      var saving = saveS[0], setSaving = saveS[1]
      var openS = React.useState('')
      var open = openS[0], setOpen = openS[1]
      var editS = React.useState('')
      var editing = editS[0], setEditing = editS[1]
      var draftS = React.useState('')
      var draft = draftS[0], setDraft = draftS[1]
      var noteS = React.useState('')
      var note = noteS[0], setNote = noteS[1]
      var newS = React.useState({ open: false, fileId: '', title: '', body: '' })
      var fresh = newS[0], setFresh = newS[1]
      var inflight = React.useRef(false)

      function load(force) {
        // 没有显式 session 时让宿主回退到活跃工作区，和快照的行为保持一致；
        // 直接返回会让项目卡永远停在“读取中”。
        if (inflight.current) return
        inflight.current = true
        call('/plastic-memories/sources', {
          action: force === true ? 'scan' : 'list',
          session: props.session || '',
        }).then(function (payload) {
          inflight.current = false
          if (payload !== null && payload !== undefined && payload.ok !== false) setData(payload)
          setError('')
        }).catch(function (failure) {
          inflight.current = false
          setError(failure.message)
        })
      }

      React.useEffect(function () {
        if (props.active === true) load(false)
      }, [props.active, props.session, props.modeId, props.sourceRevision])

      function adopt(payload) {
        if (payload !== null && payload !== undefined && payload.ok !== false) setData(payload)
        if (typeof props.onChanged === 'function') props.onChanged()
      }

      function run(fn) {
        if (saving) return Promise.resolve(null)
        setSaving(true)
        setNote('')
        var task = fn()
        return Promise.resolve(task).then(function (payload) {
          setSaving(false)
          adopt(payload)
          return payload
        }).catch(function (failure) {
          setSaving(false)
          setNote(failure.message)
          return null
        })
      }

      function toggle(row) {
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'toggle', session: props.session || '', key: row.key,
            enabled: row.enabled !== true, modeId: props.modeId || '',
          })
        })
      }

      function begin(row) {
        if (saving) return
        setEditing(row.key)
        setDraft(row.body)
        setNote('')
      }

      function save(row) {
        if (draft.trim() === '') { setNote('正文不能为空；要停用请用开关。'); return Promise.resolve(null) }
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'update', session: props.session || '', key: row.key,
            body: draft, enabled: true, modeId: props.modeId || '',
          })
        }).then(function (payload) {
          if (payload !== null) {
            setEditing(function (current) { return current === row.key ? '' : current })
            setOpen(function (current) { return current === row.key ? '' : current })
            setNote(row.depth > 1
              ? '已保存；这条只对工作目录在该子目录下的会话生效。'
              : '已保存；下一次请求生效。')
          }
          return payload
        })
      }

      function reset(row) {
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'reset', session: props.session || '', key: row.key, modeId: props.modeId || '',
          })
        })
      }

      function remove(row) {
        if (!window.confirm('彻底删除「' + row.title + '」？\n\nAGENTS.md 文件本身不会改；重新扫描也不会再生成本条。')) return Promise.resolve(null)
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'delete', session: props.session || '', key: row.key,
          })
        })
      }

      function rename(row) {
        var next = window.prompt('标签名（只改注入标题，不改 AGENTS.md 文件）', row.label || row.title)
        if (next === null) return Promise.resolve(null)
        var label = next.trim()
        if (label === '') { setNote('标签名不能为空'); return Promise.resolve(null) }
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'rename-instruction', session: props.session || '', key: row.key, label: label,
          })
        })
      }

      function move(row, delta) {
        var siblings = rows.filter(function (entry) { return entry.path === row.path })
        var at = siblings.findIndex(function (entry) { return entry.key === row.key })
        var target = siblings[at + delta]
        if (target === undefined) return Promise.resolve(null)
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'move-instruction', session: props.session || '', key: row.key,
            targetKey: target.key, side: delta < 0 ? 'before' : 'after',
          })
        })
      }

      function create() {
        if (fresh.fileId === '') { setNote('先选一个项目 AGENTS.md；未创建的文件也可以选。'); return Promise.resolve(null) }
        if (fresh.title.trim() === '' || fresh.body.trim() === '') { setNote('标题和正文都要填；空指令块不会注入。'); return Promise.resolve(null) }
        return run(function () {
          return call('/plastic-memories/sources', {
            action: 'create', session: props.session || '', type: 'instructions',
            fileId: fresh.fileId, title: fresh.title.trim(), body: fresh.body,
          })
        }).then(function (payload) {
          if (payload !== null) {
            setFresh({ open: false, fileId: '', title: '', body: '' })
            setNote('已新建项目指令块；只在当前预设里默认开启。')
          }
          return payload
        })
      }

      var notes = data !== null && Array.isArray(data.notes) ? data.notes : []
      var rows = notes.filter(function (row) {
        return row.type === 'instructions' && row.scope === 'project'
      })
      var files = data !== null && Array.isArray(data.instructionFiles)
        ? data.instructionFiles.filter(function (file) { return file.scope === 'project' })
        : []
      var groups = []
      var byPath = {}
      var order = []
      for (var i = 0; i < rows.length; i += 1) {
        var key = rows[i].path !== '' ? rows[i].path : (rows[i].display !== '' ? rows[i].display : '项目')
        if (byPath[key] === undefined) {
          byPath[key] = []
          order.push(key)
        }
        byPath[key].push(rows[i])
      }
      for (var j = 0; j < order.length; j += 1) groups.push({ key: order[j], rows: byPath[order[j]] })

      return e('div', { key: 'agents' },
        files.length > 0 ? e(AgentsScopeCard, { files: files }) : null,
        e('section', { key: 'agents-notes', className: 'pm-block', 'data-open': 'true' },
          e('div', { className: 'pm-block__head' },
            e('div', { key: 't', className: 'pm-block__toggle', style: { cursor: 'default' } },
              e('span', { className: 'pm-block__title' }, '项目 AGENTS.md'),
              e('span', { className: 'pm-block__meta' },
                rows.length === 0 ? '还没有从项目里的 AGENTS.md 扫到段落' : rows.length + ' 节 · 项目 ' + groups.length + ' 个文件')),
            e(Chip, { key: 'c', tone: 'cyan', dot: false }, '随工作区'),
            e(Btn, {
              key: 'fresh', small: true, variant: 'ghost', disabled: saving,
              onClick: function () { setNote(''); setFresh(Object.assign({}, fresh, { open: !fresh.open })) },
            }, fresh.open ? '收起新建' : '+ 新建便签')),
          e('div', { key: 'b', className: 'pm-block__body' },
            error !== '' ? e('div', { key: 'e', className: 'pm-warn', style: { marginBottom: 5 } }, error) : null,
            note !== '' ? e('div', { key: 'n', className: 'pm-tiny', style: { marginBottom: 5 } }, note) : null,
            fresh.open === true
              ? e('div', { key: 'fresh', className: 'pm-card', style: { marginBottom: 7, padding: '8px 9px' } },
                e('div', { className: 'pm-tiny', style: { marginBottom: 5, lineHeight: 1.55 } },
                  '给项目里的 AGENTS.md 追加一节独立指令。文件还没创建也能先生效，注入时按这个路径单独成段，不改磁盘。'),
                e('div', { key: 'f', style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 } },
                  e('span', { className: 'pm-tiny', style: { whiteSpace: 'nowrap' } }, '目标'),
                  e(Select, {
                    value: fresh.fileId, ariaLabel: '目标项目 AGENTS.md',
                    placeholder: files.length === 0 ? '项目里没有可用的 AGENTS.md' : '选择一个 AGENTS.md',
                    options: files.map(function (file) {
                      return { value: file.id, label: (file.display || file.path) + (file.exists === true ? '' : '（未创建）') }
                    }),
                    onChange: function (value) { setFresh(Object.assign({}, fresh, { fileId: value })) },
                  })),
                e('input', {
                  key: 't', className: 'pm-input', placeholder: '标题（只给你看）', value: fresh.title,
                  onChange: function (event) { setFresh(Object.assign({}, fresh, { title: event.target.value })) },
                }),
                e('textarea', {
                  key: 'x', className: 'pm-area', style: { marginTop: 5, minHeight: 80 }, placeholder: '这一节要模型遵守的内容',
                  value: fresh.body,
                  onChange: function (event) { setFresh(Object.assign({}, fresh, { body: event.target.value })) },
                }),
                e('div', { className: 'pm-modebar', style: { marginTop: 5, borderTop: 0, paddingTop: 0 } },
                  e('span', { className: 'pm-tiny' }, fresh.body.length + ' 字'),
                  e('span', { style: { flex: 1 } }),
                  e(Btn, {
                    small: true, variant: 'ghost',
                    onClick: function () { setFresh({ open: false, fileId: '', title: '', body: '' }) },
                  }, '取消'),
                  e(Btn, { small: true, primary: true, disabled: saving || fresh.fileId === '', onClick: create }, '创建')))
              : null,
            data === null
              ? e('div', { key: 'l', className: 'pm-dim' }, '读取中…')
              : rows.length === 0
                ? e('div', { key: 'empty', className: 'pm-tiny', style: { lineHeight: 1.6 } },
                  '项目根或子目录里还没有 AGENTS.md。宿主只读存在且非空的文件；在项目里新建 AGENTS.md 后会出现在这里。')
                : groups.map(function (group) {
                  var first = group.rows[0]
                  return e('div', { key: 'ag:' + group.key },
                    e('div', { className: 'pm-source__grouphead' },
                      e('span', { className: 'pm-source__grouptitle', style: { fontFamily: 'inherit', fontSize: '11px' } }, first.display || group.key),
                      e('span', { className: 'pm-source__groupmeta' }, group.rows.length + ' 节')),
                    group.rows.map(function (row) {
                      return e(SourceRow, {
                        key: row.key, row: row,
                        compact: true,
                        editing: editing === row.key,
                        draft: draft,
                        open: open === row.key,
                        busy: saving,
                        onOpen: function () {
                          if (saving) return
                          if (editing === row.key) { setEditing(''); setOpen(''); return }
                          setOpen(open === row.key ? '' : row.key)
                        },
                        onBegin: function () { begin(row) },
                        onCancel: function () { setEditing(''); setOpen('') },
                        onDraft: function (value) { setDraft(value) },
                        onSave: function () { save(row) },
                        onToggle: function () { toggle(row) },
                        onReset: function () { reset(row) },
                        onRemove: function () { remove(row) },
                        onRename: function () { rename(row) },
                        onMoveUp: function () { move(row, -1) },
                        onMoveDown: function () { move(row, 1) },
                        onJump: function () { if (props.onJump) props.onJump(row) },
                        onFocus: function () { if (props.onFocus) props.onFocus(row) },
                        onBlur: function () { if (props.onBlur) props.onBlur() },
                      })
                    }))
                }))))
    }

    /** 项目页：总开关、技能覆盖、AGENTS.md 标签、项目便签。 */
    function ProjectPage(props) {
      var d = props.data
      var act = props.act
      var p = d.project
      var draftS = React.useState({ title: '', body: '', kind: 'constraint', locations: '', reason: '', criteria: '' })
      var draft = draftS[0], setDraft = draftS[1]
      // 手动新建：AI 写的便签之外，留一条人能自己维护的入口。
      var createS = React.useState(false)
      var creating = createS[0], setCreating = createS[1]
      var createBusyS = React.useState(false)
      var createBusy = createBusyS[0], setCreateBusy = createBusyS[1]
      // 点标题改名：编辑表单打开后把焦点落到标题输入框。
      var titleRef = React.useRef(null)
      // 代码片段查看器：null 表示收起；确认位置前只显示路径。
      var snipS = React.useState(null)
      var snip = snipS[0], setSnip = snipS[1]
      var queryS = React.useState(''), hitsS = React.useState(null), querySeq = React.useRef(0)
      React.useEffect(function () {
        queryS[1](''); hitsS[1](null)
        return function () { ++querySeq.current }
      }, [props.session, d.workspace])
      function lookup(text) {
        var query = text.trim(), ref = parseRef(query) || { path: query }, seq = ++querySeq.current
        queryS[1](query); hitsS[1]({ message: '查询中…' })
        call('/plastic-memories/project', Object.assign({ action: 'lookup', session: props.session || '' }, ref)).then(function (result) {
          if (seq === querySeq.current) hitsS[1](result)
        }, function (failure) { if (seq === querySeq.current) hitsS[1]({ message: failure.message }) })
      }
      function locationLabel(ref) {
        return ref.path + (ref.stale ? '（需重新绑定）' : ':' + ref.line + (ref.endLine && ref.endLine !== ref.line ? '-' + ref.endLine : ''))
      }
      function rebind(note, from) {
        var input = window.prompt('重新绑定到 工作区文件:起始行-结束行', '')
        if (input === null) return
        var to = parseRef(input)
        if (!to) { act.warn('请输入有效的文件和行范围'); return }
        act.updateProjectNote(note.id, undefined, undefined, undefined, { replace: [{ from: from, to: to }] }, note.version)
      }
      var snipSeq = React.useRef(0)
      var editSeq = React.useRef(0)
      // 项目便签的内联编辑：null 表示没有在编辑。列表只带标题与预览，正文在
      // 点「编辑」时按需取一次，保存走 /project note update（版本递增）。
      var editS = React.useState(null)
      var edit = editS[0], setEdit = editS[1]
      // 点标题进来时，等正文详情回来、输入框解锁后再聚焦；只做一次，之后打字
      // 不能反复 select。依赖只看 id / ready / focusTitle 三个原语。
      var editId = edit === null ? '' : edit.id
      var editReady = edit !== null && edit.ready === true
      var focusWanted = edit !== null && edit.focusTitle === true
      React.useEffect(function () {
        if (focusWanted !== true || editReady !== true) return
        var node = titleRef.current
        if (node !== null && typeof node.focus === 'function') {
          node.focus()
          if (typeof node.select === 'function') node.select()
        }
        setEdit(function (prev) {
          return prev !== null && prev.focusTitle === true ? Object.assign({}, prev, { focusTitle: false }) : prev
        })
      }, [editId, editReady, focusWanted])

      /** 把 `path:line` 解析成引用请求；路径里允许出现冒号以外的字符。 */
      function parseRef(text) {
        var raw = String(text || '').trim()
        var cut = raw.lastIndexOf(':')
        if (cut <= 0) return null
        var range = raw.slice(cut + 1).split('-')
        var line = Number(range[0]), end = Number(range[1])
        if(range.length > 2 || (range.length===2 && (!Number.isInteger(end)||end<line))) return null
        if (!Number.isInteger(line) || line < 1) return null
        return { endLine:range.length===2?end:undefined, path: raw.slice(0, cut).replace(/^\.\//, ''), line: line }
      }

      /** 取一段代码；完整响应留给查看器，保存引用时再裁成四个字段。 */
      function fetchSnippet(ref) {
        return call('/plastic-memories/project', {
          action: 'snippet', session: props.session || '',
          path: ref.path, line: ref.line, endLine:ref.endLine, revision: ref.revision, snippet: ref.snippet,
          before: ref.before, after: ref.after,
        }).then(function (payload) {
          return payload.snippet
        })
      }

      /** 引用落盘只需要位置、版本、原文行和邻近上下文，不能把整段窗口塞进 notes.json。 */
      function refOf(snippet) {
        var lines = Array.isArray(snippet.lines) ? snippet.lines : []
        var at = lines.findIndex(function (row) { return row.n === snippet.line })
        function context(from, to) {
          if (at < 0) return undefined
          var picked = lines.slice(Math.max(0, from), Math.max(0, to)).map(function (row) { return row.text })
          if (picked.length === 0) return undefined
          return picked.every(function (text) { return typeof text === 'string' && text.length <= 300 }) ? picked : undefined
        }
        var before = context(at - 2, at)
        var last = at + (snippet.endLine || snippet.line) - snippet.line
        var after = context(last + 1, last + 3)
        return Object.assign({
          path: snippet.path, line: snippet.line, endLine:snippet.endLine,
          revision: snippet.revision, snippet: snippet.snippet,
        }, before === undefined ? {} : { before: before }, after === undefined ? {} : { after: after })
      }

      function openSnippet(ref) {
        var seq = snipSeq.current + 1
        snipSeq.current = seq
        setSnip({ loading: true, path: ref.path, data: null, error: '' })
        fetchSnippet(ref).then(function (next) {
          if (seq !== snipSeq.current) return
          setSnip({ loading: false, path: next.path, data: next, error: '' })
          // 预览只读；只有「重新绑定」会显式修改持久化引用。
        }).catch(function (failure) {
          if (seq !== snipSeq.current) return
          setSnip({ loading: false, path: ref.path, data: null, error: failure.message })
        })
      }

      function closeSnippet() {
        snipSeq.current += 1
        setSnip(null)
      }

      /** 改正文与标题：先取单条正文，再在卡片里展开输入框，不再用 prompt 覆盖。 */
      function startEdit(note, options) {
        var wantTitle = options !== null && typeof options === 'object' && options.focusTitle === true
        // 同一张已经在编辑：只把焦点拉回标题，不重新取详情、不重置草稿。
        if (edit !== null && edit.id === note.id) {
          if (wantTitle && edit.focusTitle !== true) {
            setEdit(function (prev) {
              return prev !== null && prev.id === note.id ? Object.assign({}, prev, { focusTitle: true }) : prev
            })
          }
          return
        }
        // 另一条还有未保存的草稿时先问一句，别一点「编辑」就把用户写的字盖掉。
        if (edit !== null && edit.id !== note.id) {
          var dirty = edit.conflict === true
            || String(edit.title || '') !== String(edit.loadedTitle || '')
            || String(edit.body || '') !== String(edit.loadedBody || '')
            || edit.criteria !== edit.loadedCriteria
            || edit.reason !== edit.loadedReason
          if (dirty && !window.confirm('修改尚未保存，切换到另一条会丢弃这份草稿。继续？')) return
        }
        var token = editSeq.current + 1
        editSeq.current = token
        setSnip(null)
        setEdit({
          id: note.id,
          kind: note.kind,
          token: token,
          version: Number.isInteger(note.version) ? note.version : 1,
          title: note.title, body: '', error: '', loading: true, saving: false, conflict: false, ready: false,
          focusTitle: wantTitle,
          loadedTitle: note.title, loadedBody: '',
        })
        call('/plastic-memories/project', {
          action: 'note', subAction: 'get', session: props.session || '', id: note.id,
        }).then(function (payload) {
          setEdit(function (prev) {
            if (prev === null || prev.id !== note.id || prev.token !== token) return prev
            return Object.assign({}, prev, {
              title: payload.note.title,
              body: payload.note.body, criteria: payload.note.criteria, loadedCriteria: payload.note.criteria,
              reason: payload.note.reason || '', loadedReason: payload.note.reason || '',
              loadedTitle: payload.note.title,
              loadedBody: payload.note.body,
              version: Number.isInteger(payload.note.version) ? payload.note.version : prev.version,
              loading: false, error: '', ready: true,
            })
          })
        }).catch(function (failure) {
          setEdit(function (prev) {
            if (prev === null || prev.id !== note.id || prev.token !== token) return prev
            return Object.assign({}, prev, { loading: false, ready: false, error: '读取失败：' + failure.message + '；请取消后重试' })
          })
        })
      }

      function patchEdit(patch) {
        setEdit(function (prev) { return prev === null ? prev : Object.assign({}, prev, patch) })
      }

      /** 异步回包只能改发起它的那一条；用户已经切到另一条时不能误伤。 */
      function patchEditFor(id, patch, token) {
        setEdit(function (prev) {
          if (prev === null || prev.id !== id) return prev
          if (token !== undefined && prev.token !== token) return prev
          return Object.assign({}, prev, patch)
        })
      }

      /** 保存标题与正文：标题不能为空；失败保留草稿，不把用户写的东西丢掉。 */
      function saveEdit() {
        if (edit === null || edit.loading === true || edit.saving === true || edit.conflict === true || edit.ready !== true) return
        var target = edit
        var title = String(edit.title || '').trim()
        if (title === '') { patchEdit({ error: '标题不能为空' }); return }
        // 只提交真正改过的字段：旧数据里可能存在「有标题、正文为空」的便签，
        // 只改标题时不能把空正文一起送去撞「正文不能为空」的校验。
        var bodyChanged = String(edit.body || '') !== String(edit.loadedBody || '')
        patchEdit({ saving: true, error: '' })
        act.updateProjectNote(edit.id, title, bodyChanged ? edit.body : undefined, undefined, { criteria: edit.criteria, reason: edit.reason !== edit.loadedReason ? edit.reason : undefined }, edit.version, true).then(function () {
          // 展开着的正文是父组件的缓存；保存后同步过去，卡片当场显示新内容，
          // 不用先收起再点开。
          if (typeof props.onNoteBody === 'function') props.onNoteBody(target.id, target.body)
          setEdit(function (prev) {
            return prev !== null && prev.id === target.id && prev.token === target.token ? null : prev
          })
        }).catch(function (failure) {
          var message = String(failure && failure.message ? failure.message : '')
          if (/已被其他改动/.test(message)) {
            // 不偷偷刷新版本让用户再点一次就覆盖：把服务端现在的内容摆出来，
            // 草稿留在输入框里，复制或取消由用户决定。
            call('/plastic-memories/project', {
              action: 'note', subAction: 'get', session: props.session || '', id: target.id,
            }).then(function (payload) {
              var preview = String(payload.note.body || '').slice(0, 120)
              patchEditFor(target.id, {
                saving: false,
                conflict: true,
                error: '便签已被其他改动更新。服务端现为「' + payload.note.title + '」：'
                  + preview + (String(payload.note.body || '').length > 120 ? '…' : '')
                  + '。你的草稿还在，复制后取消即可。',
              }, target.token)
            }).catch(function () {
              patchEditFor(target.id, { saving: false, conflict: true, error: '便签已被其他改动更新；你的草稿还在，复制后取消即可。' }, target.token)
            })
            return
          }
          if (/已被删除/.test(message)) {
            patchEditFor(target.id, { saving: false, conflict: true, error: '便签已被删除；你的草稿还在，复制后取消即可。' }, target.token)
            return
          }
          patchEditFor(target.id, { saving: false, error: message || '保存失败，请重试' }, target.token)
        })
      }

      /** 为一张便签追加引用：先读片段，拿到版本与原文行，再写回 refs。 */
      function addRef(note) {
        var text = window.prompt('引用位置（工作区相对路径:行号，例如 src/app.js:42）', '')
        if (text === null) return
        var ref = parseRef(text)
        if (ref === null) { window.alert('格式应为 path:line'); return }
        fetchSnippet(ref).then(function (next) {
          return act.updateProjectNote(note.id, undefined, undefined, undefined, { add: [refOf(next)] })
        }).catch(function (failure) { window.alert('引用失败：' + failure.message) })
      }

      /** 清空新建表单；失败时保留用户写的字，只收起成功后的那一次。 */
      function resetDraft() {
        setDraft({ title: '', body: '', kind: 'constraint', locations: '', reason: '', criteria: '' })
      }

      /** 手动新建一张项目便签：标题 / 类型 / 正文，写盘走与 AI 同一个路由。 */
      function saveNew() {
        if (creating !== true || createBusy === true) return
        var title = String(draft.title || '').trim()
        var body = String(draft.body || '').trim()
        if (title === '') { act.warn('项目便签标题不能为空'); return }
        if (body === '') { act.warn('项目便签正文不能为空'); return }
        if (draft.kind !== 'goal' && !String(draft.reason || '').trim()) { act.warn('请填写误改风险的原因'); return }
        var refs = draft.kind === 'goal' ? [] : String(draft.locations || '').split(/[,，\n]/).filter(function (value) { return value.trim() !== '' }).map(parseRef)
        if (draft.kind !== 'goal' && refs.some(function (ref) { return !ref })) {
          act.warn('代码位置格式不对：文件:起始行-结束行；留空也可以保存'); return
        }
        setCreateBusy(true)
        act.createProjectNote({ title: title, body: body, kind: draft.kind, criteria: draft.criteria, reason: draft.reason, refs: refs }).then(function (result) {
          setCreateBusy(false)
          // act 失败会返回 null，原因已经进全局错误条；表单与草稿都留着。
          if (result === null || result === undefined) return
          setCreating(false)
          resetDraft()
        }, function () { setCreateBusy(false) })
      }

      /** 删除一张项目便签；正在编辑的那张要先把「草稿会丢」说清楚。 */
      function deleteNoteCard(note) {
        var editingThis = edit !== null && edit.id === note.id
        var question = editingThis
          ? '这张便签正在编辑，删除会丢弃草稿。确定删除「' + note.title + '」？'
          : '删除项目便签「' + note.title + '」？'
        if (!window.confirm(question)) return
        // 先等服务端确认删除，再清草稿与展开正文：版本冲突或写盘失败时便签还在，
        // 草稿不能先丢；act 失败返回 null，界面原样保留。
        act.deleteProjectNote(note.id, Number.isInteger(note.version) ? note.version : 1).then(function (result) {
          if (result === null || result === undefined) return
          // 等回执期间用户可能已经取消了这张、改去编辑另一张；只清掉被删这张的草稿，
          // 不能把后来那张的输入一起抹掉。
          setEdit(function (prev) { return prev !== null && prev !== undefined && prev.id === note.id ? null : prev })
          if (typeof act.closeProjectNote === 'function') act.closeProjectNote(note.id)
        })
      }


      var head = e('section', { key: 'head', className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { className: 'pm-block__toggle', style: { cursor: 'default' } },
            e('span', { className: 'pm-block__title' }, '项目管理'),
            e('span', { className: 'pm-block__meta' }, p.enabled === true ? '仅当前工作区' : '已关闭')),
          e(Switch, {
            key: 'sw', checked: p.enabled === true, disabled: props.busy,
            label: '项目管理（仅当前工作区）',
            onChange: function () { act.toggleProject(p.enabled !== true) },
          })),
        e('div', { className: 'pm-block__body' },
          e('div', { className: 'pm-tiny', style: { lineHeight: 1.6 } },
            p.enabled === true
              ? '注入项目便签与源码引用；便签由 AI 读取项目后维护，可单独覆盖技能开关。'
              : '已关闭：不采集代码、不创建 .plame、不注入项目便签、不应用项目技能覆盖。')))

      var agentsCard = e(ProjectAgentsCard, {
        key: 'agents', session: props.session, active: props.active === true,
        modeId: props.modeId || '', sourceRevision: props.sourceRevision || 0,
        onChanged: props.onChanged, onJump: props.onJump, onFocus: props.onFocus, onBlur: props.onBlur,
      })

      // 项目记忆开关始终显示。总开关关着时整卡会提前返回，用户会以为
      // “项目记忆打不开”；damaged 时也要把原因摆出来，而不是把入口藏掉。
      var retroOn = p.enabled === true && p.retroEnabled === true
      var retroBlocked = p.damaged === true
      var retroCard = e('section', { key: 'retro', className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { key: 't', className: 'pm-block__toggle', style: { cursor: 'default' } },
            e('span', { className: 'pm-block__title' }, '项目记忆开关'),
            e('span', { className: 'pm-block__meta' }, retroBlocked
              ? '项目目录损坏 · 先恢复'
              : (retroOn ? '每轮注入 · 收尾复盘' : (p.enabled === true ? '关闭 · 不注入' : '关闭 · 先开项目管理')))),
          e(Switch, {
            key: 'sw', checked: retroOn, disabled: props.busy || retroBlocked,
            label: retroBlocked ? '项目记忆开关（项目目录损坏，先恢复）' : '项目记忆开关（每轮注入与轮末复盘）',
            onChange: function () {
              if (retroBlocked) return
              // 总开关关着时，点项目记忆开关等于“把项目管理和项目记忆一起打开”，
              // 不再要求用户先猜顺序。
              if (p.enabled !== true) { act.openProjectMemory(); return }
              act.setProjectSettings({ retroEnabled: !retroOn })
            },
          })),
        e('div', { key: 'b', className: 'pm-block__body' },
          e('div', { className: 'pm-tiny', style: { lineHeight: 1.6 } },
            retroBlocked
              ? '项目目录损坏，先保留原件副本并重建，之后才能打开项目记忆。'
              : retroOn
                ? '开启：每轮开始注入已批准的约束与当前目标，要求按验收条件完成；收尾时用隔离模型复盘，最多生成 3 条新目标与 3 条新约束草稿，逐条批准后才生效。'
                : (p.enabled === true
                  ? '关闭：不把任何项目便签注入本轮上下文。打开后，本轮开始时注入项目便签与当前目标，收尾时复盘并生成新的目标与约束草稿。'
                  : '项目管理还关着。点这个开关会先打开项目管理，再打开项目记忆；也可以先在上面的“项目管理”里单独打开。'))))

      if (p.enabled !== true) return e('div', { className: 'pm-scroll' }, [head, retroCard, agentsCard])

      var out = [head, retroCard, agentsCard]

      if (p.missing) {
        out.push(e('div', { key: 'gen', className: 'pm-card pm-rise', 'data-tone': 'amber' },
          e('div', { className: 'pm-part__title' }, '还没有项目记忆文件'),
          e('div', { className: 'pm-dim', style: { marginTop: 4 } }, '让 AI 读一遍项目，生成约束、目标和索引。'),
          e('div', { style: { marginTop: 7 } },
            e(Btn, { primary: true, onClick: function () { act.generateProjectFiles() } }, '用 AI 生成一份记忆文件'))))
      }
      if (p.damaged) {
        out.push(e('div', { key: 'dmg', className: 'pm-card pm-rise', 'data-tone': 'rose' },
          e('div', { className: 'pm-part__title' }, '项目目录损坏'),
          e('div', { className: 'pm-warn', style: { marginTop: 4 } }, (p.problems || []).join('；')),
          e('div', { style: { marginTop: 7 } },
            e(Btn, { onClick: function () { act.recoverProject() } }, '保留原件副本并重建'))))
      }

      // 覆盖总开关是整块设置，不是列表里的一项：单独一张卡、自己的标题和说明，
      // 与下面的技能勾选列表用线和间距隔开，避免被当成同一类复选框。
      var overrideOn = p.skillsOverride === true
      out.push(e('div', { key: 'ov', className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { className: 'pm-block__toggle', style: { cursor: 'default', alignItems: 'flex-start' } },
            e('span', { className: 'pm-block__title' }, '覆盖全局技能设置'),
            e('span', { className: 'pm-block__meta' }, overrideOn ? '本项目列表' : '继承全局')),
          e(Switch, {
            key: 'sw', checked: overrideOn, disabled: props.busy,
            label: '覆盖全局技能设置',
            onChange: function () { act.setProjectSettings({ skillsOverride: !overrideOn }) },
          })),
        e('div', { className: 'pm-block__body' },
          e('div', { className: 'pm-tiny', style: { lineHeight: 1.6 } },
            overrideOn
              ? '当前项目使用下列技能列表，不再沿用全局模式的技能开关；列表为空时全部禁用。'
              : '当前项目沿用全局模式的技能开关。打开后，由下方列表完全决定本项目可用的技能。'))))

      if (overrideOn) {
        out.push(e('div', { key: 'skh', className: 'pm-modebar', style: { marginTop: 0 } },
          e('span', { key: 't', className: 'pm-block__title' }, '项目技能'),
          e('span', { key: 'sp', style: { flex: 1 } }),
          e(Btn, { key: 'all', small: true, disabled: props.busy || d.skills.installed.length === 0, onClick: function () { act.setProjectAllSkills(true) } }, '全选'),
          e(Btn, { key: 'none', small: true, disabled: props.busy || d.skills.installed.length === 0, onClick: function () { act.setProjectAllSkills(false) } }, '取消全选')))
        out.push(d.skills.installed.length === 0
          ? e('div', { key: 'sknone', className: 'pm-dim' }, '当前没有可用技能')
          : e('div', { key: 'sk', className: 'pm-skills', style: { marginBottom: 9 } }, d.skills.installed.map(function (name) {
            var on = (p.skills || []).indexOf(name) >= 0
            return e('label', { key: name, className: 'pm-skill', 'data-on': on ? 'true' : 'false' },
              e('input', {
                key: 'cb', type: 'checkbox', checked: on, disabled: props.busy,
                onChange: function () {
                  var next = on
                    ? (p.skills || []).filter(function (s) { return s !== name })
                    : (p.skills || []).concat([name])
                  act.setProjectSettings({ skills: next })
                },
              }),
              e('span', { key: 'n', className: 'pm-skill__name', title: name }, name))
          })))
      }

      var loadedNotes = p.notes.items || []
      var fileNames = Array.from(new Set(loadedNotes.filter(function (n) {
        return n.kind === 'constraint'
      }).reduce(function (paths, n) { return paths.concat((n.refs || []).map(function (r) { return r.path })) }, []))).sort()
      var result = hitsS[0]
      var queryPanel = e('div', { className: 'pm-card' },
        e('div', { className: 'pm-part__title' }, '按文件查看代码约束'),
        e('div', { className: 'pm-refs' }, fileNames.map(function (path) {
          return e('button', { key: path, type: 'button', className: 'pm-ref', onClick: function () { lookup(path) } }, path)
        })),
        e('input', { className: 'pm-input', value: queryS[0], placeholder: '文件 或 文件:起始行-结束行', onChange: function (ev) {
          ++querySeq.current; queryS[1](ev.target.value); hitsS[1](null)
        } }),
        e(Btn, { disabled: !queryS[0].trim(), onClick: function () { lookup(queryS[0]) } }, '查询约束'),
        !result ? null : e('div', { role: 'status' }, result.message || [
          !result.notes.length ? '没有匹配的代码约束' : null,
          result.notes.map(function (n) { return e('div', { key: n.id, className: 'pm-note__body' },
            e('strong', null, n.title + (n.enabled === false ? '（已停用）' : '')), e('div', null, n.body), n.reason ? e('div', null, '原因：' + n.reason) : null, n.refs.map(function (ref, i) {
              return e('button', { key: i, type: 'button', className: 'pm-ref', onClick: function () { openSnippet(ref) } }, locationLabel(ref))
            })) }),
          result.stale.length ? e('div', { key: 'stale', className: 'pm-warn' }, '需重新绑定：' + result.stale.map(function (id) {
            var n = loadedNotes.filter(function (note) { return note.id === id })[0]; return n ? n.title : id
          }).join('、')) : null,
        ]))
      var offCount = loadedNotes.filter(function (n) { return n.enabled === false }).length
      var noteItems = loadedNotes.map(function (n) {
        var isEditing = edit !== null && edit.id === n.id
        var isOpen = props.projectNoteBody !== null && props.projectNoteBody !== undefined && props.projectNoteBody.id === n.id
        var review = n.status === 'draft' ? n.review : null
        return e('div', {
          key: n.id, className: 'pm-card pm-rise',
          'data-tone': n.kind === 'goal' ? 'amber' : 'violet',
          'data-off': n.enabled === false ? 'true' : undefined,
          // 项目便签不进用户输入卡，只落在「项目记忆」载荷里；悬停时点亮它那一段。
          onMouseEnter: function () { if (props.onNoteFocus) props.onNoteFocus(n) },
          onMouseLeave: function () { if (props.onNoteBlur) props.onNoteBlur() },
        },
          e('div', { className: 'pm-note__head' },
            e(Chip, { key: 'k', tone: n.kind === 'goal' ? 'amber' : 'violet' }, n.kind === 'goal' ? '目标' : n.kind === 'decision' ? '决定' : n.kind === 'context' ? '背景' : '约束'),
            e('span', {
              key: 't', className: 'pm-note__title', title: n.title + '（点击改标题）', role: 'button', tabIndex: 0,
              style: { cursor: 'pointer' },
              onClick: function () { startEdit(n, { focusTitle: true }) },
              onKeyDown: function (ev) {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault()
                  startEdit(n, { focusTitle: true })
                }
              },
            }, n.title),
            n.kind === 'goal' ? e('span', { key: 'status', className: 'pm-tiny' },
              ({ draft: '待审核', active: '当前', done: '已完成', rejected: '已驳回' })[n.status],
              review && !isEditing ? e(React.Fragment, null,
                e(Btn, { small: true, disabled: props.busy || !review.body.trim() || !n.criteria.trim(), onClick: function () { act.reviewGoal(n, 'approve') } }, '批准'),
                e(Btn, { small: true, disabled: props.busy, onClick: function () { act.reviewGoal(n, 'reject') } }, '驳回')) : null
            ) : n.status === 'draft' ? e('span', { key: 'status', className: 'pm-tiny' }, '待审核',
              review && !isEditing ? e(React.Fragment, null,
                e(Btn, { small: true, disabled: props.busy || !review.body.trim(), onClick: function () { act.reviewGoal(n, 'approve') } }, '批准'),
                e(Btn, { small: true, disabled: props.busy, onClick: function () { act.reviewGoal(n, 'reject') } }, '驳回')) : null
            ) : n.status === 'rejected' ? e('span', { key: 'status', className: 'pm-tiny' }, '已驳回') : e('span', { key: 'sw', className: 'pm-note__sw' },
              e(Switch, {
                checked: n.enabled !== false, disabled: props.busy,
                label: (n.enabled === false ? '启用' : '停用') + '项目便签「' + n.title + '」',
                onChange: function () { act.toggleProjectNote(n.id, n.enabled === false) },
              })),
            e('span', { key: 'acts', className: 'pm-note__acts' },
              e(Btn, {
                key: 'o', small: true, variant: 'ghost',
                onClick: function () { if (isOpen) act.closeProjectNote(n.id); else act.openProjectNote(n) },
              }, isOpen ? '收起' : '正文'),
              e(Btn, {
                key: 'e', small: true, variant: 'ghost', disabled: props.busy || (isEditing && edit.saving === true),
                onClick: function () { if (isEditing) setEdit(null); else startEdit(n) },
              }, isEditing ? '取消' : '编辑'),
              e(Btn, {
                key: 'd', small: true, variant: 'danger', disabled: props.busy || (isEditing && edit.saving === true),
                onClick: function () { deleteNoteCard(n) },
              }, '删除'))),
          review ? e('div', { className: 'pm-note__body', style: { display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))' } },
            n.kind === 'goal' && n.previousId ? e('div', { key: 'previous', style: { minWidth: 0 } },
              e('div', { className: 'pm-part__title' }, '上一步完成依据'),
              review.previous ? e(React.Fragment, null, e('strong', null, review.previous.title),
                e('pre', { className: 'pm-pre' }, review.previous.evidence || '未记录完成依据')) : e('div', null, '找不到上一目标的完成记录')) : null,
            !isEditing ? e('div', { key: 'proposal', style: { minWidth: 0 } },
              e('div', { className: 'pm-part__title' }, n.kind === 'goal' ? '待审目标正文' : '待审约束正文'),
              e('pre', { className: 'pm-pre' }, review.body || '请编辑补充正文'),
              n.kind === 'goal' ? e('div', { className: 'pm-part__title' }, '验收条件') : null,
              n.kind === 'goal' ? e('pre', { className: 'pm-pre' }, n.criteria || '请编辑补充验收条件') : null) : null
          ) : n.kind === 'goal' ? e('div', { className: 'pm-tiny' }, '验收：' + (n.criteria || '请编辑补充'), n.evidence ? ' · 完成依据：' + n.evidence : '') : null,
          n.reason ? e('div', { className: 'pm-tiny' }, '原因：' + n.reason) : null,
          (n.refs || []).length === 0
            ? null
            : e('div', { key: 'refs', className: 'pm-refs' },
              (n.refs || []).map(function (ref, index) {
                var location = (n.locations || [])[index] || { path: ref.path, stale: true }
                return e('span', { key: 'r' + index }, e('button', {
                  type: 'button', className: 'pm-ref', disabled: location.stale === true,
                  title: location.stale ? '请重新选择可信的代码位置' : '打开 ' + locationLabel(location),
                  onClick: function () { openSnippet(ref) },
                }, locationLabel(location)), n.kind === 'constraint' ? e(Btn, { small: true, disabled: props.busy,
                  onClick: function () { rebind(n, ref) },
                }, '重新绑定') : null)
              })),
          isEditing
            ? e('div', { key: 'edit', className: 'pm-note__edit' },
              n.kind === 'constraint' ? e('input', { className: 'pm-input', placeholder: '为什么会出问题', value: edit.reason || '', disabled: !edit.ready || edit.saving, onChange: function (ev) { patchEdit({ reason: ev.target.value }) } }) : null,
              n.kind === 'goal' ? e('input', { className: 'pm-input', placeholder: '验收条件', value: edit.criteria || '', disabled: !edit.ready || edit.saving,
                onChange: function (ev) { patchEdit({ criteria: ev.target.value }) } }) : null,
              e('input', {
                key: 'ti', ref: titleRef, className: 'pm-input', value: edit.title, placeholder: '标题',
                disabled: edit.loading === true || edit.saving === true || edit.ready !== true,
                onChange: function (ev) { patchEdit({ title: ev.target.value }) },
              }),
              e('textarea', {
                key: 'bd', className: 'pm-textarea', value: edit.body, placeholder: '正文',
                style: { minHeight: 120, marginTop: 6 },
                disabled: edit.loading === true || edit.saving === true || edit.ready !== true,
                onChange: function (ev) { patchEdit({ body: ev.target.value }) },
              }),
              edit.error !== ''
                ? e('div', { key: 'err', className: 'pm-warn', style: { marginTop: 5 } }, edit.error)
                : null,
              e('div', { key: 'bar', style: { display: 'flex', gap: 6, marginTop: 7 } },
                e(Btn, {
                  key: 's', primary: true, small: true,
                  disabled: edit.loading === true || edit.saving === true || edit.ready !== true || edit.conflict === true,
                  onClick: saveEdit,
                }, edit.conflict === true ? '已冲突' : edit.saving === true ? '保存中…' : '保存'),
                e(Btn, {
                  key: 'c', small: true,
                  disabled: edit.loading === true || edit.saving === true,
                  onClick: function () { setEdit(null) },
                }, '取消')))
            : (isOpen
              ? e('div', { key: 'b', className: 'pm-note__body' }, e('pre', { className: 'pm-pre' }, props.projectNoteBody.body))
              : null))
      })

      // 便签被外部删除后列表重载会把原卡片带走；草稿要留在一个独立卡片里，
      // 至少让用户能复制，不会连同输入一起消失。
      if (edit !== null && !(p.notes.items || []).some(function (n) { return n.id === edit.id })) {
        noteItems = [e('div', {
          key: 'draft-' + edit.id, className: 'pm-card pm-rise', 'data-tone': 'rose', style: { marginBottom: 8 },
        },
          e('div', { key: 'h', className: 'pm-note__head' },
            e(Chip, { key: 'c', tone: 'rose' }, '草稿'),
            e('span', { key: 't', className: 'pm-note__title' }, edit.title || '（无标题）')),
          e('div', { key: 'e', className: 'pm-note__edit' },
            e('input', {
              key: 'ti', className: 'pm-input', value: edit.title, placeholder: '标题',
              onChange: function (ev) { patchEdit({ title: ev.target.value }) },
            }),
            e('textarea', {
              key: 'bd', className: 'pm-textarea', value: edit.body, placeholder: '正文',
              style: { minHeight: 120, marginTop: 6 },
              onChange: function (ev) { patchEdit({ body: ev.target.value }) },
            }),
            edit.kind === 'goal' ? e('input', { key: 'criteria', className: 'pm-input', placeholder: '验收条件', value: edit.criteria || '',
              onChange: function (ev) { patchEdit({ criteria: ev.target.value }) } }) : null,
            e('div', { key: 'err', className: 'pm-warn', style: { marginTop: 5 } },
              edit.error || '便签已被删除；草稿还在，复制后取消即可。'),
            e('div', { key: 'bar', style: { display: 'flex', gap: 6, marginTop: 7 } },
              e(Btn, { key: 'c', small: true, onClick: function () { setEdit(null) } }, '取消'))))
        ].concat(noteItems)
      }

      if (snip !== null) {
        out.push(e('section', { key: 'snip', className: 'pm-card pm-rise', 'data-tone': 'cyan', style: { marginBottom: 8 } },
          e('div', { className: 'pm-note__head' },
            e('span', { className: 'pm-note__title', title: snip.path }, snip.data ? locationLabel(snip.data) : snip.path),
            e('span', { className: 'pm-note__acts' },
              e(Btn, { small: true, variant: 'ghost', onClick: closeSnippet }, '关闭'))),
          snip.loading === true
            ? e('div', { className: 'pm-tiny', style: { marginTop: 5 } }, '读取中…')
            : snip.error !== ''
              ? e('div', { className: 'pm-warn', style: { marginTop: 5 } }, snip.error)
              : e('div', { key: 'code', className: 'pm-code', style: { marginTop: 5 } },
                snip.data.lines.map(function (row) {
                  return e('div', {
                    key: row.n, className: 'pm-code__line' + (row.n >= snip.data.line && row.n <= (snip.data.endLine || snip.data.line) ? ' is-hit' : ''),
                  },
                  e('span', { className: 'pm-code__n' }, String(row.n)),
                  e('span', { className: 'pm-code__t' }, row.text))
                })),
          snip.loading === true || snip.data === null
            ? null
            : e('div', { className: 'pm-tiny', style: { marginTop: 4 } },
              '第 ' + snip.data.line + ' / ' + snip.data.total + ' 行'
              + (snip.data.relocated === true ? ' · 文件已变更，按原文重新定位' : '')
              + (snip.data.drifted === true ? ' · 文件已变更，当前是原行号' : ''))))
      }

      out.push(e('section', { key: 'notes', className: 'pm-block', 'data-open': 'true' },
        e('div', { className: 'pm-block__head' },
          e('div', { className: 'pm-block__toggle', style: { cursor: 'default' } },
            e('span', { className: 'pm-block__title' }, '项目便签'),
            e('span', { className: 'pm-block__meta' },
              '已加载 ' + loadedNotes.length + ' / ' + p.notes.total + (offCount > 0 ? ' · 停用 ' + offCount : ''))),
          e('span', { key: 'sp', style: { flex: 1 } }),
          e(Btn, {
            key: 'new', small: true, disabled: props.busy,
            onClick: function () {
              if (creating) { setCreating(false); resetDraft() } else setCreating(true)
            },
          }, creating ? '取消新建' : '新建')),
        e('div', { className: 'pm-block__body' },
          creating === true
            ? e('div', { key: 'create', className: 'pm-card pm-rise', 'data-tone': 'violet', style: { marginBottom: 8, padding: '9px 10px' } },
              e('div', { className: 'pm-part__title', style: { marginBottom: 6 } }, '新建项目便签（手动维护）'),
              e('input', {
                key: 'ti', className: 'pm-input', value: draft.title, placeholder: '项目便签标题',
                disabled: createBusy,
                onChange: function (ev) { setDraft(Object.assign({}, draft, { title: ev.target.value })) },
              }),
              e('div', { key: 'kind', style: { display: 'flex', gap: 6, marginTop: 6, alignItems: 'center' } },
                e('span', { className: 'pm-tiny' }, '类型'),
                e('select', {
                  className: 'pm-input', value: draft.kind, disabled: createBusy,
                  style: { flex: 1, minWidth: 0 },
                  onChange: function (ev) { setDraft(Object.assign({}, draft, { kind: ev.target.value })) },
                },
                  e('option', { value: 'constraint' }, '约束'),
                  e('option', { value: 'goal' }, '目标'))),
              draft.kind === 'constraint' ? e('input', { className: 'pm-input', placeholder: '为什么会出问题（必填）', value: draft.reason || '', disabled: createBusy, onChange: function (ev) { setDraft(Object.assign({}, draft, { reason: ev.target.value })) } }) : null,
              e('input',{className:'pm-input',disabled:createBusy,placeholder:draft.kind==='goal'?'验收条件':'代码位置（可选），如 src/main.js:12-18，多处用逗号分隔',value:(draft.kind==='goal'?draft.criteria:draft.locations)||'',onChange:function(ev){setDraft(Object.assign({},draft,draft.kind==='goal'?{criteria:ev.target.value}:{locations:ev.target.value}))}}),
              e('textarea', {
                key: 'bd', className: 'pm-textarea', value: draft.body, placeholder: draft.kind === 'goal' ? '下一步应完成什么？' : '说明这段代码容易怎样误改',
                style: { minHeight: 100, marginTop: 6 }, disabled: createBusy,
                onChange: function (ev) { setDraft(Object.assign({}, draft, { body: ev.target.value })) },
              }),
              e('div', { key: 'bar', style: { display: 'flex', gap: 6, marginTop: 7 } },
                e(Btn, { primary: true, small: true, disabled: createBusy || props.busy, onClick: saveNew },
                  createBusy ? '保存中…' : '保存'),
                e(Btn, {
                  small: true, disabled: createBusy,
                  onClick: function () { setCreating(false); resetDraft() },
                }, '取消')))
            : null,
          e('div', { key: 'hint', className: 'pm-tiny', style: { lineHeight: 1.6, marginBottom: 6 } },
            '项目便签由 AI 读取项目后维护，也可以点「新建」手动加、点标题直接改标题、点「编辑」改正文、点「删除」移除；关闭开关后这张便签不再注入。'),
          queryPanel,
          noteItems.length === 0
            ? e(Empty, null, '还没有项目便签。可以让 AI 读取项目后写入，也可以点右上角「新建」手动加一条。')
            : noteItems,
          p.notes.hasMore
            ? e('div', { key: 'pm', style: { marginBottom: 4 } },
              e(Btn, { disabled: props.busy, onClick: act.loadMore }, '加载更多项目便签'))
            : null)))

      return e('div', { className: 'pm-scroll' }, out)
    }

    /**
     * 体积格式化：面板上只看得懂 KB。
     *
     * @param {number} bytes - 字节数。
     * @returns {string} 可读体积。
     */
    function kb(bytes) {
      var value = Number(bytes) || 0
      if (value < 1024) return value + ' B'
      return (value / 1024).toFixed(1) + ' KB'
    }

    /** 段来自哪里，就用哪种颜色。系统=紫、工具=青、指令=薄荷、目录=琥珀、记忆=品红。 */
    function toneFor(kind) {
      if (kind === 'tools') return 'cyan'
      if (kind === 'user') return 'blue'
      if (kind === 'agent-instructions') return 'mint'
      if (kind === 'skill-catalog') return 'amber'
      if (kind === 'plastic-memory') return 'magenta'
      if (kind === 'runtime-context') return 'slate'
      return 'violet'
    }

    /**
     * 透视页：这一轮真实装配出来的系统提示词。
     *
     * 数据只来自后端在 `system-prompt/assemble` waterfall 里采的快照，所以这里
     * 不做任何「按当前配置重算」的兜底——没有快照就说没有，而不是画一份看起来
     * 像提示词的东西。每一段都可以展开全文，也可以一键切成便签建议。
     *
     * 切分只是建议：勾选后才逐条写成真便签，写库走的是同一条 createNote 路径，
     * 和面板里手写一条便签没有区别。
     */
    function InsightPage(props) {
      // 右栏这一栏只讲两件事：这一轮**发出去**的是什么，以及这场对话**发生过**
      // 什么。挤在一根长滚动里时，用户翻历史就把「这一轮的提示词」推走了，所以
      // 拆成两页，页签常驻在顶上。
      var railS = React.useState('send')
      var rail = railS[0], setRail = railS[1]
      var listS = React.useState({ loading: true, error: '', data: null })
      var openS = React.useState('')
      var detailS = React.useState(null)
      var sliceS = React.useState(null)
      var pickS = React.useState({})
      var msgS = React.useState('')
      var list = listS[0], setList = listS[1]
      var open = openS[0], setOpen = openS[1]
      var detail = detailS[0], setDetail = detailS[1]
      var slice = sliceS[0], setSlice = sliceS[1]
      var pick = pickS[0], setPick = pickS[1]
      var message = msgS[0], setMessage = msgS[1]
      var payloadS = React.useState(null)
      var payload = payloadS[0], setPayload = payloadS[1]
      // 模式切换 / 来源连续写会并发发出几次请求；只认最后一次，迟到响应不许
      // 把新预览覆盖回旧内容。
      var listSeq = React.useRef(0)
      var payloadSeq = React.useRef(0)
      // 报文请求也要有序号：停用便签后立刻重取，停用前的慢响应可能后到，
      // 不能让它把新报文盖回旧正文。
      var wireSeq = React.useRef(0)
      var detailSeq = React.useRef(0)
      // 展开到全文的那一个容器（按 key）。默认只给预览：AGENTS.md 和技能目录动辄
      // 几千字，全铺开就把下面的记忆载荷挤出屏幕了。
      var openPartS = React.useState('')
      var openPart = openPartS[0], setOpenPart = openPartS[1]
      // 容器折叠：key -> true 表示用户自己收起了这一块。与 openPart 的「全文」
      // 是两个层级——折叠藏整块正文，全文只是把预览换成完整文本。
      var foldedS = React.useState({})
      var folded = foldedS[0], setFolded = foldedS[1]
      // 换会话时折叠是上一场对话的偏好，不能串到新会话里。
      React.useEffect(function () { setFolded({}) }, [props.session])
      // 预演是默认视角：用户想知道「如果现在按发送，模型会收到什么」。上一次实发
      // 留着做对照——两者不是同一份东西，不能混成一张卡片。
      var lensS = React.useState('preview')
      var lens = lensS[0], setLens = lensS[1]
      // 输入框草稿：从宿主的 SessionInput 状态里实时读，不靠猜 DOM。
      var draftS = React.useState({ text: '', ready: false, source: '' })
      var draft = draftS[0], setDraft = draftS[1]
      // effect 不会因为草稿来源变化重建；用 ref 记录「已经拿到过宿主草稿」，
      // 聚焦时据此决定能不能退回本地缓存。
      var draftSourceRef = React.useRef('')
      // 完整报文按需生成，不跟主面板抢每次刷新。
      var wireS = React.useState({ loading: false, error: '', data: null })
      var wire = wireS[0], setWire = wireS[1]
      var probeS = React.useState(false)
      var probeBusy = probeS[0], setProbeBusy = probeS[1]
      var probeNoteS = React.useState('')
      var probeNote = probeNoteS[0], setProbeNote = probeNoteS[1]

      /** UTF-8 字节数；面板显示与后端统计同一口径。 */
      function byteSize(text) {
        var value = typeof text === 'string' ? text : ''
        if (typeof TextEncoder === 'function') return new TextEncoder().encode(value).length
        try { return new Blob([value]).size } catch (_) { return value.length }
      }

      /**
       * 读输入框草稿。
       *
       * 首选宿主的 conversation.input：它是编辑器真正的状态，chips 已经展开成
       * 剪贴板文本。拿不到时退到 localStorage 的持久化快照——刷新页面后的第一
       * 帧、或宿主还没绑定 Session 时，仍能显示上一次保存的草稿。
       */
      function readDraftValue(value) {
        if (typeof value === 'string') return value
        if (value !== null && typeof value === 'object' && typeof value.text === 'string') return value.text
        return ''
      }

      React.useEffect(function () {
        var id = typeof props.session === 'string' ? props.session : ''
        if (id === '') { draftSourceRef.current = ''; setDraft({ text: '', ready: false, source: '' }); return undefined }
        var stopped = false
        var off = null
        var storeTimer = null
        var retryTimer = null
        var subscribed = false
        var bound = false

        function apply(value, source) {
          if (stopped) return
          draftSourceRef.current = source
          setDraft({ text: readDraftValue(value), ready: true, source: source })
        }

        function bind() {
          try {
            var ctx = props.ctx
            if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return false
            var sessions = ctx.get('sessions')
            var conversation = ctx.get('conversation')
            if (sessions === undefined || conversation === undefined) return false
            var scope = typeof sessions.scope === 'function' ? sessions.scope(id) : undefined
            if (scope === undefined && typeof sessions.binding === 'function') {
              var binding = sessions.binding(id)
              scope = binding === undefined ? undefined : binding.ctx
            }
            if (scope === undefined || conversation.input === undefined || typeof conversation.input.for !== 'function') return false
            var input = conversation.input.for(scope)
            if (input === null || input === undefined || input.state === undefined) return false
            var state = input.state
            function read() {
              try {
                apply(state.getSnapshot().draft, 'live')
                bound = true
                return true
              } catch (_) {
                bound = false
                return false
              }
            }
            // 首读失败时不订、不报成功：下一轮 retry 再试，否则订阅没有后续通知
            // 就会一直停在「读取输入框」。已经订上之后只补读，不能重复 subscribe。
            if (subscribed) return read()
            if (read() !== true) return false
            if (typeof state.subscribe === 'function') {
              off = state.subscribe(read)
              subscribed = true
            }
            return true
          } catch (_) {
            return false
          }
        }

        function readStore() {
          try {
            var raw = localStorage.getItem('dsh.conversation.' + id)
            if (raw === null) return
            var saved = JSON.parse(raw)
            apply(saved === null ? '' : saved.draft, 'store')
          } catch (_) {}
        }

        if (bind() !== true) {
          readStore()
          storeTimer = setInterval(readStore, 350)
          // 宿主服务可能比面板晚一帧就绪；短暂重试，绑定上就停掉轮询。
          retryTimer = setInterval(function () {
            if (bind() === true) {
              clearInterval(retryTimer)
              clearInterval(storeTimer)
              storeTimer = null
            }
          }, 900)
        }
        // 聚焦时先重读宿主；已经拿到过宿主草稿时，即使这次重读失败也保留它，
        // 不能退回旧缓存。只有从没读到过宿主时才看本地缓存。
        function readOnFocus() {
          if (bound || draftSourceRef.current === 'live') {
            bind()
            return
          }
          if (bind() !== true) readStore()
        }
        window.addEventListener('focus', readOnFocus)
        return function () {
          stopped = true
          if (typeof off === 'function') off()
          if (storeTimer !== null) clearInterval(storeTimer)
          if (retryTimer !== null) clearInterval(retryTimer)
          window.removeEventListener('focus', readOnFocus)
        }
      }, [props.session, props.ctx])

      function sid() {
        return typeof props.session === 'string' ? props.session : ''
      }

      function load() {
        var seq = listSeq.current + 1
        listSeq.current = seq
        setList({ loading: true, error: '', data: list.data })
        return call('/plastic-memories/prompt', { session: sid(), revision: props.revision || '' }).then(function (payload) {
          if (seq !== listSeq.current) return
          setList({ loading: false, error: '', data: payload })
        }).catch(function (error) {
          if (seq !== listSeq.current) return
          setList({ loading: false, error: error.message, data: null })
        })
      }

      // 自动跟随：会话、预设或便签库的 revision 一变就重取。面板里每做一次操作
      // 都会带新 revision 回来，所以这里不需要「刷新」按钮——用户刚改完就能看到
      // 这一轮的提示词跟着变。
      React.useEffect(function () {
        load()
        loadPayload()
      }, [props.session, props.revision, props.sourceRevision, props.modeId, props.projectRevision, props.hostFingerprint])

      // 系统页点「定位」：右侧栏切回发送页；滚动与高亮由下面的 focus 效果接管。
      React.useEffect(function () {
        if (props.jumpToken === undefined || props.jumpToken === 0) return
        // 定位的是「当前预演」里的段；右栏若停在上次实发，先切回预演，
        // 否则只切了「发送」页，看到的还是旧快照。
        setLens('preview')
        setRail('send')
      }, [props.jumpToken])

      function loadDetail(name) {
        // 展开 A 后立刻展开 B，A 的迟到响应不能覆盖 B；同一个段的重取也只认最后一次。
        var seq = detailSeq.current + 1
        detailSeq.current = seq
        call('/plastic-memories/prompt/section', {
          session: sid(), name: name, mode: lens === 'live' ? 'live' : 'preview', revision: props.revision || '',
        }).then(function (payload) {
          if (seq !== detailSeq.current) return
          setDetail(payload)
        }).catch(function (error) {
          if (seq !== detailSeq.current) return
          setDetail({ found: false, reason: error.message })
        })
      }

      function toggleDetail(name) {
        if (open === name) {
          setOpen('')
          setDetail(null)
          return
        }
        setOpen(name)
        setDetail(null)
        loadDetail(name)
      }

      // 已展开的全文也是「当前系统提示词」的一部分：来源改写 / 停用后必须重取，
      // 否则右栏列表已经换了，展开的还是上一版正文。
      React.useEffect(function () {
        if (open === '') return
        loadDetail(open)
      }, [props.sourceRevision, props.revision, props.modeId, props.hostFingerprint, lens])

      function openSlice(name) {
        setSlice({ name: name, loading: true, notes: [] })
        setPick({})
        setMessage('')
        call('/plastic-memories/prompt/slice', { session: sid(), name: name }).then(function (payload) {
          if (payload.found !== true) {
            setSlice({ name: name, loading: false, notes: [], reason: payload.reason })
            return
          }
          var next = {}
          for (var index = 0; index < payload.notes.length; index += 1) next[index] = true
          setPick(next)
          setSlice({ name: name, loading: false, notes: payload.notes, section: payload.section })
        }).catch(function (error) {
          setSlice({ name: name, loading: false, notes: [], reason: error.message })
        })
      }

      function savePicked() {
        if (slice === null) return
        var chosen = slice.notes.filter(function (_note, index) { return pick[index] === true })
        if (chosen.length === 0) {
          setMessage('没有勾选任何便签')
          return
        }
        setMessage('写入中…')
        var saved = 0
        var chain = Promise.resolve()
        chosen.forEach(function (note) {
          chain = chain.then(function () {
            return call('/plastic-memories/note', {
              action: 'create',
              modeId: props.modeId,
              title: note.title,
              body: note.body,
              policy: 'prefix',
            }).then(function () { saved += 1 })
          })
        })
        chain.then(function () {
          setMessage('已写入 ' + String(saved) + ' 条便签，切到「全局记忆」可以看到它们')
          setSlice(null)
        }).catch(function (error) {
          setMessage('写入中断（已存 ' + String(saved) + ' 条）：' + error.message)
        })
      }

      /**
       * 拉一次「本插件会注入什么」。
       *
       * 与系统提示词分开显示：那一页看的是别人的段，这一条是本插件自己挂上去的
       * 记忆消息。两者合起来才是模型这一轮的完整输入。
       */
      function loadPayload() {
        var seq = payloadSeq.current + 1
        payloadSeq.current = seq
        setPayload({ loading: true })
        return call('/plastic-memories/payload', {
          session: sid(),
          modeId: props.modeId,
        }).then(function (result) {
          if (seq !== payloadSeq.current) return
          setPayload({ loading: false, result: result })
        }).catch(function (error) {
          if (seq !== payloadSeq.current) return
          setPayload({ loading: false, error: error.message })
        })
      }

      /**
       * 生成完整报文。
       *
       * 草稿一起带上：它不进会话日志，却是这一轮真正要发出去的第一条消息。
       * 请求只读，不改任何状态；失败就把原因放在报文页里，不退回「看起来像」的假全文。
       */
      // 实发报文只认历史，不跟草稿走：连续输入时不能把「上次实发」的请求
      // 一直防抖取消。只有预演才依赖草稿正文与就绪状态。
      var wireDraft = lens === 'preview' ? draft.text : ''
      var wireDraftReady = lens === 'preview' ? draft.ready : true
      function loadWire() {
        var seq = wireSeq.current + 1
        wireSeq.current = seq
        if (sid() === '') {
          setWire({ loading: false, error: '没有会话标识', data: null })
          return Promise.resolve()
        }
        // 草稿还没从宿主读出来：报文和发送页要等同一份草稿，不能先用空串拼一版，
        // 否则发送页写着「读取输入框」、报文却已经按空输入生成。实发只看历史，
        // 不依赖草稿，照常生成。
        if (!wireDraftReady) {
          setWire({ loading: true, waiting: true, error: '', data: null })
          return Promise.resolve()
        }
        setWire(function (previous) {
          return { loading: true, error: '', data: previous.data }
        })
        return call('/plastic-memories/prompt/wire', {
          session: sid(),
          revision: props.revision || '',
          draft: wireDraft,
          mode: lens,
        }).then(function (payload) {
          if (seq !== wireSeq.current) return
          if (payload.ok !== true) throw new Error(payload.reason || '生成报文失败')
          setWire({ loading: false, error: '', data: payload })
        }).catch(function (error) {
          if (seq !== wireSeq.current) return
          setWire({ loading: false, error: error.message, data: null })
        })
      }

      // 报文页只在被打开时生成；输入框每敲一下延迟 260ms 再取，避免把每次按键
      // 都变成一次装配。切走再回来会重新取，所以不会显示上一版草稿。
      React.useEffect(function () {
        if (rail !== 'wire') return undefined
        var timer = setTimeout(function () { loadWire() }, 260)
        return function () {
          clearTimeout(timer)
          // 依赖一换就作废在途请求：防抖期间旧回包若先回来，不能顶掉新草稿的报文。
          wireSeq.current += 1
        }
      }, [rail, props.session, props.revision, props.sourceRevision, props.modeId, props.projectRevision, props.hostFingerprint, wireDraft, wireDraftReady, lens])
      // 换会话时旧报文属于上一场对话，先清掉，等新会话自己重取。
      React.useEffect(function () {
        wireSeq.current += 1
        setWire({ loading: false, error: '', data: null })
      }, [props.session])

      /**
       * 从透视页直接跑一次上游探测。
       *
       * 探测要花一次真实模型调用，只有用户点按钮才发起；跑完等状态回到 idle，
       * 再重取这一页的结论。
       */
      function runProbe() {
        if (probeBusy) return
        setProbeBusy(true)
        setProbeNote('')
        var waited = 0
        function wait() {
          waited += 1
          if (waited > 80) {
            setProbeBusy(false)
            setProbeNote('探测还没结束，稍后回到这一页会自动刷新。')
            return
          }
          call('/plastic-memories/probe', { action: 'status' }).then(function (status) {
            if (status.running !== null && status.running !== undefined) {
              setTimeout(wait, 1500)
              return
            }
            setProbeBusy(false)
            load()
          }).catch(function (error) {
            setProbeBusy(false)
            setProbeNote(error.message)
          })
        }
        call('/plastic-memories/probe', { action: 'run' }).then(function (payload) {
          if (payload.alreadyRunning === true) setProbeNote('已经有一次探测在跑，等它结束。')
          wait()
        }).catch(function (error) {
          setProbeBusy(false)
          setProbeNote(error.message)
        })
      }

      var wireNoteS = React.useState('')
      var wireNote = wireNoteS[0], setWireNote = wireNoteS[1]

      function copyWire() {
        if (wire.data === null || typeof wire.data.text !== 'string') return
        var text = wire.data.text
        function done() { setWireNote('已复制完整报文'); setTimeout(function () { setWireNote('') }, 1800) }
        if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(done).catch(function () { setWireNote('复制失败，请手动全选') })
          return
        }
        try {
          var area = document.createElement('textarea')
          area.value = text
          area.style.position = 'fixed'
          area.style.opacity = '0'
          document.body.appendChild(area)
          area.select()
          document.execCommand('copy')
          document.body.removeChild(area)
          done()
        } catch (_) {
          setWireNote('复制失败，请手动全选')
        }
      }

      /**
       * 请求概要：模型、参数、窗口与用量。
       *
       * 报文页和发送页共用同一份事实。实测 usage 与本地估算分成两行，避免把
       * `bytes / 3.6` 的估算冒充成计费数据；新会话没有窗口时如实写「未知」。
       *
       * @param {object|null} request - 上次请求概要。
       * @param {number} bytes - 本轮拼装字节。
       * @param {number} [tokens] - 本地估算 token。
       * @returns {object} 卡片节点。
       */
      function requestSummary(request, bytes, tokens) {
        var req = request !== null && request !== undefined ? request : null
        var estimated = Number(tokens) > 0 ? Number(tokens) : Math.max(1, Math.round((Number(bytes) || 0) / 3.6))
        var modelText = req === null
          ? '当前未读取到请求日志'
          : (req.provider !== '' && req.model !== '' ? req.provider + '/' + req.model : (req.model || '未知'))
        if (req !== null && req.model !== '' && req.origin !== undefined && req.origin !== null && req.origin !== 'request' && req.origin !== 'none') {
          modelText += req.origin === 'current' ? '（当前配置）' : req.origin === 'selection' ? '（模型选择）' : ''
        }
        var window = req !== null && req.contextWindow !== null && req.contextWindow !== undefined && req.contextWindow > 0
          ? Number(req.contextWindow).toLocaleString('en-US') + ' tokens'
          : '未知'
        var usage = req !== null && req.usage !== null && req.usage !== undefined
          ? '输入 ' + (req.usage.inputTokens ?? '—') + ' · 输出 ' + (req.usage.outputTokens ?? '—') + ' · 合计 ' + (req.usage.totalTokens ?? '—')
          : '该请求暂无实测用量记录'
        var ratio = req !== null && req.usage !== null && req.usage !== undefined
          && req.contextWindow !== null && req.contextWindow !== undefined && req.contextWindow > 0 && req.usage.inputTokens > 0
          ? '本会话上次请求约占窗口 ' + (req.usage.inputTokens / req.contextWindow * 100).toFixed(1) + '%'
          : ''
        var params = []
        if (req !== null && typeof req.reasoningEffort === 'string' && req.reasoningEffort !== '') params.push('推理强度=' + req.reasoningEffort)
        if (req !== null && req.temperature !== null && req.temperature !== undefined) params.push('temperature=' + req.temperature)
        if (req !== null && req.maxTokens !== null && req.maxTokens !== undefined) params.push('maxTokens=' + req.maxTokens)
        if (req !== null && Array.isArray(req.stop) && req.stop.length > 0) params.push('stop=' + req.stop.join('|'))
        function fact(name, value) {
          return e('div', { key: name, className: 'pm-req__item' },
            e('span', { className: 'pm-req__name' }, name),
            e('b', { className: 'pm-req__value' }, value))
        }
        return e('section', { key: 'req', className: 'pm-card pm-req pm-rise', 'data-tone': 'slate' },
          e('div', { className: 'pm-part__head' },
            e('span', { className: 'pm-part__title' }, '这一轮请求'),
            e('span', { className: 'pm-part__bytes' }, kb(bytes || 0) + ' · 估算 ' + estimated + ' tokens')),
          e('div', { className: 'pm-req__grid' },
            fact('模型', modelText),
            fact('上下文窗口', window),
            fact('工具', req !== null && req.toolCount !== null && req.toolCount !== undefined ? String(req.toolCount) + ' 个' : '未知'),
            fact('实测用量', usage),
            fact('本地估算', estimated + ' tokens')),
          ratio === '' ? null : e('div', { className: 'pm-tiny', style: { marginTop: 3 } }, ratio + '；占比按上次实测输入算。'),
          params.length === 0 ? null : e('div', { className: 'pm-tiny', style: { marginTop: 2 } }, '参数：' + params.join(' · ')),
          req === null
            ? e('div', { className: 'pm-tiny', style: { marginTop: 2 } }, '当前未读取到请求日志；发一条后再看实测用量。')
            : null)
      }

      // 左边悬停在哪条便签上，右边就亮出它落在载荷里的哪一段。
      var box = React.useRef(null)
      // 「用户输入」卡这一帧要铺的文本与区间；同一次渲染里 focusContainer 与
      // userCard 各取一次，按帧缓存，避免重复拼字符串。组件每次渲染都会重算。
      var userCache = null
      // 系统页的来源便签：system 段按段名对，instructions / tool 按整块卡对。
      var sourceFocus = props.focus !== null && props.focus !== undefined && props.focus.source !== undefined
        ? props.focus.source
        : null
      /** 当前这张指令卡真正渲染出来的 note span；实发与预演各取自己那一份。 */
      function instructionFocusSpans() {
        // 必须和 instructionCard / 顶层 parts 的渲染分支逐字一致：预演且磁盘
        // 推演存在时才画 preview 卡；其余情况（含「实发」没有快照、落回当前
        // 快照）画的都是 effectiveInstruction。只按 lens 判断会查错那一份。
        var source = lens === 'preview' && instructionPreview !== null && instructionPreview !== undefined
          ? instructionPreview
          : effectiveInstruction
        return source !== null && source !== undefined && Array.isArray(source.spans) ? source.spans : []
      }
      function hasInstructionSpan(key) {
        var spans = instructionFocusSpans()
        for (var si = 0; si < spans.length; si += 1) {
          if (spans[si] !== null && spans[si] !== undefined && spans[si].noteKey === key) return true
        }
        return false
      }
      var focusKey = props.focus === null || props.focus === undefined ? ''
        : props.focus.skill !== undefined
          ? 'k:' + props.focus.skill
          : sourceFocus !== null
            ? 'src:' + sourceFocus.key
            : (props.focus.origin || '') + ':' + (props.focus.noteId || 'g:' + props.focus.groupId)
      var payloadKey = payload !== null && payload.result !== undefined ? payload.result.bytes + '/' + payload.result.notes : ''
      // 悬停命中的容器：左栏便签 / 系统来源 / 技能行落在哪一块。折叠着的容器
      // 因此临时展开，指针移开就恢复——用户自己收起的意图不被 hover 改掉。
      // 报文 / 历史页不参与：切走之后右侧不可见，没必要让隐藏页保持展开。
      function focusContainer() {
        if (rail !== 'send') return ''
        if (sourceFocus !== null) {
          if (sourceFocus.type === 'system') return 'system'
          if (sourceFocus.type === 'tool') return 'tools'
          // 只有这张卡里真的有这一节，才展开它去高亮。子目录 AGENTS.md 只在
          // 项目页可见、不进入当前会话的注入链，硬展开只会让用户以为卡坏了。
          if (sourceFocus.type === 'instructions') return hasInstructionSpan(sourceFocus.key) ? 'agent-instructions' : ''
          return ''
        }
        var focus = props.focus
        if (focus === null || focus === undefined) return ''
        if (focus.skill !== undefined) return 'catalog'
        if (focus.noteId !== undefined || focus.groupId !== undefined) {
          // 2.7 起普通便签不再进记忆载荷，而是拼在「用户输入」两侧：先看这张卡
          // 有没有命中区间。项目便签仍只存在于记忆载荷里，按载荷的 spans 判断；
          // 两边都没有就什么都不展开，别让一张空卡替用户闪一下。两边的 id 命名
          // 空间各自独立，可能撞号，所以按来源先分流，不让项目便签去点亮用户卡。
          if (focus.origin !== 'project' && userSpanHit(userView().spans, focus)) return 'user'
          if (focus.origin !== 'global' && memorySpanHit(focus)) return 'memory'
          return ''
        }
        return ''
      }

      /** 悬停目标是否落在给定的便签区间里（普通便签按 id，组合按 group）。 */
      function userSpanHit(spans, focus) {
        for (var i = 0; i < spans.length; i += 1) {
          var span = spans[i]
          if (span === null || typeof span !== 'object') continue
          // 全局便签与项目便签可能撞 id；来源不同就不算命中。
          if (span.origin !== undefined && focus.origin !== undefined && span.origin !== focus.origin) continue
          if (focus.noteId !== undefined && span.id === focus.noteId) return true
          if (focus.groupId !== undefined && span.group === focus.groupId) return true
        }
        return false
      }

      /** 项目便签只落在记忆载荷里；实发视角与载荷没有区间时都不假装能定位。 */
      function memorySpanHit(focus) {
        if (liveView) return false
        if (focus.origin === 'global') return false
        if (payload === null || payload === undefined || payload.result === undefined) return false
        return Array.isArray(payload.result.spans) && userSpanHit(payload.result.spans, focus)
      }
      var hoverContainer = ''
      /** 这一块此刻是否收起：只认用户收起的键，hover 命中时临时不算收起。 */
      function containerFolded(key) {
        return folded[key] === true && hoverContainer !== key
      }
      function toggleFold(key) {
        setFolded(function (prev) {
          var next = Object.assign({}, prev)
          if (next[key] === true) delete next[key]
          else next[key] = true
          return next
        })
      }
      /** 容器头上的折叠箭头；aria-expanded 与视觉一致。 */
      function foldBtn(key) {
        var isFolded = containerFolded(key)
        return e('button', {
          key: 'fold-' + key, type: 'button', className: 'pm-fold',
          title: isFolded ? '展开这一块' : '收起这一块',
          'aria-label': (isFolded ? '展开' : '收起') + '这一块',
          'aria-expanded': isFolded ? 'false' : 'true',
          onClick: function (ev) {
            if (ev !== null && ev !== undefined && typeof ev.stopPropagation === 'function') ev.stopPropagation()
            toggleFold(key)
          },
        }, e('span', { 'aria-hidden': 'true' }, isFolded ? '▸' : '▾'))
      }
      // 高亮的那一段要让人看得见，滚动 effect 注册在 hoverContainer 赋值之后。

      // 工具卡默认是折叠的；要精确到某个工具，先把卡展开，再等滚动 effect 找
      // 到那一行的高亮。悬停时只临时显示全文，不改用户手动按下的「全文」状态；
      // 指针移开就回到原来的展开层级。

      /** 系统段按段名点亮；自定义段也走这里。 */
      function litSection(name) {
        return sourceFocus !== null && sourceFocus.type === 'system' && sourceFocus.section === name
      }

      function lights(span) {
        var focus = props.focus
        if (focus === null || focus === undefined) return false
        // 全局便签的区间与项目便签的区间可能撞 id；来源不同就不算命中。
        if (span.origin !== undefined && focus.origin !== undefined && span.origin !== focus.origin) return false
        return focus.noteId === span.id || (focus.groupId !== undefined && focus.groupId === span.group)
      }

      /** 指针停在左边某个技能上时，目录里同名的那一行亮起来。 */
      function lightsSkill(name) {
        var focus = props.focus
        if (focus === null || focus === undefined) return false
        return focus.skill === name
      }

      /**
       * 按“整段一个框”铺开一段长文本。
       *
       * 便签与工具声明都不再把高亮缩成行内 span：每个命中区间单独成为一个
       * `.pm-sec`，框住整段文字；区间之间的普通文字按空行切段，也各占一个框，
       * 这样一段多行文字只会亮一个外框，不会在每行文字上出现碎块。
       *
       * 空行是块与块之间的分隔，不是内容：切段时把块首、块尾的空行裁掉，纯空
       * 白块直接丢弃，否则 `\n\n` 会单独长成一个空盒子，在两条便签／两个工具
       * 之间留下看得见的空隙。正文一个字符都不少，丢掉的只是块与块之间的空行；
       * 段内的空行、缩进和 CRLF 都原样保留。
       */
      function segmentText(text, ranges, litOf, mono) {
        var blocks = []
        var cursor = 0
        var seq = 0
        function trimEdgeBlank(value) {
          return String(value)
            .replace(/^(?:[ \t]*\r?\n)+/, '')
            .replace(/(?:\r?\n[ \t]*)+$/, '')
        }
        function pushBlock(value, lit) {
          var clean = trimEdgeBlank(value)
          // 只有空格/制表符的“段落”也是空盒，不能因为它没有换行就留下。
          if (clean.trim() === '') return
          blocks.push({ key: 'b' + (seq++), text: clean, lit: lit })
        }
        function pushPlain(value, lit) {
          // 同时按 LF 与 CRLF 的空行切段；空行里夹着空格或制表符也算分隔。
          var source = String(value)
          var pattern = /\r?\n[ \t]*\r?\n/g
          var last = 0
          var match
          while ((match = pattern.exec(source)) !== null) {
            pushBlock(source.slice(last, match.index), lit)
            last = match.index + match[0].length
          }
          pushBlock(source.slice(last), lit)
        }
        for (var i = 0; i < ranges.length; i += 1) {
          var range = ranges[i]
          if (range === null || typeof range !== 'object') continue
          // null / undefined 不能被 Number() 当成 0，否则会从开头凭空点亮一段。
          if (range.start === null || range.start === undefined
            || range.end === null || range.end === undefined) continue
          var from = Number(range.start)
          var to = Number(range.end)
          if (!Number.isFinite(from) || !Number.isFinite(to)) continue
          var start = Math.max(0, Math.min(text.length, from))
          var end = Math.max(start, Math.min(text.length, to))
          // 重叠区间从游标之后开始，避免同一段字被两块重复铺出来。
          if (start < cursor) start = cursor
          if (end <= start) continue
          if (start > cursor) pushPlain(text.slice(cursor, start), false)
          pushBlock(text.slice(start, end), litOf(range))
          cursor = end
        }
        if (cursor < text.length) pushPlain(text.slice(cursor), false)
        return e('div', null, blocks.map(function (block) {
          return e('div', {
            key: block.key,
            className: 'pm-sec',
            'data-lit': block.lit ? 'true' : undefined,
            // 保留 data-mark 供透视页滚动定位；F 已把它的绿框动画删掉，只做定位。
            'data-mark': block.lit ? 'true' : undefined,
          }, e('pre', { className: 'pm-pre' + (mono === true ? ' pm-pre--mono' : '') }, block.text))
        }))
      }

      /**
       * 把载荷按便签切开再原样拼回去，悬停的那几段带上高亮。
       *
       * 切的位置由宿主在编译载荷时一并给出，所以亮出来的就是模型真正读到的那
       * 几个字，一个字符都不差；拼回去的文本与真实载荷完全相同。
       */
      function payloadText(result) {
        return segmentText(result.text, result.spans || [], lights, false)
      }

      // 悬停只点亮载荷里对应的那几段字，不再在载荷上方加一行「高亮：「X」」的文字：
      // 那一行随指针出现、消失，会把下面的正文整体推上推下，扫过一列便签就像在闪。
      // 没被点亮的便签也不必逐个解释——它不在这条消息里，指针移开手就知道是哪一条了。

      /**
       * 一个容器的外壳：标题、一行元信息、按需铺开的全文。
       *
       * 透视里每一部分各占一个这样的块——系统提示词、工具声明、工作区指令、
       * 技能目录、别的插件挂的通知、记忆便签、运行时上下文——按它们在请求里
       * 的先后排下来，就是这一轮模型真正拿到的完整输入。
       */
      function partCard(row) {
        var expanded = openPart === row.key || row.hoverFull === true
        var isFolded = containerFolded(row.key)
        var summary = row.summary === undefined ? '' : String(row.summary)
        var empty = row.text === undefined || row.text === ''
        var tone = row.tone || toneFor(row.kind)
        var litOf = typeof row.litOf === 'function' ? row.litOf : null
        return e('div', {
          key: 'p-' + row.key,
          className: 'pm-card pm-part pm-rise',
          'data-tone': tone,
          'data-part': row.key,
          // 整卡不再挂 data-lit/data-mark：工具声明与 AGENTS.md 只点亮命中的
          // .pm-sec 小节，滚动定位也落在那一节上，和系统提示词完全一致。
          'data-folded': isFolded ? 'true' : undefined,
          style: { '--pm-i': String(Math.min(row.at || 0, 8)) },
        },
          e('div', { className: 'pm-part__head' },
            // 段名不缩：右栏最窄时挤掉的该是后面的「N 个文件」这类元信息，而不是
            // 让人分辨不出这是哪一段。
            e('span', { className: 'pm-part__title' }, row.title),
            summary === ''
              ? null
              : e('span', { className: 'pm-part__meta' }, summary),
            e('span', { className: 'pm-part__bytes' }, kb(row.bytes || 0)),
            empty || isFolded
              ? null
              : e(Btn, {
                small: true, variant: 'ghost',
                onClick: function () { setOpenPart(expanded ? '' : row.key) },
              }, expanded ? '收起' : '全文'),
            foldBtn(row.key)),
          isFolded
            ? null
            : empty
              ? e('div', { className: 'pm-dim', style: { marginTop: 4 } }, '（空的）')
              : expanded
                ? (litOf !== null && Array.isArray(row.spans) && row.spans.length > 0
                  ? segmentText(row.text, row.spans, litOf, row.mono)
                  : e('pre', { className: 'pm-pre' + (row.mono === true ? ' pm-pre--mono' : '') }, row.text))
                : e('div', { className: 'pm-preview' }, row.preview))
      }

      var snap = list.data !== null && list.data.ok === true ? list.data : null
      var observedSnap = snap !== null && snap.observed !== null && snap.observed !== undefined ? snap.observed : null
      // 「上次实发」只在它真的存在时可选；预演失败时 lens 自动落回实发。
      var shown = lens === 'live' && observedSnap !== null ? observedSnap : snap
      var lensLive = shown !== null && shown.source === 'live'
      var liveView = lens === 'live' && observedSnap !== null
      var previewFallback = lens === 'preview' && lensLive
      var upstream = snap === null ? null : snap.upstream
      var parts = snap !== null && liveView && Array.isArray(snap.liveParts) ? snap.liveParts
        : (snap !== null && Array.isArray(snap.parts) ? snap.parts : [])
      var sentUserRow = null
      for (var pu = 0; pu < parts.length; pu += 1) {
        if (parts[pu].kind === 'user') sentUserRow = parts[pu]
      }
      // 用户输入只显示一条：预演看正在输入的草稿，草稿为空时只剩便签拼成的内容；
      // 实发只看当时真正发出去的那条，不能把此刻输入框里的新草稿混进「上次实发」。
      // 具体拼法在 userView() 里，一帧只算一次。
      // 实发里的记忆就是日志里的那一条；预演才用当前状态编译的记忆卡。
      var injectedParts = parts.filter(function (row) {
        return row.kind !== 'user' && (liveView || row.kind !== 'plastic-memory')
      })
      /** 工作区指令的两种来源：宿主基线与本插件的「便签临时替代」。 */
      function isInstructionKind(kind) {
        return kind === 'agent-instructions' || kind === 'plastic-memory-instructions'
      }
      var instructionParts = injectedParts.filter(function (row) { return isInstructionKind(row.kind) })
      // 只显示最后生效的那一份：替代消息是在基线之后补的，宿主按最新一条走；
      // 两份都铺出来就是同一份 AGENTS.md 的两张卡，用户看到的是“重复”。
      // lastSeq 是这一来源最后一次出现的位置，比首次出现的 seq 更接近真实顺序。
      var effectiveInstruction = null
      var effectiveInstructionSeq = -1
      for (var ii = 0; ii < instructionParts.length; ii += 1) {
        var instrSeq = Number(instructionParts[ii].lastSeq !== undefined
          ? instructionParts[ii].lastSeq
          : instructionParts[ii].seq)
        if (!Number.isFinite(instrSeq)) instrSeq = ii
        if (effectiveInstruction === null || instrSeq >= effectiveInstructionSeq) {
          effectiveInstruction = instructionParts[ii]
          effectiveInstructionSeq = instrSeq
        }
      }
      var hasSentInstructions = instructionParts.length > 0
      // source === 'history' 是后端在磁盘推演失败时的回退，不是“现在按发送会发
      // 什么”；把它当预演会标错来源，还会挡住日志里更新的替代条目。
      var instructionPreview = snap !== null && snap.instructions !== null && snap.instructions !== undefined
        && snap.instructions.source !== 'history'
        ? snap.instructions
        : null
      // 必须在 effectiveInstruction / instructionPreview 都算完之后再判：否则
      // 首帧会把 undefined 当成「没有 span」，hover 永远展开不了。
      hoverContainer = focusContainer()
      // 高亮的那一段要让人看得见：双栏时右栏自己滚过去。上下叠放时便签不滚——
      // 那会把左栏里正被悬停的那一行推出视口。技能目录与系统段例外：它们和左栏
      // 分属两个滚动容器，滚这一边不会动那一边，所以叠放时也滚。注册点必须在
      // hoverContainer 赋值之后，依赖里拿到的才是本轮真正命中，而不是空串。
      React.useEffect(function () {
        if (rail !== 'send') return
        if (focusKey === '' || box.current === null) return
        if (props.wide !== true && props.focus?.skill === undefined && sourceFocus === null) return
        var node = box.current.querySelector('[data-mark="true"]')
        if (node !== null) revealInScroller(box.current, node, props.ease !== false)
      }, [focusKey, sourceFocus, payloadKey, props.wide, props.ease, props.jumpToken, rail, lens, props.sourceRevision, list.data, openPart, hoverContainer])
      var activeRequest = liveView && snap.liveRequest ? snap.liveRequest : (snap === null ? null : snap.request)
      var tools = liveView
        ? (snap.liveTools !== undefined ? snap.liveTools : null)
        : (snap !== null && snap.tools !== null && snap.tools !== undefined ? snap.tools : null)
      var catalog = snap !== null && snap.catalog !== null && snap.catalog !== undefined ? snap.catalog : null
      var sentRow = null
      for (var p = 0; p < parts.length; p += 1) {
        if (parts[p].kind === 'skill-catalog') sentRow = parts[p]
      }

      /**
       * 目录正文：与「内核」同一套分段与高亮。
       *
       * 每个技能条目单独成为一个 `.pm-sec`，悬停左栏同名技能时整条外框点亮
       * （`data-lit`），不再只把行内文字染色。切分仍然用服务端给出的同源区间，
       * 所以切出来的字与原文一字不差，不会因为面板重新折行就错位。
       */
      function catalogText(row) {
        return segmentText(row.text, row.entries || [], function (entry) {
          return lightsSkill(entry.name)
        }, true)
      }

      /**
       * 技能目录 —— 按当前开关重算的那一份。
       *
       * 宿主只在步骤开始时重发目录，拨一个开关并不会触发一次步骤；只显示日志里
       * 那一份，开关看起来就像没生效。这一块显示的是「下一次请求会发的内容」，
       * 开关一拨，行就直接少掉或多出来，不用等下一轮。
       */
      function catalogCard() {
        var expanded = openPart === 'catalog-full'
        var catalogOpen = openPart === 'catalog-open'
        var isFolded = containerFolded('catalog')
        // 悬停某个技能时要能看到它：临时解除视觉截断，移开自动恢复。
        var clampOpen = catalogOpen || (hoverContainer === 'catalog')
        var diff
        if (catalog.sentCount === 0) diff = '还没有实发过，下一次请求带上这一份'
        else if (catalog.same === true) diff = '与上一次实发一致'
        else {
          var bits = ''
          if (catalog.removed.length > 0) bits += (bits === '' ? '' : '，') + '少 ' + catalog.removed.length + ' 个（' + catalog.removed.join('、') + '）'
          if (catalog.added.length > 0) bits += (bits === '' ? '' : '，') + '多 ' + catalog.added.length + ' 个（' + catalog.added.join('、') + '）'
          diff = '比上一次实发：' + bits
        }
        var sentButton = sentRow === null
          ? null
          : e(Btn, {
            small: true, variant: 'ghost',
            onClick: function () { setOpenPart(expanded ? '' : 'catalog-full') },
          }, expanded ? '收起' : '上次实发')
        return e('div', {
          key: 'p-skill-catalog',
          className: 'pm-card pm-part pm-rise',
          'data-tone': 'amber',
          'data-part': 'catalog',
          'data-folded': isFolded ? 'true' : undefined,
        },
          e('div', { className: 'pm-part__head' },
            e('span', { className: 'pm-part__title' }, '技能目录'),
            e('span', { className: 'pm-part__meta' }, catalog.count + ' 个技能'),
            e('span', { className: 'pm-part__bytes' }, kb(catalog.bytes)),
            isFolded ? null : sentButton,
            foldBtn('catalog')),
          isFolded
            ? null
            : e('div', null,
              e('div', { className: 'pm-tiny', style: { marginTop: 4 } },
                '按当前开关重算 · ' + diff + (catalog.complete === false ? ' · 宿主这次没走完发现，可能不全' : '')),
              expanded
                ? e('pre', { className: 'pm-pre' }, sentRow === null ? '还没有实发过。' : sentRow.text)
                : e('div', null,
                  e('div', { className: 'pm-clamp' + (clampOpen ? ' is-open' : '') }, catalogText(catalog)),
                  catalogOpen
                    ? e('div', { className: 'pm-card__foot' },
                      e(Btn, {
                        small: true, variant: 'ghost',
                        onClick: function () { setOpenPart('') },
                      }, '收起目录'))
                    : e('div', { className: 'pm-card__foot' },
                      e(Btn, {
                        small: true, variant: 'ghost',
                        onClick: function () { setOpenPart('catalog-open') },
                      }, '展开全部 ' + catalog.count + ' 条')))))
      }

      /**
       * 上游内容：本地报文看不见的那一层。
       *
       * 只搬探测结论，不在透视页偷偷发起请求；按钮要用户自己点，因为那是真金白银
       * 的一次模型调用。
       */
      function upstreamCard() {
        if (upstream === null) return null
        var state = upstream.state || 'unprobed'
        var tone = state === 'clean' ? 'mint' : state === 'injected' ? 'rose' : state === 'running' ? 'violet' : state === 'unprobed' ? 'slate' : 'amber'
        var label = state === 'clean' ? '未发现额外注入'
          : state === 'injected' ? '疑似上游注入'
            : state === 'running' ? '探测中'
              : state === 'unprobed' ? '未探测' : '无法判断'
        var message = upstream.message || '没有探测结论。'
        var isFolded = containerFolded('upstream')
        var nums = ''
        // message 通常已经带 token 数；只在它没提及时补一行，避免同一句话出现两遍。
        if (message.indexOf('实测 prompt') < 0 && upstream.actualTokens !== null && upstream.actualTokens !== undefined) {
          nums = '实测 prompt ' + upstream.actualTokens + ' tokens'
          if (upstream.estimate !== null && upstream.estimate !== undefined) {
            nums += ' · 本地估算 ' + upstream.estimate.low + '–' + upstream.estimate.high
          }
        }
        if (message.indexOf('多出') < 0 && state !== 'clean' && state !== 'unprobed'
          && upstream.extraTokens !== null && upstream.extraTokens !== undefined && upstream.extraTokens > 2) {
          nums += (nums === '' ? '' : ' · ') + '多出约 ' + upstream.extraTokens
        }
        return e('section', {
          key: 'upstream', className: 'pm-card pm-upstream pm-rise',
          'data-tone': tone, 'data-part': 'upstream',
          'data-folded': isFolded ? 'true' : undefined,
        },
          e('div', { className: 'pm-part__head' },
            e('span', { className: 'pm-part__title' }, '上游内容'),
            e(Chip, { tone: tone, dot: state === 'running' }, label),
            e('span', { style: { flex: 1 } }),
            e(Btn, {
              small: true, variant: 'ghost',
              disabled: probeBusy || state === 'running',
              onClick: runProbe,
            }, probeBusy || state === 'running' ? '探测中…' : state === 'unprobed' ? '运行探测' : '重新探测'),
            foldBtn('upstream')),
          isFolded
            ? null
            : e('div', null, [
              e('div', { key: 'why', className: 'pm-tiny', style: { marginTop: 4, lineHeight: 1.6 } },
                '这部分不在本地报文里。宿主上游若另加系统内容，只能用一个干净子会话对照 token 来估算。'),
              e('div', { key: 'msg', className: 'pm-preview', style: { marginTop: 5 } }, message),
              nums === '' ? null : e('div', { key: 'nums', className: 'pm-tiny', style: { marginTop: 4 } }, nums),
              upstream.answer !== undefined && upstream.answer !== ''
                ? e('details', { key: 'raw', className: 'pm-upstream__raw' },
                  e('summary', null, '模型自述（可能编）'),
                  e('pre', null, upstream.answer))
                : null,
              probeNote === '' ? null : e('div', { key: 'note', className: 'pm-warn', style: { marginTop: 5 } }, probeNote)]))
      }

      /**
       * 把「前缀 / 草稿 / 后缀」三段按发送时的拼法接起来，并把服务端给的区间
       * 平移到最终文本里。
       *
       * 服务端的 `start/end` 分别相对 prefix 与 suffix 两段字符串；这里遇到空段
       * 就跳过，段与段之间固定隔一个空行。返回的区间是 UTF-16 左闭右开，
       * 与 `segmentText` 的约定一致。
       *
       * @param {object[]} parts - `{ side, text }`，side 为 prefix/draft/suffix。
       * @param {object[]} rawSpans - 服务端 decoration.spans。
       * @returns {{ text: string, spans: object[] }} 拼好的文本与平移后的区间。
       */
      function joinUserParts(parts, rawSpans) {
        var text = ''
        var spans = []
        for (var i = 0; i < parts.length; i += 1) {
          if (i > 0) text += '\n\n'
          var part = parts[i]
          if (part.side !== 'draft') {
            for (var j = 0; j < rawSpans.length; j += 1) {
              var span = rawSpans[j]
              if (span === null || typeof span !== 'object' || span.side !== part.side) continue
              var from = Number(span.start)
              var to = Number(span.end)
              if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue
              spans.push({
                id: span.id,
                group: span.group === undefined ? null : span.group,
                // 平移后仍要带着全局/项目来源：否则项目便签撞 id 时，已展开的
                // 用户输入卡会把项目便签的悬停也点亮成全局那一段。
                origin: span.origin,
                start: text.length + from,
                end: text.length + to,
              })
            }
          }
          text += part.text
        }
        return { text: text, spans: spans }
      }

      /**
       * 「用户输入」卡这一轮到底会铺什么。
       *
       * - 预演、草稿非空：前缀 + 草稿 + 后缀，悬停便签时点亮各自那一段。
       * - 预演、草稿为空：只剩两侧便签拼成的内容。这是本轮真正会作为用户消息
       *   进入请求的部分，不能再退回上一次实发，也不能显示成「空」。
       * - 实发：日志里那条用户消息原样显示；它当时可能用了别的预设，不拿当前
       *   便签重算，也不提供可定位区间（避免同文便签亮错段）。
       *
       * 草稿还没从宿主读出来时不能假装「空」，也不能拿上次实发顶上：卡片显示
       * 「正在读取输入框…」，报文页等同一状态就绪后再生成，两边说的是同一件事。
       *
       * @returns {{ text:string, spans:object[], live:boolean, assembled:boolean, ready:boolean, deco:object|null }} 这一段视图。
       */
      function userView() {
        if (userCache !== null) return userCache
        // 装配快照没回来时，/prompt 也可能带着已经算好的 decoration（例如
        // 「确认没有启用便签」的早退响应）；不能只看 snap，否则永远显示未知。
        var deco = snap !== null && snap.decoration !== null && snap.decoration !== undefined
          ? snap.decoration
          : (list.data !== null && list.data !== undefined && list.data.decoration !== null && list.data.decoration !== undefined
            ? list.data.decoration
            : null)
        var prefix = deco === null ? '' : String(deco.prefix ?? '')
        var suffix = deco === null ? '' : String(deco.suffix ?? '')
        var rawSpans = deco !== null && Array.isArray(deco.spans) ? deco.spans : []
        var sent = sentUserRow === null ? '' : String(sentUserRow.text ?? '')
        if (liveView) {
          userCache = { text: sent, spans: [], live: true, assembled: false, ready: true, deco: deco }
          return userCache
        }
        if (!draft.ready) {
          userCache = { text: '', spans: [], live: false, assembled: false, ready: false, deco: deco }
          return userCache
        }
        if (draft.text === '') {
          var only = []
          if (prefix !== '') only.push({ side: 'prefix', text: prefix })
          if (suffix !== '') only.push({ side: 'suffix', text: suffix })
          var joined = joinUserParts(only, rawSpans)
          userCache = {
            text: joined.text,
            spans: joined.spans,
            live: false,
            assembled: joined.text !== '',
            ready: true,
            deco: deco,
          }
          return userCache
        }
        var parts = []
        if (prefix !== '') parts.push({ side: 'prefix', text: prefix })
        parts.push({ side: 'draft', text: draft.text })
        if (suffix !== '') parts.push({ side: 'suffix', text: suffix })
        var mixed = joinUserParts(parts, rawSpans)
        userCache = { text: mixed.text, spans: mixed.spans, live: false, assembled: false, ready: true, deco: deco }
        return userCache
      }

      /** 本轮用户输入：输入框里的草稿实时同步；草稿为空时只显示便签拼成的内容。 */
      function userCard() {
        // 便签是「标签」，不是另一条记忆消息：输入框有草稿时，把当前预设会拼进去的
        // 前缀/后缀一起显示出来，让用户发送前就看见真正会发出去的那句话；输入框
        // 为空时，这句话就只剩两侧的便签——按已选择的便签直接拼出内容。
        var view = userView()
        var deco = view.deco
        // 拿到 decoration 才算知道便签状态；没有它（还在加载/读取失败）只说未知。
        var decoKnown = deco !== null
        var decoOn = view.ready && !view.live && deco !== null
          && ((String(deco.prefix ?? '') !== '') || (String(deco.suffix ?? '') !== ''))
        var shownText = view.text
        var bytes = byteSize(shownText)
        var empty = shownText === ''
        var isFolded = containerFolded('user')
        var chipText = view.live ? '上次发送'
          : (view.assembled ? '仅便签 · 输入框为空'
            : (!view.ready ? '读取输入框' : (empty ? (decoKnown ? '输入框为空' : '便签状态未知') : '输入框同步')))
        var chipTone = view.assembled ? 'violet' : (view.live ? 'slate' : 'blue')
        var emptyText = !view.ready
          ? '正在读取输入框…'
          : view.live
            ? '这次请求没有记录到用户消息。'
            : !decoKnown
              ? '输入框为空；便签是否启用还没读到，等装配结果回来再判断。'
              : '本轮没有用户内容：输入框为空，当前预设也没有启用的便签。'
        return e('section', {
          key: 'user', className: 'pm-card pm-part pm-user pm-rise',
          'data-tone': 'blue', 'data-part': 'user',
          'data-folded': isFolded ? 'true' : undefined,
        },
          e('div', { className: 'pm-part__head' },
            e('span', { className: 'pm-part__title' }, '用户输入'),
            e(Chip, { tone: chipTone, dot: !view.live && !view.assembled && view.ready }, chipText),
            decoOn && !view.assembled
              ? e(Chip, { tone: 'violet', dot: false }, '已拼入标签')
              : null,
            e('span', { style: { flex: 1 } }),
            e('span', { className: 'pm-part__bytes' }, empty ? '空' : shownText.length + ' 字 · ' + kb(bytes)),
            foldBtn('user')),
          isFolded
            ? null
            : e('div', null, [
              empty
                ? e('div', { key: 'empty', className: 'pm-dim', style: { marginTop: 5, lineHeight: 1.6 } }, emptyText)
                : (view.spans.length > 0
                  ? e('div', { key: 'text', style: { marginTop: 2 } }, segmentText(shownText, view.spans, lights, false))
                  : e('pre', { key: 'text', className: 'pm-pre' }, shownText)),
              decoOn
                ? e('div', { key: 'deco', className: 'pm-tiny', style: { marginTop: 4, lineHeight: 1.6 } },
                  view.assembled
                    ? '输入框为空：这条内容只由前缀 ' + (deco.prefixIds ?? []).length + ' 条 · 后缀 ' + (deco.suffixIds ?? []).length
                      + ' 条便签拼成，没有用户正文。'
                    : '前缀 ' + (deco.prefixIds ?? []).length + ' 条 · 后缀 ' + (deco.suffixIds ?? []).length
                      + ' 条，按便签列表顺序拼在这句话的两侧。')
                : null,
              e('div', { key: 'note', className: 'pm-tiny', style: { marginTop: 4 } },
                '这是宿主编辑器的剪贴板投影；@ 引用会展开成路径，附件正文由宿主在发送时再投影。')]))
      }

      /** 按磁盘推演的工作区指令：新会话还没有日志时，先把 AGENTS.md 摆出来。 */
      function instructionHint() {
        if (hasSentInstructions) return null
        if (instructionPreview !== null) return null
        var known = snap !== null && typeof snap.workspace === 'string' && snap.workspace !== ''
        return e('div', { className: 'pm-tiny', style: { margin: '4px 0', lineHeight: 1.55 } },
          known
            ? '这个工作区没有找到 AGENTS.md / CLAUDE.md，这一轮不会注入工作区指令。'
            : '新会话的第一条消息发出前，宿主还没有建立工作区，AGENTS.md 暂时推演不了；发出第一条后这里会出现。')
      }

      /**
       * 发送页的工作区指令卡。
       *
       * 请求里可能同时留着宿主基线（agent-instructions）和本插件的替代消息
       * （plastic-memory-instructions）。模型只按最后一条走，两张都铺出来就是
       * 同一份 AGENTS.md 的两张卡。这里只显示当前生效的那一份，并把被替代的
       * 基线数量写进摘要，不另外占一个容器。
       */
      function instructionPartCard(fallback) {
        if (effectiveInstruction === null) return null
        var superseded = Math.max(0, instructionParts.length - 1)
        var bits = []
        // 预演拿不到磁盘推演时只能退回日志；必须说清这是上次实发，
        // 不能让一张历史卡看起来像“按磁盘推演”。
        if (fallback === true) bits.push('磁盘推演不可用 · 上次实发')
        if (effectiveInstruction.files > 0) bits.push(effectiveInstruction.files + ' 个文件')
        if (effectiveInstruction.kind === 'plastic-memory-instructions') bits.push('便签临时替代')
        if (superseded > 0) bits.push('已替代 ' + superseded + ' 条基线')
        return partCard({
          key: 'agent-instructions',
          kind: 'agent-instructions',
          title: effectiveInstruction.title,
          summary: bits.join(' · '),
          bytes: effectiveInstruction.bytes,
          preview: effectiveInstruction.preview,
          text: effectiveInstruction.text,
          spans: effectiveInstruction.spans ?? [],
          hoverFull: hoverContainer === 'agent-instructions' && sourceFocus !== null && sourceFocus.type === 'instructions',
          litOf: function (span) {
            return sourceFocus !== null && sourceFocus.type === 'instructions' && sourceFocus.key === span.noteKey
          },
        })
      }

      /** 工作区指令卡：预演看磁盘推演，实发看日志里最后生效的那一份。 */
      function instructionCard() {
        if (instructionPreview === null) return null
        // 预演视角显示「下一次请求会发什么」：项目页刚改完 AGENTS.md，这里要立刻
        // 跟着变；实发视角才显示日志里那一份。两者只出现一个，不铺成两张卡。
        if (lens !== 'preview') return null
        var files = Array.isArray(instructionPreview.files) ? instructionPreview.files.length : 0
        var empty = instructionPreview.text === ''
        return e('div', null,
          e('div', { className: 'pm-tiny', style: { margin: '4px 0' } },
            '工作区指令来自磁盘发现规则；这是按现状推演的一份，不是会话日志里的实发快照。'),
          partCard({
            key: 'agent-instructions',
            kind: 'agent-instructions',
            title: '工作区指令（AGENTS.md）',
            summary: files + ' 个文件 · 按磁盘推演',
            bytes: instructionPreview.bytes,
            preview: empty ? '（没有 AGENTS.md / CLAUDE.md）' : instructionPreview.text.slice(0, 360) + (instructionPreview.text.length > 360 ? '…' : ''),
            text: instructionPreview.text,
            spans: instructionPreview.spans ?? [],
            hoverFull: hoverContainer === 'agent-instructions' && sourceFocus !== null && sourceFocus.type === 'instructions',
            litOf: function (span) {
              return sourceFocus !== null && sourceFocus.type === 'instructions' && sourceFocus.key === span.noteKey
            },
          }))
      }

      var body
      if (list.loading && list.data === null) {
        // 用户输入卡不依赖装配请求：装配还在加载时，草稿和便签也要先看得见。
        body = e('div', null,
          sid() === '' ? null : userCard(),
          Skeleton(), Skeleton())
      } else if (list.error !== '') {
        body = e('div', null,
          sid() === '' ? null : userCard(),
          e('div', { className: 'pm-card pm-rise', 'data-tone': 'rose' },
            e('div', { className: 'pm-warn' }, '读取失败：' + list.error)))
      } else if (snap === null) {
        // 还没有装配快照时，系统提示词与注入确实都没得铺；但用户输入卡不依赖
        // 装配，草稿和便签仍然要显示——否则输入框里有字、这一页却是空的。
        var noSnapHint = (list.data && list.data.reason) || '还没有装配快照。这一轮真正发起后，这里才会出现模型读到的原文。'
        body = sid() === ''
          ? e('div', null, e(Empty, null, noSnapHint))
          : e('div', null,
            userCard(),
            e('div', { className: 'pm-tiny', style: { margin: '6px 0', lineHeight: 1.6 } }, noSnapHint))
      } else {
        var lensButtons = observedSnap === null
          ? null
          : e('div', { className: 'pm-lens', role: 'group', 'aria-label': '查看哪一次装配' },
            e('button', {
              type: 'button', className: 'pm-lens__btn', 'data-on': lens === 'preview' ? 'true' : 'false',
              onClick: function () { setLens('preview') },
            }, '预演'),
            e('button', {
              type: 'button', className: 'pm-lens__btn', 'data-on': lens === 'live' ? 'true' : 'false',
              onClick: function () { setLens('live') },
            }, '上次实发'))
        var systemFolded = containerFolded('system')
        body = e('section', {
          key: 'system', className: 'pm-system pm-rise', 'data-part': 'system',
          'data-folded': systemFolded ? 'true' : undefined,
        },
          e('div', { className: 'pm-system__head' },
            e('span', { className: 'pm-system__title' }, lensLive ? '系统提示词（上次实发）' : '系统提示词（本地装配）'),
            e('span', { className: 'pm-system__meta' },
              shown.sections.length + ' 段 · ' + kb(shown.bytes)
                + (shown.completeCount > 0 && shown.effectiveBytes !== undefined ? ' · 实际只发 ' + kb(shown.effectiveBytes) : '')),
            e('span', { style: { flex: 1 } }),
            lensButtons,
            lensButtons === null ? e(Chip, { tone: 'violet', dot: false }, '预演') : null,
            foldBtn('system')),
          systemFolded
            ? null
            : e('div', null, [
              previewFallback
                ? e('div', { key: 'fallback', className: 'pm-warn', style: { margin: '2px 0 6px' } },
                  '预演装不起来，下面显示的是上一次真正发出去的文本。'
                  + (snap.previewError ? ' 原因：' + snap.previewError : ''))
                : null,
              shown.completeCount > 0
                ? e('div', { key: 'complete', className: 'pm-warn', style: { margin: '2px 0 6px' } },
                  shown.completeName
                    ? '「' + shown.completeName + '」声明自己是完整提示词（complete）：装配跑完后平台只保留这一段，'
                      + '下面另外 ' + String(shown.superseded) + ' 段不会进入模型，真正发出去的是 ' + kb(shown.effectiveBytes) + '。'
                    : '有 ' + String(shown.completeCount) + ' 段同时声明自己是完整提示词，宿主会判定装配冲突。')
                : null,
              shown.sections.map(function (row, index) {
                var expanded = open === row.name
                var overwritten = shown.completeName ? (row.complete !== true) : false
                return e('div', {
                  key: 's' + index,
                  className: 'pm-sec',
                  'data-overwritten': overwritten ? 'true' : 'false',
                  'data-lit': litSection(row.name) ? 'true' : undefined,
                  'data-mark': litSection(row.name) ? 'true' : undefined,
                },
                  e('div', { className: 'pm-sec__row' },
                    e('span', { className: 'pm-order' }, String(row.order)),
                    e('span', {
                      className: 'pm-sec__name',
                      title: row.name,
                      onClick: function () { toggleDetail(row.name) },
                    }, row.name),
                    row.complete ? e(Chip, { tone: 'mint', dot: false }, 'complete') : null,
                    overwritten ? e(Chip, { tone: 'rose', dot: false }, '会被覆盖') : null,
                    e('span', { className: 'pm-part__bytes' }, kb(row.bytes)),
                    e(Btn, { small: true, variant: 'ghost', onClick: function () { openSlice(row.name) } }, '切分')),
                  e('div', { className: 'pm-preview' }, row.preview),
                  expanded
                    ? e('div', { style: { marginTop: 6 } },
                      detail === null
                        ? e('div', { className: 'pm-dim' }, '读取全文…')
                        : detail.found === true
                          ? e('pre', { className: 'pm-pre' }, detail.text)
                          : e('div', { className: 'pm-warn' }, detail.reason || '读不到这一段'))
                    : null)
              })]))
      }

      /**
       * 工具卡正文：逐行按服务端给出的 UTF-16 区间切开，命中的那一个工具整行高亮。
       *
       * 工具重名时各留一条偏移；只有唯一同名才点亮，避免指错。
       */
      function litTool(name) {
        if (sourceFocus === null || sourceFocus.type !== 'tool' || sourceFocus.title !== name) return false
        var entries = tools !== null && Array.isArray(tools.entries) ? tools.entries : []
        var seen = 0
        for (var i = 0; i < entries.length; i += 1) if (entries[i].name === name) seen += 1
        return seen === 1
      }

      function toolsText() {
        if (tools === null) return null
        return segmentText(tools.text, tools.entries || [], function (entry) { return litTool(entry.name) }, true)
      }

      function toolsCardOf() {
        if (tools === null) return null
        var hoverFull = hoverContainer === 'tools' && sourceFocus !== null && sourceFocus.type === 'tool'
        var expanded = openPart === 'tools' || hoverFull
        var isFolded = containerFolded('tools')
        return e('div', {
          key: 'p-tools',
          className: 'pm-card pm-part pm-rise',
          'data-tone': 'cyan',
          'data-part': 'tools',
          // 整卡不写 data-mark/data-lit：高亮和滚动定位都落到具体那一行工具，
          // 与系统提示词一样只亮命中的 .pm-sec，而不是整张卡变色。
          'data-folded': isFolded ? 'true' : undefined,
          style: { '--pm-i': '1' },
        },
          e('div', { className: 'pm-part__head' },
            e('span', { className: 'pm-part__title' }, '工具声明'),
            e('span', { className: 'pm-part__meta' }, tools.count + ' 个工具 · 参数表 ' + kb(tools.schemaBytes)),
            e('span', { className: 'pm-part__bytes' }, kb(tools.bytes || 0)),
            isFolded || hoverFull
              ? null
              : e(Btn, {
                small: true, variant: 'ghost',
                onClick: function () { setOpenPart(expanded ? '' : 'tools') },
              }, expanded ? '收起' : '全文'),
            foldBtn('tools')),
          isFolded
            ? null
            : expanded
              ? toolsText()
              : e('div', { className: 'pm-preview' }, tools.preview))
      }

      var injectedBody = snap === null
        ? null
        : e('div', null,
          // 顺序与真实请求一致：system → tools → messages。工具在消息之前，
          // 用户输入是第一条消息，随后才是 AGENTS.md、技能目录与其它注入。
          toolsCardOf(),
          userCard(),
          instructionHint(),
          instructionCard(),
          // 目录按当前开关重算成了单独一块；会话日志里那一份留在它的「上次实发」里，
          // 不再重复铺一个同样的容器。
          catalog !== null && sentRow === null ? catalogCard() : null,
          // 重算不了的时候，说明一句为什么，然后把日志里那份照原样显示出来。
          catalog === null && typeof snap.catalogHint === 'string' && snap.catalogHint !== ''
            ? e('div', { className: 'pm-tiny', style: { margin: '4px 0' } }, snap.catalogHint)
            : null,
          injectedParts.map(function (row, index) {
            if (row.kind === 'skill-catalog' && catalog !== null) return catalogCard()
            // 指令只铺当前生效的那一份：预演看磁盘推演（上面已经铺过），
            // 实发才从日志里挑 lastSeq 最大的；被替代的基线不再单独成卡。
            if (isInstructionKind(row.kind)) {
              if (lens === 'preview' && instructionPreview !== null) return null
              return row === effectiveInstruction ? instructionPartCard(lens === 'preview') : null
            }
            // 那些会被重新发布的参考材料（指令、目录、通知）值得说明它换过几版。
            var summary = ''
            if (row.files > 0) summary = row.files + ' 个文件'
            else if (row.entries > 0) summary = row.entries + ' 个技能'
            else if (row.count > 1) summary = '换过 ' + String(row.count) + ' 版'
            return partCard({
              key: row.kind === 'skill-catalog' ? 'catalog' : row.kind,
              kind: row.kind,
              at: index + 2,
              title: row.title,
              summary: summary,
              bytes: row.bytes,
              preview: row.preview,
              text: row.text,
              lit: false,
            })
          }),
          injectedParts.length === 0 && tools === null && catalog === null && userView().text === '' && instructionPreview === null
            ? e('div', { className: 'pm-dim' }, snap.elsewhere || '这个会话还没有系统提示词之外的注入。')
            : null)

      var contextsFolded = containerFolded('contexts')
      var contextsBody = shown === null || shown.contexts.length === 0
        ? null
        : e('section', {
          key: 'contexts', className: 'pm-card pm-part pm-rise',
          'data-tone': 'slate', 'data-part': 'contexts', style: { padding: '9px 10px 6px 13px' },
          'data-folded': contextsFolded ? 'true' : undefined,
        },
          e('div', { className: 'pm-part__head' },
            e('span', { className: 'pm-part__title' }, '运行时上下文'),
            e('span', { className: 'pm-part__meta' }, '宿主在每一步最后补的一份快照'),
            e('span', { className: 'pm-part__bytes' },
              kb(shown.contexts.reduce(function (sum, row) { return sum + (row.bytes || 0) }, 0))),
            foldBtn('contexts')),
          contextsFolded
            ? null
            : e('div', null, [
              e('div', { key: 'hint', className: 'pm-tiny', style: { margin: '3px 0 4px' } }, '作为用户消息进入请求。'),
              shown.contexts.map(function (row, index) {
                return e('div', { key: 'c' + index, className: 'pm-sec', style: { paddingTop: 4, paddingBottom: 4 } },
                  e('div', { className: 'pm-sec__row' },
                    e('span', { className: 'pm-sec__name' }, row.name),
                    e('span', { className: 'pm-part__bytes' }, kb(row.bytes))),
                  e('div', { className: 'pm-preview' }, row.preview))
              })]))

      var slicePanel = slice === null ? null : e('section', {
        key: 'slice', className: 'pm-card pm-rise', 'data-tone': 'mint',
      },
        e('div', { className: 'pm-part__head' },
          e('span', { className: 'pm-part__title' }, '切分建议 · ' + slice.name),
          e('span', { className: 'pm-part__meta' }, '勾选后才会写成真便签'),
          e(Btn, { small: true, variant: 'ghost', onClick: function () { setSlice(null) } }, '收起')),
        e('div', { className: 'pm-tiny', style: { marginTop: 3 } }, '标题只给你看，注入时只发正文。'),
        slice.loading
          ? e('div', { className: 'pm-dim', style: { marginTop: 6 } }, '切分中…')
          : slice.reason !== undefined
            ? e('div', { className: 'pm-warn', style: { marginTop: 6 } }, slice.reason)
            : e('div', { style: { marginTop: 5 } },
              slice.notes.map(function (note, index) {
                return e('label', {
                  key: 'n' + index,
                  className: 'pm-slice',
                  'data-on': pick[index] === true ? 'true' : 'false',
                },
                  e('input', {
                    type: 'checkbox',
                    checked: pick[index] === true,
                    onChange: function () {
                      var next = Object.assign({}, pick)
                      next[index] = pick[index] !== true
                      setPick(next)
                    },
                  }),
                  e('span', { className: 'pm-slice__main' },
                    e('span', { className: 'pm-slice__title' }, note.title),
                    e('span', { className: 'pm-slice__preview' }, note.body.slice(0, 120))),
                  e('span', { className: 'pm-part__bytes' }, String(note.chars) + ' 字'))
              }),
              e('div', { className: 'pm-modebar' },
                e(Btn, {
                  small: true, onClick: function () {
                    var next = {}
                    slice.notes.forEach(function (_note, index) { next[index] = true })
                    setPick(next)
                  },
                }, '全选'),
                e(Btn, { small: true, variant: 'ghost', onClick: function () { setPick({}) } }, '清空'),
                e(Btn, { small: true, primary: true, onClick: savePicked }, '存为便签'),
                e(Btn, { small: true, variant: 'ghost', onClick: function () { setSlice(null) } }, '取消'))),
        message === '' ? null : e('div', { className: 'pm-tiny', style: { marginTop: 6 } }, message))

      /**
       * 请求剖面：把这一轮所有进入模型的字节按顺序画成一条彩带。
       *
       * 宽度就是字节占比，颜色就是来源；点一下跳到对应卡片。它不替代下面的正文，
       * 只是先告诉你「大头在哪」——这比一屏小字更快建立方向感。
       */
      function jumpTo(key) {
        var host = box.current
        if (host === null || typeof host.querySelector !== 'function') return
        var node = host.querySelector('[data-part="' + key + '"]')
        if (node === null) return
        var hostRect = host.getBoundingClientRect()
        var nodeRect = node.getBoundingClientRect()
        scrollToEased(host, host.scrollTop + (nodeRect.top - hostRect.top) - 12, props.ease !== false)
      }

      var SHORT = {
        system: '系统', tools: '工具', user: '输入', 'agent-instructions': '指令',
        'skill-catalog': '技能', 'time-context': '时间', 'plastic-memory': '记忆',
        'runtime-context': '运行时', catalog: '技能', memory: '记忆', contexts: '运行时', history: '历史',
      }

      function profileBar() {
        if (snap === null) return null
        var segs = []
        function add(key, label, tone, bytes) {
          var value = Number(bytes) || 0
          if (value > 0) segs.push({ key: key, label: label, tone: tone, bytes: value })
        }
        add('system', lensLive ? '系统提示词 · 实发' : '系统提示词 · 预演', 'violet', shown.bytes)
        if (tools !== null) add('tools', '工具声明', 'cyan', tools.bytes)
        // 剖面按「真正会发出去的那段用户内容」算：草稿为空时它只剩便签，
        // 不能因为输入框空着就把这一块从剖面里抹掉。
        var userSeg = userView()
        add('user', userSeg.assembled ? '用户输入 · 仅便签'
          : (userSeg.live ? '用户输入' : '用户输入 · 草稿'), 'blue', byteSize(userSeg.text))
        if (lens === 'preview' && instructionPreview !== null) {
          add('agent-instructions', '工作区指令 · 预演', 'mint', instructionPreview.bytes)
        } else if (effectiveInstruction !== null) {
          add('agent-instructions', '工作区指令', 'mint', effectiveInstruction.bytes)
        }
        var placedCatalog = false
        for (var i = 0; i < injectedParts.length; i += 1) {
          var row = injectedParts[i]
          if (isInstructionKind(row.kind)) continue
          if (row.kind === 'skill-catalog') {
            if (catalog !== null) { add('catalog', '技能目录', 'amber', catalog.bytes); placedCatalog = true }
            else add(row.kind, '技能目录', 'amber', row.bytes)
            continue
          }
          add(row.kind, SHORT[row.kind] || row.title, toneFor(row.kind), row.bytes)
        }
        if (catalog !== null && placedCatalog !== true) add('catalog', '技能目录', 'amber', catalog.bytes)
        if (!liveView && payload !== null && payload.result !== undefined && payload.result.bytes > 0) {
          add('memory', '项目记忆', 'magenta', payload.result.bytes)
        }
        var contextBytes = 0
        for (var c = 0; c < shown.contexts.length; c += 1) contextBytes += shown.contexts[c].bytes || 0
        add('contexts', '运行时上下文', 'slate', contextBytes)
        if (segs.length === 0) return null
        var total = 0
        for (var s = 0; s < segs.length; s += 1) total += segs[s].bytes

        return e('div', { className: 'pm-profile pm-rise' },
          e('div', { className: 'pm-profile__top' },
            e('span', { className: 'pm-profile__title' }, '请求剖面 · 本轮新增'),
            e('span', { className: 'pm-profile__total' }, '合计 ' + kb(total))),
          upstream === null || upstream.state === 'unprobed'
            ? null
            : e('div', { className: 'pm-profile__note' }, '上游探测不计入本地字节；它只能估 token。'),
          e('div', { className: 'pm-profile__note' }, '历史 messages 见「报文」页；这里只算本轮新增。'),
          e('div', { className: 'pm-profile__bar' }, segs.map(function (seg) {
            // 彩条只是视觉总览；可聚焦、可读的入口是下面那排图例，避免同一组
            // 跳转在键盘和读屏里各出现一遍。
            return e('span', {
              key: seg.key, className: 'pm-profile__seg', 'data-tone': seg.tone,
              'aria-hidden': 'true',
              style: { flexGrow: seg.bytes, flexBasis: 0 },
              title: seg.label + ' · ' + kb(seg.bytes),
              onClick: function () { jumpTo(seg.key) },
            })
          })),
          e('div', { className: 'pm-profile__legend' }, segs.map(function (seg) {
            return e('button', {
              key: 'l-' + seg.key, type: 'button', className: 'pm-legend',
              onClick: function () { jumpTo(seg.key) },
            },
              e('i', { 'data-tone': seg.tone, 'aria-hidden': 'true' }),
              seg.label + ' ' + kb(seg.bytes))
          })))
      }

      /**
       * 候选便签清单：解释每一条为什么发 / 为什么不发。
       *
       * 预览曾固定 turn=1/step=1，`first` 便签撞上账本就被当成「已投递」，
       * 于是面板只显示一个子集；用户看到的就是「后面几条全失效」。把候选与
       * 原因直接摆出来，缺哪条、为什么缺，一眼能对。
       */
      function candidateList(result) {
        var rows = Array.isArray(result.candidates) ? result.candidates : []
        if (rows.length === 0) return null
        var due = rows.filter(function (row) { return row.due === true }).length
        return e('details', { className: 'pm-candidates', style: { marginTop: 7 } },
          e('summary', { className: 'pm-tiny' },
            '候选 ' + rows.length + ' 条 · 本次注入 ' + due + ' 条 · 其余点开看原因'),
          e('div', { style: { marginTop: 4, display: 'grid', gap: 2 } },
            rows.map(function (row, index) {
              return e('div', {
                key: 'c' + index, className: 'pm-candidates__row',
                'data-due': row.due === true ? 'true' : 'false',
                'data-enabled': row.enabled === false ? 'false' : 'true',
                title: row.source + ' · ' + row.policy + ' · v' + row.version,
              },
                e('span', { className: 'pm-candidates__dot', 'aria-hidden': 'true' }),
                e('span', { className: 'pm-candidates__title' }, row.title),
                e('span', { className: 'pm-candidates__why' },
                  (row.source === '项目记忆' ? '项目 · ' : '') + (row.enabled === false ? '已关闭 · ' : '') + (row.due === true ? '本次注入' : row.reason) + (row.chars === 0 ? ' · 空正文' : '')))
            })))
      }

      var memoryFolded = containerFolded('memory')
      // 「上次实发」的载荷已经在 injectedParts 里按日志原文列出；再画一张按当前
      // 状态编译的记忆卡，会让用户以为上一轮发的是现在这些便签。
      var memoryCard = liveView || payload === null ? null : e('section', {
        key: 'memory', className: 'pm-card pm-memory pm-rise', 'data-part': 'memory',
        'data-folded': memoryFolded ? 'true' : undefined,
        style: { padding: '9px 10px 9px 13px' },
      },
        e('div', { className: 'pm-part__head' },
          e('span', { className: 'pm-part__title' }, '项目记忆'),
          e('span', { className: 'pm-part__meta' },
            payload.loading ? '编译中…'
              : payload.result !== undefined ? payload.result.notes + ' 条便签 · ' + kb(payload.result.bytes)
                : ''),
          foldBtn('memory')),
        memoryFolded
          ? null
          : payload.loading
            ? e('div', { className: 'pm-skel__line', style: { marginTop: 8, width: '70%' } })
            : payload.error !== undefined
              ? e('div', { className: 'pm-warn', style: { marginTop: 6 } }, payload.error)
              : payload.result.empty === true
                ? e('div', null,
                  e('div', { className: 'pm-dim', style: { marginTop: 6 } }, '这一轮没有可注入的项目便签，不会挂任何记忆。'),
                  candidateList(payload.result))
                : e('div', null,
                  payload.result.overBudget === true
                    ? e('div', { className: 'pm-warn', style: { marginTop: 6 } }, '超出注入预算，这一轮实际不会发送。')
                    : null,
                  e('div', { style: { marginTop: 6 } }, payloadText(payload.result)),
                  candidateList(payload.result)))

      var sendBody = e('div', { ref: box, className: 'pm-scroll' }, [
        e('div', { key: 'hint', className: 'pm-hint' }, '按模型收到的顺序拼接；左边改完便签、预设或开关，这里会自己重取。点剖面跳到对应段落。'),
        snap === null ? null : requestSummary(activeRequest, shown === null ? 0 : shown.bytes, Math.max(1, Math.round((shown === null ? 0 : shown.bytes) / 3.6))),
        profileBar(),
        upstreamCard(),
        body,
        injectedBody,
        memoryCard,
        contextsBody,
        slicePanel])

      /**
       * 完整报文：把 system、tools、messages 按真正发送的顺序拼成一份纯文本。
       *
       * 它不是「预览图」：所有正文都来自同一套装配结果，草稿也一起进去；打开这一页
       * 就能在按发送之前逐字检查。装饰性的分隔线不计入字节。
       */
      var wireData = wire.data
      /**
       * 一条历史消息。报文页不再把整份请求塞进一个 pre：先按段折叠，历史再按
       * 角色 / 类型分块。工具调用参数、图片宽高都在 `parts` 里，正文仍保留。
       */
      function wireMessage(row, index) {
        var parts = Array.isArray(row.parts) ? row.parts : []
        var tags = []
        for (var pi = 0; pi < parts.length; pi += 1) {
          var part = parts[pi] !== null && typeof parts[pi] === 'object' ? parts[pi] : {}
          var name = typeof part.name === 'string' && part.name !== '' ? ' ' + part.name : ''
          if (part.type === 'tool-call') tags.push('工具调用' + name)
          else if (part.type === 'tool-result') tags.push('工具结果')
          else if (part.type === 'image') tags.push('图片' + name + (part.width > 0 && part.height > 0 ? ' ' + part.width + '×' + part.height : ''))
          else if (part.type === 'file') tags.push('文件' + name)
          else if (part.type === 'tool-addition') tags.push('工具上线' + name)
          else if (part.type === 'tool-removal') tags.push('工具下线' + name)
        }
        return e('div', { key: 'wm' + index, className: 'pm-wire__msg', 'data-role': row.role },
          e('div', { className: 'pm-wire__msghead' },
            e(Chip, { tone: row.role === 'assistant' ? 'violet' : row.role === 'tool' ? 'amber' : 'blue', dot: false }, row.role === 'assistant' ? '助手' : row.role === 'tool' ? '工具' : '用户'),
            e('span', { className: 'pm-wire__msgtitle', title: row.title }, row.title),
            e('span', { style: { flex: 1 } }),
            e('span', { className: 'pm-part__bytes' }, kb(row.bytes || byteSize(row.text || '')))),
          tags.length === 0 ? null : e('div', { className: 'pm-wire__tags' }, tags.map(function (tag, ti) {
            return e('span', { key: 't' + ti, className: 'pm-wire__tag' }, tag)
          })),
          e('pre', { className: 'pm-wire__msgbody' }, row.text || ''))
      }

      function wireSegment(seg, index) {
        var key = String(seg.key ?? '')
        var open = openPart === 'wire:' + index
        var countText = seg.count !== undefined && seg.count !== null ? ' · ' + seg.count + ' 条' : ''
        var messages = Array.isArray(wireData.messages) ? wireData.messages : []
        var body = null
        if (key === 'history') {
          if (messages.length > 0) body = messages.map(wireMessage)
          else if (typeof seg.text === 'string' && seg.text !== '') body = e('pre', { className: 'pm-wire__segpre' }, seg.text)
          else body = e('div', { className: 'pm-warn' }, seg.count > 0 ? '这一段有历史体积，但没取到消息正文；切换一下会话或重试。' : '没有此前消息。')
        } else {
          body = e('pre', { className: 'pm-wire__segpre' }, seg.text || '（这一段没有正文。）')
        }
        return e('div', { key: 'wseg' + index, className: 'pm-wire__segment' },
          e('button', {
            type: 'button', className: 'pm-wire__seghead',
            'aria-expanded': open ? 'true' : 'false',
            onClick: function () { setOpenPart(open ? '' : 'wire:' + index) },
          },
            e('i', { className: 'pm-wire__segdot', 'data-tone': toneFor(key) }),
            e('span', { className: 'pm-wire__segtitle' }, SHORT[key] || seg.title || key),
            seg.role ? e('span', { className: 'pm-wire__segrole' }, seg.role) : null,
            e('span', { className: 'pm-wire__segmeta' }, kb(seg.bytes || 0) + countText),
            e('span', { className: 'pm-wire__chev', 'aria-hidden': 'true' }, open ? '▾' : '▸')),
          open ? e('div', { className: 'pm-wire__segbody' }, body) : null)
      }

      var wireBody = e('div', { className: 'pm-scroll pm-wire-page' },
        e('div', { key: 'hint', className: 'pm-hint' },
          '按请求里的真实顺序拼接：system → tools → 此前消息 → 本轮草稿 → 本轮预计追加。此前消息取自宿主 deriveMessages()，是本会话上一次请求真正发出去的 messages；上游额外注入不在本地，无法出现在这份文本里。'),
        wire.waiting
          ? e(Empty, null, '正在读取输入框，读到了再生成这一版报文…')
          : wire.loading && wireData === null
          ? e('div', null, Skeleton(), Skeleton())
          : wire.error !== ''
            ? e('div', { className: 'pm-card', 'data-tone': 'rose' },
              e('div', { className: 'pm-warn' }, '生成失败：' + wire.error))
            : wireData === null
              ? e(Empty, null, '打开这一页时生成。')
              : e('div', null,
                e('div', { className: 'pm-wire__bar' },
                  e('span', { className: 'pm-wire__total' },
                    kb(wireData.bytes) + ' · ' + wireData.chars + ' 字符 · ' + wireData.segments.length + ' 段'),
                  e(Chip, { tone: wireData.mode === 'live' ? 'mint' : 'violet', dot: false },
                    wireData.mode === 'live' ? '实发' : '预演'),
                  e('span', { style: { flex: 1 } }),
                  e(Btn, { small: true, variant: 'ghost', onClick: copyWire },
                    wireNote === '' ? '复制全文' : wireNote)),
                requestSummary(wireData.request, wireData.bytes, wireData.estimate !== null && wireData.estimate !== undefined ? wireData.estimate.tokens : undefined),
                e('div', { className: 'pm-wire__segs' }, wireData.segments.map(function (seg, index) {
                  return e('span', { key: 'ws' + index, className: 'pm-wire__seg' },
                    e('i', { 'data-tone': toneFor(seg.key) }),
                    (SHORT[seg.key] || seg.title) + ' ' + kb(seg.bytes))
                })),
                e('div', { className: 'pm-wire__segments' }, wireData.segments.map(wireSegment)),
                e('details', { className: 'pm-wire__full' },
                  e('summary', { className: 'pm-tiny' }, '完整纯文本（复制 / 逐字核对）'),
                  e('pre', { className: 'pm-wire' }, wireData.text)),
                e('div', { className: 'pm-tiny', style: { marginTop: 6, lineHeight: 1.6 } },
                  '字节与字符只统计各段正文，不含分隔标题。历史是上一次请求的完整 messages；草稿与内容有变化的注入会列在末尾。输入框里的 @ 引用会按宿主投影展开；附件正文由宿主在发送时投影，不在草稿文本里。')))

      var railHead = e('div', { key: 'head', className: 'pm-colhead', style: { padding: '10px 12px 4px' } },
        e('span', { className: 'pm-colhead__title' },
          rail === 'history' ? '对话历史' : rail === 'wire' ? '完整报文' : '这一轮的提示词'),
        rail === 'history'
          ? e(Chip, { key: 'c', tone: 'magenta', dot: false }, '标签索引')
          : rail === 'wire'
            ? e(Chip, { key: 'c', tone: wire.loading ? 'violet' : 'mint', dot: wire.loading },
              wire.waiting ? '读取输入框…' : wire.loading ? '生成中…' : wireData === null ? '发送前全文' : kb(wireData.bytes))
            : e(Chip, { key: 'c', tone: list.loading ? 'violet' : 'mint' }, list.loading ? '跟新中…' : '自动跟随'))

      // 三页常驻、只切换显示：历史页里勾好的轮次、滚到哪儿，切去发送页再回来
      // 都还在。pill 与四页签共用一套滑块，位置只由 translateX 决定。
      var railSeg = e('div', {
        key: 'seg', className: 'pm-seg pm-rail__seg', role: 'group', 'aria-label': '右栏页',
        style: { '--pm-tabs': 3 },
      },
        e('span', {
          key: 'pill', className: 'pm-seg__pill', 'aria-hidden': 'true',
          style: { transform: 'translateX(calc(' + (rail === 'send' ? 0 : rail === 'wire' ? 1 : 2) + ' * (100% + 2px)))' },
        }),
        e('button', {
          key: 's', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': rail === 'send' ? 'true' : 'false',
          onClick: function () { setRail('send') },
        }, '发送'),
        e('button', {
          key: 'w', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': rail === 'wire' ? 'true' : 'false',
          onClick: function () { setRail('wire') },
        }, '报文'),
        e('button', {
          key: 'h', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': rail === 'history' ? 'true' : 'false',
          onClick: function () { setRail('history') },
        }, '历史'))

      return e('div', { className: 'pm-rail' },
        railHead,
        railSeg,
        e('div', { className: 'pm-rail__body' },
          e('div', {
            key: 'send', className: 'pm-rail__page',
            style: rail === 'send' ? undefined : { display: 'none' },
          }, sendBody),
          e('div', {
            key: 'wire', className: 'pm-rail__page',
            style: rail === 'wire' ? undefined : { display: 'none' },
          }, wireBody),
          e('div', {
            key: 'history', className: 'pm-rail__page',
            style: rail === 'history' ? undefined : { display: 'none' },
          }, e(HistoryPage, {
            session: props.session, revision: props.revision, ease: props.ease,
          }))))
    }

    /**
     * 面板根：持有状态与全部动作。
     *
     * 动作一律是 () => Promise。act(fn) 只调用 fn 一次，不把 Promise 当函数用——
     * 这是第一版 TypeError 的根因。
     */
    function Panel(props) {
      var ctx = props && props.ctx
      // 右侧栏的每个页签都属于某个会话：原生槽把 sessionId 作为标准属性传下来，
      // Better Sidebar 的页签则从 scope 里给。拿到就直接用，比事后猜可靠。
      var pinned = props && typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : null
      var pageS = React.useState('global')
      var dataS = React.useState(null)
      var errS = React.useState('')
      var busyS = React.useState(false)
      var memberS = React.useState(null)
      var noteBodyS = React.useState(null)
      // 来源便签写完后 +1：系统页与项目页共用同一份扫描结果，谁写完都让另一边
      // 重新读一次，避免项目页还拿着旧的 AGENTS.md 列表。
      var sourceTickS = React.useState(0)
      var bumpSource = sourceTickS[1]
      var page = pageS[0], setPage = pageS[1]
      // 双栏还是上下叠：由面板自己的宽度决定，而不是窗口宽度——它可能挂在很窄
      // 的侧栏里，窗口再宽也不代表这里有地方并排。
      var boxS = React.useRef(null)
      var wideS = React.useState(true)
      var wide = wideS[0], setWide = wideS[1]
      React.useEffect(function () {
        var node = boxS.current
        if (node === null || typeof ResizeObserver === 'undefined') return
        var observer = new ResizeObserver(function (entries) {
          var width = entries[0] && entries[0].contentRect ? entries[0].contentRect.width : 0
          setWide(width >= 620)
        })
        observer.observe(node)
        return function () { observer.disconnect() }
      }, [])
      var data = dataS[0], setData = dataS[1]
      // 最新版本号放在 ref 里：闭包里的 data 是渲染那一刻的值，连续两次操作时
      // 第二次会拿着旧版本号去写，被服务端判成冲突。ref 每次 setData 都更新。
      var revRef = React.useRef(undefined)
      var error = errS[0], setError = errS[1]
      var busy = busyS[0], setBusy = busyS[1]
      var memberBody = memberS[0], setMemberBody = memberS[1]
      var projectNoteBody = noteBodyS[0], setProjectNoteBody = noteBodyS[1]
      // 单条正文的请求序号：按便签 id 分开记。删除 A 不能连带作废用户刚点开的 B。
      var noteBodySeq = React.useRef({})
      // 只增不减的请求号：关闭再重开同一张也不能复用旧号，否则更早的回包会命中。
      var noteBodyToken = React.useRef(0)
      // 最近一次点开的是哪张：A 的迟到回包不能覆盖已经切过去的 B。
      var noteBodyChoice = React.useRef(null)
      // 空闲时的同步状态：idle=跟随中，sync=正在核对磁盘。放在最后声明，
      // 前面的 dataS（测试按索引取 setData）位置不变。
      var syncS = React.useState('idle')
      var sync = syncS[0], setSync = syncS[1]
      // UI 偏好只存本机：缓动开关与探测报文都不进记忆库，换机器就该用那台机器的偏好。
      var settingsS = React.useState(readSettings())
      var settings = settingsS[0], setSettings = settingsS[1]
      function changeSettings(patch) {
        var next = Object.assign({}, settings, patch)
        setSettings(next)
        writeSettings(next)
      }
      var session = React.useRef(null)
      var dataRef = React.useRef(null)
      dataRef.current = data

      // 悬停高亮：指针在便签上停一小会儿，透视里对应的字段就亮起来。停顿是
      // 为了扫过列表时不闪；移开即灭。
      var focusS = React.useState(null)
      var focus = focusS[0], setFocus = focusS[1]
      // 来源页点「定位」时自增一次：右栏据此切回「发送」并滚到对应段。
      var jumpS = React.useState(0)
      var jumpToken = jumpS[0], setJumpToken = jumpS[1]
      var focusTimer = React.useRef(null)
      function focusOn(target) {
        clearTimeout(focusTimer.current)
        focusTimer.current = setTimeout(function () { setFocus(target) }, 150)
      }
      function focusOff() {
        clearTimeout(focusTimer.current)
        setFocus(null)
      }

      /**
       * 取当前会话标识。
       *
       * 来源有三处，按可信度排：
       * 1. 右侧栏页签由宿主/侧栏插件在 props 里给的 sessionId（最准，见上）；
       * 2. 宿主 uiSession 当前主视图的绑定；
       * 3. 地址参数（普通浏览器页签刷新时可能带）。
       * 都拿不到就返回 null，由后端如实报错——绝不默默换成宿主启动目录。
       */
      function detect() {
        if (pinned !== null) return pinned
        try {
          // 受限客户端上下文只暴露 ctx.get(name)，属性式访问会抛
          // cannot get property "uiSession" without inject。
          var ui = ctx && typeof ctx.get === 'function' ? ctx.get('uiSession') : undefined
          if (ui !== undefined && ui !== null) {
            var source = ui.current
            var current = source && typeof source.getSnapshot === 'function' ? source.getSnapshot() : source
            if (current !== undefined && current !== null) {
              if (typeof current === 'string') return current
              if (typeof current.key === 'string') return current.key
              if (typeof current.id === 'string') return current.id
              if (typeof current.sessionId === 'string') return current.sessionId
            }
          }
        } catch (_) { /* 继续尝试地址参数 */ }
        try {
          var u = new URL(window.location.href)
          return u.searchParams.get('session') || u.searchParams.get('sessionId') || null
        } catch (_) { return null }
      }

      // 用户展开到的位置：首屏一页，点一次「加载更多」多一页。便签行、组合成员、项目
      // 便签共用它（服务端对三样东西用的是同一个 limit）。写入后的重取按这个窗口取，
      // 而不是固定取第一页——否则拖一下便签，展开过的列表就缩回首屏那几条。
      var windowS = React.useRef(PAGE_SIZE)
      var loadSeq = React.useRef(0)
      function load(offset) {
        var seq = loadSeq.current += 1
        return readWindow(snapshot, session.current, offset || 0, windowS.current).then(function (p) {
          // 只认最后一次重取：先出发的请求后回来时带着的是更早的列表，不能让它
          // 把刚取回的那一份冲掉。
          if (seq !== loadSeq.current) return p
          revRef.current = p.revision
          setData(p)
          setError('')
          return p
        })
      }

      /**
       * 换位之后，被拖的那一张便签必须还在列表里。
       *
       * 组合块不分页、永远显示，所以成员还在窗口之外的组合会排在「加载更多」上方。
       * 把便签放到这种组合旁边，它就落到了窗口之外，重取之后从眼前消失（数据没丢，
       * 再点加载更多才出现）。换位的回执带着它的新行号；这里在重取之前把窗口拉大
       * 到它为止，于是只重取一次，它不会先消失再出现。
       *
       * @param {object} move - 面板发出的换位；groupId 为 null 表示顶层的一张散装便签。
       * @param {object} result - 换位路由的回执；rowIndex 是它在新顺序里的行号，拖的是组合时为 -1。
       */
      function revealAfterMove(move, result) {
        var row = result ? result.rowIndex : undefined
        var loose = move.groupId === null || move.groupId === undefined
        if (!loose || !Number.isInteger(row) || row < windowS.current) return
        windowS.current = Math.ceil((row + 1) / PAGE_SIZE) * PAGE_SIZE
      }

      React.useEffect(function () {
        session.current = detect()
        load(0).catch(function (f) { setError(f.message) })
      }, [])

      /**
       * 空闲时跟随磁盘：窗口重新聚焦、页签重新可见、以及每 15 秒，各核对一次版本。
       *
       * 核对走 /revision：只 stat 记忆文件与项目文件，不扫技能目录、不拼快照，
       * 所以 15 秒一次也不贵。版本没变就什么都不做，变了才整取——上一次请求刚
       * 写完的列表不会被同内容的轮询重画。
       */
      React.useEffect(function () {
        var stopped = false
        var checking = false
        function hidden() {
          return typeof document !== 'undefined' && document !== null && document.visibilityState === 'hidden'
        }
        function check() {
          if (stopped || checking || hidden()) return
          if (typeof fetch !== 'function') return
          checking = true
          setSync('sync')
          call('/plastic-memories/revision', { session: session.current }).then(function (p) {
            if (stopped) return
            var changed = p.revision !== revRef.current
            var local = dataRef.current
            // 来源（系统）页的写入不碰记忆库，但会改变下一次预览；版本也要比。
            if (changed !== true && local !== null && local !== undefined
              && p.sourceRevision !== local.sourceRevision) changed = true
            // 模型/沙盒切换不产生插件 revision，但会改写发送文本；指纹变了也要重取。
            if (changed !== true && local !== null && local !== undefined
              && p.hostFingerprint !== local.hostFingerprint) changed = true
            if (changed !== true && local !== null && local !== undefined
              && local.project !== undefined && local.project !== null && local.project.enabled === true
              && p.project !== null && p.project !== undefined) {
              var was = local.project.revisions || {}
              if (was.config !== p.project.config || was.notes !== p.project.notes) changed = true
            }
            if (changed) load(0).catch(function () {})
          }).catch(function () {}).then(function () {
            checking = false
            if (!stopped) setSync('idle')
          })
        }
        var timer = setInterval(check, 15000)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', check)
        }
        if (typeof document !== 'undefined' && document !== null && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', check)
        }
        return function () {
          stopped = true
          clearInterval(timer)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', check)
          }
          if (typeof document !== 'undefined' && document !== null && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', check)
          }
        }
      }, [])

      /**
       * 统一执行器：参数是返回 Promise 的函数。
       *
       * 成功后按 `reloadFrom` 重取列表：默认从 0 开始（新建的便签排在最前，必须在第一页
       * 看到它）。取回的是用户展开到的整个窗口，不是固定一页；分页「加载更多」只加大
       * 窗口，不走这里。失败不清空已有数据，只显示错误并保留用户输入。
       *
       * 写操作一个接一个排队：上一次写完并重取之后才开始下一次，于是每次都带着
       * 最新的版本号出发。连着拖两下不会撞成「文件已被外部修改」。
       */
      var pending = React.useRef(0)
      var writes = React.useRef(Promise.resolve())
      function act(fn, reloadFrom, keepOnError, keepReceipt) {
        var from = reloadFrom === undefined ? 0 : reloadFrom
        pending.current += 1
        setBusy(true)
        setError('')
        var run = writes.current.then(function () { return fn() })
        writes.current = run.then(function () {}, function () {})
        return run
          .then(function (v) {
            // 写盘已经成功、只是重取列表失败时，调用方仍需要这份回执去收起草稿 /
            // 停用开关；把刷新失败吞成 null 会让用户以为没写成而重复提交。
            return load(from).then(function () { return v }, function (failure) {
              if (keepReceipt !== true) throw failure
              setError('已保存，但列表刷新失败：' + failure.message)
              return v
            })
          })
          .catch(function (f) {
            setError(f.code === 'conflict' ? '文件已被外部修改，已刷新，请重试' : f.message)
            // 编辑器保存要自己保留草稿：失败时不再自动重载，否则列表一换，
            // 正在编辑的卡片就会连同用户写的字一起消失。
            if (keepOnError === true) {
              pending.current -= 1
              setBusy(pending.current > 0)
              throw f
            }
            return load(from).catch(function () {}).then(function () { return null })
          })
          .then(function (v) {
            pending.current -= 1
            setBusy(pending.current > 0)
            return v
          })
      }

      function loadNoteBody(id) {
        return call('/plastic-memories/note', { action: 'get', id: id }).then(function (p) { return p.note.body })
      }

      var rev = function () { return revRef.current }
      var mode = function () { return data ? data.effectiveModeId : undefined }
      var sid = function () { return session.current }

      var act0 = {
        activate: function (id) { return act(function () { return call('/plastic-memories/mode', { action: 'activate', modeId: id }) }) },
        renameMode: function (id, name) { return act(function () { return call('/plastic-memories/mode', { action: 'rename', modeId: id, name: name }) }) },
        setDefault: function (id) { return act(function () { return call('/plastic-memories/mode', { action: 'default', modeId: id }) }) },
        deleteMode: function (id) { return act(function () { return call('/plastic-memories/mode', { action: 'delete', modeId: id }) }) },
        createMode: function (name) { return act(function () { return call('/plastic-memories/mode', { action: 'create', name: name }) }) },
        toggleNote: function (row) {
          return act(function () {
            return call('/plastic-memories/note', { action: 'toggle', id: row.id, modeId: mode(), enabled: row.enabled !== true, revision: rev() })
          })
        },
        deleteNote: function (row) {
          if (!window.confirm('删除便签「' + row.title + '」？')) return Promise.resolve(null)
          return act(function () { return call('/plastic-memories/note', { action: 'delete', id: row.id, revision: rev() }) })
        },
        /**
         * 保存标题/正文。只提交 patch 里点名的字段：正文没改就不传，服务端不会
         * 用空串覆盖它。成功后列表整体重画，编辑框由调用方收起。
         */
        updateNote: function (row, patch) {
          return act(function () {
            return call('/plastic-memories/note', { action: 'update', id: row.id, patch: patch, revision: rev() })
          })
        },
        /**
         * 换位：把一条便签或一整个组合放到某一行的前面或后面。
         *
         * 面板只说「放在哪一行旁边」；同层换位还是跨组合由服务端的模型来判。
         * `lockedNoteId` 是面板正在编辑的那一条：前端已经挡过一次，服务端是第二道。
         * 窗口的调整放在写这一步里、重取之前：见 revealAfterMove。
         */
        move: function (move) {
          var payload = {
            id: move.id, side: move.side, targetId: move.targetId, targetKind: move.targetKind,
            modeId: mode(), revision: rev(),
          }
          if (move.lockedNoteId !== undefined && move.lockedNoteId !== null) payload.lockedNoteId = move.lockedNoteId
          return act(function () {
            return call('/plastic-memories/move', payload).then(function (result) {
              revealAfterMove(move, result)
              return result
            })
          })
        },
        /**
         * 「合并」按钮：一次请求把整组选择折成一个组合。
         *
         * 走 model 的 mergeSelection，不在前端串 N 个 combine——那样中途失败会
         * 留下半个组合，用户还得自己收拾。
         */
        merge: function (payload) {
          return act(function () {
            return call('/plastic-memories/group', Object.assign({ action: 'merge', modeId: mode(), revision: rev() }, payload))
          })
        },
        /** 面板内的轻提示：不打断操作，只说明为什么这次没生效。 */
        warn: function (message) { setError(message) },
        createNote: function (draft) {
          // 创建失败不能连带重载：一重载列表就换一份，表单里的草稿会跟着
          // 消失；成功但刷新失败时也要把回执交给调用方。
          return act(function () {
            return call('/plastic-memories/note', {
              action: 'create', title: draft.title, body: draft.body, policy: draft.policy, originModeId: mode(),
            })
          }, 0, true, true)
        },
        renameGroup: function (g, name) {
          return act(function () { return call('/plastic-memories/group', { action: 'rename', groupId: g.id, name: name, revision: rev() }) })
        },
        dissolveGroup: function (g) {
          return act(function () {
            return call('/plastic-memories/group', { action: 'dissolve', groupId: g.id, modeId: mode(), revision: rev() })
          })
        },
        toggleGroup: function (g) {
          return act(function () {
            return call('/plastic-memories/group', { action: 'toggle', groupId: g.id, modeId: mode(), enabled: g.state !== 'on', revision: rev() })
          })
        },
        toggleGroupMember: function (g, m) {
          return act(function () {
            return call('/plastic-memories/group', {
              action: 'toggleMember', groupId: g.id, noteId: m.id, modeId: mode(), enabled: m.enabled !== true, revision: rev(),
            })
          })
        },
        removeMember: function (g, m) {
          return act(function () {
            return call('/plastic-memories/group', { action: 'remove', groupId: g.id, noteId: m.id, modeId: mode(), revision: rev() })
          })
        },
        toggleSkill: function (name, enabled) {
          return act(function () { return call('/plastic-memories/skill', { modeId: mode(), name: name, enabled: enabled, session: sid(), revision: rev() }) })
        },
        /**
         * 当前模式的全部技能一次开关。
         *
         * `all: true` 让后端按它自己读到的完整已装列表写一张整表；前端不传名单，
         * 避免“只提交屏幕上看到的那些”。
         */
        setAllSkills: function (enabled) {
          return act(function () { return call('/plastic-memories/skill', { modeId: mode(), all: true, enabled: enabled, session: sid(), revision: rev() }) })
        },
        openMemberBody: function (groupId, m) {
          return loadNoteBody(m.id).then(function (body) { setMemberBody({ groupId: groupId, body: body }) })
        },
        toggleProject: function (enabled) {
          return act(function () { return call('/plastic-memories/project', { action: 'toggle', session: sid(), enabled: enabled, revision: rev() }) })
        },
        /**
         * 项目记忆开关在项目总开关关闭时也能点：后端 action=open 一次完成
         * “打开项目管理 + 打开项目记忆”，只解析一次工作区、只刷新一次快照；
         * 分两次请求会在无会话标识或刷新失败时把两次写入拆到不同工作区。
         */
        openProjectMemory: function () {
          return act(function () {
            return call('/plastic-memories/project', { action: 'open', session: sid(), workspace: data && data.workspace, revision: rev() })
          })
        },
        generateProjectFiles: function () {
          return act(function () { return call('/plastic-memories/project', { action: 'generate', session: sid() }) })
        },
        recoverProject: function () {
          return act(function () { return call('/plastic-memories/project', { action: 'recover', session: sid() }) })
        },
        setProjectSettings: function (patch) {
          return act(function () {
            // 带版本写项目配置：并发改动用冲突报告，而不是互相覆盖。
            var expected = data && data.project && data.project.revisions ? data.project.revisions.config : undefined
            var payload = Object.assign({ action: 'settings', session: sid(), workspace: data && data.workspace }, patch)
            // 还没有 .plame/ 时 revision 是空串；不要把它当成“期望版本 0”发出去，
            // 否则后端刚建好骨架就会用新 revision 和空串冲突，开关永远打不开。
            if (expected) payload.expectedRevision = expected
            return call('/plastic-memories/project', payload)
          })
        },
        /**
         * 项目管理页的全选/取消全选：一次请求替换 `skills` 数组，不动覆盖开关，
         * 也不碰全局模式。
         */
        setProjectAllSkills: function (enabled) {
          return act(function () {
            var skills = enabled ? (data && data.skills ? data.skills.installed.slice() : []) : []
            var expected = data && data.project && data.project.revisions ? data.project.revisions.config : undefined
            var payload = { action: 'settings', session: sid(), skills: skills }
            // 还没有 .plame/ 时 revision 是空串；不要把它当成“期望版本 0”发出去，
            // 否则后端刚建好骨架就会用新 revision 和空串冲突，开关永远打不开。
            if (expected) payload.expectedRevision = expected
            return call('/plastic-memories/project', payload)
          })
        },
        createProjectNote: function (draft) {
          // 写入回执与刷新结果分开：写盘成功但快照刷新失败时，不能返回 null
          // 让表单以为没建成——用户再点一次保存就会重复创建。
          var payload = {
            action: 'note', subAction: 'create', session: sid(), kind: draft.kind, title: draft.title, body: draft.body, criteria: draft.criteria, reason: draft.reason,
          }
          if (Array.isArray(draft.refs)) payload.refs = draft.refs
          pending.current += 1
          setBusy(true)
          setError('')
          var run = writes.current.then(function () {
            return call('/plastic-memories/project', payload).then(function (result) {
              // 回执必须带 notes；坏 JSON / 空响应不能当成创建成功，否则表单会清草稿。
              if (result === null || result === undefined || !Array.isArray(result.notes)) {
                throw new Error('服务端没有返回项目便签列表')
              }
              // 新便签按显示顺序追加在末尾；窗口不够时先扩到包含 total+1，
              // 否则重取只带回前 N 条，刚建的那张从眼前消失。
              var total = data && data.project && data.project.notes ? Number(data.project.notes.total) || 0 : 0
              var needed = total + 1
              if (windowS.current < needed) windowS.current = Math.ceil(needed / PAGE_SIZE) * PAGE_SIZE
              return result
            })
          })
          writes.current = run.then(function () {}, function () {})
          return run.then(function (result) {
            // 写已经落盘。刷新失败只报一条提示，回执照常交给表单去收起草稿。
            return load(0).then(function () { return result }, function (failure) {
              setError('便签已创建，但列表刷新失败：' + failure.message)
              return result
            })
          }, function (failure) {
            setError(failure.code === 'conflict' ? '文件已被外部修改，已刷新，请重试' : failure.message)
            return null
          }).then(function (value) {
            pending.current -= 1
            setBusy(pending.current > 0)
            return value
          })
        },
        reviewGoal: function (note, subAction) {
          var payload = { action: 'note', subAction: subAction, session: sid(), id: note.id, expectedVersion: note.version }
          return act(function () { return call('/plastic-memories/project', payload) }, 0, false, true)
        },
        toggleProjectNote: function (id, enabled) {
          return act(function () {
            return call('/plastic-memories/project', {
              action: 'note', subAction: 'toggle', session: sid(), id: id, enabled: enabled === true,
            })
          })
        },
        updateProjectNote: function (id, title, body, refs, patch, expectedVersion, keepOnError) {
          var payload = { action: 'note', subAction: 'update', session: sid(), id: id }
          if (expectedVersion !== undefined) payload.expectedVersion = expectedVersion
          // undefined 表示「这次不改」：服务端保留原值，避免引用编辑顺手清掉正文。
          if (title !== undefined) payload.title = title
          if (body !== undefined) payload.body = body
          if (Array.isArray(refs)) payload.refs = refs
          if (patch !== null && typeof patch === 'object') {
            if (patch.criteria !== undefined) payload.criteria = patch.criteria
            if (patch.reason !== undefined) payload.reason = patch.reason
            if (Array.isArray(patch.add)) payload.refsAdd = patch.add
            if (Array.isArray(patch.remove)) payload.refsRemove = patch.remove
            if (Array.isArray(patch.replace)) payload.refsReplace = patch.replace
          }
          return act(function () { return call('/plastic-memories/project', payload) }, 0, keepOnError, true)
        },
        deleteProjectNote: function (id, expectedVersion) {
          return act(function () {
            var payload = { action: 'note', subAction: 'delete', session: sid(), id: id }
            if (expectedVersion !== undefined) payload.expectedVersion = expectedVersion
            return call('/plastic-memories/project', payload).then(function (result) {
              // 没有 notes 的回执不可信：便签可能还在，不能清草稿。
              if (result === null || result === undefined || !Array.isArray(result.notes)) {
                throw new Error('服务端没有返回项目便签列表')
              }
              return result
            })
          }, 0, false, true)
        },
        openProjectNote: function (n) {
          // 列表只带预览；正文按需向宿主取单条。每张便签有自己的序号：关闭 / 删除
          // A 只作废 A 的迟到回包，不能把用户刚点开的 B 一起丢掉。
          noteBodyChoice.current = n.id
          var seq = noteBodyToken.current + 1
          noteBodyToken.current = seq
          noteBodySeq.current[n.id] = seq
          return call('/plastic-memories/project', {
            action: 'note', subAction: 'get', session: sid(), id: n.id,
          }).then(function (payload) {
            if (noteBodySeq.current[n.id] !== seq || noteBodyChoice.current !== n.id) return
            setProjectNoteBody({ id: n.id, body: payload.note.body })
          }).catch(function (f) {
            if (noteBodySeq.current[n.id] !== seq || noteBodyChoice.current !== n.id) return
            setProjectNoteBody({ id: n.id, body: '读取失败：' + f.message })
          })
        },
        closeProjectNote: function (id) {
          if (id === undefined) {
            noteBodySeq.current = {}
            noteBodyChoice.current = null
            setProjectNoteBody(null)
            return
          }
          // 即使当前显示的是 B，也要先作废 A 的 token：A 的读取可能还在路上，
          // 不能在关闭 A 之后又把正文塞回来。状态更新只收起当前确实是 A 的那一份。
          delete noteBodySeq.current[id]
          if (noteBodyChoice.current === id) noteBodyChoice.current = null
          setProjectNoteBody(function (prev) {
            return prev !== null && prev !== undefined && prev.id === id ? null : prev
          })
        },
        loadNoteBody: loadNoteBody,
      }

      /** 累计分页：点一次「加载更多」，窗口多一页，列表随之变长。 */
      var act1 = Object.assign({}, act0, {
        // 便签、组合成员、项目便签的「加载更多」是同一个动作：把窗口加大一页，再按新
        // 窗口重取（服务端对三样东西用的是同一个 limit）。读不排进 act() 的写队伍，但和
        // 写入共用同一个计数：读还没回来时又开始拖动，「忙」不能先灭。
        loadMore: function () {
          windowS.current += PAGE_SIZE
          pending.current += 1
          setBusy(true)
          setError('')
          return load(0).catch(function (f) {
            setError(f.message)
          }).then(function () {
            pending.current -= 1
            setBusy(pending.current > 0)
          })
        },
      })

      var PAGE_ORDER = ['global', 'sources', 'project', 'settings']
      var pageIndex = PAGE_ORDER.indexOf(page)
      var tabs = e('div', { key: 'tabs', className: 'pm-seg', role: 'group', 'aria-label': '记忆面板页', style: { '--pm-tabs': PAGE_ORDER.length } },
        e('span', {
          key: 'pill', className: 'pm-seg__pill', 'aria-hidden': 'true',
          style: { transform: 'translateX(calc(' + String(pageIndex < 0 ? 0 : pageIndex) + ' * (100% + 2px)))' },
        }),
        e('button', {
          key: 'g', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': page === 'global' ? 'true' : 'false',
          onClick: function () { setPage('global') },
        }, '便签'),
        e('button', {
          key: 'src', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': page === 'sources' ? 'true' : 'false',
          onClick: function () { setPage('sources') },
        }, '系统'),
        e('button', {
          key: 'p', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': page === 'project' ? 'true' : 'false',
          onClick: function () { setPage('project') },
        }, '项目'),
        e('button', {
          key: 's', type: 'button', className: 'pm-seg__tab',
          'aria-pressed': page === 'settings' ? 'true' : 'false',
          onClick: function () { setPage('settings') },
        }, '设置'))

      // 四页常驻、只切换显示：编辑中的草稿、展开的组合、滚动位置都留在各自的
      // 组件里，切走再回来不会丢。透视单独占右栏、始终可见——用户要一边改便签
      // 一边看这一轮的提示词，放在同一个页签里就看不到对照。
      var globalBody = data === null ? null : e(GlobalPage, {
        key: 'g', data: data, act: act1, busy: busy, memberBody: memberBody, visible: page === 'global', ease: props.ease,
        hideUnused: settings.hideUnusedNotes === true,
        onHideUnused: function (value) { changeSettings({ hideUnusedNotes: value }) },
        onOpenProject: function () { setPage('project') },
        // 悬停便签时左栏只报「谁被停住了」，亮不亮由右栏决定。
        onFocus: focusOn, onBlur: focusOff,
      })
      var sourceBody = e(SourcePage, {
        key: 'src', session: session.current, busy: busy,
        active: page === 'sources', revision: data === null ? '' : data.revision,
        modeId: data === null ? '' : data.effectiveModeId,
        skills: data === null ? null : data.skills,
        skillsBusy: busy,
        onToggleSkill: act1.toggleSkill,
        onAllSkills: act1.setAllSkills,
        hideUnused: settings.hideUnusedSources === true,
        onHideUnused: function (value) { changeSettings({ hideUnusedSources: value }) },
        // 来源写的是系统提示词本身，不 bump 记忆库版本；写完后让面板重取一次
        // 快照，右栏的预览才会跟着换。
        onChanged: function () { bumpSource(function (value) { return value + 1 }); load(0).catch(function () {}) },
        onFocus: function (row) {
          // 技能项报的是 { skill }，不是来源行；直接包成 { source: { skill } }
          // 会让右栏读不到技能名，悬停高亮就失效了。
          if (row !== null && row !== undefined && typeof row === 'object' && typeof row.skill === 'string') {
            focusOn({ skill: row.skill })
            return
          }
          focusOn({ source: row })
        },
        onBlur: focusOff,
        onJump: function (row) {
          // 先清掉悬停的延时器：hover A 后立刻点 B，A 的 setFocus 不能再抢回去。
          focusOff()
          setFocus({ source: row })
          setJumpToken(function (value) { return value + 1 })
        },
      })
      var projectBody = data === null ? null : e(ProjectPage, {
        key: JSON.stringify([session.current, data.workspace]), data: data, act: act1, busy: busy,
        projectNoteBody: projectNoteBody,
        onNoteBody: function (id, body) {
          // 只替换当前展开的那一条；用户在编辑 A 时展开 B，保存 A 不能把 B 收起。
          setProjectNoteBody(function (prev) {
            return prev !== null && prev !== undefined && prev.id === id ? { id: id, body: body } : prev
          })
        },
        session: session.current, active: page === 'project',
        modeId: data.effectiveModeId || '', sourceRevision: data.sourceRevision || '',
        // 项目页写 AGENTS.md 同样要立刻重取快照：只 bump 计数器的话，右栏
        // 要等 15 秒轮询才发现 sourceRevision 变了，看起来就是“没实时更新”。
        onChanged: function () { bumpSource(function (value) { return value + 1 }); load(0).catch(function () {}) },
        onFocus: function (row) { focusOn({ source: row }) }, onBlur: focusOff,
        // 项目便签悬停：和普通便签一样延迟 150ms，点亮「项目记忆」里属于它的那一段。
        onNoteFocus: function (n) { focusOn({ noteId: n.id, title: n.title, enabled: n.enabled !== false, origin: 'project' }) },
        onNoteBlur: focusOff,
        onJump: function (row) {
          focusOff()
          setFocus({ source: row })
          setJumpToken(function (value) { return value + 1 })
        },
      })
      var settingsBody = e(SettingsPage, {
        key: 's', session: session.current, settings: settings, setSettings: changeSettings,
      })
      var insightBody = e(InsightPage, {
        key: 'i', ctx: props.ctx, session: session.current, modeId: data === null ? undefined : data.effectiveModeId,
        // revision 每次写入都会变：透视靠它自动重取，不用用户点刷新。
        revision: data === null ? '' : data.revision,
        // 系统页的写入只改来源库，单独一个版本号；不带上它，改完系统页右栏不会动。
        sourceRevision: data === null ? '' : data.sourceRevision,
        // 切模型/切沙盒不会改插件 revision，但“发送”里的模型与沙盒段会变。
        hostFingerprint: data === null ? '' : data.hostFingerprint,
        // 项目便签在记忆载荷里；项目变更不必然推进全局 revision，单独带上它。
        projectRevision: data === null || data.project === null || data.project === undefined
          ? ''
          : String((data.project.revisions || {}).notes || '') + ':' + String((data.project.revisions || {}).config || ''),
        jumpToken: jumpToken,
        focus: focus, wide: wide, ease: settings.easeScroll !== false,
      })

      var leftBody
      if (data === null) {
        leftBody = e('div', { key: 'l', className: 'pm-scroll' },
          e('div', { className: 'pm-dim', style: { marginBottom: 8 } }, error === '' ? '读取中…' : '加载失败'),
          Skeleton(),
          Skeleton())
      } else {
        leftBody = e('div', { key: 'pages', style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
          e('div', { key: 'g', style: page === 'global' ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } : { display: 'none' } }, globalBody),
          e('div', { key: 'src', style: page === 'sources' ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } : { display: 'none' } }, sourceBody),
          e('div', { key: 'p', style: page === 'project' ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } : { display: 'none' } }, projectBody),
          e('div', { key: 's', style: page === 'settings' ? { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } : { display: 'none' } }, settingsBody))
      }

      // 面板可能挂在很窄的右侧栏里：窄了就上下排，宽了才并排。
      var left = e('div', {
        key: 'left',
        className: 'pm-col pm-col--left' + (wide ? '' : ' pm-col--stack-left'),
      }, tabs, leftBody)
      var right = e('div', {
        key: 'right',
        className: 'pm-col' + (wide ? '' : ' pm-col--stack-right'),
      }, insightBody)

      return e('div', { ref: boxS, className: 'pm-root' },
        e('div', { key: 'top', className: 'pm-top' },
          e('div', { key: 'brand', className: 'pm-brand' },
            e('span', { key: 'mark', className: 'pm-brand__mark', 'aria-hidden': 'true' }),
            e('div', { key: 'text', className: 'pm-brand__text' },
              e('div', { key: 'name', className: 'pm-brand__name' }, 'Plastic Memories'),
              e('div', { key: 'sub', className: 'pm-brand__sub' }, '便签 · 系统 · 透视'))),
          e('span', {
            key: 'status', className: 'pm-status',
            'data-state': busy ? 'busy' : sync === 'sync' ? 'sync' : 'idle',
            title: '窗口重新聚焦或每 15 秒核对一次磁盘；有变化才整取',
          }, e('i', { 'aria-hidden': 'true' }), busy ? '写入中' : sync === 'sync' ? '核对中' : '自动跟随')),
        e('div', { key: 'irid', className: 'pm-iridescent', 'aria-hidden': 'true' }),
        e('div', { key: 'cols', className: 'pm-cols', style: { flexDirection: wide ? 'row' : 'column' } }, left, right),
        error === '' ? null : e('div', { key: 'err', className: 'pm-toast', role: 'alert' },
          e('span', { key: 'dot', className: 'pm-toast__dot', 'aria-hidden': 'true' }),
          e('div', { key: 'text', className: 'pm-toast__text' }, error),
          e('button', {
            key: 'x', type: 'button', className: 'pm-toast__x', title: '关闭', 'aria-label': '关闭提示',
            onClick: function () { setError('') },
          }, '×')))
    }

    /** 侧栏图标：一张便签卡片，描边走紫到薄荷的塑料渐变。 */
    function Icon(props) {
      var size = props.size || 16
      return e('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        e('defs', { key: 'd' },
          e('linearGradient', {
            id: 'pm-ico-grad', x1: '0', y1: '0', x2: '16', y2: '16', gradientUnits: 'userSpaceOnUse',
          },
            e('stop', { key: 'a', offset: '0', stopColor: '#7c5cff' }),
            e('stop', { key: 'b', offset: '1', stopColor: '#2ee6b8' }))),
        e('rect', { key: 'r', x: 2.5, y: 3, width: 11, height: 10, rx: 2.5, stroke: 'url(#pm-ico-grad)', strokeWidth: 1.5 }),
        e('path', { key: 'l1', d: 'M5.5 6.4h5', stroke: 'url(#pm-ico-grad)' }),
        e('path', { key: 'l2', d: 'M5.5 9.1h3', stroke: 'url(#pm-ico-grad)' }),
        e('circle', { key: 'c', cx: 11.3, cy: 11.2, r: 1.4, fill: '#2ee6b8', stroke: 'none' }))
    }

    /**
     * 把面板挂到宿主已有的槽里。
     *
     * 左栏那一对（`sidebar.panellist` 加 `main`）是 DSH 自带的入口，原样保留。
     * 右侧栏另有两套：宿主自己的 `sidebarRightTabs`，和装了 Better Sidebar 之后
     * 它的 `ctx.betterSidebar`。两个都试，谁在场用谁；任一不存在不会拖垮另一个。
     */
    function apply(ctx) {
      // 样式表先挂上：面板一出现就该是有颜色的，不经过一帧无样式的闪烁。
      ensureStyles()
      panelCtx = ctx
      // 必须走 slots.inject：sidebar.panellist 由 client-ui-sidebar 的
      // 'sidebar.panel.icon' 工厂声明（宿主契约 slots.ts:53 的 declaredBy 原文：
      // "it exists while that definition is registered"）。直接 register 在声明之前
      // 调用就会被拒绝，控制台留下
      //   deepseek-plastic-memories failed: slot "sidebar.panellist" is not declared
      // 面板也就不出现。inject 会把注册推迟到槽真正存在之后，并在它消失时撤销。
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 40,
        label: '记忆',
      }, MemoryNavIcon))

      // main 是 keyed 槽，同样可能在装载顺序上晚于本插件。
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, MemoryPanel))

      registerNativeRightbar(ctx)
      registerBetterSidebar(ctx)
    }

    /**
     * 两套右侧栏各用一个名字，不能共用。
     *
     * Better Sidebar 会把第三方页签再登记进宿主的原生注册表一次（它自己的
     * registerNativeSurface.sync 遍历 service.getTabs() 逐个 register）。两边
     * 同名就会撞 `sidebarRight: tab kind "..." is already registered`。
     */
    var NATIVE_TAB_ID = PANEL_ID
    var BETTER_TAB_ID = PANEL_ID + ':panel'

    /**
     * 宿主自己的右侧栏页签。
     *
     * 页签登记用的 id 必须和 `sidebar.right.pane.tab` 槽的 key 一致，否则槽里
     * 找不到内容，页签点开是空面板。没有这个服务时静默跳过。
     *
     * 只在不装 Better Sidebar 时登记：它在场时会替本页签做一次镜像注册并给出
     * 自己的「开始」页卡片，这里再登记一次会撞名，也会让入口出现两份。
     */
    function registerNativeRightbar(ctx) {
      try {
        ctx.inject?.(['sidebarRightTabs'], function (child) {
          child.effect(function () {
            var better = typeof child.get === 'function' ? child.get('betterSidebar') : undefined
            if (better !== undefined && better !== null && typeof better.registerTab === 'function') {
              return function () {}
            }
            var disposeType = child.sidebarRightTabs.register({
              id: NATIVE_TAB_ID,
              kind: NATIVE_TAB_ID,
              title: function () { return '记忆' },
              guide: [{ id: NATIVE_TAB_ID, order: 40, title: function () { return '记忆' }, description: function () { return '按会话管理的可塑性记忆' } }],
            })
            var disposeSlot = child.slots.inject('sidebar.right.pane.tab', function () {
              return child.slots.register({
                name: 'sidebar.right.pane.tab',
                key: NATIVE_TAB_ID,
              }, NativeMemoryTab)
            })
            return function () {
              disposeSlot()
              disposeType()
            }
          }, 'deepseek-plastic-memories: native right sidebar tab')
        })
      } catch (_) { /* 没有原生右侧栏就保留左栏入口 */ }
    }

    /**
     * Better Sidebar：它自己的页签服务，注册后出现在右侧栏或底部工作台。
     *
     * 与原生入口并存但不同 kind；它能拿到时就是用户点得到的那个入口。
     * 拿不到时什么也不做。
     */
    function registerBetterSidebar(ctx) {
      try {
        ctx.inject?.(['betterSidebar'], function (child) {
          child.effect(function () {
            var service = child.betterSidebar ?? (typeof child.get === 'function' ? child.get('betterSidebar') : undefined)
            if (!service || typeof service.registerTab !== 'function') return function () {}
            var dispose = service.registerTab({
              id: BETTER_TAB_ID,
              title: function () { return '记忆' },
              description: function () { return '按会话管理的可塑性记忆' },
              order: 40,
              single: true,
              component: function (props) {
                return e(Panel, { ctx: panelCtx, sessionId: props && props.scope ? props.scope.sessionId : undefined })
              },
            })
            return function () { dispose() }
          }, 'deepseek-plastic-memories: better sidebar tab')
        })
      } catch (_) { /* 没有 Better Sidebar 就保留原生入口 */ }
    }

    /**
     * 客户端插件同样要声明用到的服务。
     *
     * 宿主拒绝交出未声明的服务（`cannot get property "slots" without inject`），
     * 缺这一项插件在浏览器里会直接不激活，面板也就不会出现。
     */
    var clientInject = ['slots']

    /** 侧栏条目的图标。 */
    function MemoryNavIcon() { return e(Icon) }

    /** 主区面板；把宿主上下文交给面板，便于读取当前会话。 */
    var panelCtx = null
    function MemoryPanel() { return e(Panel, { ctx: panelCtx }) }

    /**
     * 宿主右侧栏里的面板内容。
     *
     * 右侧栏的每个页签都属于某个会话，宿主会把那个会话的 id 作为 `sessionId`
     * 传进来。原样交给面板，面板就不用自己再去猜当前是哪个会话。
     */
    function NativeMemoryTab(props) { return e(Panel, { ctx: panelCtx, sessionId: props && props.sessionId }) }

    // 加载器读的是 module.exports，而不是 factory 的返回值；
    // 这也是宿主自带客户端插件（如 sidebar）的写法。
    exports.apply = apply
    exports.inject = clientInject
    exports.Panel = Panel
    exports.Icon = Icon
    exports.PANEL_ID = PANEL_ID
    // 纯函数，导出只为能直接测拖动落点的算术和窗口重取的拼页。
    exports.slotIndex = slotIndex
    exports.landsAt = landsAt
    exports.edgeScroll = edgeScroll
    exports.readWindow = readWindow
    return module.exports
  },
  meta: function () { return { stylesheets: {} } },
})
