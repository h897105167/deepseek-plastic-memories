/**
 * 本机上的两类「可改写提示词」。
 *
 * 一类是工作区指令文件（AGENTS.md / CLAUDE.md 及其 .local 变体）——宿主
 * `dsh-agent-instructions` 在每次装配时按「全局 → 共享 → 项目根 → 工作目录」的
 * 顺序读取它们，所以这里用同一套发现规则列出文件，读回原文、写回磁盘。
 *
 * 另一类是部署人设（`deployment:persona-prefix` / `deployment:persona-suffix`），
 * 它由 preset 里的 `@deepseek-ai/dsh-persona` 提供。安装目录里的 YAML 不应该被
 * 面板直接改，所以这里不碰安装目录：改写保存在插件自己的数据目录里，装配时在
 * `system-prompt/assemble` 瀑布的返回值上替换对应段的正文。宿主把瀑布的正文当
 * 权威（complete 段除外，装配完会被恢复），因此下一轮请求就生效，而且可以一键
 * 恢复原文。
 *
 * 模块只做文件与状态，不认 HTTP；路由层负责校验会话与权限。
 *
 * @module deepseek-plastic-memories/machine
 */

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { lstat, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { readSideFile, writeSideFile } from './store.mjs'

/** 单个指令文件的读取上限。宿主自己的默认 maxSourceBytes 是 1 MiB；这里跟它
 * 保持一致，否则大文件会被插件提前截断，和内核看到的原文不同。 */
const MAX_INSTRUCTION_BYTES = 1024 * 1024

/** 面板最多列出多少个目录层级的候选，避免在超深仓库里铺出上百行。 */
const MAX_DIRECTORIES = 8

/** 指令文件候选，与宿主默认值保持一致。 */
const BASE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md']
const LOCAL_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md']

/** 部署人设里允许改写的段。 */
export const MACHINE_PROMPT_SECTIONS = ['deployment:persona-prefix', 'deployment:persona-suffix']
export const MACHINE_EXTRA_SECTION = 'plastic-memories:machine-prompt'

/** 本机补充提示词的排序：紧跟部署人设后缀之后。 */
const MACHINE_EXTRA_ORDER = 10201

/**
 * 解析 harness home。
 *
 * 宿主 `dsh-home-paths` 的规则是 `$DSH_HOME` 优先，否则 `~/.dsh`；这里照抄，
 * 不读插件配置，避免面板和宿主看到两个不同的 home。
 *
 * @returns {string} 绝对路径。
 */
export function dshHome() {
  const env = process.env.DSH_HOME
  return env !== undefined && env !== '' ? resolve(env) : join(homedir(), '.dsh')
}

/**
 * 解析共享 agents home。
 *
 * @returns {string} 绝对路径。
 */
export function agentsHome() {
  const env = process.env.DSH_AGENTS_HOME
  return env !== undefined && env !== '' ? resolve(env) : join(homedir(), '.agents')
}

/**
 * 从工作目录向上找项目根：第一个含 `.git` 的目录。找不到就用工作目录本身，
 * 与宿主 `findProjectRoot` 的回落一致。
 *
 * @param {string} cwd - 工作目录。
 * @returns {Promise<string>} 项目根。
 */
export async function findProjectRoot(cwd) {
  let current = resolve(cwd)
  for (;;) {
    try {
      const info = await stat(join(current, '.git'))
      if (info.isDirectory() || info.isFile()) return current
    } catch {
      // 没有标记，继续向上。
    }
    const parent = dirname(current)
    if (parent === current) return resolve(cwd)
    current = parent
  }
}

/**
 * 从项目根到工作目录的目录链。
 *
 * @param {string} root - 项目根。
 * @param {string} cwd - 工作目录。
 * @returns {string[]} 目录数组，从宽泛到具体。
 */
export function ancestorChain(root, cwd) {
  const start = resolve(root)
  const end = resolve(cwd)
  const same = process.platform === 'win32'
    ? (left, right) => left.toLowerCase() === right.toLowerCase()
    : (left, right) => left === right
  const startKey = start.toLowerCase() + sep
  const chain = []
  let current = end
  for (;;) {
    chain.unshift(current)
    if (same(current, start)) break
    const parent = dirname(current)
    if (parent === current) break
    // 工作目录不在项目根下面时，不要一路走到盘符根：只取到项目根为止。
    if (!(current.toLowerCase() + sep).startsWith(startKey) && !same(current, start)) {
      chain.length = 0
      chain.push(start)
      break
    }
    current = parent
  }
  if (chain.length <= MAX_DIRECTORIES) return chain
  // 层数上限只裁中间层：项目根和工作目录是用户最需要看到的两个落点，
  // 工作目录再深也不能把根挤掉。
  return [chain[0], ...chain.slice(-(MAX_DIRECTORIES - 1))]
}

/**
 * 指令文件在面板上的显示名。
 *
 * @param {string} path - 绝对路径。
 * @param {string} workspace - 工作目录。
 * @param {string} root - 项目根。
 * @param {{ dsh: string, agents: string }} homes - 两个 home。
 * @returns {{ display: string, scope: string, label: string, depth: number }} 描述。
 */
function describePath(path, workspace, root, homes) {
  // 显示名与宿主 `dsh-home-paths` 一致：默认根写 `~/.dsh` / `~/.agents`，只有
  // 环境变量把根指到别处时才用 `$DSH_HOME` / `$DSH_AGENTS_HOME`。固定写变量名会
  // 让默认安装的用户看到一条宿主从不使用的路径。
  const dshLabel = resolve(homes.dsh) === resolve(homedir(), '.dsh') ? '~/.dsh' : '$DSH_HOME'
  const agentsLabel = resolve(homes.agents) === resolve(homedir(), '.agents') ? '~/.agents' : '$DSH_AGENTS_HOME'
  // 只有 home 根目录下的那四个固定候选才是全局文件。不能按「路径在 home 目录
  // 下面」判断：项目目录完全可能就在 `C:\Users\...` 里，那样所有项目 AGENTS.md
  // 都会被误认成全局，跨作用域去重就会把不同项目的同文小节吞掉。
  const absolute = resolve(path)
  const isHomeCandidate = (home, name) => absolute === resolve(join(home, name))
  if (BASE_CANDIDATES.some((name) => isHomeCandidate(homes.dsh, name))
    || LOCAL_CANDIDATES.some((name) => isHomeCandidate(homes.dsh, name))) {
    return { display: dshLabel + '/' + relative(homes.dsh, path).split(sep).join('/'), scope: 'user', label: '本机全局', depth: 0 }
  }
  if (BASE_CANDIDATES.some((name) => isHomeCandidate(homes.agents, name))
    || LOCAL_CANDIDATES.some((name) => isHomeCandidate(homes.agents, name))) {
    return { display: agentsLabel + '/' + relative(homes.agents, path).split(sep).join('/'), scope: 'shared', label: '共享全局', depth: 0 }
  }
  const fromRoot = relative(root, path)
  const dir = dirname(fromRoot)
  const depth = dir === '.' ? 1 : dir.split(sep).length + 1
  const display = fromRoot.split(sep).join('/')
  const atRoot = dir === '.'
  const atWorkspace = resolve(dirname(path)) === resolve(workspace)
  const folder = dir.split(sep).join('/')
  return {
    display: display.startsWith('..') ? path : display,
    scope: 'project',
    label: atRoot && atWorkspace
      ? '项目根 · 工作区'
      : atRoot ? '项目根' : atWorkspace ? '工作区' : folder,
    depth,
  }
}

/**
 * 列出一个工作区会读到的全部指令文件候选。
 *
 * 已存在的文件读回正文；不存在的只保留「可以新建」的候选（两个全局文件、
 * 项目根与工作目录的 AGENTS.md）。这样列表不会被「每个目录 × 四个候选」的
 * 空行淹没，但想新建时仍有明确的落点。
 *
 * @param {string} workspace - 工作目录。
 * @param {object} [options]
 * @param {number} [options.maxBytes] - 单文件上限。
 * @returns {Promise<object>} { files, projectRoot, homes }。
 */
export async function listInstructionFiles(workspace, options = {}) {
  const homes = { dsh: dshHome(), agents: agentsHome() }
  const root = await findProjectRoot(workspace)
  const projectPath = resolve(root)
  let realProject = null
  try {
    realProject = await realpath(projectPath)
  } catch { /* 项目根不存在时后面 readInstructionFile 会报候选不存在 */ }
  const within = (parent, child) => {
    const rel = relative(parent, child)
    return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel))
  }
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_INSTRUCTION_BYTES
  const candidates = []
  const seen = new Set()

  /**
   * 登记一个候选。
   *
   * @param {string} path - 绝对路径。
   * @param {boolean} mustCreate - 不存在时是否也列出来。
   * @returns {Promise<void>}
   */
  const add = async (path, mustCreate) => {
    const key = resolve(path).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    // 符号链接可能指向工作区外；候选清单和正文读取都按真实文件处理，
    // 不让 `AGENTS.md -> ../secret` 变成一条可编辑来源。
    try {
      if ((await lstat(path)).isSymbolicLink()) return
    } catch { /* 不存在时继续，让 readInstructionFile 报 exists:false */ }
    // 项目里的目录联接/符号链接父目录可能把候选指向另一个项目；候选清单和
    // 正文读取都先按项目根的真实路径校验父目录。
    if (realProject !== null) {
      const absolute = resolve(path)
      if (within(projectPath, absolute)) {
        try {
          const realParent = await realpath(dirname(absolute))
          if (!within(realProject, realParent)) return
        } catch { /* 父目录还不存在（可新建候选），没有正文可泄露 */ }
      }
    }
    const info = await readInstructionFile(path, maxBytes)
    if (info.exists || mustCreate) {
      const where = describePath(path, workspace, root, homes)
      // 同一目录里的候选顺序由宿主写死：基础候选（AGENTS、CLAUDE）先于 .local
      // 变体，基础候选里也按 AGENTS → CLAUDE。只按文件名字母序排会把
      // AGENTS.local.md 提到 AGENTS.md 前面，拼接结果与宿主相反。
      const rank = [...BASE_CANDIDATES, ...LOCAL_CANDIDATES].indexOf(info.name)
      candidates.push({
        ...where,
        id: createHash('sha1').update(path).digest('hex').slice(0, 12),
        path,
        name: info.name,
        sortRank: rank < 0 ? 99 : rank,
        exists: info.exists,
        bytes: info.bytes,
        chars: info.chars,
        text: info.text,
        revision: info.revision,
        mtime: info.mtime,
        truncated: info.truncated,
        canCreate: !info.exists,
      })
    }
  }

  await add(join(homes.dsh, 'AGENTS.md'), true)
  // 共享 home 也留一个新建落点：不少用户把跨项目规则放在这里，缺失时不该只能
  // 去文件管理器里手建。
  await add(join(homes.agents, 'AGENTS.md'), true)
  const dirs = await (async () => {
    // 从目录联接启动时，findProjectRoot 会沿联接找到另一个项目的 .git；
    // 这条链上的项目候选一律不列，避免把别的项目指令带进当前会话。
    let current = resolve(workspace)
    while (true) {
      try {
        if ((await lstat(current)).isSymbolicLink()) return []
      } catch { /* 不存在 */ }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    return ancestorChain(root, workspace)
  })()
  for (const dir of dirs) {
    for (const name of BASE_CANDIDATES) {
      // 只给项目根与工作目录留一个明确的 AGENTS.md 新建落点；CLAUDE.md 和
      // 共享 home 的空文件不铺出来，免得列表被「每个目录 × 四个候选」淹没。
      await add(join(dir, name), name === 'AGENTS.md' && (dir === root || dir === resolve(workspace)))
    }
    for (const name of LOCAL_CANDIDATES) await add(join(dir, name), false)
  }

  candidates.sort((left, right) => {
    const order = { user: 0, shared: 1, project: 2 }
    return (order[left.scope] ?? 3) - (order[right.scope] ?? 3)
      || left.depth - right.depth
      || (left.sortRank ?? 99) - (right.sortRank ?? 99)
      || left.name.localeCompare(right.name)
  })
  return {
    files: candidates,
    projectRoot: root,
    workspace: resolve(workspace),
    homes,
    limits: { maxBytes, maxDirectories: MAX_DIRECTORIES },
  }
}

