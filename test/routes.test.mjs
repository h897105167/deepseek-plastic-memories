// 路由层：把插件装到一个假宿主上，直接调它注册的 HTTP 路由。
//
// 这一组钉住「便签拖不动」的头号根因。桌面版和网页版共用一个 home：一边写了，
// 另一边的内存缓存就旧了；此后它每次写都撞 409，而冲突之后刷新拿到的还是旧缓存
// 里的旧版本号，于是永远重试不成功——拖动、勾选、编辑全部失效，直到重启。
// 这里让两个宿主共用同一个存储目录，把这条路径原样走一遍。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as spec from '../index.mjs'
import { revisionOf } from '../lib/store.mjs'
import { emptyConfig } from '../lib/project.mjs'

const liveHosts = new Set()
test.afterEach(async () => {
  await Promise.all([...liveHosts].map(stop => stop()))
})

/** 一个假宿主：记录插件注册的路由，并提供活跃会话供面板解析工作区。 */
async function startHost({ home = null, events = [], skills = null, cwd = 'C:/w', createChild, additionalAgents = [], ...config } = {}) {
  const reuse = home !== null
  home ??= await mkdtemp(join(tmpdir(), 'pm-routes-'))
  const routes = new Map()
  const listeners = new Map()
  const toolDefs = new Map()
  const disposers = new Set()
  const own = (dispose) => {
    if (typeof dispose !== 'function') return () => {}
    const release = () => { if (disposers.delete(release)) return dispose() }
    disposers.add(release)
    return release
  }
  const agent = { session: { id: 's1', meta: { cwd }, snapshotEvents: () => events } }
  const agents = [agent, ...additionalAgents]
  const services = {
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    agents: { list: () => agents, get: (id) => agents.find(a => a.session.id === id) },
    tools: { register(def) { toolDefs.set(def.name, def); return () => toolDefs.delete(def.name) } },
  }
  // 技能目录只在给了宿主技能服务时才有：没有就如实回报没有，别拿空目录冒充。
  if (skills !== null) services.skills = skills
  const ctx = {
    logger: { warn() {}, info() {} },
    agents: services.agents,
    ...(createChild ? { agentPresets: { register: () => () => {} } } : {}),
    ...skills === null ? {} : { skills },
    effect(fn) { return own(fn()) },
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name) },
    emit() {},
    inject(names, callback) {
      if (!names.every((name) => services[name] !== undefined)) return () => {}
      const child = Object.create(ctx)
      for (const name of names) child[name] = services[name]
      return own(callback(child))
    },
  }
  if (createChild) services.agents.create = createChild
  const dataDir = join(home, 'plastic-memories')
  const stop = async () => {
    if (!liveHosts.delete(stop)) return
    try {
      for (const release of [...disposers].reverse()) await release()
    } finally {
      if (!reuse) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
  liveHosts.add(stop)
  await spec.apply(ctx, { dataDir, autoGenerate: false, persistLedger: false, ...config })
  const file = join(dataDir, 'memories.json')
  return {
    home, file, agent,
    call: (path, body, query = '') => invoke(routes.get(path), body, query),
    tool: (name) => toolDefs.get(name),
    /** 直接触发宿主事件：透视靠 system-prompt/assemble 的 waterfall 采快照。 */
    fire: (name, ...args) => listeners.get(name)?.(...args),
    stop,
  }
}

/** Mimic only the host's durable admission boundary; no network or model is used. */
async function stepOf(host, events, turn, step = 1, options = {}) {
  const agent = options.agent ?? host.agent
  const signal = options.signal ?? new AbortController().signal
  if (step === 1) events.push({ type: 'turn/start', data: { turn } })
  const decision = await host.fire('agent/pre-step', { agent, turn, step, signal }, () => ({ kind: 'enter', messages: options.messages ?? [] }))
  options.capture?.(decision.messages)
  if (options.commit !== false) for (const message of decision.messages) events.push({ type: 'user/message', data: message })
  return decision.messages.filter(m => m.source?.kind === 'plastic-memory')
}

function respond(events, turn, text, finish = 'stop') {
  events.push({ type: 'assistant/message', data: { turn, step: 1, message: { content: [{ type: 'text', text }] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: finish } } }] } })
}

async function endTurnOf(host, events, turn) {
  const event = { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }
  events.push(event)
  await host.fire('session/event', host.agent.session, event)
}

function projectNoteOf(host, session, subAction, body) {
  return host.call('/plastic-memories/project', { session, action: 'note', subAction, ...body })
}

async function previewMemoryOf(host, session = 's1') {
  const { status, json } = await host.call('/plastic-memories/prompt/wire', { session, mode: 'preview', draft: '下一轮输入' })
  assert.equal(status, 200, JSON.stringify(json))
  assert.equal(json.ok, true)
  assert.equal(json.mode, 'preview')
  return json.segments.filter(s => s.key === 'plastic-memory').map(s => s.text).join('\n\n')
}

function admittedMemoryOf(messages) {
  return messages.filter(m => m.source?.kind === 'plastic-memory').flatMap(m => m.content.map(b => b.text)).join('\n\n')
}

function assertCurrentGoal(text, goal, excluded = []) {
  const header = goal ? `当前目标：${goal.title}（${goal.id} v${goal.version}）` : ''
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('当前目标：')), goal ? [header] : [])
  if (goal) assert.ok(text.includes(`${header}\n${goal.body}\n验收：${goal.criteria}`), '完整正文和验收条件与目标版本一致')
  for (const old of excluded) {
    assert.ok(!text.includes(old.body), '不能投递其他目标的正文：' + old.title)
    if (old.criteria) assert.ok(!text.includes(old.criteria), '不能投递其他目标的验收条件：' + old.title)
  }
}

/** 直接调一条路由：假的请求体是 JSON，响应解析成对象。 */
function invoke(route, body, query) {
  assert.ok(route, 'route is registered')
  return new Promise((resolve, reject) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method: body === undefined ? 'GET' : 'POST',
      url: route.path + query,
      [Symbol.asyncIterator]: () => chunks[Symbol.iterator](),
    }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(text) { resolve({ status: res.statusCode, json: JSON.parse(text) }) },
    }
    route.handler(req, res).catch(reject)
  })
}

/** 面板眼里的顶层顺序：组合展开写成 [a b]，散装便签写标题。 */
async function orderOf(host) {
  const { status, json } = await host.call('/plastic-memories/snapshot', undefined, '?offset=0&limit=50')
  assert.equal(status, 200)
  const rows = []
  for (const group of json.groups) rows.push({ at: group.index, text: '[' + group.members.map((member) => member.title).join(' ') + ']' })
  for (const note of json.notes.items) if (note.topIndex !== null) rows.push({ at: note.topIndex, text: note.title })
  rows.sort((left, right) => left.at - right.at)
  return { revision: json.revision, modeId: json.effectiveModeId, rows: rows.map((row) => row.text), snapshot: json }
}

async function create(host, title, body = title) {
  const { status, json } = await host.call('/plastic-memories/note', { action: 'create', title, body, policy: 'prefix' })
  assert.equal(status, 200, 'create succeeds')
  return json.note
}

/** 打开项目记忆开关：项目便签只在开关打开时注入。 */
async function enableProjectMemory(host, session = 's1') {
  const { status, json } = await host.call('/plastic-memories/project', { session, action: 'settings', retroEnabled: true })
  assert.equal(status, 200, JSON.stringify(json))
}

const move = (host, note, target, targetKind, side, revision) => host.call('/plastic-memories/move', {
  id: note.id, side, targetId: target.id, targetKind, modeId: 'ignored-by-model', revision,
})

