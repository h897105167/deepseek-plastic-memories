// 便签列表的窗口：点「加载更多」拉大窗口，之后每一次重取——首屏、写入之后、加载
// 更多——都取回整个窗口。便签行、组合成员、项目便签共用这一个窗口。
//
// 回归的是这样一个 bug：加载更多之后拖一下便签，列表缩回首屏那几条。写入成功后的
// 重取固定取第一页，把前端拼起来的后几页冲掉了。
//
// 这里用假的 React 与 fetch 把 client.js 跑起来，直接驱动 Panel 挂在树上的动作表。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = await readFile(join(HERE, '..', 'client.js'), 'utf8')
const PAGE_SIZE = 8
const MAX_PAGE = 200
const SNAPSHOT = '/plastic-memories/snapshot?'

/** 让 promise 链先走一段。 */
const flush = () => new Promise((resolve) => setImmediate(resolve))

const ok = (payload) => Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: () => Promise.resolve(payload) })

/**
 * 载入 client.js，并把 Panel 渲染一次。
 *
 * `data` 是 Panel 挂载时手里的那份快照（useState 的初值），`states` 收下之后每一次
 * setState 的值。Panel 只渲染这一次，所以读 `states` 就能看到它交给 React 的数据。
 */
function mountPanel({ fetch, data, states = [] }) {
  let registration
  let hook = 0
  let projectHook = null
  const projectHooks = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => {
      if (projectHook !== null) {
        const slot = projectHooks[projectHook++] ??= { value }
        return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
      }
      const index = hook++
      // Panel 的第 2 个 useState 是 data。
      const initial = index === 1 && data !== undefined ? data : value
      return [initial, (next) => { states.push(typeof next === 'function' ? next(initial) : next) }]
    },
    useRef: (value) => projectHook === null ? { current: value } : (projectHooks[projectHook++] ??= { current: value }),
    useEffect: () => {},
    Fragment: 'fragment',
  }
  const ReactDOM = { createPortal: (node) => node }
  const sandbox = {
    window: {
      __ModuleLoader__: { load(value) { registration = value } },
      location: { href: 'http://localhost/' },
    },
  }
  const fn = new Function('window', 'URL', 'URLSearchParams', 'fetch', 'console', SOURCE)
  fn(sandbox.window, URL, URLSearchParams, fetch, console)
  const client = registration.factory((name) => {
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error('unexpected require: ' + name)
  })
  const tree = client.Panel({ ctx: {} })
  // 面板手里没有快照时不画列表页；只为拿 readWindow 的用例就走这条路。
  const page = data === undefined || data === null ? null : elementOf(tree, (node) => node.type && node.type.name === 'GlobalPage')
  const projectPage = elementOf(tree, (node) => node.type?.name === 'ProjectPage')
  const renderProject = () => {
    assert.ok(projectPage)
    projectHook = 0
    try { return projectPage.type(projectPage.props) }
    finally { projectHook = null }
  }
  return { client, act: page === null ? null : page.props.act, renderProject }
}

/** 在元素树里找第一个符合条件的元素。 */
function elementOf(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = elementOf(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }
  if (node === null || typeof node !== 'object') return null
  if (predicate(node)) return node
  return elementOf(node.children, predicate)
}

/** 一份只有分页字段的快照；库里共 total 条，按服务端的规则切页。 */
function pageOf(total, offset, limit, revision) {
  const size = Math.min(limit, MAX_PAGE)
  const items = Array.from({ length: total }, (_, index) => ({ id: 'note_' + index }))
  const slice = items.slice(offset, offset + size)
  return { revision, notes: { items: slice, total, offset, limit: size, hasMore: offset + slice.length < total }, groups: [] }
}

/**
 * 假宿主，照服务端的规则办事：
 * - 便签行按顺序切页；换位改顺序，回执里带被拖那一行的新行号（拖的是组合时为 -1）。
 * - 每个组合预带前 limit 名成员、项目便签带前 limit 条，和便签行共用同一个 limit。
 * calls 记下每一个请求。
 */
