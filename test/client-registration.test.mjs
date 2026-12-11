// 客户端注册契约：三条落点各自出现在正确的槽里，且原生/Better 两种右栏
// 不会用同一个 kind 互相踩。
//
// client.js 是给浏览器加载器用的模块，入口是 window.__ModuleLoader__.load({
// factory })。这里用一个最小模拟器把它跑起来，再喂一个假的 ctx 观察注册行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = await readFile(join(HERE, '..', 'client.js'), 'utf8')

/** 把 client.js 载入到一个假加载器里，返回它的 module.exports。 */
function loadClient() {
  let registration
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(value) { registration = value },
      },
      location: { href: 'http://localhost/' },
    },
    URL,
    URLSearchParams,
    fetch() { throw new Error('not used in this test') },
    console,
  }
  // client.js 读的是 window 与 URL/URLSearchParams；用 Function 给它一个私有作用域，
  // 避免污染真实全局。
  const fn = new Function('window', 'URL', 'URLSearchParams', 'fetch', 'console', SOURCE)
  fn(sandbox.window, sandbox.URL, sandbox.URLSearchParams, sandbox.fetch, sandbox.console)
  assert.ok(registration, 'client.js 应当调用 __ModuleLoader__.load')
  assert.equal(registration.id, 'deepseek-plastic-memories')
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, () => {}],
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    Fragment: 'fragment',
  }
  // 下拉菜单用 react-dom 的 createPortal 挂到 body；这里只需要一个形状正确的替身。
  const ReactDOM = { createPortal: (node) => node }
  return registration.factory((name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error('unexpected require: ' + name)
  })
}

/**
 * 造一个假 ctx。
 *
 * `available` 决定哪些可选服务存在：'betterSidebar' / 'sidebarRightTabs'。
 * slotRegistrations 记录 `slots.register` 收到的每一项，供断言使用。
 */
function fakeCtx(available) {
  const slotRegistrations = []
  const injected = []
  const provided = {}
  for (const name of available) provided[name] = true

  function makeCtx(services) {
    const ctx = {
      get(name) { return services[name] },
      inject(names, callback) {
        injected.push(names)
        // 只在这批服务都在场时才跑回调，模拟真实 inject 的等待语义。
        if (!names.every((n) => services[n] !== undefined)) return () => {}
        const child = makeCtx(services)
        const dispose = callback(child)
        return typeof dispose === 'function' ? dispose : () => {}
      },
      effect(callback) { const d = callback(); return typeof d === 'function' ? d : () => {} },
      slots: {
        inject(name, callback) {
          const dispose = callback()
          return typeof dispose === 'function' ? dispose : () => {}
        },
        register(spec, component) {
          slotRegistrations.push({ spec, component })
          return () => {}
        },
      },
      sidebarRightTabs: services.sidebarRightTabs,
      betterSidebar: services.betterSidebar,
    }
    return ctx
  }

  const services = {}
  if (available.includes('sidebarRightTabs')) {
    services.sidebarRightTabs = {
      registered: [],
      register(definition) { services.sidebarRightTabs.registered.push(definition); return () => {} },
    }
  }
  if (available.includes('betterSidebar')) {
    services.betterSidebar = {
      registered: [],
      registerTab(descriptor) { services.betterSidebar.registered.push(descriptor); return () => {} },
    }
  }
  return { ctx: makeCtx(services), services, slotRegistrations, injected }
}

test('左栏两个入口在任何环境下都注册', () => {
  const client = loadClient()
  const { ctx, slotRegistrations } = fakeCtx([])
  client.apply(ctx)
  const names = slotRegistrations.map((r) => r.spec.name)
  assert.deepEqual(names.sort(), ['main', 'sidebar.panellist'])
  const nav = slotRegistrations.find((r) => r.spec.name === 'sidebar.panellist')
  assert.equal(nav.spec.id, client.PANEL_ID)
  assert.equal(nav.spec.label, '记忆')
  const main = slotRegistrations.find((r) => r.spec.name === 'main')
  assert.equal(main.spec.key, client.PANEL_ID)
})

test('只有原生右侧栏时，注册原生页签与内容槽', () => {
  const client = loadClient()
  const { ctx, services, slotRegistrations } = fakeCtx(['sidebarRightTabs'])
  client.apply(ctx)
  assert.equal(services.sidebarRightTabs.registered.length, 1, '应登记一种原生页签')
  const def = services.sidebarRightTabs.registered[0]
  assert.equal(def.kind, client.PANEL_ID)
  assert.equal(def.guide.length, 1, '没有 Better Sidebar 时要给出指南卡片')
  const pane = slotRegistrations.find((r) => r.spec.name === 'sidebar.right.pane.tab')
  assert.ok(pane, '应注册 sidebar.right.pane.tab')
  assert.equal(pane.spec.key, def.id, '槽的 key 必须是页签实现的 id')
})

test('只有 Better Sidebar 时，注册它的页签，且不动原生注册表', () => {
  const client = loadClient()
  const { ctx, services, slotRegistrations } = fakeCtx(['betterSidebar'])
  client.apply(ctx)
  assert.equal(services.betterSidebar.registered.length, 1, '应登记一个 Better Sidebar 页签')
  const tab = services.betterSidebar.registered[0]
  assert.equal(tab.id, client.PANEL_ID + ':panel')
  assert.equal(typeof tab.component, 'function')
  assert.equal(slotRegistrations.filter((r) => r.spec.name === 'sidebar.right.pane.tab').length, 0,
    'Better Sidebar 自己会把页签镜像进原生表，本插件不该再注册一份')
})

test('两个右侧栏都在场时，kind 不冲突：原生让路，只留 Better Sidebar 一份', () => {
  const client = loadClient()
  const { ctx, services, slotRegistrations } = fakeCtx(['sidebarRightTabs', 'betterSidebar'])
  client.apply(ctx)
  assert.equal(services.betterSidebar.registered.length, 1)
  assert.equal(services.sidebarRightTabs.registered.length, 0,
    'Better Sidebar 在场时原生注册必须让路，否则同一 kind 会重复注册')
  assert.equal(services.betterSidebar.registered[0].id, client.PANEL_ID + ':panel')
  assert.notEqual(services.betterSidebar.registered[0].id, client.PANEL_ID,
    'Better Sidebar 的 id 必须与原生 id 不同')
})

test('页签组件把 scope.sessionId 透给面板', () => {
  const client = loadClient()
  const { ctx, services } = fakeCtx(['betterSidebar'])
  client.apply(ctx)
  const tab = services.betterSidebar.registered[0]
  const rendered = tab.component({ scope: { sessionId: 'session-42' } })
  assert.equal(rendered.props.sessionId, 'session-42')
})