test('an external change no longer leaves the panel unable to write', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const web = await startHost({ home })
    const note = await create(web, '便签')
    // 桌面版在网页版建完便签之后才启动，所以它的缓存此刻是最新的。
    const desktop = await startHost({ home })
    const stale = (await orderOf(web)).revision

    // 另一个进程改了文件：桌面版把这条便签关掉。
    const other = await desktop.call('/plastic-memories/note', {
      action: 'toggle', id: note.id, modeId: (await orderOf(desktop)).modeId, enabled: false,
      revision: (await orderOf(desktop)).revision,
    })
    assert.equal(other.status, 200)

    // 网页版还拿着旧版本号：这一次写被拒，是应有的保护。
    const refused = await web.call('/plastic-memories/note', {
      action: 'toggle', id: note.id, modeId: (await orderOf(web)).modeId, enabled: true, revision: stale,
    })
    assert.equal(refused.status, 409)
    assert.equal(refused.json.code, 'conflict')

    // 关键：刷新之后拿到的是磁盘上的新版本号，而不是旧缓存里的那一个。
    const fresh = await orderOf(web)
    assert.notEqual(fresh.revision, stale, '版本号跟着磁盘走了')
    assert.equal(fresh.revision, revisionOf(await readFile(web.file, 'utf8')), '与文件的真实版本号一致')
    assert.equal(fresh.snapshot.notes.items[0].enabled, false, '数据也是磁盘上的，不再是无脑回放旧缓存')

    // 于是同一个写重试一次就成功，面板不再卡死。
    const done = await web.call('/plastic-memories/note', {
      action: 'toggle', id: note.id, modeId: fresh.modeId, enabled: true, revision: fresh.revision,
    })
    assert.equal(done.status, 200)
    assert.equal((await orderOf(web)).snapshot.notes.items[0].enabled, true)
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('an external edit is visible on the next snapshot, without a rejected write first', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const web = await startHost({ home })
    const note = await create(web, '便签')
    const desktop = await startHost({ home })
    assert.equal((await orderOf(web)).snapshot.notes.items[0].enabled, true)

    // 桌面版把它关掉。网页版什么都没写过，缓存里还是旧状态。
    const other = await desktop.call('/plastic-memories/note', {
      action: 'toggle', id: note.id, modeId: (await orderOf(desktop)).modeId, enabled: false,
      revision: (await orderOf(desktop)).revision,
    })
    assert.equal(other.status, 200)

    // 网页版下一次取快照直接就是磁盘上的，不必先撞一次 409 才知道文件变了。
    const seen = await orderOf(web)
    assert.equal(seen.snapshot.notes.items[0].enabled, false, '快照跟着磁盘走了')
    assert.equal(seen.revision, revisionOf(await readFile(web.file, 'utf8')), '版本号也是文件的真实版本')

    // 带着这个版本号写一次就成。
    const done = await web.call('/plastic-memories/note', {
      action: 'toggle', id: note.id, modeId: seen.modeId, enabled: true, revision: seen.revision,
    })
    assert.equal(done.status, 200)

    // 文件被外部删掉：内存里这份是仅存的副本，快照照常给；下一次写入把文件写回来。
    await rm(web.file)
    assert.deepEqual((await orderOf(web)).rows, ['便签'], '文件没了，库还在')
    await create(web, '删文件后新建')
    const disk = JSON.parse(await readFile(web.file, 'utf8'))
    assert.deepEqual(disk.notes.map((row) => row.title).sort(), ['便签', '删文件后新建'], '两条都在，旧的没丢')
    assert.deepEqual(disk.notes.map((row) => row.order).sort((left, right) => left - right), [0, 1], '位置键重排成连续整数')

    // 文件被外部改成坏的：如实报损坏，同一份坏文件不反复留档，修好之后自己恢复。
    const good = await readFile(web.file, 'utf8')
    await writeFile(web.file, '{not json')
    const snapshot = () => web.call('/plastic-memories/snapshot', undefined, '?offset=0&limit=50')
    const broken = await snapshot()
    assert.equal(broken.status, 500)
    assert.equal(broken.json.code, 'corrupt')
    assert.equal((await snapshot()).status, 500)
    const preserved = (await readdir(join(home, 'plastic-memories'))).filter((name) => name.includes('.corrupt-'))
    assert.equal(preserved.length, 1, '同一份坏文件只留一份档')
    await writeFile(web.file, good)
    const healed = await snapshot()
    assert.equal(healed.status, 200)
    assert.deepEqual(healed.json.notes.items.map((row) => row.title), ['删文件后新建', '便签'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a move is redone on the fresh file instead of asking the user to drag again', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const desktop = await startHost({ home })
    const web = await startHost({ home })
    // 新便签排最前，所以建完的顺序是 c b a。
    const a = await create(web, 'a')
    const b = await create(web, 'b')
    const c = await create(web, 'c')
    assert.deepEqual((await orderOf(web)).rows, ['c', 'b', 'a'])
    const stale = (await orderOf(web)).revision

    // 桌面版抢先新建了一条：网页版的缓存从此是旧的。
    await create(desktop, '别的进程建的')

    // 网页版的用户把 c 拖到 a 后面。它带着旧版本号，但换位只关心落点。
    const moved = await move(web, c, a, 'note', 'after', stale)
    assert.equal(moved.status, 200, '不需要用户重拖')
    const after = await orderOf(web)
    assert.deepEqual(after.rows, ['别的进程建的', 'b', 'a', 'c'], '换位生效，并且外部新建的便签没有被覆盖掉')
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('moves are stored as whole keys no other row shares, and survive a restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const [a, b, c, d, e] = [
      await create(host, 'a'), await create(host, 'b'), await create(host, 'c'), await create(host, 'd'), await create(host, 'e'),
    ]
    // 顺序 e d c b a。来回拖几次，专挑相邻的两行之间。
    const first = (await orderOf(host)).rows
    assert.deepEqual(first, ['e', 'd', 'c', 'b', 'a'])
    for (const [note, target, side] of [[e, d, 'after'], [a, b, 'before'], [e, c, 'after'], [a, d, 'before']]) {
      const { status, json } = await move(host, note, target, 'note', side, (await orderOf(host)).revision)
      assert.equal(status, 200, JSON.stringify(json))
    }
    const expected = (await orderOf(host)).rows
    assert.deepEqual(expected, ['a', 'd', 'c', 'e', 'b'])

    const disk = JSON.parse(await readFile(host.file, 'utf8'))
    const keys = disk.notes.map((note) => note.order).slice().sort((left, right) => left - right)
    assert.deepEqual(keys, [0, 1, 2, 3, 4], '五条便签的键是 0 到 4，没有小数、没有并列')
    assert.ok(disk.notes.every((note) => Number.isInteger(note.order)))

    // 重启之后读到的是同一个顺序。
    const again = await startHost({ home })
    assert.deepEqual((await orderOf(again)).rows, expected)
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a note dropped under the last visible row stays right there', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
    const notes = []
    for (const name of names.slice().reverse()) notes.unshift(await create(host, name))
    // 面板第一页只装 8 条：nine 还没加载。把 one 拖到「看得见的最后一行」two 后面。
    const page = await host.call('/plastic-memories/snapshot', undefined, '?offset=0&limit=8')
    assert.equal(page.json.notes.total, 9, '库里其实有 9 条')
    assert.ok(!page.json.notes.items.some((note) => note.title === 'nine'), '第九条不在第一页里')
    const two = page.json.notes.items.find((note) => note.title === 'two')
    const one = page.json.notes.items.find((note) => note.title === 'one')
    const { status } = await move(host, one, two, 'note', 'after', page.json.revision)
    assert.equal(status, 200)
    // 它紧跟 two，而不是越过没加载的 nine 跑到整个列表末尾。
    assert.deepEqual((await orderOf(host)).rows, ['two', 'one', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a move tells the panel which row the note landed on, in the order the panel pages', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const notes = {}
    for (const name of ['nine', 'eight', 'seven', 'six', 'five', 'four', 'three', 'two', 'one']) notes[name] = await create(host, name)
    // 建完的顺序：one two … nine。
    assert.deepEqual((await orderOf(host)).rows, ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'])
    const rowOf = async (id) => (await orderOf(host)).snapshot.notes.items.findIndex((note) => note.id === id)

    // 面板第一页只装 8 条。把 one 挪到 nine 后面：它落到第 8 行（从 0 数），已经在第一页之外。
    // 面板靠这个行号发现「被拖的那一张出了已加载的范围」，好把窗口拉大到它。
    const out = await move(host, notes.one, notes.nine, 'note', 'after', (await orderOf(host)).revision)
    assert.equal(out.status, 200, JSON.stringify(out.json))
    assert.equal(out.json.rowIndex, 8)
    assert.equal(out.json.rowIndex, await rowOf(notes.one.id), '行号和快照分页用的是同一个顺序')

    // 拖的是组合：组合块不分页、永远显示，回执里是 -1。
    const { modeId, revision } = await orderOf(host)
    const merged = await host.call('/plastic-memories/group', { action: 'merge', noteIds: [notes.two.id, notes.three.id], modeId, revision })
    assert.equal(merged.status, 200)
    const groupMove = await host.call('/plastic-memories/move', {
      id: merged.json.group.id, side: 'before', targetId: notes.one.id, targetKind: 'note', modeId, revision: (await orderOf(host)).revision,
    })
    assert.equal(groupMove.status, 200, JSON.stringify(groupMove.json))
    assert.equal(groupMove.json.rowIndex, -1, '组合没有行号')
    assert.deepEqual((await orderOf(host)).rows, ['four', 'five', 'six', 'seven', 'eight', 'nine', '[two three]', 'one'])

    // 组内换位：行号是成员在显示顺序里的位置，组合自己不动。
    const group = (await orderOf(host)).snapshot.groups[0]
    const memberTwo = group.members.find((member) => member.title === 'two')
    const memberThree = group.members.find((member) => member.title === 'three')
    const inside = await move(host, memberThree, memberTwo, 'note', 'before', (await orderOf(host)).revision)
    assert.equal(inside.status, 200, JSON.stringify(inside.json))
    assert.equal(inside.json.rowIndex, await rowOf(notes.three.id))
    assert.deepEqual((await orderOf(host)).rows, ['four', 'five', 'six', 'seven', 'eight', 'nine', '[three two]', 'one'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the perspective carries the parts that never enter the system prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const text = (value) => [{ type: 'text', text: value }]
    const events = [
      { seq: 1, type: 'user/message', data: { content: text('帮我看看这个仓库'), source: { kind: 'user' } } },
      {
        seq: 2,
        type: 'user/message',
        data: {
          content: text('<system-reminder>\nInstructions from: AGENTS.md\n\n用 pnpm。\n</system-reminder>'),
          source: { kind: 'agent-instructions', form: 'instructions' },
        },
      },
      {
        seq: 3,
        type: 'user/message',
        data: {
          content: text('<available_skills>\n- `sheet`：表格\n</available_skills>'),
          source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'sheet', description: '表格' }] },
        },
      },
      { seq: 4, type: 'user/message', data: { content: text('cwd: C:/w'), source: { kind: 'runtime-context', form: 'snapshot' } } },
      { seq: 5, type: 'user/message', data: { content: text('<memory_payload>到期便签</memory_payload>'), source: { kind: 'plastic-memory' } } },
    ]
    const host = await startHost({ home, events })

    // 宿主真的跑了一遍装配：瀑布里的返回值被透视采下来。
    const presentation = {
      sections: [{ name: 'deployment:persona', order: 0, text: '你是助手。' }],
      contexts: [{ name: 'working-directory', text: '工作目录是 C:/w' }],
      variables: {},
    }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)

    const { status, json } = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.sections.length, 1, '系统提示词照旧来自装配快照')
    assert.deepEqual(json.parts.map((part) => part.kind), ['user', 'agent-instructions', 'skill-catalog', 'plastic-memory'],
      '系统提示词之外的部分按请求里的先后排出来')
    assert.equal(json.parts[1].files, 1, 'AGENTS.md 的文件数从正文里数出来')
    assert.equal(json.parts[2].entries, 1)
    assert.equal(json.parts.some((part) => part.kind === 'runtime-context'), false,
      '运行时上下文单独显示，不在这份列表里重复')
    assert.equal(json.parts.some((part) => part.kind === 'plastic-memory'), true,
      '记忆载荷保留在日志片段里，实发报文才能显示上一次真正发出去的内容')
    assert.equal(json.tools, null, '假宿主没有工具表，如实回报没有')
    assert.equal(json.contexts.length, 1)
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('草稿为空时，发送页与报文都只铺已启用便签拼出的内容', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    await create(host, '前缀一', '我是前缀')
    const suffix = await host.call('/plastic-memories/note', { action: 'create', title: '后缀一', body: '我是后缀', policy: 'suffix' })
    assert.equal(suffix.status, 200, JSON.stringify(suffix.json))
    // 系统提示词卡要装配快照；用户输入卡不依赖它，但这里补一份让整页都渲染。
    const presentation = {
      sections: [{ name: 'deployment:persona', order: 0, text: '你是助手。' }],
      contexts: [],
      variables: {},
    }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)

    const prompt = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(prompt.status, 200, JSON.stringify(prompt.json))
    assert.equal(prompt.json.decoration.prefix, '我是前缀')
    assert.equal(prompt.json.decoration.suffix, '我是后缀')
    assert.equal(prompt.json.decoration.spans.length, 2, '两条便签各有一个可定位区间')
    const prefixSpan = prompt.json.decoration.spans.find((span) => span.side === 'prefix')
    assert.equal(prompt.json.decoration.prefix.slice(prefixSpan.start, prefixSpan.end), '我是前缀',
      '区间切开就是便签正文，悬停才能点准')
    assert.equal(prefixSpan.id, prompt.json.decoration.prefixIds[0])

    const wire = await host.call('/plastic-memories/prompt/wire', { session: 's1', mode: 'preview', draft: '' })
    assert.equal(wire.status, 200, JSON.stringify(wire.json))
    const userSegment = wire.json.segments.find((segment) => segment.key === 'user')
    assert.equal(userSegment.title, '用户输入（仅便签）', '草稿为空时标题不能再说“当前草稿”')
    assert.equal(userSegment.text, '我是前缀\n\n我是后缀', '报文里的用户消息就是两侧便签拼出来的内容')
    assert.equal(wire.json.text.includes('输入框还是空的'), false)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('报文预演的空输入不拿日志里的上一句顶上', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({
      home,
      events: [{
        seq: 1,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '上一句' }],
          source: { kind: 'user' },
        },
      }],
    })
    const { status, json } = await host.call('/plastic-memories/prompt/wire', { session: 's1', mode: 'preview', draft: '' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.segments.some((segment) => segment.key === 'user'), false,
      '预演明确算出空输入时，不能把日志里的旧 user 句铺回报文')
    assert.ok(json.text.includes('输入框还是空的'), '空输入说明要留着')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('没有快照的早退响应也带上已经算空的便签', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const { status, json } = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.ok, false)
    assert.ok(json.decoration, '早退不能把「确认没有启用便签」也丢掉')
    assert.equal(json.decoration.prefix, '')
    assert.deepEqual(json.decoration.spans, [])
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('便签拼装直接读本次状态，不再用会话的预设缓存', async () => {
  const src = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  const from = src.indexOf('const decorationFor =')
  assert.ok(from > 0, '找到 decorationFor')
  const next = src.indexOf('const modeBySession', from)
  const body = src.slice(from, next === -1 ? from + 1200 : next)
  assert.ok(body.includes('resolveMode(state'), '按本次 read() 的状态解析预设')
  assert.equal(/modeIdFor\(/.test(body), false, '不能再读上次解析留下的会话缓存')
  assert.ok(/return null/.test(body), '便签读取/编译失败返回 null，不冒充「确认没有」')
})

test('还没装配过快照时，便签拼出的用户输入也要能显示', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const note = await host.call('/plastic-memories/note', { action: 'create', title: '甲', body: '便签甲', policy: 'prefix' })
    assert.equal(note.status, 200, JSON.stringify(note.json))
    const { status, json } = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.ok, true, '有便签时不再整页返回「还没有装配快照」')
    assert.equal(json.pending, true)
    assert.equal(json.decoration.prefix, '便签甲')
    assert.equal(json.decoration.spans.length, 1)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('另一个实例切了预设后，发送页按新预设拼便签，不用旧缓存', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    // 带 session 建便签会让 modeForSessionId 记住当时的预设 A。
    const note = await host.call('/plastic-memories/note', {
      session: 's1', action: 'create', title: '旧预设便签', body: '旧', policy: 'prefix',
    })
    assert.equal(note.status, 200, JSON.stringify(note.json))
    // 先跑一次装配，后面切预设后仍有快照，/prompt 不会走「没有快照」的整页返回。
    const presentation = {
      sections: [{ name: 'deployment:persona', order: 0, text: '你是助手。' }],
      contexts: [],
      variables: {},
    }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)
    const created = await host.call('/plastic-memories/mode', { action: 'create', name: '空预设' })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const activated = await host.call('/plastic-memories/mode', { action: 'activate', modeId: created.json.mode.id })
    assert.equal(activated.status, 200, JSON.stringify(activated.json))

    const { status, json } = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.decoration.prefix, '', '新预设没有启用这条便签，不能按旧缓存的预设拼进来')
    assert.deepEqual(json.decoration.spans, [])
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the parts are shown even before this process has assembled a prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({
      home,
      events: [{
        seq: 1,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '<available_skills>\n- `sheet`：表格\n</available_skills>' }],
          source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'sheet' }] },
        },
      }],
    })
    // 没有触发装配：重启之后、这一轮还没发起时就是这个状态。
    const { json } = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(json.ok, true, '缺系统提示词不该把会话里已经有的部分也藏起来')
    assert.equal(json.pending, true)
    assert.deepEqual(json.sections, [])
    assert.deepEqual(json.parts.map((part) => part.kind), ['skill-catalog'])
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the catalog is recomputed from the live switch instead of the last send', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const text = (value) => [{ type: 'text', text: value }]
    const events = [{
      seq: 3,
      type: 'user/message',
      data: {
        content: text('<available_skills>\n- `demo`：演示\n- `office`：办公\n</available_skills>'),
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          entries: [{ name: 'demo', description: '演示' }, { name: 'office', description: '办公' }],
        },
      },
    }]
    // 第一次读：开关都开着。第二次读：office 被关掉，宿主返回一条 modelInvocable:false
    // 的同名遮蔽条目——与本插件门控在真实宿主里的行为一致。
    const seen = []
    const rounds = [
      [
        { name: 'demo', description: '演示', invocation: { modelInvocable: true, userInvocable: true } },
        { name: 'office', description: '办公', invocation: { modelInvocable: true, userInvocable: true } },
      ],
      [
        { name: 'demo', description: '演示', invocation: { modelInvocable: true, userInvocable: true } },
        { name: 'office', description: '办公', invocation: { modelInvocable: false, userInvocable: false } },
      ],
    ]
    const skills = {
      snapshot: async (options) => {
        seen.push(options)
        return { complete: true, skills: rounds[Math.min(seen.length - 1, rounds.length - 1)] }
      },
    }
    const host = await startHost({ home, events, skills })

    const first = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(first.json.catalog.count, 2)
    assert.equal(first.json.catalog.same, true, '开关没动，和上一次实发一致')
    assert.deepEqual(first.json.catalog.removed, [])
    assert.equal(first.json.catalog.sentCount, 2, '记得上一次实发过几条')
    assert.equal(seen[0].cwd, 'C:/w', '按这个会话的工作区取目录，不按进程启动目录')
    assert.equal(seen[0].scope.session.id, 's1', '目录要看这个 agent 的那一层')

    const second = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(second.json.catalog.count, 1, '关掉的技能立刻不在目录里')
    assert.equal(second.json.catalog.same, false)
    assert.deepEqual(second.json.catalog.removed, ['office'], '面板要能说出少的是哪一个')
    assert.equal(second.json.catalog.text.includes('office'), false)
    assert.equal(second.json.parts.some((part) => part.kind === 'skill-catalog'), true,
      '会话日志里那份仍然留着，面板用它做「上次实发」的对照')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('without a skills service the catalog says nothing rather than an empty list', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const presentation = { sections: [{ name: 'x', order: 0, text: 'x' }], contexts: [], variables: {} }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 's1' } }, async () => presentation)
    const { json } = await host.call('/plastic-memories/prompt', { session: 's1' })
    assert.equal(json.catalog, null, '没有技能服务就没有目录，不伪造一份空的')
    assert.ok(json.catalogHint.includes('技能目录'), '并说明为什么看不到')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the skill list is read through the session\'s scope, not the bare layer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    // 宿主的技能表按作用域合并：不带 scope 只看到 profile 自己装的那几个，
    // 内置技能（nsh、ui-*）全在 agent 那一层。面板必须问同一个视角。
    const asked = []
    const skills = {
      list: async (options) => {
        asked.push(options)
        const rows = [{ name: 'office' }]
        if (options !== undefined && options.scope !== undefined) rows.push({ name: 'nsh' }, { name: 'ui-design' })
        return rows
      },
    }
    const host = await startHost({ home, skills })
    const { status, json } = await host.call('/plastic-memories/snapshot', { session: 's1' }, '?offset=0&limit=8')
    assert.equal(status, 200, JSON.stringify(json))
    assert.deepEqual(json.skills.installed, ['office', 'nsh', 'ui-design'], '面板看到的是这个会话的全部技能')
    const last = asked[asked.length - 1]
    assert.equal(last.cwd, 'C:/w', '按会话的工作区扫，项目技能才在名单里')
    assert.equal(last.scope.session.id, 's1', '按这个 agent 的那一层合并，内置技能才在名单里')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a session with no agent yet says so instead of inventing parts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const presentation = { sections: [{ name: 'x', order: 0, text: 'x' }], contexts: [], variables: {} }
    await host.fire('system-prompt/assemble', presentation, { session: { id: 'other' } }, async () => presentation)
    const { json } = await host.call('/plastic-memories/prompt', { session: 'other' })
    assert.equal(json.ok, true)
    assert.deepEqual(json.parts, [])
    assert.equal(json.tools, null)
    assert.ok(json.elsewhere.length > 0, '没有 agent 时写清原因，而不是显示「没有注入」')
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a group moves as one row; its members reorder inside it without moving it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const a = await create(host, 'a')
    const b = await create(host, 'b')
    const c = await create(host, 'c')
    const merged = await host.call('/plastic-memories/group', {
      action: 'merge', noteIds: [a.id, b.id], modeId: (await orderOf(host)).modeId, revision: (await orderOf(host)).revision,
    })
    assert.equal(merged.status, 200)
    // 建完的顺序是 c b a：组合落在选中项里最靠前的那一行（b）原来的位置上。
    assert.deepEqual((await orderOf(host)).rows, ['c', '[b a]'], '成员按显示顺序进组')

    // 组内换位：a 拖到 b 前面。组合不动。
    const group = (await orderOf(host)).snapshot.groups[0]
    const memberB = group.members.find((member) => member.title === 'b')
    const memberA = group.members.find((member) => member.title === 'a')
    assert.equal((await move(host, memberA, memberB, 'note', 'before', (await orderOf(host)).revision)).status, 200)
    assert.deepEqual((await orderOf(host)).rows, ['c', '[a b]'], '成员换了先后，组合还停在原位')

    // 整块组合拖到 c 前面。
    assert.equal((await move(host, { id: group.id }, c, 'note', 'before', (await orderOf(host)).revision)).status, 200)
    assert.deepEqual((await orderOf(host)).rows, ['[a b]', 'c'])
  } finally {
    // 插件在收尾时还会补写 side file（isolation.json 之类），删目录要给它几次重试，
    // 否则偶发 ENOTEMPTY，看起来像断言失败。
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('note update switches a tag between prefix and suffix', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const a = await create(host, 'a', '正文甲')
    const { modeId, revision } = await orderOf(host)
    const { status, json } = await host.call('/plastic-memories/note', {
      action: 'update', id: a.id, patch: { policy: 'suffix' }, revision,
    })
    assert.equal(status, 200)
    assert.equal(json.note.policy, 'suffix')

    const snap = await orderOf(host)
    assert.equal(snap.snapshot.notes.items[0].policy, 'suffix')
    // 旧时机值不再被接受：升级后的面板只能发前缀/后缀。
    const bad = await host.call('/plastic-memories/note', {
      action: 'update', id: a.id, patch: { policy: 'first' }, revision: snap.revision,
    })
    assert.notEqual(bad.status, 200)
    assert.match(bad.json.message, /unknown policy/)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the revision route is a light check: same revision as the snapshot, then changes on a write', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const snap = await host.call('/plastic-memories/snapshot', undefined, '?offset=0&limit=10')
    assert.equal(snap.status, 200)

    const first = await host.call('/plastic-memories/revision', { session: 's1' }, '?session=s1')
    assert.equal(first.status, 200)
    assert.equal(first.json.revision, snap.json.revision, '和快照用同一个版本号，面板才能只比这一个字段')
    assert.deepEqual(Object.keys(first.json).sort(), ['hostFingerprint', 'project', 'revision', 'sourceRevision'], '只回版本号与宿主指纹，不夹带快照内容')
    assert.equal(first.json.project, null, '项目没开时明确回 null')

    await create(host, '戳一下版本')
    const second = await host.call('/plastic-memories/revision', { session: 's1' }, '?session=s1')
    assert.equal(second.status, 200)
    assert.notEqual(second.json.revision, first.json.revision, '磁盘写完之后版本必须变')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})