function fakeHost({ total = 13, members = 0, project = 0 } = {}) {
  const order = Array.from({ length: total }, (_, index) => 'note_' + index)
  const memberIds = Array.from({ length: members }, (_, index) => 'member_' + index)
  const projectIds = Array.from({ length: project }, (_, index) => 'pnote_' + index)
  const calls = []
  let revision = 1
  const fetch = (path, init = {}) => {
    calls.push({ path, body: init.body ? JSON.parse(init.body) : null })
    if (path.startsWith(SNAPSHOT)) {
      const query = new URL(path, 'http://localhost').searchParams
      const limit = Math.min(Number(query.get('limit')), MAX_PAGE)
      const offset = Number(query.get('offset'))
      const rows = order.slice(offset, offset + limit)
      return ok({
        revision: 'r' + revision,
        notes: { items: rows.map((id) => ({ id })), total: order.length, offset, limit, hasMore: offset + rows.length < order.length },
        groups: members === 0 ? [] : [{
          id: 'g1', index: 0, memberTotal: members, members: memberIds.slice(0, limit).map((id) => ({ id })),
        }],
        project: {
          enabled: true,
          notes: { items: projectIds.slice(0, limit).map((id) => ({ id })), total: project, hasMore: limit < project },
        },
      })
    }
    if (path === '/plastic-memories/move') {
      const body = JSON.parse(init.body)
      revision += 1
      // 不在便签顺序里的 id 当作组合：组合块不分页，没有行号。
      if (!order.includes(body.id)) return ok({ moved: true, rowIndex: -1, revision: 'r' + revision })
      order.splice(order.indexOf(body.id), 1)
      order.splice(order.indexOf(body.targetId) + (body.side === 'after' ? 1 : 0), 0, body.id)
      return ok({ moved: true, rowIndex: order.indexOf(body.id), revision: 'r' + revision })
    }
    if (path === '/plastic-memories/group') return ok({})
    return Promise.reject(new Error('unexpected request: ' + path))
  }
  const snapshots = () => calls.filter((call) => call.path.startsWith(SNAPSHOT)).map((call) => call.path.slice(SNAPSHOT.length))
  return { fetch, calls, snapshots }
}

const isSnapshot = (value) => value !== null && typeof value === 'object' && value.notes !== undefined

/** 面板交给 React 的最后一份快照。 */
function lastState(states) {
  const handed = states.filter(isSnapshot)
  assert.ok(handed.length > 0, '面板应当交出过快照')
  return handed.at(-1)
}

// ---------------------------------------------------------------------------
// readWindow：窗口怎么拼成一份快照
// ---------------------------------------------------------------------------

/** 记下每次取页参数的假 read。 */
function fakeRead(pages) {
  const calls = []
  const read = (sessionId, offset, limit) => {
    calls.push({ sessionId, offset, limit })
    return Promise.resolve(pages(offset, limit, calls.length))
  }
  return { read, calls }
}

test('readWindow：窗口不超过一页时就是一次请求，和单页快照同形', async () => {
  const { client } = mountPanel({ fetch: () => Promise.reject(new Error('not used')), data: null })
  const first = pageOf(40, 0, 16, 'r7')
  first.modes = [{ id: 'm' }]
  const { read, calls } = fakeRead(() => first)
  const out = await client.readWindow(read, 'session-1', 0, 16)
  assert.deepEqual(calls, [{ sessionId: 'session-1', offset: 0, limit: 16 }], '只取一次，limit 就是窗口')
  assert.equal(out.revision, 'r7', '快照的其余字段原样带回')
  assert.deepEqual(out.modes, [{ id: 'm' }])
  assert.equal(out.notes.items.length, 16)
  assert.equal(out.notes.total, 40)
  assert.equal(out.notes.hasMore, true, '后面还有行')
})

test('readWindow：窗口超过一页就按页续取，拼成一份', async () => {
  const { client } = mountPanel({ fetch: () => Promise.reject(new Error('not used')), data: null })
  const { read, calls } = fakeRead((offset, limit, index) => pageOf(500, offset, limit, 'r' + index))
  const out = await client.readWindow(read, null, 0, 450)
  assert.deepEqual(calls.map((call) => [call.offset, call.limit]), [[0, 200], [200, 200], [400, 50]], '每页顶到上限，最后一页只取差的')
  assert.equal(out.revision, 'r1', '以第一页为底')
  assert.deepEqual(out.notes.items.map((row) => row.id), Array.from({ length: 450 }, (_, index) => 'note_' + index))
  assert.equal(out.notes.hasMore, true, '库里有 500 条，450 行之后还有')
  assert.equal(out.notes.offset, 0)
})