// 交互契约的结构性守卫：这些行为在真实浏览器里由 GUI 验证覆盖，这里只确认
// 源码里确实存在对应的实现，防止以后被误删。
test('编辑态、保存按钮、拖拽禁用与顺序动作都在源码里', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  // 编辑时按钮显示「保存」，非编辑时显示「编辑」。
  assert.ok(/editing \? '保存' : '编辑'/.test(src), '编辑按钮在编辑时显示保存')
  // 编辑时整行不可拖：把手在按下那一刻就直接返回，不进入拖动。
  assert.ok(/if \(editing \|\| props\.merging === true\) return/.test(src), '编辑时禁止拖拽')
  // 拖动走鼠标事件，不再用 HTML5 draggable：幽灵图和真实落点差一行的问题
  // 就出在那条路上，改回 draggable 等于把 bug 带回来。
  assert.ok(!/draggable: true/.test(src), '不再使用 HTML5 拖放（draggable）')
  // 唯一编辑者：换一条前先确认放弃未保存的草稿。
  assert.ok(/修改尚未保存/.test(src), '切换编辑对象前提示未保存')
  // 换位只有一个入口、一个路由。
  assert.ok(/call\('\/plastic-memories\/move'/.test(src), '顺序动作调用 move 路由')
  // 组合成员默认折叠；成员直接用快照里的那一份，不在组件里另存（另存的那份写入之后不刷新）。
  assert.ok(/opened \? \(g\.members \|\| \[\]\) : \[\]/.test(src), '组合成员默认折叠')
  // 新建后从第一页重取，新便签在顶部可见。
  assert.ok(/function act\(fn, reloadFrom, keepOnError, keepReceipt\)/.test(src), 'act 支持指定重取起点与失败保留')
})

// 落点口径：面板只说「放在哪一行的前面 / 后面」，再也不会把「最后一行的下半」
// 说成「移到整个列表末尾」——面板一页只装几行，那样便签会跑到没加载的行后面，
// 从眼前消失。
test('拖动只表达「放在某一行旁边」，不再有「移到末尾」', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/id: move\.id, side: move\.side, targetId: move\.targetId, targetKind: move\.targetKind/.test(src), '换位请求带 side 与目标行')
  for (const gone of ['beforeId', 'beforeKind', 'moveNote', 'moveGroup', 'dropTop', 'dropGroup', 'dropMember', 'data-drop-kind', 'elementFromPoint']) {
    assert.ok(!src.includes(gone), '不再出现旧落点机制的 ' + gone)
  }
  assert.ok(/function beginDrag/.test(src), '只有一个拖动入口')
  assert.ok(/beginDrag\(\{ kind: 'group', id: g\.id, groupId: null, used: g\.used === true, policy: g\.policy \|\| 'prefix' \}, ev\)/.test(src), '组合标头拖的是整块组合，并带上激活档位与前缀/后缀档')
  assert.ok(/beginDrag\(\{ kind: 'note', id: row\.id, groupId: null, used: row\.used === true, policy: row\.policy \|\| 'prefix' \}, ev\)/.test(src), '散装便签拖动也带激活档位与前缀/后缀档')
})