/**
 * 把一组已加载的指令文件渲染成宿主会发出去的那条消息。
 *
 * 逐字复刻 `dsh-agent-instructions/render.ts` 的基线格式：完整 `<system-reminder>`
 * 帧、固定 intro、文件之间空两行、每个文件以 `Instructions from: <显示路径>` 开头。
 * 候选组内按 trim 后正文去重：两个全局 home 算一组，每个项目目录算一组，同文只留
 * 最先出现的那一份——这正是宿主 `dedupInstructionFilesByCandidateGroup` 的规则。
 * 这里不做宿主的 maxBytes 预算——那是 preset 配置，插件读不到；面板会把「按磁盘
 * 推断」标出来，而不是假装字节数一定等于最终发送值。
 *
 * `spans` 用 UTF-16 下标标出每张指令便签在最终文本里的范围。区间是在转义之后
 * 按实际拼进去的片段逐个定位的，所以和模型读到的字符一一对应，而不是拿未转义
 * 的原文长度去猜。
 *
 * @param {object[]} files - {@link listInstructionFiles} 的 files。
 * @returns {{ text: string, files: object[], candidates: object[], spans: object[], bytes: number }} 渲染结果。
 */
export function renderInstructionText(files) {
  const all = (Array.isArray(files) ? files : []).filter((file) => file !== null && typeof file === 'object')
  const candidates = all.map((file) => ({
    display: file.display,
    label: file.label,
    scope: file.scope,
    depth: file.depth,
    path: file.path,
    exists: file.exists === true,
    bytes: Number(file.bytes) || 0,
    chars: Number(file.chars) || 0,
    canCreate: file.canCreate === true,
    truncated: file.truncated === true,
  }))

  // 宿主会跳过空白文件；空标题本身没有信息，留着只会让报文里多两个空行。
  // 去重必须在「跳过空白」之后做，否则一份空文件会把另一份同文但非空的文件
  // 先占掉组内名额。
  const groups = new Map()
  const usable = []
  for (const file of all) {
    if (file.exists !== true || typeof file.text !== 'string' || file.text.trim() === '') continue
    const group = file.scope === 'user' || file.scope === 'shared'
      ? 'user-global'
      : 'dir:' + dirname(resolve(String(file.path ?? ''))).toLowerCase()
    const digest = createHash('sha1').update(file.text.trim()).digest('hex')
    let seen = groups.get(group)
    if (seen === undefined) {
      seen = new Set()
      groups.set(group, seen)
    }
    if (seen.has(digest)) continue
    seen.add(digest)
    usable.push(file)
  }
  if (usable.length === 0) return { text: '', files: [], candidates, spans: [], bytes: 0 }

  const intro = 'The following workspace instructions may be relevant to your work. '
    + 'Use them as guidance when applicable. More specific instructions take precedence over broader ones. '
    + 'They do not override system, developer, or direct user instructions.'
  const escapeFrame = (text) => String(text).replaceAll('</system-reminder>', '<\\/system-reminder>')
  let body = escapeFrame(intro)
  const spans = []
  for (const file of usable) {
    const display = String(file.display ?? '')
    body += '\n\n' + escapeFrame('Instructions from: ' + display + '\n\n')
    const base = body.length
    const fileText = escapeFrame(file.text)
    body += fileText
    // 便签区间按文件内的先后顺序定位。优先用组装时给出的 start/end：直接
    // 按原文切片换算转义后的偏移，避免相同前缀的小节被 indexOf 认到前一段。
    // 没有区间（老调用方）才退回逐段向后查找。
    let cursor = 0
    for (const segment of Array.isArray(file.segments) ? file.segments : []) {
      if (segment === null || typeof segment !== 'object' || typeof segment.noteKey !== 'string' || segment.noteKey === '') continue
      const hasRange = Number.isInteger(segment.start) && Number.isInteger(segment.end)
        && segment.start >= 0 && segment.end >= segment.start && segment.end <= file.text.length
      const rawText = hasRange ? file.text.slice(segment.start, segment.end) : String(segment.text ?? '')
      const segmentText = escapeFrame(rawText)
      if (segmentText === '') continue
      let at
      if (hasRange) {
        at = escapeFrame(file.text.slice(0, segment.start)).length
        cursor = segment.end
      } else {
        at = fileText.indexOf(segmentText, cursor)
        if (at < 0) continue
        cursor = at + segmentText.length
      }
      spans.push({ noteKey: segment.noteKey, start: base + at, end: base + at + segmentText.length })
    }
  }
  const framePrefix = '<system-reminder>\n'
  const text = framePrefix + body + '\n</system-reminder>'
  const shifted = spans.map((span) => ({
    noteKey: span.noteKey,
    start: span.start + framePrefix.length,
    end: span.end + framePrefix.length,
  }))
  return {
    text,
    files: usable.map((file) => ({
      display: file.display,
      label: file.label,
      scope: file.scope,
      path: file.path,
      bytes: file.bytes,
      chars: file.chars,
    })),
    candidates,
    spans: shifted,
    bytes: Buffer.byteLength(text, 'utf8'),
  }
}