test('readWindow：库比窗口短，取到末尾就停，hasMore 为 false', async () => {
  const { client } = mountPanel({ fetch: () => Promise.reject(new Error('not used')), data: null })
  const { read, calls } = fakeRead((offset, limit) => pageOf(300, offset, limit, 'r1'))
  const out = await client.readWindow(read, null, 0, 450)
  assert.deepEqual(calls.map((call) => [call.offset, call.limit]), [[0, 200], [200, 200]], '第二页已经到末尾，不再发第三次')
  assert.equal(out.notes.items.length, 300)
  assert.equal(out.notes.hasMore, false)
})

test('readWindow：跨页重复的行只留一条；某一页一条新行都没添就停', async () => {
  const { client } = mountPanel({ fetch: () => Promise.reject(new Error('not used')), data: null })
  // 第二页整页都是第一页见过的行（两页之间有写入落下时会发生），而且声称后面还有。
  const { read, calls } = fakeRead((offset, limit) => pageOf(1000, 0, limit, 'r1'))
  const out = await client.readWindow(read, null, 0, 600)
  assert.equal(calls.length, 2, '没有进展的续取必须停下，不能一直请求下去')
  assert.equal(out.notes.items.length, 200, '重复的行不进列表')
})

test('readWindow：从 offset 起取；count 不是正整数时取一页', async () => {
  const { client } = mountPanel({ fetch: () => Promise.reject(new Error('not used')), data: null })
  const { read, calls } = fakeRead((offset, limit) => pageOf(500, offset, limit, 'r1'))
  const out = await client.readWindow(read, null, 100, 50)
  assert.deepEqual(calls.map((call) => [call.offset, call.limit]), [[100, 50]])
  assert.equal(out.notes.offset, 100)
  assert.equal(out.notes.items[0].id, 'note_100')
  assert.equal(out.notes.hasMore, true, '150 行之后还有')

  for (const count of [undefined, null, 0, -8, NaN, '24', 3.5]) {
    calls.length = 0
    await client.readWindow(read, null, 0, count)
    assert.equal(calls[0].limit, PAGE_SIZE, 'count=' + String(count) + ' 退回一页')
  }
})

// ---------------------------------------------------------------------------
// Panel：写入之后的重取按窗口取
// ---------------------------------------------------------------------------

test('加载更多之后换位，列表不缩回首屏', async () => {
  const host = fakeHost()
  const states = []
  const { act } = mountPanel({ fetch: host.fetch, data: pageOf(13, 0, PAGE_SIZE, 'r1'), states })

  await act.move({ id: 'note_3', side: 'after', targetId: 'note_1', targetKind: 'note' })
  assert.equal(lastState(states).notes.items.length, PAGE_SIZE, '没展开过：列表就是一页')

  await act.loadMore()
  assert.equal(lastState(states).notes.items.length, 13, '加载更多之后 13 条都在列表里')
  assert.equal(lastState(states).notes.hasMore, false)

  await act.move({ id: 'note_3', side: 'after', targetId: 'note_1', targetKind: 'note' })
  assert.equal(lastState(states).notes.items.length, 13, '换位之后列表没有缩回首屏那几条')
  assert.equal(lastState(states).notes.hasMore, false)
})

test('写入之后的重取按窗口取：加载更多之后是 16，不是 8', async () => {
  const host = fakeHost()
  const states = []
  const { act } = mountPanel({ fetch: host.fetch, data: pageOf(13, 0, PAGE_SIZE, 'r1'), states })

  await act.move({ id: 'note_3', side: 'after', targetId: 'note_1', targetKind: 'note' })
  await act.loadMore()
  await act.move({ id: 'note_3', side: 'after', targetId: 'note_1', targetKind: 'note' })
  assert.deepEqual(host.snapshots(), ['offset=0&limit=8', 'offset=0&limit=16', 'offset=0&limit=16'], '从第 0 行起取回整个窗口')
})

test('连点加载更多，窗口一页一页长；库取完后不再变', async () => {
  const host = fakeHost({ total: 21 })
  const states = []
  const { act } = mountPanel({ fetch: host.fetch, data: pageOf(21, 0, PAGE_SIZE, 'r1'), states })

  await act.loadMore()
  assert.equal(lastState(states).notes.items.length, 16)
  assert.equal(lastState(states).notes.hasMore, true)

  await act.loadMore()
  await act.loadMore()
  assert.equal(lastState(states).notes.items.length, 21, '库比窗口短，取到末尾为止')
  assert.equal(lastState(states).notes.hasMore, false)
  assert.deepEqual(host.snapshots().map((query) => query.split('&')[1]), ['limit=16', 'limit=24', 'limit=32'])
})