test('已激活便签上浮，拖动只在同档内换位', async () => {
  assert.match(SOURCE, /return \(b\.used === true \? 1 : 0\) - \(a\.used === true \? 1 : 0\)\s*\n\s*\|\| \(ap === 'suffix'/, '启用档整体排在禁用档之前，后缀也能上浮')
  assert.ok(/\(b\.used === true \? 1 : 0\) - \(a\.used === true \? 1 : 0\)/.test(SOURCE), '排序把 used 放在序号之前')
  assert.ok(/"data-used": row\.used === true \? 'true' : 'false'/.test(SOURCE), '便签行带激活档位')
  assert.ok(/node\.getAttribute\('data-used'\) !== \(item\.used === true \? 'true' : 'false'\)/.test(SOURCE), '拖动作用域过滤到同一档')
  assert.ok(/nodePolicy !== \(item\.policy \|\| 'prefix'\)/.test(SOURCE), '拖动作用域也过滤前缀/后缀，避免跨块弹回')
  assert.ok(/"data-policy": g\.policy \|\| 'prefix'/.test(SOURCE), '组合行带前缀/后缀档')
})

test('技能开关已迁到系统页，便签页不再渲染', async () => {
  assert.ok(/function SkillsBlock\(props\)/.test(SOURCE), '系统页有独立技能块')
  assert.ok(/e\(SkillsBlock, \{/.test(SOURCE), '系统页真正挂载技能块')
  assert.ok(!/skillsBlock/.test(SOURCE), '便签页不再保留旧技能块变量')
  assert.ok(!/var skillOn/.test(SOURCE), '技能计数只在系统页计算')
  assert.ok(/focusOn\(\{ skill: row\.skill \}\)/.test(SOURCE), '技能悬停传的是技能名，不再包成 source')
})

test('项目 AGENTS.md 卡片默认只留标题，保存或取消后回到折叠态', async () => {
  assert.ok(/compact: true,/.test(SOURCE), '项目页给来源行传紧凑模式')
  assert.ok(/!compact \|\| expanded[\s\S]{0,40}\? e\('div', \{ key: 'meta'/.test(SOURCE), '折叠态不渲染元信息与路径')
  assert.ok(/!compact \|\| expanded[\s\S]{0,40}\? e\(OriginBadge/.test(SOURCE), '折叠态不渲染来源徽标，只剩标题')
  assert.ok(/\.pm-memo\.is-compact \{ padding: 4px 8px;/.test(SOURCE), '紧凑模式压低上下留白')
  const begins = SOURCE.match(/function begin\(row\) \{[\s\S]*?\n      \}/g) ?? []
  assert.ok(begins.length >= 2)
  assert.ok(begins.every(block => !block.includes('setOpen(row.key)')), '改写入口不再顺手展开正文')
  assert.ok(/onCancel: function \(\) \{ setEditing\(''\); setOpen\(''\) \}/.test(SOURCE), '收起会同时关闭展开态')
  assert.match(SOURCE, /setEditing\(function \(current\) \{ return current === row\.key \? '' : current \}\)/, '保存成功后只收起发起保存的那一行')
  assert.match(SOURCE, /setOpen\(function \(current\) \{ return current === row\.key \? '' : current \}\)/, '保存成功后只收起发起保存的那一行')
  assert.ok(/onClick: props\.busy \? undefined : function/.test(SOURCE), '保存中不允许点标题折叠')
  assert.ok(/onClick: compact && expanded !== true && props\.busy !== true/.test(SOURCE), '折叠态整张纸可点，箭头与留白也打不开的 bug')
  assert.ok(/event\.stopPropagation\(\)/.test(SOURCE), '标题点击要阻止冒泡，避免整卡再切一次把它重新收起')
  assert.ok(SOURCE.includes("expanded ? '收起' : '展开'"), '折叠/展开要有常驻文字提示，不能只靠 6px 箭头')
  assert.ok(/key: 'c', small: true, variant: 'ghost', disabled: props\.busy/.test(SOURCE), '保存中不允许取消')
})

test('项目记忆开关与待审约束在项目页可见', async () => {
  assert.ok(SOURCE.includes("'项目记忆开关'"), '项目页有项目记忆开关')
  assert.ok(/act\.setProjectSettings\(\{ retroEnabled: !retroOn \}\)/.test(SOURCE), '开关写回项目配置')
  assert.ok(/var retroCard = e\('section'/.test(SOURCE), '项目记忆开关始终渲染，总开关关闭或缺文件时也不能藏起来')
  assert.ok(/p\.enabled !== true\) return e\('div'[\s\S]*?\[head, retroCard, agentsCard\]/.test(SOURCE), '总开关关闭时仍带项目记忆开关')
  assert.ok(SOURCE.includes('openProjectMemory'), '项目关闭时点项目记忆开关会先开项目管理')
  assert.ok(SOURCE.includes('关闭：不把任何项目便签注入本轮上下文'), '关闭态说明不注入')
  assert.ok(/if \(expected\) payload\.expectedRevision = expected/.test(SOURCE), '空 revision 不能被当成期望版本，否则首次打开必冲突')
  assert.ok(/n\.status === 'draft' \? n\.review : null/.test(SOURCE), '待审约束也带完整正文')
  assert.ok(SOURCE.includes("'待审约束正文'"), '约束草稿有独立的待审标题')
})

test('手动新建约束不强制代码位置，只校验填进来的格式', async () => {
  assert.ok(!SOURCE.includes('请填写至少一处代码引用'))
  assert.ok(SOURCE.includes('代码位置（可选）'), '输入框写明可选')
  assert.ok(/refs\.some\(function \(ref\) \{ return !ref \}\)/.test(SOURCE), '留空放行，填错才拦')
  assert.ok(/if \(draft\.kind !== 'goal' && refs\.some/.test(SOURCE))
})

// 落点的算术是纯函数，直接测：指针的纵坐标落在哪两条行中线之间，就是哪条缝。
test('slotIndex：指针落在哪两条中线之间就是哪条缝', () => {
  const { slotIndex } = loadClient()
  const mids = [10, 30, 50]
  assert.equal(slotIndex(mids, 0), 0, '第一行中线之上：插到第一行前面')
  assert.equal(slotIndex(mids, 9.9), 0)
  assert.equal(slotIndex(mids, 10), 1, '压在中线上算下半：插到它后面')
  assert.equal(slotIndex(mids, 29.9), 1, '行与行之间的空白归下面那条缝')
  assert.equal(slotIndex(mids, 50), 3, '最后一行中线之下：插到最后一行后面')
  assert.equal(slotIndex(mids, 999), 3)
  assert.equal(slotIndex([], 5), 0, '没有行也没有缝')
})

// 「插回原来那条缝」必须被认出来：那不是移动，不发请求也不画线。
test('landsAt：放回原位的那条缝不算移动', () => {
  const { landsAt } = loadClient()
  // 三行 [0,1,2]，被拖的在第 from 行，放到「第 index 行前面」。
  const stays = (from, index) => landsAt(index, from) === from
  assert.deepEqual([0, 1, 2, 3].map((index) => stays(0, index)), [true, true, false, false], '第一行：自己上下两格都是原位')
  assert.deepEqual([0, 1, 2, 3].map((index) => stays(1, index)), [false, true, true, false], '中间一行：跨过任意一个邻居才算移动')
  assert.deepEqual([0, 1, 2, 3].map((index) => stays(2, index)), [false, false, true, true], '最后一行')
})

// 拖到列表边缘要自己滚：指针进了滚动容器上/下 28px 的带内就按帧滚，离边越近越快。
test('edgeScroll：指针在边缘带内才滚，离边越近越快，不在容器里不滚', () => {
  const { edgeScroll } = loadClient()
  const rect = { top: 100, bottom: 500 }
  assert.deepEqual(edgeScroll(rect, 300, 28), { dir: 0, ratio: 0 }, '正中间不滚')
  assert.deepEqual(edgeScroll(rect, 128.1, 28), { dir: 0, ratio: 0 }, '带的内沿之外不滚')
  assert.deepEqual(edgeScroll(rect, 99, 28), { dir: 0, ratio: 0 }, '指针不在容器里不滚')
  assert.deepEqual(edgeScroll(rect, 501, 28), { dir: 0, ratio: 0 })
  const top = edgeScroll(rect, 114, 28)
  assert.equal(top.dir, -1, '上边缘带内向上滚')
  assert.ok(Math.abs(top.ratio - 0.5) < 1e-9, '带的正中间：一半速度')
  assert.equal(edgeScroll(rect, 100, 28).ratio, 1, '贴着容器上边：全速')
  const bottom = edgeScroll(rect, 486, 28)
  assert.equal(bottom.dir, 1, '下边缘带内向下滚')
  assert.ok(Math.abs(bottom.ratio - 0.5) < 1e-9)
  assert.equal(edgeScroll(rect, 500, 28).ratio, 1, '贴着容器下边：全速')
})

// 边缘自动滚动的接线：按下时找到滚动容器，带内按帧滚并用指针的新位置重算落点，松手取消。
test('拖动到边缘自动滚动：按帧滚、重算落点、松手取消', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/scrollBox\.current = scrollParentOf\(root\.current\)/.test(src), '按下把手时找到滚动容器')
  assert.ok(/window\.requestAnimationFrame\(scrollTick\)/.test(src), '按帧滚动')
  assert.ok(/box\.scrollTop = before \+ scroll\.dir/.test(src), '真的在滚容器')
  assert.ok(/applyTarget\(slotAt\(session\.item, lastY\.current, lastX\.current\)\)\s*ensureScrolling\(\)/.test(src), '滚完按指针的新位置重算落点并继续')
  assert.ok(/window\.cancelAnimationFrame\(frame\.current\)/.test(src), '松手时取消滚动帧')
})

// 交互契约的结构性守卫（第二部分）：合并模式与双栏。
test('合并独立成模式，拖动只负责换位', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/merge === null \? '合并' : '保存'/.test(src), '合并 / 保存按钮')
  assert.ok(/disabled: merge !== null && pickedCount < 2/.test(src), '不足两项时保存禁用')
  assert.ok(/function finishMerge\(\)/.test(src), '保存时提交选中项')
  assert.ok(/act\.merge\(/.test(src), '合并走 group 的 merge 动作')
  // 组内拖动只认本组展开的成员行：指针移到别的行上也不构成落点，改变成员关系
  // 只能走「合并」。
  assert.ok(/block\.querySelectorAll\('\[data-item="member"\]'\)/.test(src), '成员拖动只量本组的成员行')
  assert.ok(/if \(item\.groupId === null\) \{\s*nodes = box\.querySelectorAll\('\[data-item="note"\], \[data-item="group"\]'\)/.test(src), '顶层拖动把组合与便签各算一行')
  // 跨列表的拖动在面板里不存在：把手只按「顶层」或「本组内」发起。
  assert.ok(/beginDrag\(\{ kind: 'note', id: id, groupId: g\.id \}, ev\)/.test(src), '成员把手带着组 id')
})

test('双栏：左栏便签/项目管理，右栏透视常驻', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/ResizeObserver/.test(src), '按容器宽度决定并排还是叠放')
  assert.ok(/InsightPage/.test(src), '右栏常驻透视')
  // 页签只剩两个：透视不再是第三个页签。
  assert.ok(!/'透视'\s*\]/.test(src), '透视不再作为页签出现')
})

// 便签与组合的悬停：不再弹预览浮层，改为在透视里点亮它落在载荷中的那一段。
test('便签与组合的悬停不再产生预览，而是在透视侧高亮对应字段', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(!src.includes("call('/plastic-memories/preview'"), '便签不再请求悬停预览')
  assert.ok(!/data-hover-trigger/.test(src), '便签行上没有预览触发器')
  // 技能行的预览也去掉了：悬停只负责在目录里点亮那一条。浮层会盖住刚亮起来的正文。
  assert.ok(!src.includes('data-hover-card'), '不再有悬停浮层')
  assert.ok(!/useHoverPreview|useSkillPreview/.test(src), '浮层与取内容的时序都删掉了')
  assert.ok(!src.includes('/plastic-memories/skill-preview'), '不再请求技能正文预览')
  assert.ok(/function segmentText\(text, ranges, litOf/.test(src), '载荷按宿主给的位置切成一整段一个框')
  assert.ok(/text\.slice\(start, end\)/.test(src), '每段正文按宿主给的位置切')
  assert.ok(/focus\.noteId === span\.id \|\| \(focus\.groupId !== undefined && focus\.groupId === span\.group\)/.test(src), '便签按 id 点亮，组合按成员所属点亮')
  assert.ok(/'data-lit': block\.lit \? 'true' : undefined/.test(src), '命中的整段带外框高亮，不再只染文字')
  assert.ok(/onMouseEnter: function \(\) \{ props\.onFocus\(\{ groupId: g\.id, name: g\.name, origin: 'global' \}\) \}/.test(src), '悬停组合标头点亮整个组合')
  assert.ok(/props\.wide !== true && props\.focus\?\.skill === undefined && sourceFocus === null\) return/.test(src),
    '上下叠放时便签不自动滚动，免得把正被悬停的那一行推出视口；技能行、系统段与目录分属两个滚动容器，照滚')
})

test('悬停不再在载荷上方加一行「高亮：…」的文字', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  // 那一行随指针出现、消失，会把下面的正文整体推上推下：扫过一列便签就像在闪。
  assert.ok(!src.includes("'高亮：'"), '不再输出「高亮：」说明文字')
  assert.ok(!/function focusNote/.test(src), '不再有悬停说明函数')
  assert.ok(!/markNote/.test(src), '配套的样式也删掉了')
  assert.ok(/data-mark/.test(src), '高亮仍然落在载荷里对应的那几段字上')
})

// 透视不再只有系统提示词：AGENTS.md、技能目录、别的插件挂的消息与工具声明各占一个
// 容器，按请求里的先后拼起来。
test('透视按顺序拼接系统提示词之外的每一个部分', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/function partCard/.test(src), '每一部分有一个容器的外壳')
  assert.ok(/snap\.parts/.test(src), '渲染宿主回报的那些部分')
  assert.ok(/工具声明/.test(src), '工具声明单独成块')
  assert.ok(/运行时上下文/.test(src), '运行时上下文排在最后')
  assert.ok(/系统提示词/.test(src), '系统提示词自己也是一块')
})