/**
 * 按磁盘现状推演工作区指令。
 *
 * 只读：不发消息、不触发宿主装配。用于「发送前预览」——新会话还没有任何事件，
 * 日志里没有 AGENTS.md，只能从同一套发现规则重算一份。
 *
 * @param {string} workspace - 工作目录。
 * @returns {Promise<object>} { text, files, bytes, projectRoot, workspace }。
 */
export async function instructionPreview(workspace) {
  const listed = await listInstructionFiles(workspace)
  const rendered = renderInstructionText(listed.files)
  return {
    ...rendered,
    projectRoot: listed.projectRoot,
    workspace: listed.workspace,
  }
}

/**
 * 读完一个指令文件。
 *
 * @param {string} path - 绝对路径。
 * @param {number} [maxBytes] - 读取上限。
 * @returns {Promise<object>} 文件描述；不存在时 exists:false。
 */
export async function readInstructionFile(path, maxBytes = MAX_INSTRUCTION_BYTES) {
  try {
    const info = await stat(path)
    if (!info.isFile()) throw Object.assign(new Error('不是普通文件'), { code: 'not-a-file' })
    const limit = Math.max(1, Number(maxBytes) || MAX_INSTRUCTION_BYTES)
    const tooBig = info.size > limit
    const raw = tooBig ? (await readFile(path)).subarray(0, limit) : await readFile(path)
    const text = raw.toString('utf8')
    return {
      path,
      name: path.split(/[\\/]/).pop() ?? 'AGENTS.md',
      exists: true,
      bytes: Buffer.byteLength(text, 'utf8'),
      fileBytes: info.size,
      chars: text.length,
      text,
      revision: createHash('sha1').update(text).digest('hex'),
      mtime: info.mtimeMs,
      truncated: tooBig,
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'not-a-file') {
      return {
        path,
        name: path.split(/[\\/]/).pop() ?? 'AGENTS.md',
        exists: false,
        bytes: 0,
        fileBytes: 0,
        chars: 0,
        text: '',
        revision: 'missing',
        mtime: 0,
        truncated: false,
      }
    }
    throw error
  }
}