test('先出发的重取晚回来，不会盖掉后取回的那一份', async () => {
  const waiting = []
  const states = []
  const fetch = (path, init = {}) => {
    if (path.startsWith(SNAPSHOT)) {
      const query = new URL(path, 'http://localhost').searchParams
      return new Promise((resolve) => { waiting.push({ resolve, page: pageOf(13, Number(query.get('offset')), Number(query.get('limit'))) }) })
    }
    assert.equal(path, '/plastic-memories/move')
    return ok({ moved: true })
  }
  const { act } = mountPanel({ fetch, data: pageOf(13, 0, PAGE_SIZE, 'r1'), states })

  // 加载更多的重取还挂着，用户又开始拖动：换位之后又发一次重取。
  const loading = act.loadMore()
  await flush()
  const moving = act.move({ id: 'note_3', side: 'after', targetId: 'note_1', targetKind: 'note' })
  await flush()
  await flush()
  assert.equal(waiting.length, 2, '两次重取都挂着')
  assert.deepEqual(waiting.map((entry) => entry.page.notes.limit), [16, 16], '第二次重取也按拉大后的窗口取')

  // 后出发的先回来，先出发的后回来：留下的是后取回的那一份。
  waiting[1].resolve(ok(Object.assign(waiting[1].page, { revision: 'later' })))
  await flush()
  waiting[0].resolve(ok(Object.assign(waiting[0].page, { revision: 'earlier' })))
  await Promise.all([loading, moving])

  assert.deepEqual(states.filter(isSnapshot).map((value) => value.revision), ['later'], '晚回来的旧结果不交给面板')
})

test('加载更多失败时留下错误，不清空已有列表', async () => {
  const states = []
  const fetch = (path) => (path.startsWith(SNAPSHOT)
    ? Promise.resolve({ ok: false, status: 500, statusText: 'Internal Server Error', json: () => Promise.resolve({ message: '磁盘读了' }) })
    : Promise.reject(new Error('unexpected request: ' + path)))
  const { act } = mountPanel({ fetch, data: pageOf(13, 0, PAGE_SIZE, 'r1'), states })

  await act.loadMore()
  assert.equal(states.filter(isSnapshot).length, 0, '失败不交数据')
  assert.ok(states.includes('磁盘读了'), '错误照实显示')
  assert.equal(states.includes(false), true, '忙完之后「忙」要灭')
})

// ---------------------------------------------------------------------------
// Panel：换位之后被拖的那一张还在列表里
// ---------------------------------------------------------------------------

test('换位把便签挪到窗口之外时，窗口拉大到它为止，而且只重取一次', async () => {
  const host = fakeHost({ total: 21 })
  const states = []
  const { act } = mountPanel({ fetch: host.fetch, data: pageOf(21, 0, PAGE_SIZE, 'r1'), states })

  // 把第一条挪到第 16 条后面：新行号是 15，已经出了首屏的 8 行。
  await act.move({ id: 'note_0', side: 'after', targetId: 'note_15', targetKind: 'note', groupId: null })
  assert.deepEqual(host.snapshots(), ['offset=0&limit=16'], '窗口拉到 16 行；在重取之前就拉大，所以不再有第二次')
  assert.equal(lastState(states).notes.items.length, 16)
  assert.equal(lastState(states).notes.items[15].id, 'note_0', '被拖的那一张在列表里，就在落点处')

  // 再把现在的第一条挪到 note_16 后面：移走它之后各行上移一行，它落回第 16 行，
  // 正好压在窗口外第一行，窗口再长一页。
  await act.move({ id: 'note_1', side: 'after', targetId: 'note_16', targetKind: 'note', groupId: null })
  assert.deepEqual(host.snapshots().slice(1), ['offset=0&limit=24'])
  assert.equal(lastState(states).notes.items[16].id, 'note_1')
  assert.equal(lastState(states).notes.items.length, 21, '库只有 21 条，取到末尾为止')
})