test('技能目录按当前开关重算，悬停技能行点亮目录里那一条', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/function catalogCard/.test(src), '目录自己一个容器')
  assert.ok(/按当前开关重算/.test(src), '说明它是重算的，不是上一次实发的那份')
  assert.ok(/catalog\.removed/.test(src) && /catalog\.added/.test(src), '开关一拨就能说出少了/多了哪一个')
  assert.ok(/sentRow === null\s*\?\s*null/.test(src), '没实发过就不给「上次实发」按钮')
  assert.ok(/lightsSkill\(entry\.name\)/.test(src), '目录行按技能名点亮')
  assert.ok(/props\.onFocus\(\{ skill: name \}\)/.test(src), '技能行悬停上报技能名')
  assert.ok(/focus\.skill !== undefined/.test(src), '透视认得技能这一种悬停目标')
})

test('便签计数器按过滤后真正显示的便签数算', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  // 一个组合在列表里只占一行，但成员也是加载出来的便签；隐藏未使用时又只该数
  // 过滤后还能看到的那些，否则会出现「已加载 8」但列表只剩 3 行。
  assert.ok(/loaded \+= shownMembers/.test(src) && /var shownMembers = \(top\[li\]\.g\.members \|\| \[\]\)\.length/.test(src),
    '按过滤后的列表数便签（散装 + 组合成员）')
  assert.ok(/'便签（已加载 ' \+ loaded \+ ' \/ ' \+ d\.notes\.total/.test(src),
    '分子是实际显示的便签数，分母是便签总数')
  assert.ok(/hiddenNotes \+= item\.kind === 'note' \? 1 : \(item\.g\.members \|\| \[\]\)\.length/.test(src),
    '隐藏数也按便签算')
  assert.ok(!/\binGroups\b/.test(src), '不再数过滤前的组合成员')
})

test('写操作排队出发，不再依赖失效的去重开关', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/var run = writes\.current\.then\(function \(\) \{ return fn\(\) \}\)/.test(src), '下一次写排在上一次写之后')
  for (const gone of ['dedupe', 'busyRef', 'act.combine']) {
    assert.ok(!src.includes(gone), '不再出现 ' + gone)
  }
})