/**
 * 这个工作区允许写的完整路径集合。
 *
 * 只允许宿主真的会读取的那些候选，避免路由被当成任意文件写入器。
 *
 * @param {string} workspace - 工作目录。
 * @returns {Promise<Set<string>>} 小写绝对路径集合。
 */
export async function allowedInstructionPaths(workspace) {
  const homes = { dsh: dshHome(), agents: agentsHome() }
  const root = await findProjectRoot(workspace)
  const paths = new Set()
  const add = (path) => paths.add(resolve(path).toLowerCase())
  add(join(homes.dsh, 'AGENTS.md'))
  add(join(homes.agents, 'AGENTS.md'))
  for (const dir of ancestorChain(root, workspace)) {
    for (const name of [...BASE_CANDIDATES, ...LOCAL_CANDIDATES]) add(join(dir, name))
  }
  return paths
}

/**
 * 写一个指令文件。
 *
 * 先比版本再落盘：`revision` 是内容哈希，不是 mtime——同样的内容被编辑器
 * 碰一下 mtime 会变，拿 mtime 当版本会把用户的正常保存误判成冲突。写入走
 * 同目录临时文件 + rename，尽量避免写一半留下坏文件。
 *
 * @param {object} input
 * @param {string} input.workspace - 工作目录，用于校验允许的落点。
 * @param {string} input.path - 目标文件。
 * @param {string} input.text - 新正文。
 * @param {string} [input.expectedRevision] - 面板读到的版本；不传则不做冲突检测。
 * @returns {Promise<object>} 写入后的文件描述。
 */