test('换位落在窗口之内，或者拖的是组合、组内成员时，窗口不变', async () => {
  const host = fakeHost({ total: 21, members: 20 })
  const states = []
  const { act } = mountPanel({ fetch: host.fetch, data: pageOf(21, 0, PAGE_SIZE, 'r1'), states })

  // 行号还在窗口里：什么都不用做。
  await act.move({ id: 'note_0', side: 'after', targetId: 'note_5', targetKind: 'note', groupId: null })
  // 整块组合：组合块不分页、永远显示，回执里的行号是 -1。
  await act.move({ id: 'g1', side: 'after', targetId: 'note_3', targetKind: 'note', groupId: null })
  // 组内成员：成员跟着组合走，不受便签行的分页影响，哪怕行号很大。
  await act.move({ id: 'note_20', side: 'before', targetId: 'note_2', targetKind: 'note', groupId: 'g1' })
  assert.deepEqual(host.snapshots(), ['offset=0&limit=8', 'offset=0&limit=8', 'offset=0&limit=8'], '窗口一直是首屏那一页')

  // 回执里没有行号（旧版服务端）时同样不动窗口。
  const legacy = fakeHost({ total: 21 })
  const legacyStates = []
  const legacyFetch = (path, init = {}) => (path === '/plastic-memories/move' ? ok({ moved: true }) : legacy.fetch(path, init))
  const { act: legacyAct } = mountPanel({ fetch: legacyFetch, data: pageOf(21, 0, PAGE_SIZE, 'r1'), states: legacyStates })
  await legacyAct.move({ id: 'note_0', side: 'after', targetId: 'note_15', targetKind: 'note', groupId: null })
  assert.deepEqual(legacy.snapshots(), ['offset=0&limit=8'])
})

// ---------------------------------------------------------------------------
// Panel：组合成员、项目便签跟着同一个窗口走
// ---------------------------------------------------------------------------

test('组合成员和项目便签跟着窗口走：加载更多、写入之后的重取都带着整个窗口', async () => {
  const host = fakeHost({ total: 13, members: 20, project: 20 })
  const states = []
  const data = Object.assign(pageOf(13, 0, PAGE_SIZE, 'r1'), { project: { enabled: true, notes: { items: [], total: 20, hasMore: true } } })
  const { act } = mountPanel({ fetch: host.fetch, data, states })

  await act.toggleGroupMember({ id: 'g1' }, { id: 'member_9' })
  assert.equal(lastState(states).groups[0].members.length, 8, '首屏：每个组合预带前 8 名')
  assert.equal(lastState(states).project.notes.items.length, 8, '项目便签也是前 8 条')

  await act.loadMore()
  assert.equal(lastState(states).groups[0].members.length, 16, '窗口 16：预带前 16 名')
  assert.equal(lastState(states).project.notes.items.length, 16, '「加载更多项目便签」让项目便签真的多出来')
  assert.equal(lastState(states).project.notes.hasMore, true)

  await act.loadMore()
  assert.equal(lastState(states).groups[0].members.length, 20, '窗口 24：20 名成员全部预带')
  assert.equal(lastState(states).project.notes.items.length, 20)
  assert.equal(lastState(states).project.notes.hasMore, false, '取到末尾为止')

  // 写入之后的重取带的还是整个窗口：成员勾选改完，屏幕上看到的是新状态。
  await act.toggleGroupMember({ id: 'g1' }, { id: 'member_19' })
  assert.equal(lastState(states).groups[0].members.length, 20)
  assert.equal(lastState(states).project.notes.items.length, 20)
})

test('三个「加载更多」是同一个动作；成员不再在组件里另存一份', () => {
  assert.ok(/onClick: act\.loadMore \}, '加载更多'\)/.test(SOURCE), '便签列表的加载更多加大窗口')
  assert.ok(/onClick: act\.loadMore \}, '加载更多项目便签'\)/.test(SOURCE), '项目便签的加载更多加大窗口')
  assert.ok(/onClick: props\.onMoreMembers \}, '加载更多成员'\)/.test(SOURCE), '成员的加载更多加大窗口')
  assert.ok(/onMoreMembers: act\.loadMore,/.test(SOURCE), '成员的加载更多走同一个动作')
  for (const gone of ['setLoaded', 'loadMembers', 'loadGroupMembers', 'loadMoreProjectNotes', 'loadMoreNotes', "action: 'members'", "subAction: 'page'"]) {
    assert.ok(!SOURCE.includes(gone), '不再出现 ' + gone)
  }
})