/** 一场两轮的日志：第 1 轮结束、第 2 轮还开着。 */
function twoTurns() {
  const events = [
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
    { seq: 2, type: 'user/message', time: 1001, data: { role: 'user', content: [{ type: 'text', text: '把拖拽库换掉' }], source: { kind: 'user' } } },
    { seq: 3, type: 'assistant/message', time: 1002, data: { message: { role: 'assistant', content: [{ type: 'text', text: '换成自绘了' }] } } },
    { seq: 4, type: 'turn/end', time: 1003, data: { turn: 1 } },
    { seq: 5, type: 'turn/start', time: 1004, data: { turn: 2 } },
    { seq: 6, type: 'user/message', time: 1005, data: { role: 'user', content: [{ type: 'text', text: '再补一版' }], source: { kind: 'user' } } },
  ]
  return events
}

test('the labels route reads empty, saves the default prompt, and reports the skill', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home })
    const empty = await host.call('/plastic-memories/labels', { session: 's1', action: 'list' })
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.json.tags, [])
    assert.equal(empty.json.job, null)
    assert.deepEqual(empty.json.settings, { prompt: '' })
    assert.match(empty.json.defaultPrompt, /标签/, '默认提示词来自插件的 skill 文件')
    assert.equal(empty.json.skill.ok, true)

    const saved = await host.call('/plastic-memories/labels', { action: 'save-settings', prompt: '只标结论' })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.settings.prompt, '只标结论')

    const reread = await host.call('/plastic-memories/labels', { session: 's1', action: 'list' })
    assert.equal(reread.json.settings.prompt, '只标结论')

    const reset = await host.call('/plastic-memories/labels', { action: 'save-settings', prompt: '' })
    assert.equal(reset.json.settings.prompt, '')

    const noSession = await host.call('/plastic-memories/labels', { action: 'list' })
    assert.equal(noSession.status, 200)
    assert.equal(noSession.json.ok, false)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('the label route refuses empty, unknown and unfinished turns', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pm-routes-'))
  try {
    const host = await startHost({ home, events: twoTurns() })
    const none = await host.call('/plastic-memories/label', { session: 's1', turns: [] })
    assert.equal(none.status, 200)
    assert.match(none.json.reason, /没有选择任何轮次/)

    const missing = await host.call('/plastic-memories/label', { session: 's1', turns: [9] })
    assert.equal(missing.status, 200)
    assert.match(missing.json.reason, /第 9 轮不存在/)

    const open = await host.call('/plastic-memories/label', { session: 's1', turns: [2] })
    assert.equal(open.status, 200)
    assert.match(open.json.reason, /未结束的轮次/)

    const status = await host.call('/plastic-memories/label', { action: 'status', session: 's1' })
    assert.equal(status.status, 200)
    assert.equal(status.json.job, null)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// 预设路由曾先落盘、再因为 modeBySession 不在 exposeService 作用域里抛错，接口
// 回 500，面板以为失败；宿主没有 skills 服务时还会先在 invalidate 处炸掉。
test('预设路由在精简宿主里也能成功返回，创建/激活不再 500', async () => {
  const host = await startHost()
  try {
    const created = await host.call('/plastic-memories/mode', { action: 'create', name: '工作预设' })
    assert.equal(created.status, 200)
    assert.equal(created.json.mode.name, '工作预设')

    const activated = await host.call('/plastic-memories/mode', { action: 'activate', modeId: created.json.mode.id })
    assert.equal(activated.status, 200)
    assert.equal(activated.json.activeModeId, created.json.mode.id)

    const snapshot = await host.call('/plastic-memories/snapshot', undefined, '?offset=0&limit=10')
    assert.equal(snapshot.status, 200)
    assert.equal(snapshot.json.effectiveModeId, created.json.mode.id)
  } finally {
    await host.stop()
  }
})

test('the snippet route reads a line and refuses paths outside the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-snippet-'))
  await mkdir(join(root, 'src'), { recursive: true })
  const text = 'const a = 1\n// plame-note:pnote_1\nexport const b = 2\n'
  await writeFile(join(root, 'src', 'app.js'), text, 'utf8')
  try {
    const host = await startHost({ cwd: root })
    try {
      const on = await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })
      assert.equal(on.status, 200)
      await enableProjectMemory(host)

      // 项目页要能发现子目录里的 AGENTS.md，而不只是当前工作目录的祖先链。
      await writeFile(join(root, 'AGENTS.md'), '# 根\n\n用 pnpm。\n', 'utf8')
      await writeFile(join(root, 'src', 'AGENTS.md'), '# 子目录\n\n只改 src。\n', 'utf8')
      const listed = await host.call('/plastic-memories/sources', { session: 's1', action: 'list' })
      assert.equal(listed.status, 200)
      assert.ok(listed.json.instructionFiles.some((file) => file.display.replace(/\\/g, '/') === 'src/AGENTS.md'),
        '子目录 AGENTS.md 应出现在项目页候选里')
      const instructionRows = listed.json.notes.filter((note) => note.type === 'instructions')
      const rootRow = instructionRows.find((note) => note.path.replace(/\\/g, '/').endsWith('/AGENTS.md')
        && !note.path.replace(/\\/g, '/').endsWith('/src/AGENTS.md'))
      const subRow = instructionRows.find((note) => note.path.replace(/\\/g, '/').endsWith('/src/AGENTS.md'))
      assert.ok(rootRow !== undefined && subRow !== undefined, '根与子目录的 AGENTS.md 都应生成指令便签')
      assert.equal(rootRow.inInstructionChain, true, '工作区根部的 AGENTS.md 在当前注入链上')
      assert.equal(subRow.inInstructionChain, false, '子目录 AGENTS.md 只供项目管理，本会话不注入')
      assert.equal(subRow.depth > rootRow.depth, true, '子目录行要带上深度，保存提示才能说清作用域')

      const got = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/app.js', line: 2,
      })
      assert.equal(got.status, 200)
      assert.equal(got.json.snippet.line, 2)
      assert.equal(got.json.snippet.snippet, '// plame-note:pnote_1')
      assert.equal(got.json.snippet.revision, revisionOf(text))
      assert.equal(Array.isArray(got.json.snippet.lines), true, '查看器需要窗口行')
      assert.equal(got.json.snippet.lines.length >= 1, true)

      const past = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/app.js', line: 99,
      })
      assert.notEqual(past.status, 200, '越界行号必须拒绝，不能夹到末行')

      const escaped = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: '../outside.js', line: 1,
      })
      assert.notEqual(escaped.status, 200)

      const drifted = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/app.js', line: 2,
        revision: 'old', snippet: 'export const b = 2',
        before: ['// plame-note:pnote_1'],
      })
      assert.equal(drifted.status, 200)
      assert.equal(drifted.json.snippet.line, 3)
      assert.equal(drifted.json.snippet.relocated, true)
      const wrongAnchor = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/app.js', line: 2,
        revision: got.json.snippet.revision, snippet: 'export const b = 2',
      })
      assert.match(wrongAnchor.json.message, /原文不符/, '即使版本匹配也不能信任与原文不符的位置')

      const createConstraint = (details) => host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'create', kind: 'constraint', title: '引用测试',
        body: '不要把便签标记挪到导出语句之后', reason: '查找标记时会丢掉对应声明', ...details,
      })
      const noRef = await createConstraint({})
      assert.equal(noRef.status, 200, '引用是可选的，没有代码位置也能保存约束')
      assert.deepEqual(noRef.json.notes.at(-1).refs, [])
      assert.equal(noRef.json.notes.at(-1).reason, '查找标记时会丢掉对应声明')
      const refs = [{ path: 'src/app.js', line: 2 }]
      assert.match((await createConstraint({ refs, reason: '  ' })).json.message, /原因/)
      assert.match((await createConstraint({ refs, body: '  ' })).json.message, /正文/)

      // 引用补丁在锁内追加：两次并发追加不能互相覆盖。
      const created = await createConstraint({ refs })
      assert.equal(created.status, 200)
      const noteId = created.json.notes[created.json.notes.length - 1].id
      const refA = created.json.notes.at(-1).refs[0]
      const refB = { path: 'src/app.js', line: 3, revision: got.json.snippet.revision, snippet: 'export const b = 2' }
      const one = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: noteId, refsAdd: [refA],
      })
      assert.equal(one.status, 200)
      const two = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: noteId, refsAdd: [refB],
      })
      assert.equal(two.status, 200)
      const saved = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'get', id: noteId,
      })
      assert.equal(saved.json.note.refs.length, 2, '两次追加都要留下')

      // 条件替换：旧面板拿着过期版本不能覆盖新结果。
      const freshRef = { path:'src/app.js', line:1 }
      const replaced = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: noteId,
        expectedVersion: saved.json.note.version, refsReplace: [{ from: refA, to: freshRef }],
      })
      assert.equal(replaced.status, 200)
      assert.deepEqual(replaced.json.notes.find(n => n.id === noteId).refs.map(r => r.line), [1, 3])
      const staleReplace = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: noteId,
        refsReplace: [{ from: refA, to: refA }],
      })
      assert.notEqual(staleReplace.status, 200, '过期引用替换必须冲突失败')

      const many = Array.from({ length: 51 }, (_, i) => ({
        path: 'src/app.js', line: i + 1, revision: got.json.snippet.revision, snippet: 'line ' + i,
      }))
      const tooMany = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: noteId, refsAdd: many,
      })
      assert.notEqual(tooMany.status, 200, '超过 50 条必须整批拒绝')
      const afterTooMany = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'get', id: noteId,
      })
      assert.equal(afterTooMany.json.note.refs.length, 2, '拒绝时不能留下部分追加')

      // 正文保存带版本：旧面板不能覆盖新内容，目标删掉后也不能返回成功。
      const versioned = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'create', kind: 'constraint', title: '版本测试',
        body: '不要把 const 声明改成全局属性', reason: '多个调用方共用同一进程', refs: [{ path: 'src/app.js', line: 1 }],
      })
      const versionId = versioned.json.notes[versioned.json.notes.length - 1].id
      const firstRead = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'get', id: versionId,
      })
      assert.equal(firstRead.json.note.version, 1)
      const accepted = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: versionId,
        title: '版本测试', body: '不要把 const 声明改成可变的全局属性', expectedVersion: 1,
      })
      assert.equal(accepted.status, 200)
      const stale = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: versionId,
        title: '版本测试', body: '不要把 const 声明挪到第二行', expectedVersion: 1,
      })
      assert.notEqual(stale.status, 200, '旧版本必须冲突失败，不能覆盖新正文')
      const deleted = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'delete', id: versionId,
      })
      assert.equal(deleted.status, 200)
      const missing = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: versionId,
        title: '版本测试', body: '不要把 const 声明改成无初始化的绑定', expectedVersion: 2,
      })
      assert.notEqual(missing.status, 200, '已删除的目标不能更新成功')

      // 手动新建 / 开关 / 删除：面板上人能维护的那一组动作。
      const blank = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'create', kind: 'constraint', title: '   ',
        body: '不要将初始化挪到导出之后', reason: '导出时值还未初始化', refs,
      })
      assert.notEqual(blank.status, 200, '纯空白标题必须拒绝')
      const toggleCreated = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'create', kind: 'constraint', title: '开关测试',
        body: '不要把常量的默认值改成 undefined', reason: '读取方直接使用数值', refs: [{ path: 'src/app.js', line: 1 }],
      })
      const toggleId = toggleCreated.json.notes[toggleCreated.json.notes.length - 1].id
      const offRes = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'toggle', id: toggleId, enabled: false,
      })
      assert.equal(offRes.status, 200)
      assert.equal(offRes.json.notes.find((note) => note.id === toggleId).enabled, false, '关闭后落盘为停用')
      const found = await host.call('/plastic-memories/project', { session: 's1', action: 'lookup', path: 'src/app.js', line: 1 })
      assert.equal(found.json.notes.find(n => n.id === toggleId)?.enabled, false, '停用约束仍可按文件查询')
      const [injected] = await stepOf(host, [], 1)
      assert.match(injected.content[0].text, /误改风险：不要把便签标记挪到导出语句之后\n原因：查找标记时会丢掉对应声明/)
      assert.match(injected.content[0].text, /约束位置：src\/app\.js:1、src\/app\.js:3/)
      assert.doesNotMatch(injected.content[0].text, /不要把常量的默认值改成 undefined|读取方直接使用数值/, '可查不等于可注入')
      const onRes = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'toggle', id: toggleId, enabled: true,
      })
      assert.equal(onRes.json.notes.find((note) => note.id === toggleId).enabled, true, '再次打开恢复启用')
      const bump = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'update', id: toggleId,
        title: '开关测试', body: '不要删除常量的数值初始值', expectedVersion: 1,
      })
      assert.equal(bump.status, 200)
      const staleDelete = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'delete', id: toggleId, expectedVersion: 1,
      })
      assert.notEqual(staleDelete.status, 200, '旧版本不能删掉刚改过的新内容')
      const freshDelete = await host.call('/plastic-memories/project', {
        session: 's1', action: 'note', subAction: 'delete', id: toggleId, expectedVersion: 2,
      })
      assert.equal(freshDelete.status, 200, '版本匹配才允许删除')
    } finally {
      await host.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('snippet relocation needs a unique anchor and can find a line past the new EOF', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-snippet-anchor-'))
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src', 'dup.js'), [
    'function a() {',
    '  const x = 1',
    '  return result',
    '}',
    'function b() {',
    '  const y = 2',
    '  return result',
    '}',
    '',
  ].join('\n'), 'utf8')
  try {
    const host = await startHost({ cwd: root })
    try {
      await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })
      await writeFile(join(root, 'src', 'dup.js'), [
        'function a() {',
        '  const x = 1',
        '  return result',
        '}',
        'function c() {',
        '  const z = 9',
        '  return result',
        '}',
        '',
      ].join('\n'), 'utf8')
      const ambiguous = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/dup.js', line: 7,
        revision: 'old', snippet: '  return result', before: ['}', '  const y = 2'],
      })
      assert.notEqual(ambiguous.status, 200, '上下文对不上时不能静默改绑到另一处')

      await writeFile(join(root, 'src', 'dup.js'), 'function a() {\n  const x = 1\n  return result\n}\n', 'utf8')
      const moved = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/dup.js', line: 7,
        revision: 'old', snippet: '  return result',
        before: ['  const x = 1'],
      })
      assert.equal(moved.status, 200)
      assert.equal(moved.json.snippet.line, 3, '文件缩短后仍可按原文定位')
      assert.equal(moved.json.snippet.relocated, true)

      const noAnchor = await host.call('/plastic-memories/project', {
        session: 's1', action: 'snippet', path: 'src/dup.js', line: 7,
        revision: 'old', snippet: '  return result',
      })
      assert.notEqual(noAnchor.status, 200, '缺少上下文时必须要求重选，不能按唯一原文猜')
    } finally {
      await host.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('project goal review requires a committed delivery, clean stop and grounded evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-goal-review-')), events = [], calls = [], disposed = []
  let mode = 'normal', signalDuringReview, onReview, entered = 0
  const evidence = 'A 的导出结果与验收样例逐项一致。'
  const host = await startHost({ cwd: root, events, async createChild(options) {
    calls.push(options.meta.agentPreset)
    if (mode !== 'no-setup') options.setup({
      tools: { restrict: value => assert.deepEqual(value, { allow: [] }), guard: guard => assert.ok(guard({})) },
      systemPrompt: { section: s => assert.equal(s.complete, true), suppressRuntimeContext() {} },
    })
    const reply = { done: true, evidence: mode === 'invented' ? '不存在的结果' : evidence, title: 'B', body: '核对下一批数据', criteria: '逐条匹配' }
    return { dispose: () => disposed.push(options.sessionId), agent: {
      session: { id: options.sessionId, snapshotEvents: () => [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify(reply) }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: mode === 'child-failed' ? 'error' : 'completed' } } },
      ] },
      followup(message) {
        entered++
        assert.ok(message.content[0].text.includes(evidence))
        assert.ok(!message.content[0].text.includes('NEVER_FORWARD_THIS'))
        if (mode === 'abort') signalDuringReview.abort()
      },
      async whenIdle() { await onReview?.() },
    } }
  } })
  try {
    const panel = (subAction, input) => host.call('/plastic-memories/project', { session: 's1', action: 'note', subAction, ...input })
    const all = async () => (await host.call('/plastic-memories/project', { session: 's1', action: 'status' })).json.project.notes
    await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })
    await enableProjectMemory(host)
    const [draft] = (await panel('create', { kind: 'goal', title: 'A', body: '生成数据', criteria: '逐条匹配' })).json.notes
    const [a] = (await panel('approve', { id: draft.id, expectedVersion: draft.version })).json.notes
    const stop = (turn, signal) => host.fire('agent/turn-stopping', { agent: host.agent, turn, signal })
    let turn = 0
    for (const scenario of ['max-tokens', 'interrupted', 'not-committed', 'explicit-invalid', 'no-setup', 'invented', 'child-failed', 'abort', 'normal']) {
      mode = scenario; turn++
      const controller = new AbortController(); signalDuringReview = controller
      const before = calls.length, sentBefore = entered
      await stepOf(host, events, turn, 1, { commit: mode !== 'not-committed', signal: controller.signal })
      respond(events, turn, evidence, mode === 'max-tokens' ? 'max-tokens' : 'stop')
      events.at(-1).data.message.content.unshift({ type: 'reasoning', text: 'NEVER_FORWARD_THIS' })
      if (mode === 'interrupted') events.at(-1).data.interrupted = true
      if (mode === 'explicit-invalid') await assert.rejects(host.tool('project_note').execute({ action:'complete', id:a.id, expectedVersion:a.version, final:true }, { agent: host.agent }), /依据/)
      // The host has not appended turn/end yet. Duplicate stop notifications must not start a second child.
      await Promise.all([stop(turn, controller.signal), stop(turn, controller.signal)])
      const notes = await all()
      if (['max-tokens','interrupted','not-committed','explicit-invalid'].includes(mode)) assert.equal(calls.length, before)
      else assert.equal(calls.length, before + 1)
      if (mode === 'no-setup') assert.equal(entered, sentBefore, 'unisolated child must never receive the transcript')
      if (mode !== 'normal') { assert.equal(notes.length, 1, mode); assert.equal(notes[0].status, 'active', mode) }
      else { assert.equal(notes.length, 2); assert.equal(notes[0].evidence, evidence); assert.equal(notes[1].status, 'draft'); assert.equal(notes[1].previousId, a.id) }
      events.push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
    }
    assert.ok(calls.every(id => id === 'plastic-memories-goal-review'))
    assert.equal(disposed.length, calls.length)
    // While a later review is running, the user can replace the current goal; a late result cannot complete it.
    const bDraft = (await all())[1]
    const b = (await panel('approve', { id: bDraft.id, expectedVersion: bDraft.version })).json.notes[1]
    onReview = async () => {
      assert.equal((await panel('delete', { id: b.id, expectedVersion: b.version })).status, 200)
      const c = (await panel('create', { kind:'goal',title:'C',body:'人工新目标',criteria:'人工验收' })).json.notes.at(-1)
      assert.equal((await panel('approve', { id:c.id,expectedVersion:c.version })).status, 200)
    }
    await stepOf(host, events, ++turn); respond(events, turn, evidence); await stop(turn, new AbortController().signal)
    assert.equal((await all()).filter(n => n.status === 'active').map(n => n.title).join(), 'C')
    assert.equal((await all()).some(n => n.previousId === b.id), false)
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('retro mode injects project notes every turn and writes bounded drafts for review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-goal-retro-')), events = []
  const evidence = 'A 的导出结果与验收样例逐项一致。'
  let reviews = 0
  await writeFile(join(root, 'app.js'), 'export const a = 1\n', 'utf8')
  const host = await startHost({ cwd: root, events, async createChild(options) {
    reviews += 1
    options.setup({
      tools: { restrict: value => assert.deepEqual(value, { allow: [] }), guard: guard => assert.ok(guard({})) },
      systemPrompt: { section: s => assert.equal(s.complete, true), suppressRuntimeContext() {} },
    })
    const reply = {
      done: true, evidence,
      goals: [
        { title: 'B', body: '核对下一批数据', criteria: '逐条匹配' },
        { title: 'C', body: '整理第二批样本', criteria: '索引完整' },
        { title: 'B', body: '核对下一批数据', criteria: '不应写入' },
      ],
      constraints: [
        { title: '约束X', body: '不要把导出顺序改掉', reason: '调用方按顺序读取', refs: [{ path: 'app.js', line: 1 }] },
        { title: '约束Y', body: '不要吞掉错误', reason: '否则排障没有线索' },
        { title: '约束X', body: '同批重复标题', reason: '不应写入' },
      ],
    }
    return { dispose() {}, agent: {
      session: { id: options.sessionId, snapshotEvents: () => [
        { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: JSON.stringify(reply) }] } } },
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ] },
      followup(message) {
        assert.ok(message.content[0].text.includes(evidence), '复盘提示要带本轮结果')
        assert.ok(message.content[0].text.includes('约束C0'), '复盘提示要带已批准约束')
        assert.ok(message.content[0].text.includes('A'), '复盘提示要带当前目标')
      },
      async whenIdle() {},
    } }
  } })
  try {
    const panel = (subAction, input) => host.call('/plastic-memories/project', { session: 's1', action: 'note', subAction, ...input })
    const all = async () => (await host.call('/plastic-memories/project', { session: 's1', action: 'status' })).json.project.notes
    await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })
    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'settings', retroEnabled: true })).status, 200)
    const created = await panel('create', { kind: 'goal', title: 'A', body: '生成数据', criteria: '逐条匹配' })
    assert.equal(created.status, 200, JSON.stringify(created.json))
    const [draft] = created.json.notes
    const [a] = (await panel('approve', { id: draft.id, expectedVersion: draft.version })).json.notes
    const c0 = (await panel('create', { kind: 'constraint', title: '约束C0', body: '不要改导出顺序', reason: '调用方按顺序读取' })).json.notes.at(-1)

    const memory = admittedMemoryOf(await stepOf(host, events, 1, 1))
    assert.match(memory, /以下是本项目已批准的约束与当前目标/)
    assert.match(memory, /请先遵循这些约束/)
    assert.ok(memory.includes(c0.body), memory)
    assert.ok(memory.includes('当前目标：A'))
    respond(events, 1, evidence)
    const stop = (turn, signal) => host.fire('agent/turn-stopping', { agent: host.agent, turn, signal })
    await Promise.all([stop(1), stop(1)])
    assert.equal(reviews, 1, '同一轮只能复盘一次')

    const notes = await all()
    const done = notes.find(n => n.id === a.id)
    assert.equal(done.status, 'done')
    assert.equal(done.evidence, evidence)
    const goals = notes.filter(n => n.kind === 'goal' && n.status === 'draft')
    assert.deepEqual(goals.map(n => n.title), ['B', 'C'], '最多三条，重复标题跳过')
    assert.ok(goals.every(n => n.previousId === a.id), '新目标挂在刚完成的目标下')
    const constraints = notes.filter(n => n.kind === 'constraint' && n.status === 'draft')
    assert.deepEqual(constraints.map(n => n.title), ['约束X', '约束Y'], '同批重复标题跳过')
    assert.deepEqual(constraints[0].refs.map(r => [r.path, r.line]), [['app.js', 1]], '可选引用仍要校验并保存')
    assert.deepEqual(constraints[1].refs, [], '没有引用也能落盘')

    const before = await previewMemoryOf(host)
    assert.ok(!before.includes('不要把导出顺序改掉'), '待审约束不能进入注入')
    assert.ok(!before.includes('当前目标：B'), '待审目标不能进入注入')
    assert.match(before, /当前没有已批准的目标/)

    const b = (await panel('approve', { id: goals[0].id, expectedVersion: goals[0].version })).json.notes.find(n => n.id === goals[0].id)
    const x = (await panel('approve', { id: constraints[0].id, expectedVersion: constraints[0].version })).json.notes.find(n => n.id === constraints[0].id)
    assert.equal(b.status, 'active')
    assert.equal(x.status, 'approved')
    const after = await previewMemoryOf(host)
    assert.ok(after.includes('当前目标：B'))
    assert.ok(after.includes('不要把导出顺序改掉'))

    const nextTurn = admittedMemoryOf(await stepOf(host, events, 2, 1))
    assert.match(nextTurn, /当前目标：B/)
    assert.ok(nextTurn.includes('不要把导出顺序改掉'), '复盘模式下已批准约束每轮重新注入')

    await stop(1)
    assert.equal(reviews, 1, '已经复盘并已结束的轮次不能再触发')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('project memory switch initializes an empty project instead of staying unopenable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-retro-init-'))
  const host = await startHost({ cwd: root })
  try {
    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    // .plame/ 还不存在；打开项目记忆开关必须顺手建好空骨架。
    // 客户端会避免把空 revision 当成期望版本（见 client-registration 的契约断言）。
    const opened = await host.call('/plastic-memories/project', { session: 's1', action: 'settings', retroEnabled: true })
    assert.equal(opened.status, 200, JSON.stringify(opened.json))
    const status = await host.call('/plastic-memories/project', { session: 's1', action: 'status' })
    assert.equal(status.json.project.retroEnabled, true)
    assert.equal(status.json.project.missing, undefined)
    const files = await readdir(join(root, '.plame'))
    assert.ok(files.includes('config.json') && files.includes('notes.json'))
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('project memory switch opens project management and memory in one request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-retro-open-'))
  const host = await startHost({ cwd: root })
  try {
    // 项目总开关还没开，项目记忆开关也应能一次点开；不能把两次写入
    // 拆成两个可能落到不同工作区的请求。
    const opened = await host.call('/plastic-memories/project', { session: 's1', action: 'open' })
    assert.equal(opened.status, 200, JSON.stringify(opened.json))
    const status = await host.call('/plastic-memories/project', { session: 's1', action: 'status' })
    assert.equal(status.json.project.enabled, true)
    assert.equal(status.json.project.retroEnabled, true)
    assert.ok((await readdir(join(root, '.plame'))).includes('config.json'))
    assert.ok((await readdir(join(root, '.plame'))).includes('notes.json'))
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('enabling a note that used to be on the last page floats it into the first page', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-float-page-'))
  const host = await startHost({ cwd: root })
  try {
    // create 会把新便签插到最前；倒序创建，最终顺序是 one..nine，nine 在最后一页。
    const names = ['nine', 'eight', 'seven', 'six', 'five', 'four', 'three', 'two', 'one']
    const notes = {}
    for (const name of names) notes[name] = await create(host, name)
    // 把除第九条外的八条都关掉，只留下第九条作为唯一候选：它若在第一页之外，
    // 打开后必须靠分页顺序直接回到第一页。
    for (const name of names.filter((name) => name !== 'nine')) {
      const before = await orderOf(host)
      assert.equal((await host.call('/plastic-memories/note', {
        action: 'toggle', id: notes[name].id, modeId: before.modeId, enabled: false, revision: before.revision,
      })).status, 200)
    }
    // 再把第九条关掉：九条都未启用，第一页看不到第九条。
    let page = await orderOf(host)
    assert.equal((await host.call('/plastic-memories/note', {
      action: 'toggle', id: notes.nine.id, modeId: page.modeId, enabled: false, revision: page.revision,
    })).status, 200)
    const firstPage = async () => {
      const { status, json } = await host.call('/plastic-memories/snapshot', undefined, '?offset=0&limit=8')
      assert.equal(status, 200, JSON.stringify(json))
      return json
    }
    page = await firstPage()
    assert.ok(!page.notes.items.some((note) => note.title === 'nine'), '第九条还在第一页之外')
    // 再打开：它是唯一启用项，分页按显示顺序切，应该直接回到第一页。
    const latest = await orderOf(host)
    assert.equal((await host.call('/plastic-memories/note', {
      action: 'toggle', id: notes.nine.id, modeId: latest.modeId, enabled: true, revision: latest.revision,
    })).status, 200)
    page = await firstPage()
    assert.ok(page.notes.items.some((note) => note.title === 'nine'), '启用后不必加载更多就能看到它')
    assert.equal(page.notes.items[0].title, 'nine', '启用项整体上浮到第一页最前')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('damaged project refuses settings writes instead of overwriting the bad config', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-damaged-project-'))
  const host = await startHost({ cwd: root })
  try {
    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    assert.equal((await projectNoteOf(host, 's1', 'create', {
      kind: 'constraint', title: '约束', body: '不要覆盖坏文件', reason: '否则原件丢失',
    })).status, 200)
    const configPath = join(root, '.plame', 'config.json')
    const broken = '{"schemaVersion":1,"retroEnabled":'
    await writeFile(configPath, broken, 'utf8')
    const saved = await host.call('/plastic-memories/project', { session: 's1', action: 'settings', retroEnabled: true })
    assert.equal(saved.status, 500, JSON.stringify(saved.json))
    assert.match(saved.json.message, /损坏/, '损坏时只允许恢复，不允许拿默认值覆盖')
    assert.equal(await readFile(configPath, 'utf8'), broken, '坏文件必须原样保留')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('half-initialized project can be completed instead of being called damaged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-half-project-'))
  const host = await startHost({ cwd: root })
  try {
    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    await mkdir(join(root, '.plame'), { recursive: true })
    await writeFile(join(root, '.plame', 'config.json'), '{"schemaVersion":1}\n', 'utf8')
    const before = await host.call('/plastic-memories/project', { session: 's1', action: 'status' })
    assert.equal(before.json.project.missing, true, '只缺 notes 应显示为可补全，而不是损坏')
    assert.equal(before.json.project.damaged, undefined)
    const opened = await host.call('/plastic-memories/project', { session: 's1', action: 'settings', retroEnabled: true })
    assert.equal(opened.status, 200, JSON.stringify(opened.json))
    const after = await host.call('/plastic-memories/project', { session: 's1', action: 'status' })
    assert.equal(after.json.project.damaged, undefined)
    assert.equal(after.json.project.retroEnabled, true)
    assert.ok((await readdir(join(root, '.plame'))).includes('notes.json'))
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('project generate writes both config and notes together, never a half project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-project-init-'))
  const host = await startHost({ cwd: root })
  try {
    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    const generated = await host.call('/plastic-memories/project', { session: 's1', action: 'generate' })
    assert.equal(generated.status, 200, JSON.stringify(generated.json))
    const status = await host.call('/plastic-memories/project', { session: 's1', action: 'status' })
    assert.equal(status.json.project.damaged, undefined, '骨架齐全，不能判成损坏')
    const files = await readdir(join(root, '.plame'))
    assert.ok(files.includes('config.json') && files.includes('notes.json'), '两个文件必须一起出现')
  } finally { await host.stop(); await rm(root, { recursive: true, force: true }) }
})

test('approved successor alone enters the next wire preview and admitted request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-goal-wire-'))
  const events = [], requests = [], unsolicited = []
  const host = await startHost({ cwd: root, events })
  try {
    host.agent.followup = (...args) => unsolicited.push({ method: 'followup', args })
    host.agent.inject = (...args) => unsolicited.push({ method: 'inject', args })
    const panel = async (subAction, args) => {
      const { status, json } = await projectNoteOf(host, 's1', subAction, args)
      assert.equal(status, 200, JSON.stringify(json))
      return json.notes
    }
    const dispatch = async (turn, step = 1) => {
      await stepOf(host, events, turn, step, { capture: messages => requests.push(structuredClone(messages)) })
      return admittedMemoryOf(requests.at(-1))
    }

    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    await enableProjectMemory(host)
    const [unrelated] = await panel('create', { kind: 'goal', title: '另一个草案', body: '提取陶片的纹样', criteria: '导出纹样索引' })
    const aDraft = (await panel('create', { kind: 'goal', title: 'A', body: '整理蓝帆航线', criteria: '核对十处港口' })).at(-1)
    const a = (await panel('approve', { id: aDraft.id, expectedVersion: aDraft.version })).at(-1)
    assertCurrentGoal(await previewMemoryOf(host), a, [unrelated])
    assertCurrentGoal(await dispatch(1), a, [unrelated])
    const evidence = '十处港口逐一核对完毕。'
    respond(events, 1, evidence, 'tool-calls')
    const tool = host.tool('project_note')
    const run = args => tool.execute(args, { agent: host.agent })
    assert.equal((await run({ action: 'complete', id: a.id, expectedVersion: a.version, evidence,
      title: 'B', body: '调查石桥拱面', criteria: '量出三个桥孔' })).ok, true)
    const { notes } = JSON.parse((await run({ action: 'list' })).text)
    const completed = notes.find(n => n.id === a.id)
    const b = notes.find(n => n.previousId === a.id)
    assert.equal(completed.status, 'done')
    assert.equal(completed.evidence, evidence)
    assert.equal(b?.status, 'draft')
    const bIndex = notes.indexOf(b)
    const card = await host.call('/plastic-memories/snapshot', undefined, '?session=s1&limit=1&offset=' + bIndex)
    assert.equal(card.status, 200, JSON.stringify(card.json))
    assert.deepEqual(card.json.project.notes.items.map(n => n.id), [b.id], '上一目标不在这一页')
    assert.deepEqual(card.json.project.notes.items[0].review, { body: b.body, previous: { title: a.title, evidence } })
    await endTurnOf(host, events, 1)

    assertCurrentGoal(await previewMemoryOf(host), null, [a, b, unrelated])
    assertCurrentGoal(await dispatch(2), null, [a, b, unrelated])
    const edited = (await panel('update', { id: b.id, expectedVersion: b.version,
      body: '盘点青铜展柜', criteria: '签收七件展品' })).find(n => n.id === b.id)
    const before = { requests: requests.length, events: events.length }
    const approved = (await panel('approve', { id: b.id, expectedVersion: edited.version })).find(n => n.id === b.id)
    assert.equal(approved.status, 'active')
    assert.deepEqual(unsolicited, [], '审核不得向会话调用 followup 或 inject')
    assert.equal(requests.length, before.requests)
    assert.equal(events.length, before.events)
    assertCurrentGoal(await dispatch(2, 2), null, [a, b, edited, unrelated])
    await endTurnOf(host, events, 2)

    const wire = await previewMemoryOf(host)
    const request = await dispatch(3)
    for (const text of [wire, request]) assertCurrentGoal(text, approved, [a, b, unrelated])
    assert.equal(request, wire, '使用同一份当前项目目标，不从旧请求回填')
    assert.equal(events.find(e => e.type === 'user/message' && e.data.id === requests[0].at(-1).id)?.data.content[0].text,
      admittedMemoryOf(requests[0]), '已接纳的 A 留在历史里，不回填到下一轮目标段')
  } finally {
    await host.stop()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('legacy goals require human review and competing approvals leave one active goal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-legacy-goals-')), events = []
  const host = await startHost({ cwd: root, events })
  try {
    const dir = join(root, '.plame')
    const legacy = [
      { id: 'old-on', kind: 'goal', title: '旧目标一', body: '保留古籍原文', enabled: true, version: 3 },
      { id: 'old-off', kind: 'goal', title: '旧目标二', body: '整理印章草稿', enabled: false, version: 7 },
    ]
    await mkdir(dir)
    await writeFile(join(dir, 'config.json'), JSON.stringify(emptyConfig()))
    await writeFile(join(dir, 'notes.json'), JSON.stringify({ schemaVersion: 1, notes: legacy }))
    assert.equal((await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })).status, 200)
    await enableProjectMemory(host)
    const panel = (subAction, body) => projectNoteOf(host, 's1', subAction, body)
    const run = args => host.tool('project_note').execute(args, { agent: host.agent })
    const list = async () => JSON.parse((await run({ action: 'list' })).text).notes
    const before = await list()
    assert.deepEqual(before.map(({ id, kind, title, body, enabled, version }) => ({ id, kind, title, body, enabled, version })), legacy)
    assert.deepEqual(before.map(n => n.status), ['draft', 'draft'])
    assertCurrentGoal(await previewMemoryOf(host), null, legacy)
    assertCurrentGoal(admittedMemoryOf(await stepOf(host, events, 1)), null, legacy)
    const missingCriteria = await panel('approve', { id: legacy[0].id, expectedVersion: legacy[0].version })
    assert.notEqual(missingCriteria.status, 200)
    assert.match(missingCriteria.json.message, /验收条件/)

    const proposed = { kind: 'goal', title: 'AI 提案', body: '编制馆藏清单', criteria: '比对三份台账' }
    assert.equal((await run({ action: 'create', ...proposed })).ok, true, '目标草案不需要约束的原因或引用')
    const proposal = (await list()).find(n => n.title === proposed.title)
    assert.equal(proposal?.status, 'draft')
    await assert.rejects(run({ action: 'approve', id: proposal.id, expectedVersion: proposal.version }), /未知/)
    await assert.rejects(run({ action: 'update', id: proposal.id, body: '绕过审核' }), /审核/)

    const prepared = []
    for (const [i, goal] of legacy.entries()) {
      const saved = await panel('update', { id: goal.id, expectedVersion: goal.version, criteria: '复核目录页 ' + (i + 1) })
      assert.equal(saved.status, 200, JSON.stringify(saved.json))
      prepared.push(saved.json.notes.find(n => n.id === goal.id))
    }
    const stale = await panel('update', { id: legacy[1].id, expectedVersion: legacy[1].version, criteria: '旧稿不能写回' })
    assert.notEqual(stale.status, 200)
    assert.match(stale.json.message, /其他改动/)

    const raced = await Promise.all(prepared.map(n => panel('approve', { id: n.id, expectedVersion: n.version })))
    assert.equal(raced.filter(r => r.status === 200).length, 1)
    assert.match(raced.find(r => r.status !== 200).json.message, /当前目标/)
    const rows = await list()
    const active = rows.filter(n => n.status === 'active')
    assert.equal(active.length, 1)
    const loser = prepared.find(n => n.id !== active[0].id)
    assert.deepEqual(rows.find(n => n.id === loser.id), loser, '并发失败不改草稿、内容或开关')
    const rejected = await panel('reject', { id: loser.id, expectedVersion: loser.version })
    assert.equal(rejected.status, 200)
    const rejectedNote = rejected.json.notes.find(n => n.id === loser.id)
    assert.equal(rejectedNote.status, 'rejected')
    assert.equal(rejectedNote.enabled, loser.enabled)
    assertCurrentGoal(await previewMemoryOf(host), active[0], [loser, proposed])
    await endTurnOf(host, events, 1)
    assertCurrentGoal(admittedMemoryOf(await stepOf(host, events, 2)), active[0], [loser, proposed])
  } finally {
    await host.stop()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('project goals stay in their own workspace and a final goal creates no successor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-goal-workspaces-')), events = [], otherEvents = []
  const cwd = join(root, 'first'), otherCwd = join(root, 'second')
  await Promise.all([mkdir(cwd), mkdir(otherCwd)])
  const other = { session: { id: 's2', meta: { cwd: otherCwd }, snapshotEvents: () => otherEvents } }
  const host = await startHost({ cwd, events, additionalAgents: [other] })
  try {
    for (const session of ['s1', 's2']) {
      assert.equal((await host.call('/plastic-memories/project', { session, action: 'toggle', enabled: true })).status, 200)
      await enableProjectMemory(host, session)
    }
    const note = async (session, subAction, fields) => {
      const result = await projectNoteOf(host, session, subAction, fields)
      assert.equal(result.status, 200, JSON.stringify(result.json))
      assert.equal(result.json.notes.length, 1)
      return result.json.notes[0]
    }
    const aDraft = await note('s1', 'create', { kind: 'goal', title: '工作区一', body: '清点地图底稿', criteria: '六份地图已归盒' })
    const zDraft = await note('s2', 'create', { kind: 'goal', title: '工作区二', body: '修订钟面图样', criteria: '十二处刻度已校验' })
    const wrongApproval = await projectNoteOf(host, 's2', 'approve', { id: aDraft.id, expectedVersion: aDraft.version })
    assert.notEqual(wrongApproval.status, 200)
    const a = await note('s1', 'approve', { id: aDraft.id, expectedVersion: aDraft.version })
    const z = await note('s2', 'approve', { id: zDraft.id, expectedVersion: zDraft.version })
    assertCurrentGoal(await previewMemoryOf(host, 's1'), a, [z])
    assertCurrentGoal(await previewMemoryOf(host, 's2'), z, [a])
    assertCurrentGoal(admittedMemoryOf(await stepOf(host, events, 1)), a, [z])
    assertCurrentGoal(admittedMemoryOf(await stepOf(host, otherEvents, 1, 1, { agent: other })), z, [a])

    const tool = host.tool('project_note')
    const final = { action: 'complete', id: a.id, expectedVersion: a.version, final: true, evidence: a.criteria }
    respond(otherEvents, 1, z.criteria, 'tool-calls')
    await assert.rejects(tool.execute(final, { agent: other }), /本轮.*版本/)
    respond(events, 1, a.criteria, 'tool-calls')
    assert.equal((await tool.execute(final, { agent: host.agent })).ok, true)
    const current = async agent => JSON.parse((await tool.execute({ action: 'list' }, { agent })).text).notes
    const done = await current(host.agent)
    assert.equal(done.length, 1, 'final:true 不创建继任草案')
    assert.equal(done[0].id, a.id)
    assert.equal(done[0].status, 'done')
    assert.equal(done[0].evidence, final.evidence)
    assert.deepEqual(await current(other), [z], '另一工作区的目标和版本不受影响')
    await endTurnOf(host, events, 1)
    assertCurrentGoal(await previewMemoryOf(host, 's1'), null, [a, z])
    assertCurrentGoal(admittedMemoryOf(await stepOf(host, events, 2)), null, [a, z])
    assertCurrentGoal(await previewMemoryOf(host, 's2'), z, [a])
    assertCurrentGoal(admittedMemoryOf(await stepOf(host, otherEvents, 2, 1, { agent: other })), z, [a])
  } finally {
    await host.stop()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('project_note executes from the tool scope, not the web-route scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-project-tool-')), events = []
  try {
    const host = await startHost({ cwd: root, events })
    try {
      await host.call('/plastic-memories/project', { session: 's1', action: 'toggle', enabled: true })
      await mkdir(join(root, '.plame'), { recursive: true })
      await writeFile(join(root, '.plame', 'config.json'), JSON.stringify({
        schemaVersion: 1,
        boundModeId: '',
        skillsOverride: false,
        skills: [],
        retroEnabled: true,
        codeScope: { include: [], ignore: [], maxFiles: 40, maxBytesPerFile: 20000 },
      }), 'utf8')
      await writeFile(join(root, '.plame', 'notes.json'), JSON.stringify({ schemaVersion: 1, notes: [] }), 'utf8')
      const tool = host.tool('project_note')
      assert.ok(tool, 'project_note 工具必须真的注册到宿主')
      // 真实会话里 execute 在 apply 作用域：这里不能出现 resolveWorkspace
      // 这种只在 exposeService 里才有的名字，否则实际调用会 ReferenceError。
      await writeFile(join(root,'app.js'),'one\ntwo\nthree\nfour\n')
      const exec = { agent: host.agent }
      const result = await tool.execute(
        { action: 'create', title: 'AI 便签', body: '不要交换第二行和第三行', reason: '解析器按顺序读取两行', kind: 'constraint', refs: [{path:'app.js',line:2,endLine:3}] },
        { agent: { session: { id: 's1', meta: { cwd: root } } } },
      )
      assert.equal(result.ok, true)
      assert.match(result.text, /已写入项目便签/)
      const run = args => tool.execute(args,exec)
      const lookup = async (line) => JSON.parse((await run({action:'lookup',path:'app.js',line})).text)
      const all = JSON.parse((await run({ action: 'lookup', path: 'app.js' })).text)
      assert.deepEqual(all, (await host.call('/plastic-memories/project', { session: 's1', action: 'lookup', path: 'app.js' })).json)
      assert.equal(all.notes[0].reason, '解析器按顺序读取两行')
      assert.equal(all.notes[0].refs[0].snippet, 'two\nthree')
      const withoutReason = { action: 'create', kind: 'constraint', title: '缺原因', body: '不要删除第一行的头标记', refs: [{ path: 'app.js', line: 1 }] }
      await assert.rejects(run(withoutReason), /原因/)
      await assert.rejects(run({ ...withoutReason, body: '  ', reason: '解析器用它识别格式' }), /正文/)
      for (const path of ['../outside.js', '.plame/notes.json']) await assert.rejects(run({ ...withoutReason, reason: '解析器用它识别格式', refs: [{ path, line: 1 }] }))
      await assert.rejects(run({ ...withoutReason, reason: '解析器用它识别格式', refs: [{ path: 'app.js', line: 2, endLine: 99 }] }), /末尾/)
      await assert.rejects(run({action:'lookup',path:'app.js',line:5,endLine:99}), /范围/)
      assert.equal((await lookup(3)).notes.length,1)
      await writeFile(join(root,'app.js'),'zero\none\ntwo\nthree\nfour\n')
      assert.equal((await lookup(2)).notes.length,0)
      const [moved] = (await lookup(4)).notes[0].refs
      assert.deepEqual([moved.line, moved.endLine, moved.snippet], [3, 4, 'two\nthree'])
      const original = JSON.parse(await readFile(join(root, '.plame', 'notes.json'), 'utf8')).notes[0]
      assert.equal(original.refs[0].line, 2, '查询成功也不能自动写回位置')
      await writeFile(join(root,'app.js'),'zero\none\ntwo\nchanged\nfour\n')
      assert.equal((await lookup(4)).stale.length,1)
      const staleStatus = (await host.call('/plastic-memories/project', { session: 's1', action: 'status' })).json.project
      assert.deepEqual(staleStatus.notes[0].locations, [{ path: 'app.js', stale: true }])
      const repeated = 'one\ntwo\nthree\nfour\n\n'
      await writeFile(join(root,'app.js'), repeated + repeated)
      assert.equal((await lookup(2)).notes.length, 0, '重复且上下文相同不能猜选第一处')
      assert.equal((await lookup(2)).stale.length, 1)
      const panel = (subAction, body) => host.call('/plastic-memories/project',{session:'s1',action:'note',subAction,...body})
      // 工具也能创建没有代码引用的约束：引用是可选项，不是新建门槛。
      const noRef = await run({ action: 'create', kind: 'constraint', title: '无引用', body: '不要交换第二行和第三行', reason: '解析器按顺序读取两行' })
      assert.equal(noRef.ok, true, '工具创建无引用约束应成功')
      const noRefNote = JSON.parse((await run({ action: 'list' })).text).notes.find(n => n.title === '无引用')
      assert.ok(noRefNote)
      assert.deepEqual(noRefNote.refs, [])
      assert.equal((await run({ action: 'delete', id: noRefNote.id })).ok, true, '约束仍可删除')
      const rebound = await panel('update', { id: original.id, expectedVersion: original.version,
        refsReplace: [{ from: original.refs[0], to: { path: 'app.js', line: 7, endLine: 8 } }] })
      assert.equal(rebound.status, 200)
      assert.equal((await lookup(2)).notes.length, 0)
      assert.deepEqual((await lookup(8)).notes[0].refs.map(r => [r.line, r.endLine]), [[7, 8]])
      const first = (await panel('create',{kind:'goal',title:'A',body:'实现 A',criteria:'A 通过'})).json.notes.at(-1)
      assert.equal(first.status,'draft')
      const active=(await panel('approve',{id:first.id,expectedVersion:first.version})).json.notes.at(-1)
      assert.equal(active.status,'active')
      await assert.rejects(run({action:'delete',id:active.id}),/删除目标/)
      const finish={action:'complete',id:active.id,expectedVersion:active.version,title:'B',body:'实现 B',criteria:'B 通过',evidence:'A 测试通过'}
      await assert.rejects(run(finish), /本轮/, '仅查询或看到目标 id 不等于本轮收到了目标')
      const [memory] = await stepOf(host, events, 1, 1, { commit: false })
      assert.ok(memory.content[0].text.includes('实现 A'))
      await assert.rejects(run(finish), /实际收到/, '提出注入但未被宿主收录不能完成')
      events.push({ type: 'user/message', data: memory })
      respond(events, 1, 'A 测试通过', 'tool-calls')
      await assert.rejects(run({ ...finish, evidence: '  ' }), /依据/)
      await assert.rejects(tool.execute(finish, { agent: { session: { id: 'other', meta: { cwd: root }, snapshotEvents: () => events } } }), /本轮/)
      await assert.rejects(run({ ...finish, expectedVersion: active.version + 1 }), /版本/)
      const twoFinishes = await Promise.allSettled([run(finish), run(finish)])
      assert.equal(twoFinishes.filter(r => r.status === 'fulfilled').length, 1)
      await assert.rejects(run(finish),/版本/)
      const notes=JSON.parse((await run({action:'list'})).text).notes
      assert.equal(notes.find(n=>n.id===active.id).status,'done')
      const draft=notes.at(-1)
      assert.equal(draft.status,'draft'); assert.equal(draft.previousId,active.id)
      const revised=(await panel('update',{id:draft.id,expectedVersion:draft.version,body:'先做 B2',criteria:'B2 通过'})).json.notes.at(-1)
      assert.notEqual((await panel('approve',{id:draft.id,expectedVersion:draft.version})).status,200)
      const approved=(await panel('approve',{id:draft.id,expectedVersion:revised.version})).json.notes.at(-1)
      assert.equal(approved.status,'active'); assert.equal(approved.body,'先做 B2')
      const saved = JSON.parse(await readFile(join(root, '.plame', 'notes.json'), 'utf8'))
      assert.ok(saved.notes.some((note) => note.title === 'AI 便签'), '工具必须写到当前工作区')
      await new Promise((resolve) => setTimeout(resolve, 50))
      const status = await host.call('/plastic-memories/project', { session: 's1', action: 'status' })
      assert.equal(status.status, 200)
      assert.ok(status.json.project.notes.some((note) => note.title === 'AI 便签'), JSON.stringify(status.json.project))
    } finally {
      await host.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