export async function writeInstructionFile(input) {
  const workspace = String(input.workspace ?? '')
  if (workspace === '') throw new Error('缺少工作区，无法确定能写哪些指令文件')
  const target = resolve(String(input.path ?? ''))
  const allowed = await allowedInstructionPaths(workspace)
  if (!allowed.has(target.toLowerCase())) {
    throw Object.assign(new Error('这个路径不是宿主会读取的指令文件，拒绝写入'), { status: 403 })
  }
  const text = String(input.text ?? '')
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_INSTRUCTION_BYTES) throw new Error('文件超过 ' + Math.round(MAX_INSTRUCTION_BYTES / 1024) + ' KB 上限')

  const current = await readInstructionFile(target)
  const expected = input.expectedRevision === undefined || input.expectedRevision === null ? '' : String(input.expectedRevision)
  if (expected !== '' && expected !== current.revision) {
    throw Object.assign(new Error('文件已被外部修改，请先刷新再保存'), { code: 'conflict', status: 409 })
  }

  await mkdir(dirname(target), { recursive: true })
  const temp = target + '.pm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.tmp'
  await writeFile(temp, text, 'utf8')
  try {
    await rename(temp, target)
  } catch (error) {
    // Windows 上目标正被别的进程打开时 rename 可能失败；只对这种可恢复的
    // 占用退回直接写。其它错误必须原样抛出，不能先写坏目标再报错。
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES' && error?.code !== 'EBUSY') {
      try { await (await import('node:fs/promises')).unlink(temp) } catch { /* 临时文件清不掉不算失败 */ }
      throw error
    }
    await writeFile(target, text, 'utf8')
    try { await (await import('node:fs/promises')).unlink(temp) } catch { /* 临时文件清不掉不算失败 */ }
  }
  return readInstructionFile(target)
}