// 透视自动跟随：不给用户「刷新」「看注入载荷」两个按钮。
test('透视自动跟随，没有手动刷新按钮', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(!/'看注入载荷'/.test(src), '不再要求手点「看注入载荷」')
  assert.ok(!/style: S\.btn, onClick: function \(\) \{ load\(\) \}/.test(src), '不再有「刷新」按钮')
  assert.ok(/props\.revision/.test(src), '靠 revision 变化重取')
  assert.ok(/自动跟随/.test(src), '界面上说明会自动跟随')
})

// 自动生成便签已移除：不再有开关、队列和轮询。
test('自动生成便签与生成队列已移除', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(!src.includes("title: '自动生成'"), '不再渲染自动生成块')
  assert.ok(!src.includes('act0.queue('), '不再轮询生成队列')
  assert.ok(!src.includes('setGeneration'), '不再写生成配置')
  assert.ok(!src.includes('每轮结束后自动生成便签'), '模型说明里也不再有自动生成')
})

// 面板空闲时跟随磁盘：只问版本号，变了才整取。这一段把 15 秒、聚焦、可见三条
// 触发路径和「隐藏时跳过」都钉住，免得以后把它改成整取快照或忘了清理监听。
test('空闲跟随磁盘：15 秒/聚焦/可见时核对 revision，变了才重取', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/setInterval\(check, 15000\)/.test(src), '15 秒一次轻量核对')
  assert.ok(/window\.addEventListener\('focus', check\)/.test(src), '窗口重新聚焦补一次')
  assert.ok(/document\.addEventListener\('visibilitychange', check\)/.test(src), '页签重新可见补一次')
  assert.ok(/document\.visibilityState === 'hidden'/.test(src), '页面隐藏时跳过')
  assert.ok(/call\('\/plastic-memories\/revision', \{ session: session\.current \}\)/.test(src), '只问版本号')
  assert.ok(/p\.revision !== revRef\.current/.test(src), '版本没变就不重取')
  assert.ok(/if \(changed\) load\(0\)/.test(src), '变了才整取第一页')
  assert.ok(/setSync\('sync'\)/.test(src) && /setSync\('idle'\)/.test(src), '核对时显示同步状态')
  assert.ok(/removeEventListener\('focus', check\)/.test(src), '卸载时移除聚焦监听')
})

test('revision 变化时，已经展开的便签正文不能继续显示旧缓存', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/rev: d\.revision/.test(src), '每行拿到当前 revision')
  assert.ok(/revRef\.current === props\.rev/.test(src), '只在新 revision 到来时失效')
  assert.ok(/setBody\(null\)[\s\S]{0,240}props\.loadBody\(row\.id\)/.test(src), '展开中的正文重新取一次')
})

// v1.9.0 的视觉层是样式表，不是散落的内联颜色：令牌、渐变、关键帧与降级开关
// 都集中在 CSS 里，React 侧只切 data-* 和类名。
test('塑料感视觉：标志色令牌、动效关键帧与 reduced-motion 降级都在样式表里', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  for (const token of ['--pm-violet: #7c5cff', '--pm-cyan: #35c6f4', '--pm-mint: #22d3a5', '--pm-amber: #f5a524', '--pm-magenta: #f45bc8']) {
    assert.ok(src.includes(token), '缺少标志色 ' + token)
  }
  assert.ok(/--pm-sheen: linear-gradient\(100deg, #7c5cff 0%, #35c6f4 46%, #2ee6b8 100%\)/.test(src), '品牌渐变')
  for (const name of ['pm-rise', 'pm-pulse', 'pm-shimmer', 'pm-sweep']) {
    assert.ok(src.includes('@keyframes ' + name), '缺少关键帧 ' + name)
  }
  assert.ok(/@media \(prefers-reduced-motion: reduce\)/.test(src), '尊重减少动态')
  assert.ok(/animation: none !important; transition: none !important/.test(src), '降级时关掉动画与过渡')
  assert.ok(/function ensureStyles\(\)/.test(src) && /STYLE_ID/.test(src), '样式表只挂一份')
})

test('剖面彩条不重复抢焦点；目录默认收口，可展开', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  // 彩条用 span 做纯视觉总览，键盘与读屏只走下面那排图例。
  assert.ok(/className: 'pm-profile__seg', 'data-tone': seg\.tone,\s*'aria-hidden': 'true'/.test(src), '彩条段不进入可访问树')
  assert.ok(!/'aria-label': seg\.label/.test(src), '彩条不再各带一个重复标签')
  assert.ok(/className: 'pm-legend'/.test(src), '图例仍是可聚焦按钮')
  // 技能目录默认只露 132px，底部渐变收口，按钮展开。
  assert.ok(/\.pm-clamp \{/.test(src) && /max-height: 132px/.test(src), '目录默认限高')
  assert.ok(/className: 'pm-clamp' \+ \(clampOpen \? ' is-open' : ''\)/.test(src), '展开或悬停命中时去掉限高')
  assert.ok(/'展开全部 ' \+ catalog\.count \+ ' 条'/.test(src), '有明确的展开入口')
  // 页签是分段按钮，不再冒充宿主 tab，避免宿主给 [role=tab] 加指示器。
  assert.ok(/role: 'group', 'aria-label': '记忆面板页'/.test(src), '页签容器用 group')
  assert.ok(/aria-pressed': page === 'global'/.test(src), '用 aria-pressed 表达当前页')
  assert.ok(!/role: 'tab', className: 'pm-seg__tab'/.test(src), '不再用 role=tab')
})

// 右栏拆两页之后，历史不再藏在折叠块里：它是一页索引，点一条消息就该落到对话里的
// 那一轮；选几轮就能让 AI 收标签。
test('右栏两页：发送与历史，点消息转到宿主那一轮', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/pm-rail__seg/.test(src), '页签常驻在右栏顶上')
  assert.ok(/HistoryPage/.test(src), '历史单独成页')
  assert.ok(!/HistoryCard/.test(src), '折叠的历史卡已经被历史页取代')
  assert.ok(/\[data-chat-turn="/.test(src), '按宿主节点上的轮次标记定位，不靠文本猜')
  assert.ok(/jumpToHostTurn\(/.test(src), '点消息要真的转到宿主对话')
  assert.ok(/data-pm-flash/.test(src), '落点要闪一下')
  assert.ok(/button\[data-index\]\[aria-label\]/.test(src), '没渲染的轮次交给宿主的轮次导航去分页')
  assert.ok(/pageBackTo\(/.test(src), '连刻度都没有时向上翻页找')
})

test('历史页：勾轮次、收标签，提示词留空就用设置里的默认', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/pm-hist__pick/.test(src), '每一轮都能勾选')
  assert.ok(/'已选 ' \+ sel\.length \+ ' 轮'/.test(src), '生成条报告选了几轮')
  assert.ok(/留空用设置里的默认提示词/.test(src), '输入框说清留空会发生什么')
  assert.ok(/\/plastic-memories\/label'/.test(src), '标签走独立路由')
  assert.ok(/'生成标签'/.test(src))
  assert.ok(/action: 'status'/.test(src), '工单进度靠轮询')
  assert.ok(/action: 'cancel'/.test(src), '跑太久可以取消')
  assert.ok(/pm-tagbar/.test(src), '标签条在页面顶部')
})

test('历史页不设手动刷新，工单跑完自己停', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(!/重新读取/.test(src), '进页面、换会话、记忆写入后自己重读')
  assert.ok(/window\.clearInterval\(timer\)/.test(src), '轮询在工单落定后清掉')
  assert.ok(/jobActive \? job\.startedAt : 0/.test(src), '依赖只看工单是否在跑，不逐帧重建定时器')
})

test('设置里的标签提示词：可改、可恢复默认，且说明默认值来自 skill', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/标签提示词/.test(src))
  assert.ok(/action: 'save-settings'/.test(src))
  assert.ok(/'恢复默认'/.test(src))
  assert.ok(/输出格式由 skill 固定/.test(src), '改的只是方向，契约不跟着变')
})