test('待审卡片并列显示完成依据与提案，批准只调用便签路由', async () => {
  const proposal = '整理下一批记录：' + '不截断的正文'.repeat(28)
  const criteria = '核对输出的每条记录'
  const evidence = '上一批的结果逐条核对无误'
  const draft = { id: 'b', kind: 'goal', title: '下一批', status: 'draft', version: 3, previousId: 'a', criteria,
    preview: proposal.slice(0, 120), review: { body: proposal, previous: { title: '上一批', evidence } } }
  const data = { ...pageOf(0, 0, PAGE_SIZE, 'r1'), project: { enabled: true, notes: { total: 2, items: [draft] } } }
  const calls = [], states = []
  const active = { ...draft, status: 'active', version: 4, review: undefined }
  const { renderProject } = mountPanel({ data, states, fetch(path, init) {
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : null })
    if (path === '/plastic-memories/project') return ok({ notes: [active] })
    if (path.startsWith(SNAPSHOT)) return ok({ ...data, project: { ...data.project, notes: { total: 1, items: [active] } } })
    throw new Error('unexpected request: ' + path)
  } })
  const tree = renderProject()
  const review = elementOf(tree, n => n.props?.style?.gridTemplateColumns?.startsWith('repeat(auto-fit'))
  assert.ok(review)
  for (const text of [evidence, proposal, criteria]) assert.ok(elementOf(review, n => n.type === 'pre' && n.children[0] === text))
  const approve = elementOf(tree, n => n.type?.name === 'Btn' && n.children[0] === '批准')
  assert.ok(approve && !approve.props.disabled)
  assert.ok(elementOf(tree, n => n.type?.name === 'Btn' && n.children[0] === '驳回'))
  approve.props.onClick()
  await flush()
  assert.deepEqual(calls.filter(c => !c.path.startsWith(SNAPSHOT)), [{ path: '/plastic-memories/project',
    body: { action: 'note', subAction: 'approve', session: null, id: 'b', expectedVersion: 3 } }])
  assert.equal(lastState(states).project.notes.items[0].status, 'active')
})

test('目标版本冲突保留本地正文与验收条件，不自动重试', async () => {
  const draft = { id: 'b', kind: 'goal', title: '待审核目标', body: '原草稿正文', criteria: '原验收条件', status: 'draft', version: 3 }
  const newer = { ...draft, title: '另一窗口标题', body: '另一窗口正文', criteria: '另一窗口验收', version: 4 }
  const data = { ...pageOf(0, 0, PAGE_SIZE, 'r1'), project: { enabled: true, notes: { total: 1, items: [
    { ...draft, review: { body: draft.body, previous: null } },
  ] } } }
  const calls = []
  const { renderProject } = mountPanel({ data, fetch(path, init) {
    assert.equal(path, '/plastic-memories/project', '不能刷新整个窗口而丢弃编辑状态')
    const payload = JSON.parse(init.body)
    calls.push(payload)
    if (payload.subAction === 'get') return ok({ note: calls.length === 1 ? draft : newer })
    assert.equal(payload.subAction, 'update')
    return Promise.resolve({ ok: false, status: 409, json: async () => ({ code: 'conflict', message: '便签已被其他改动更新，请刷新后再试' }) })
  } })
  const button = (tree, label) => elementOf(tree, n => n.type?.name === 'Btn' && n.children[0] === label)
  const field = (tree, placeholder) => elementOf(tree, n => n.props?.placeholder === placeholder)
  button(renderProject(), '编辑').props.onClick()
  await flush()
  const edit = renderProject()
  for (const [name, value] of [['正文', '我的正文尚未保存'], ['验收条件', '我的验收条件尚未保存']]) {
    assert.equal(field(edit, name).props.disabled, false)
    field(edit, name).props.onChange({ target: { value } })
  }
  button(renderProject(), '保存').props.onClick()
  await flush()
  assert.deepEqual(calls.map(c => c.subAction), ['get', 'update', 'get'])
  const sent = calls[1]
  assert.deepEqual({ id: sent.id, body: sent.body, criteria: sent.criteria, version: sent.expectedVersion },
    { id: 'b', body: '我的正文尚未保存', criteria: '我的验收条件尚未保存', version: 3 })
  const conflicted = renderProject()
  assert.equal(field(conflicted, '正文').props.value, sent.body)
  assert.equal(field(conflicted, '验收条件').props.value, sent.criteria)
  assert.equal(button(conflicted, '已冲突').props.disabled, true)
  assert.ok(elementOf(conflicted, n => n.children?.some(child => typeof child === 'string' && child.includes(newer.body) && child.includes('你的草稿还在'))))
})