/**
 * 本机系统提示词的改写状态。
 *
 * @param {object} options
 * @param {string} options.file - 状态文件。
 * @param {Function} options.log - 日志。
 * @returns {object} 控制面。
 */
export function createMachinePrompt(options) {
  const { file, log } = options
  let state = emptyState()
  /** 最近一次装配时、替换之前的原文，按段名记。 */
  const lastBase = new Map()
  /** 已经写进快照的段名，用来在 UI 上说明「这次真的替换了」。 */
  const lastApplied = new Set()
  let writing = Promise.resolve()

  /**
   * 读回状态文件；坏文件不阻塞启动，按空状态处理并留一条日志。
   *
   * @returns {Promise<void>}
   */
  const load = async () => {
    const raw = await readSideFile(file).catch(() => null)
    if (raw === null || typeof raw !== 'object') {
      state = emptyState()
      return
    }
    state = normalizeState(raw)
  }

  /**
   * 串行落盘。
   *
   * @returns {Promise<void>}
   */
  const persist = () => {
    const snapshot = JSON.parse(JSON.stringify(state))
    writing = writing.then(() => writeSideFile(file, snapshot)).catch((error) => {
      log('本机提示词状态写入失败：' + (error?.message ?? String(error)))
    })
    return writing
  }

  /**
   * 读出 UI 需要的行。
   *
   * @param {object|null} snapshot - 最近一次装配快照（已应用改写）。
   * @returns {object[]} 三段：prefix / suffix / extra。
   */
  const rows = (snapshot) => {
    const sections = Array.isArray(snapshot?.sections) ? snapshot.sections : []
    const find = (name) => sections.find((section) => section?.name === name)
    const out = []
    for (const name of MACHINE_PROMPT_SECTIONS) {
      const live = find(name)
      const stored = state.sections[name] ?? null
      const base = lastBase.has(name)
        ? lastBase.get(name)
        : (typeof stored?.base === 'string' && stored.base !== '' ? stored.base : (live?.text ?? ''))
      const enabled = stored?.enabled === true && typeof stored.text === 'string' && stored.text.trim() !== ''
      const appliedNow = lastApplied.has(name)
        || (enabled && live !== undefined && String(live.text ?? '') === String(stored?.text ?? ''))
      out.push({
        key: name === 'deployment:persona-prefix' ? 'prefix' : 'suffix',
        section: name,
        label: name === 'deployment:persona-prefix' ? '部署人设 · 前缀' : '部署人设 · 后缀',
        description: name === 'deployment:persona-prefix'
          ? '模型身份与角色；宿主默认由 preset 里的 persona 提供。'
          : '追加在提示词末尾的部署说明；默认为空。',
        present: live !== undefined,
        complete: live?.complete === true,
        editable: live?.complete !== true,
        baseText: base,
        text: stored?.text ?? '',
        enabled,
        effectiveText: enabled ? stored.text : base,
        edited: enabled,
        updatedAt: stored?.updatedAt ?? 0,
        applied: appliedNow,
      })
    }
    const extra = state.extra ?? { text: '', enabled: false }
    out.push({
      key: 'extra',
      section: MACHINE_EXTRA_SECTION,
      label: '人设补充提示词',
      description: '本插件在人设之后追加的一段系统提示词；留空或关闭就不发。',
      present: find(MACHINE_EXTRA_SECTION) !== undefined,
      complete: false,
      editable: true,
      baseText: '',
      text: extra.text ?? '',
      enabled: extra.enabled === true && String(extra.text ?? '').trim() !== '',
      effectiveText: extra.enabled === true ? extra.text : '',
      edited: extra.enabled === true && String(extra.text ?? '').trim() !== '',
      updatedAt: extra.updatedAt ?? 0,
      applied: lastApplied.has(MACHINE_EXTRA_SECTION)
        || (extra.enabled === true && find(MACHINE_EXTRA_SECTION)?.text === extra.text),
    })
    return out
  }

  /**
   * 保存一段改写。
   *
   * @param {object} input - { section, text, enabled }。
   * @returns {Promise<object>} 新状态摘要。
   */
  const save = async (input) => {
    const section = String(input.section ?? '')
    const text = String(input.text ?? '')
    const enabled = input.enabled !== false
    if (section === MACHINE_EXTRA_SECTION) {
      state.extra = { text, enabled, updatedAt: Date.now() }
    } else if (MACHINE_PROMPT_SECTIONS.includes(section)) {
      state.sections[section] = {
        text,
        enabled,
        base: lastBase.get(section) ?? state.sections[section]?.base ?? '',
        updatedAt: Date.now(),
      }
    } else {
      throw new Error('未知的本机提示词段：' + section)
    }
    state.updatedAt = Date.now()
    await persist()
    return { section, enabled, updatedAt: state.updatedAt }
  }

  /**
   * 恢复某段的原文。
   *
   * @param {string} section - 段名。
   * @returns {Promise<object>} 新状态摘要。
   */
  const reset = async (section) => {
    if (section === MACHINE_EXTRA_SECTION) {
      state.extra = { text: '', enabled: false, updatedAt: 0 }
    } else if (MACHINE_PROMPT_SECTIONS.includes(section)) {
      delete state.sections[section]
    } else {
      throw new Error('未知的本机提示词段：' + section)
    }
    state.updatedAt = Date.now()
    await persist()
    return { section, reset: true, updatedAt: state.updatedAt }
  }

  /**
   * 装配瀑布里的应用步骤。
   *
   * 只改 `sections` 的正文：顺序、插值、complete 标记都保持宿主给的原样。
   * complete 段在瀑布之后会被宿主恢复，所以有 complete 段时直接不动——
   * 否则 UI 会显示「已改写」，实际却没发出去。
   *
   * @param {object} assembly - `next()` 的返回值。
   * @param {object} [context]
   * @param {boolean} [context.own] - 是否本插件自己的子会话。
   * @returns {object} 处理后的装配结果。
   */
  const apply = (assembly, context = {}) => {
    if (context.own === true) return assembly
    if (assembly === null || assembly === undefined || !Array.isArray(assembly.sections)) return assembly
    const complete = assembly.sections.some((section) => section?.complete === true)

    // 原文先全部记下来，UI 的「原文」不依赖上一次刷新。
    for (const name of MACHINE_PROMPT_SECTIONS) {
      const section = assembly.sections.find((entry) => entry?.name === name)
      if (section !== undefined) lastBase.set(name, String(section.text ?? ''))
    }

    const edited = Object.entries(state.sections).filter(([, value]) => value?.enabled === true && String(value.text ?? '').trim() !== '')
    const extra = state.extra?.enabled === true && String(state.extra.text ?? '').trim() !== ''
    if ((edited.length === 0 && !extra) || complete) {
      lastApplied.clear()
      return assembly
    }

    lastApplied.clear()
    const sections = assembly.sections.map((section) => {
      const hit = edited.find(([name]) => name === section?.name)
      if (hit === undefined) return section
      lastApplied.add(section.name)
      return { ...section, text: hit[1].text, interpolate: false }
    })
    if (extra && !sections.some((section) => section?.name === MACHINE_EXTRA_SECTION)) {
      sections.push({
        name: MACHINE_EXTRA_SECTION,
        order: MACHINE_EXTRA_ORDER,
        text: state.extra.text,
        interpolate: false,
      })
      lastApplied.add(MACHINE_EXTRA_SECTION)
    }
    return { ...assembly, sections }
  }

  return {
    load,
    rows,
    apply,
    save,
    reset,
    file,
    /** 测试与诊断用：当前状态的只读副本。 */
    state: () => JSON.parse(JSON.stringify(state)),
  }
}