test('分段不再把空行切成空容器，技能目录与内核共用整段高亮', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/function trimEdgeBlank/.test(src), '块首块尾的空行要裁掉')
  assert.ok(/if \(clean\.trim\(\) === ''\) return/.test(src), '纯空白块（含只有空格/制表符）直接丢弃')
  assert.ok(src.includes('\\r?\\n[ \\t]*\\r?\\n'), '夹着空格的空行也当分隔')
  assert.ok(/if \(start < cursor\) start = cursor/.test(src), '重叠区间不重复铺字')
  assert.ok(/if \(range === null \|\| typeof range !== 'object'\) continue/.test(src), '坏区间跳过而不是抛错')
  assert.ok(/return segmentText\(row\.text, row\.entries \|\| \[\], function \(entry\)/.test(src), '目录复用同一套分段')
  assert.ok(!/children\.push\(e\('span'/.test(src), '目录不再用行内 span 高亮')
  assert.ok(!/text: value\.slice\(at, end\)/.test(src), '旧的分段实现（保留分隔空行）已经移除')
})

test('发送页只铺当前生效的工作区指令，作用域清单不再出现在发送页', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/var effectiveInstruction = null/.test(src), '先找生效的那一份')
  assert.ok(/lastSeq/.test(src), '按最后一次出现判断谁生效')
  assert.ok(/row === effectiveInstruction \? instructionPartCard\(lens === 'preview'\) : null/.test(src), '被替代的基线不再单独成卡')
  assert.ok(/磁盘推演不可用 · 上次实发/.test(src), '拿不到推演时标明这是上次实发')
  assert.ok(/已替代 ' \+ superseded \+ ' 条基线/.test(src), '在摘要里说明替代关系，不另占容器')
  assert.ok(/if \(lens !== 'preview'\) return null/.test(src), '预演看磁盘推演，实发才看日志')
  assert.ok(/lens === 'preview' && instructionPreview !== null/.test(src), '预演时日志那一份让位给推演卡')
  assert.ok(/snap\.instructions\.source !== 'history'/.test(src), '历史回退不算磁盘推演')
  assert.ok(!/agentScopes\(/.test(src), '发送页不再挂作用域清单')
})

test('项目页写 AGENTS.md 后立刻重取快照，不等轮询', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/sourceRevision: data\.sourceRevision \|\| ''/.test(src), '项目页与发送页共用同一个来源版本号')
  assert.ok(/onChanged: function \(\) \{ bumpSource\(function \(value\) \{ return value \+ 1 \}\); load\(0\)\.catch\(function \(\) \{\}\) \}/.test(src),
    '写完立即 load(0)')
})

test('项目便签可点开、可内联改标题与正文', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/function startEdit\(note, options\)/.test(src), '先取单条正文再进编辑')
  assert.ok(/function saveEdit\(\)/.test(src), '保存走 updateProjectNote')
  assert.ok(/className: 'pm-note__edit'/.test(src), '标题与正文在卡片里展开')
  assert.ok(/role: 'button', tabIndex: 0/.test(src), '标题可点开正文，也可用键盘')
  assert.ok(/closeProjectNote/.test(src), '再点一次可以收起')
  assert.ok(/pm-project-entry/.test(src), '全局便签页给出项目便签入口')
  assert.ok(/expectedVersion/.test(src), '保存带上读取时的版本')
  assert.ok(/onNoteBody/.test(src), '保存后同步展开的正文缓存')
  assert.ok(/title: payload\.note\.title/.test(src), '标题与正文、版本取自同一次 GET')
  assert.ok(/ready: true/.test(src), 'GET 成功才开放保存')
  assert.ok(/edit\.ready !== true/.test(src), 'GET 失败时输入与保存都禁用')
  assert.ok(/function patchEditFor\(id, patch, token\)/.test(src), '迟到回包只改发起它的编辑实例')
  assert.ok(/var editSeq = React\.useRef\(0\)/.test(src), '每次打开编辑分配独立令牌')
  assert.ok(/修改尚未保存，切换到另一条会丢弃这份草稿/.test(src), '另一条有草稿时切换前确认')
  assert.ok(/key: 'draft-' \+ edit\.id/.test(src), '便签被外部删除时草稿单独成卡')
  assert.ok(/keepOnError === true/.test(src), '保存失败不自动重载，草稿和卡片都不消失')
  assert.ok(/便签已被其他改动更新。服务端现为/.test(src), '冲突时把服务端内容摆出来，不静默覆盖')
})

test('项目便签有开关、手动新建、点标题改名与删除', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/toggleProjectNote: function \(id, enabled\)/.test(src), '开关走项目 note toggle')
  assert.ok(/subAction: 'toggle'/.test(src), '路由动作是 toggle')
  assert.ok(/className: 'pm-note__sw'/.test(src), '卡片头上有开关')
  assert.ok(/onChange: function \(\) \{ act\.toggleProjectNote\(n\.id, n\.enabled === false\) \}/.test(src), '开关直接调 toggle')
  assert.ok(/function saveNew/.test(src) && /createProjectNote\(\{ title: title, body: body, kind: draft\.kind, criteria: draft\.criteria, reason: draft\.reason, refs: refs \}\)/.test(src),
    '手动新建复用 create 路由')
  assert.ok(/createBusy \? '保存中…' : '保存'/.test(src), '新建有忙碌态')
  assert.ok(/function deleteNoteCard/.test(src) && /deleteProjectNote\(note\.id, Number\.isInteger\(note\.version\)/.test(src),
    '删除带版本')
  assert.ok(/act\.deleteProjectNote\([\s\S]{0,320}\.then\(function \(result\) \{[\s\S]{0,320}setEdit\(function \(prev\) \{ return prev !== null && prev !== undefined && prev\.id === note\.id \? null : prev \}\)/.test(src),
    '删除成功回执后才清草稿与正文')
  assert.ok(/act\.closeProjectNote\(note\.id\)/.test(src), '只关掉被删那张的正文，不误关后来展开的 B')
  assert.ok(/delete noteBodySeq\.current\[id\]/.test(src) && /noteBodyChoice\.current !== n\.id/.test(src),
    '正文请求按便签 id 作废，迟到回包不覆盖后点开的另一张')
  assert.ok(/function act\(fn, reloadFrom, keepOnError, keepReceipt\)/.test(src), 'act 支持刷新失败仍保留写入回执')
  assert.ok(/bodyChanged \? edit\.body : undefined/.test(src), '只提交真正改过的正文，旧空正文不撞校验')
  assert.ok(/点击改标题/.test(src) && /startEdit\(n, \{ focusTitle: true \}\)/.test(src), '点标题直接进改名')
  assert.ok(/ref: titleRef/.test(src) && /node\.select\(\)/.test(src), '打开后标题输入框获得焦点并全选')
  assert.ok(/data-off/.test(src), '停用便签有灰显状态')
})

test('发送页每个容器都能折叠，hover 命中时临时展开、离开恢复', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/var foldedS = React\.useState\(\{\}\)/.test(src), '折叠状态按容器 key 存')
  assert.ok(/function containerFolded\(key\)/.test(src) && /hoverContainer !== key/.test(src), 'hover 命中时临时不算收起')
  assert.ok(/function foldBtn\(key\)/.test(src) && /'aria-expanded'/.test(src), '折叠按钮带 aria-expanded')
  for (const key of ['system', 'tools', 'agent-instructions', 'catalog', 'memory', 'contexts', 'user', 'upstream']) {
    assert.ok(src.includes("foldBtn('" + key + "')") || src.includes('foldBtn(row.key)'), '缺少 ' + key + ' 的折叠入口')
  }
  assert.ok(/if \(sourceFocus\.type === 'tool'\) return 'tools'/.test(src), '工具便签命中工具卡')
  assert.ok(/if \(sourceFocus\.type === 'system'\) return 'system'/.test(src), '系统便签命中系统卡')
  assert.ok(/if \(focus\.skill !== undefined\) return 'catalog'/.test(src), '技能命中目录')
  assert.ok(/focus\.noteId !== undefined \|\| focus\.groupId !== undefined/.test(src), '记忆便签命中记忆卡')
  assert.ok(/clampOpen = catalogOpen \|\| \(hoverContainer === 'catalog'\)/.test(src), '目录 hover 时解除截断')
  assert.ok(/var hoverFull = hoverContainer === 'tools'/.test(src), '工具 hover 只临时显示全文')
  assert.ok(!/if \(sourceFocus !== null && sourceFocus\.type === 'tool'\) setOpenPart\('tools'\)/.test(src),
    '工具 hover 不再覆盖用户按下的全文状态')
  assert.ok(/var wireSeq = React\.useRef\(0\)/.test(src), '报文请求有序号，迟到响应不覆盖新结果')
})

test('工具声明与工作区指令共用系统提示词的逐节高亮', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(!/\.pm-part\[data-part="tools"\]\[data-lit="true"\]/.test(src), '工具卡不再整卡变色')
  assert.ok(!/\.pm-part\[data-part="tools"\] \.pm-sec\[data-lit="true"\] \{\s*background: none/.test(src),
    '工具行不再单独去掉背景')
  assert.ok(/\.pm-sec\[data-lit="true"\] \{\s*background: linear-gradient\(90deg, rgba\(124, 92, 255, \.14\), rgba\(46, 230, 184, \.08\)\);/.test(src),
    '命中小节使用与系统提示词相同的渐变底和内描边')
  assert.ok(!/\.pm-part\[data-lit="true"\]/.test(src), '整卡选择器已彻底删除，任何残留 DOM 都不会再涂色')
  const toolsStart = src.indexOf("key: 'p-tools'")
  const toolsCard = src.slice(toolsStart, toolsStart + 700)
  assert.ok(toolsStart > 0 && !/'data-lit':/.test(toolsCard), '工具卡不再挂整卡 data-lit')
  assert.ok(/'data-mark':/.test(src) && /function segmentText/.test(src), '定位仍落到具体 .pm-sec')
  assert.ok(/spans: instructionPreview\.spans \?\? \[\]/.test(src), '工作区指令卡拿到服务端 note span')
  assert.ok(/sourceFocus\.key === span\.noteKey/.test(src), '只点亮命中的那一节 AGENTS.md')
  assert.ok(!/function litKind\(/.test(src), '整卡按类型点亮的旧路径已删除')
})

test('来源便签删除后没有恢复入口，旧文案也不再出现', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(!/onRestore/.test(src), '不再有恢复按钮')
  assert.ok(!/action: 'restore'/.test(src), '不再发 restore 请求')
  assert.ok(!/已移除/.test(src), '不再出现“已移除”标签')
  assert.ok(!/可恢复/.test(src), '不再暗示可以恢复')
})

test('项目页只让真正注入的 AGENTS.md 触发定位', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/row\.inInstructionChain === false/.test(src), '子目录 AGENTS.md 由服务端标成不在注入链')
  assert.ok(/'本会话不注入'/.test(src), '不在注入链的行要明说，不能假装能定位')
  assert.ok(/onMouseEnter: offChain \? undefined : props\.onFocus/.test(src),
    '不在注入链的行不触发右栏 focus，不再只展开不高亮')
  assert.ok(/disabled: props\.busy \|\| row\.missing === true \|\| row\.enabled !== true \|\| offChain/.test(src),
    '不在注入链的定位按钮禁用')
  assert.ok(/hasInstructionSpan\(sourceFocus\.key\) \? 'agent-instructions' : ''/.test(src),
    '只有当前指令卡里存在这一节时才临时展开')
  assert.ok(/function hasInstructionSpan\(key\)/.test(src) && /spans\[si\]\.noteKey === key/.test(src),
    '逐节匹配用的是服务端 note span')
  assert.ok(/lens === 'preview' && instructionPreview !== null && instructionPreview !== undefined/.test(src)
    && /\? instructionPreview[\s\S]{0,80}: effectiveInstruction/.test(src),
    '命中检查与指令卡渲染分支一致，实发落回当前快照时查 effectiveInstruction')
  assert.ok(/hoverContainer = focusContainer\(\)[\s\S]{0,700}React\.useEffect\(function \(\)/.test(src),
    '滚动 effect 在 hoverContainer 赋值之后注册')
})