/**
 * 默认状态。
 *
 * @returns {object} 空状态。
 */
function emptyState() {
  return {
    version: 1,
    sections: {},
    extra: { text: '', enabled: false, updatedAt: 0 },
    updatedAt: 0,
  }
}

/**
 * 把磁盘上的状态规整成已知形状。
 *
 * @param {object} raw - 反序列化结果。
 * @returns {object} 状态。
 */
function normalizeState(raw) {
  const state = emptyState()
  state.version = Number(raw.version) || 1
  state.updatedAt = Number(raw.updatedAt) || 0
  if (raw.sections !== null && typeof raw.sections === 'object') {
    for (const name of MACHINE_PROMPT_SECTIONS) {
      const entry = raw.sections[name]
      if (entry === null || typeof entry !== 'object' || typeof entry.text !== 'string') continue
      state.sections[name] = {
        text: entry.text,
        enabled: entry.enabled === true,
        base: typeof entry.base === 'string' ? entry.base : '',
        updatedAt: Number(entry.updatedAt) || 0,
      }
    }
  }
  if (raw.extra !== null && typeof raw.extra === 'object' && typeof raw.extra.text === 'string') {
    state.extra = {
      text: raw.extra.text,
      enabled: raw.extra.enabled === true,
      updatedAt: Number(raw.extra.updatedAt) || 0,
    }
  }
  return state
}