test('便签页的便签在用户输入卡里重新找到自己的那一段', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/function userView\(\)/.test(src), '用户输入卡一帧只算一次拼法')
  assert.ok(/function joinUserParts\(parts, rawSpans\)/.test(src),
    '前缀 / 草稿 / 后缀的拼接与区间平移只在一处')
  assert.ok(/if \(draft\.text === ''\) \{/.test(src) && /assembled: joined\.text !== ''/.test(src),
    '草稿为空时只剩便签，且一条便签都没有时不假装有内容')
  assert.ok(/only\.push\(\{ side: 'suffix', text: suffix \}\)/.test(src), '草稿为空时后缀也要拼进来')
  assert.ok(/userSpanHit\(userView\(\)\.spans, focus\)\) return 'user'/.test(src),
    '普通便签悬停先看用户输入卡的区间')
  assert.ok(/if \(focus\.origin !== 'global' && memorySpanHit\(focus\)\) return 'memory'/.test(src),
    '项目便签仍落到记忆载荷，两边都没有就不展开')
  assert.ok(/onNoteFocus: function \(n\)/.test(src) && /项目便签悬停/.test(src), '项目便签补上悬停事件')
  assert.ok(/segmentText\(shownText, view\.spans, lights, false\)/.test(src),
    '用户输入卡复用同一套逐段高亮')
  assert.ok(/assembled \? '仅便签 · 输入框为空'/.test(src), '空输入只剩便签时标题要说清楚')
  assert.ok(/origin: 'global'/.test(src) && /origin: 'project'/.test(src),
    '全局便签与项目便签各自带来源，撞 id 时也不互相点亮')
  assert.ok(/origin: span\.origin/.test(src), '区间平移到用户输入卡后仍带着来源')
  assert.ok(/span\.origin !== focus\.origin/.test(src)
    && /focus\.origin !== 'project'/.test(src) && /focus\.origin !== 'global'/.test(src),
    '定位和点亮都先按来源分流')
  assert.ok(/if \(!draft\.ready\) \{[\s\S]{0,120}text: ''/.test(src),
    '草稿还没读出来时显示读取状态，不拿上次实发顶替')
  assert.ok(/if \(!wireDraftReady\) \{[\s\S]{0,160}waiting: true/.test(src)
    && /var wireDraft = lens === 'preview' \? draft\.text : ''/.test(src),
    '报文预演等同一份草稿；实发不跟草稿走，连续输入不会被反复取消')
  assert.ok(/if \(subscribed\) return read\(\)/.test(src) && /if \(read\(\) !== true\) return false/.test(src),
    '草稿首读失败要重试，成功后才订阅，不能重复订阅')
  assert.ok(/if \(bound \|\| draftSourceRef\.current === 'live'\) \{[\s\S]{0,80}bind\(\)/.test(src)
    && /if \(bind\(\) !== true\) readStore\(\)/.test(src),
    '聚焦时先重读宿主；已经拿到过宿主草稿就不能被旧缓存盖掉')
  assert.ok(/var bound = false/.test(src) && /bound = true/.test(src),
    '分别记录首读成功与订阅成功')
  assert.ok(/snap === null\) \{[\s\S]{0,420}userCard\(\)/.test(src),
    '没有装配快照时用户输入卡也要显示草稿与便签')
  assert.ok(/list\.loading && list\.data === null\) \{[\s\S]{0,200}userCard\(\)/.test(src),
    '装配加载中用户输入卡也要先显示')
  assert.ok(/list\.error !== ''\) \{[\s\S]{0,200}userCard\(\)/.test(src),
    '装配读取失败时用户输入卡也不能跟着消失')
  assert.ok(/便签是否启用还没读到/.test(src), '装配未到时只能说便签状态未知，不能断言没有便签')
})

test('新建便签失败保留草稿，成功后滚到新便签', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/if \(title === ''\)/.test(src) && /setFormErr\('标题不能为空/.test(src),
    '标题为空就地提示，不发请求')
  assert.ok(/act\.createNote\(Object\.assign\(\{\}, draft, \{ title: title \}\)\)/.test(src),
    '提交前去掉标题首尾空白')
  const locked = src.match(/disabled: making/g) || []
  assert.ok(locked.length >= 3 && /ariaLabel: '拼在输入的哪一侧', disabled: making/.test(src),
    '创建期间锁定标题、正文与前后缀，迟到回包不会清掉新草稿')
  assert.ok(/\.catch\(function \(failure\) \{[\s\S]{0,260}setFormErr/.test(src),
    '失败时把原因留在表单里')
  assert.ok(/createNote: function \(draft\) \{[\s\S]{0,700}\}, 0, true, true\)/.test(src),
    '创建失败不重载列表，成功但刷新失败时保留回执')
  assert.ok(/var root = scrollRef\.current/.test(src) && /root\.querySelector\('\[data-note-id="/.test(src)
    && /revealInScroller\(host, node/.test(src), '列表刷新后在当前页的滚动容器里把新便签滚进视野')
  assert.ok(/if \(props\.visible === false\) return/.test(src) && /visible: page === 'global'/.test(src),
    '页签切走时保留新建锚点，切回来再滚')
  assert.ok(/它排在「后缀」组最前/.test(src), '后缀便签实际排在后缀组最前，回执不能指向组末尾')
  assert.ok(/setDraft\(\{ title: '', body: '', policy: 'prefix' \}\)/.test(src), '成功后清空草稿')
})

test('发送页记忆卡改称项目记忆', async () => {
  const src = await readFile(join(HERE, '..', 'client.js'), 'utf8')
  assert.ok(/pm-part__title' \}, '项目记忆'/.test(src), '记忆卡标题改成项目记忆')
  assert.ok(!/本插件注入的记忆消息/.test(src), '旧标题不再出现')
  assert.ok(!/'记忆载荷'/.test(src), '标题已经说明内容，重复 chip 已删除')
  assert.ok(/这一轮没有可注入的项目便签/.test(src), '空态按项目便签解释')
  assert.ok(/add\('memory', '项目记忆'/.test(src), '请求剖面的图例也跟着叫项目记忆')
})
