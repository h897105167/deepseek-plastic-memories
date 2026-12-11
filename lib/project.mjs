/**
 * 工作区内的项目记忆：根目录 `.plame/`。
 *
 * 第一版审查指出这块的几个实质缺陷，本模块针对它们重写：
 *
 * 1. `inspectProject` 只看 JSON 语法，缺文件或 schema 不对也算 ok。现在逐文件校验
 *    存在性、版本、字段类型与重复 id。
 * 2. 读路径做了包含性检查，写路径没有。现在读写都走同一个 containment 检查，
 *    并且写之前拒绝符号链接的 `.plame`。
 * 3. 写入没有版本校验、没有锁。现在每次写都带 expectedRevision，并且用文件锁
 *    串行化，避免两个面板请求互相覆盖。
 *
 * 损坏永不静默归一化：读不出来就如实报 damaged，原始字节原地保留。
 *
 * @module deepseek-plastic-memories/project
 */

import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { newId } from './model.mjs'
import { acquireLock, revisionOf, writeAtomic } from './store.mjs'

/** 工作区根目录下必须叫这个名字。 */
export const PROJECT_DIR = '.plame'

/** 本模块写出的一切文件共用的 schema 版本。 */
export const PROJECT_SCHEMA_VERSION = 1

/** 目录自己拥有的三个文件。 */
export const FILES = Object.freeze({ config: 'config.json', notes: 'notes.json', index: 'index.json' })

/** 路径逃出工作区时抛出。 */
export class PathEscapeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PathEscapeError'
  }
}

/** 项目文件带版本写入时的冲突错误。 */
export class ProjectConflictError extends Error {
  constructor(message, { file, expectedRevision, actualRevision }) {
    super(message)
    this.name = 'ProjectConflictError'
    this.file = file
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
  }
}

/**
 * 判断 child 是否在 parent 内。
 *
 * 比较解析后的相对路径，所以 `/work/project-two` 不会被误判为 `/work/project` 的子目录。
 *
 * @param {string} parent - 父目录，绝对且已解析。
 * @param {string} child - 候选路径，绝对且已解析。
 * @returns {boolean} 是否在内。
 */
export function isInside(parent, child) {
  // 两个入参可能来自不同来源：一个是调用方给的路径，一个是 realpath 解析后的路径。
  // Windows 磁盘路径大小写不敏感，`C:\Temp` 与 `C:\temp` 指同一处，所以比较前
  // 先归一化，否则「同一个目录」会被判成不在内部。分隔符也一并统一。
  //
  // 还要处理 8.3 短名：同一个目录可能以 `C:\Users\ADMINI~1\Temp\X` 与
  // `C:\Users\Administrator\Temp\X` 两种形式出现（临时目录、某些系统 API 会给出
  // 短名）。按字面比较会把同一处判成不在内部，进而误报「路径逃逸」——这是
  // test/store.test.mjs 里那条包含性断言在部分机器上失败的真正原因。归一化时把
  // 每一段都展开成真实长名，两个方向都试，任一成立即算包含。
  const normalize = (value) => {
    const resolved = resolve(value)
    const unified = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    return unified
  }
  /**
   * 把 Windows 短名展开成长名；非 Windows 或解析失败时原样返回。
   *
   * Windows 同一个目录可以有 `ADMINI~1` 与 `Administrator` 两种写法。逐段自己匹配太容易
   * 出错，直接让系统解析：`realpathSync.native` 返回真实长名。目标不存在时逐级回退到
   * 最近一个存在的祖先，再把剩余段拼回去。
   *
   * @param {string} value - 路径。
   * @returns {string} 长名形式（可能仍含不存在的尾段）。
   */
  const expandShortNames = (value) => {
    if (process.platform !== 'win32') return value
    let current = resolve(value)
    const tail = []
    while (true) {
      try {
        const real = realpathSync.native(current)
        return tail.length === 0 ? real : join(real, ...tail.reverse())
      } catch {
        const parent = dirname(current)
        if (parent === current) return resolve(value)
        tail.push(basename(current))
        current = parent
      }
    }
  }

  const contains = (from, to) => {
    const rel = relative(from, to)
    if (rel === '') return true
    if (isAbsolute(rel)) return false
    return rel !== '..' && !rel.startsWith('..' + sep)
  }

  const from = normalize(parent)
  const to = normalize(child)
  if (contains(from, to)) return true
  // Short-name forms of the same directory do not compare equal textually; expand both
  // sides and retry before declaring the path outside.
  const fromLong = normalize(expandShortNames(parent))
  const toLong = normalize(expandShortNames(child))
  return contains(fromLong, toLong)
}

/**
 * 解析符号链接；目标不存在时退回字面路径。
 *
 * @param {string} path - 候选路径。
 * @returns {Promise<string>} 绝对路径。
 */
async function safeRealpath(path) {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}

/**
 * 把工作区内的相对路径解析成绝对路径，并拒绝任何逃逸。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} relativePath - 相对路径。
 * @returns {Promise<string>} 被包含的绝对路径。
 */
export async function containedPath(workspaceRoot, relativePath) {
  const root = await safeRealpath(workspaceRoot)
  const target = resolve(root, relativePath)
  if (!isInside(root, target)) {
    throw new PathEscapeError('path escapes the workspace: ' + relativePath)
  }
  const existing = await safeRealpath(target)
  if (!isInside(root, existing)) {
    throw new PathEscapeError('path resolves outside the workspace: ' + relativePath)
  }
  return existing
}

/**
 * 解析 `.plame/` 目录，同时拒绝它本身是符号链接。
 *
 * 读的时候检查过一次并不等于写的时候安全：两次调用之间目标可能被换掉，所以
 * 每次读写都重新确认。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {object} [options]
 * @param {boolean} [options.create] - 不存在时是否创建。
 * @returns {Promise<string>} `.plame/` 的绝对路径。
 */
export async function projectDir(workspaceRoot, { create = false } = {}) {
  const root = await safeRealpath(workspaceRoot)
  const dir = join(root, PROJECT_DIR)
  if (!isInside(root, dir)) throw new PathEscapeError('project directory escapes the workspace')

  let info
  try {
    info = await lstat(dir)
  } catch {
    if (!create) return dir
    await mkdir(dir, { recursive: true })
    return dir
  }
  if (info.isSymbolicLink()) {
    throw new PathEscapeError('refusing to use a symlinked ' + PROJECT_DIR)
  }
  if (!info.isDirectory()) {
    throw new PathEscapeError(PROJECT_DIR + ' is not a directory')
  }
  return dir
}

/**
 * 读一个文件；不存在返回 null，但权限错误照实抛出。
 *
 * 第一版把任何读取失败都当成「没有这个文件」，于是一个权限问题会被显示成
 * 「还没生成」，用户点生成就把好文件盖掉了。
 *
 * @param {string} path - 文件路径。
 * @returns {Promise<string|null>} 内容或 null。
 */
async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT') return null
    throw new Error('cannot read ' + path + ': ' + (code || String(error)))
  }
}

/**
 * 校验配置文档。
 *
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {{ value: object, problems: string[] }} 归一化结果与问题。
 */
export function validateConfig(raw) {
  const problems = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { value: emptyConfig(), problems: ['config.json 不是对象'] }
  }
  if (raw.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    problems.push('config.json schemaVersion 是 ' + String(raw.schemaVersion) + '，期望 ' + PROJECT_SCHEMA_VERSION)
  }
  if (raw.boundModeId !== undefined && typeof raw.boundModeId !== 'string') {
    problems.push('config.json boundModeId 类型错误')
  }
  if (raw.skillsOverride !== undefined && typeof raw.skillsOverride !== 'boolean') {
    problems.push('config.json skillsOverride 类型错误')
  }
  if (raw.retroEnabled !== undefined && typeof raw.retroEnabled !== 'boolean') {
    problems.push('config.json retroEnabled 类型错误')
  }
  if (raw.skills !== undefined && !Array.isArray(raw.skills)) {
    problems.push('config.json skills 不是数组')
  }
  const scope = raw.codeScope
  if (scope !== undefined && (scope === null || typeof scope !== 'object')) {
    problems.push('config.json codeScope 类型错误')
  }
  return { value: emptyConfig(raw), problems }
}

/**
 * 一个空的（或补齐后的）项目配置。
 *
 * @param {object} [input] - 已有内容。
 * @returns {object} 完整配置。
 */
export function emptyConfig(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const scope = source.codeScope !== null && typeof source.codeScope === 'object' ? source.codeScope : {}
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    boundModeId: typeof source.boundModeId === 'string' ? source.boundModeId : '',
    skillsOverride: source.skillsOverride === true,
    skills: Array.isArray(source.skills) ? source.skills.filter((s) => typeof s === 'string') : [],
    // 项目记忆的轮末复盘开关。默认关闭，存量项目保持原来的单目标行为。
    retroEnabled: source.retroEnabled === true,
    codeScope: {
      include: Array.isArray(scope.include) ? scope.include.filter((s) => typeof s === 'string') : [],
      ignore: Array.isArray(scope.ignore) ? scope.ignore.filter((s) => typeof s === 'string') : [],
      maxFiles: Number.isInteger(scope.maxFiles) ? scope.maxFiles : 40,
      maxBytesPerFile: Number.isInteger(scope.maxBytesPerFile) ? scope.maxBytesPerFile : 20000,
    },
  }
}

/**
 * 规整便签的代码引用。
 *
 * 只接受工作区相对路径与从 1 起的行号；绝对路径、盘符和 `..` 一律丢掉。
 * snippet 保存引用时那一行的原文，文件改动后用它做唯一匹配重定位。
 *
 * @param {unknown} raw - 原始 refs 数组。
 * @returns {object[]} 规整后的引用。
 */
export function normalizeRefs(raw, { limit = 50 } = {}) {
  if (!Array.isArray(raw)) return []
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50
  const out = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const path = typeof entry.path === 'string' ? entry.path.replaceAll('\\', '/').trim() : ''
    if (path === '' || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.split('/').includes('..')) continue
    const line = Number(entry.line)
    if (!Number.isInteger(line) || line < 1) continue
    const context = (value, tail) => {
      if (!Array.isArray(value)) return undefined
      const picked = (tail ? value.slice(-2) : value.slice(0, 2))
        .filter((item) => typeof item === 'string' && item.length <= 300)
      return picked.length === (tail ? Math.min(2, value.length) : Math.min(2, value.length)) && picked.length > 0
        ? picked
        : undefined
    }
    const before = context(entry.before, true)
    const after = context(entry.after, false)
    out.push({
      path,
      line,
      ...(Number.isInteger(entry.endLine) && entry.endLine >= line ? { endLine: entry.endLine } : {}),
      ...(typeof entry.revision === 'string' && entry.revision !== '' ? { revision: entry.revision } : {}),
      ...(typeof entry.snippet === 'string' ? { snippet: entry.snippet } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    })
    if (out.length >= max) break
  }
  return out
}

/**
 * 校验并归一化项目便签。
 *
 * 保留 policy / version / 代码引用，不再像第一版那样把它们丢掉。
 *
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {{ notes: object[], problems: string[] }} 便签与问题。
 */
export function validateNotes(raw) {
  const problems = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { notes: [], problems: ['notes.json 不是对象'] }
  }
  if (raw.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    problems.push('notes.json schemaVersion 是 ' + String(raw.schemaVersion) + '，期望 ' + PROJECT_SCHEMA_VERSION)
  }
  if (!Array.isArray(raw.notes)) {
    return { notes: [], problems: problems.concat(['notes.json 缺少 notes 数组']) }
  }

  const notes = []
  const ids = new Set()
  const now = Date.now()
  for (const entry of raw.notes) {
    if (entry === null || typeof entry !== 'object') {
      problems.push('跳过一个非对象的便签')
      continue
    }
    const title = typeof entry.title === 'string' ? entry.title.trim() : ''
    const body = typeof entry.body === 'string' ? entry.body : ''
    if (title === '' && body.trim() === '') {
      problems.push('跳过一条没有内容的便签')
      continue
    }
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : newId('pnote')
    if (ids.has(id)) {
      problems.push('跳过重复 id 的便签 ' + id)
      continue
    }
    ids.add(id)
    notes.push({
      id,
      kind: entry.kind === 'goal' ? 'goal' : 'constraint',
      ...(entry.kind === 'goal' ? { status:['active','done','rejected'].includes(entry.status) ? entry.status : 'draft', criteria:String(entry.criteria ?? ''), previousId:String(entry.previousId ?? ''), evidence:String(entry.evidence ?? '') } : {}),
      // 复盘生成的约束先以待审状态落盘；缺省（老数据、手动、工具创建）视为已批准。
      ...(entry.kind !== 'goal' && (entry.status === 'draft' || entry.status === 'rejected' || entry.status === 'approved') ? { status: entry.status } : {}),
      ...(entry.kind !== 'goal' && typeof entry.reason === 'string' && entry.reason.trim() ? { reason: entry.reason.trim() } : {}),
      title: title === '' ? '(untitled)' : title,
      body,
      // 时机与版本必须留着：编辑要递增版本，注入要按版本去重。
      policy: ['first', 'turn', 'step'].includes(entry.policy) ? entry.policy : 'first',
      version: Number.isInteger(entry.version) && entry.version > 0 ? entry.version : 1,
      enabled: entry.enabled !== false,
      source: typeof entry.source === 'string' ? entry.source : 'manual',
      refs: normalizeRefs(entry.refs),
      createdAt: Number.isInteger(entry.createdAt) ? entry.createdAt : now,
      updatedAt: Number.isInteger(entry.updatedAt) ? entry.updatedAt : now,
    })
  }
  if (notes.filter(n => n.status === 'active').length > 1) problems.push('项目只能有一个当前目标')
  return { notes, problems }
}

/**
 * 校验索引文档。
 *
 * @param {unknown} raw - 解析后的 JSON。
 * @returns {{ index: object, problems: string[] }} 索引与问题。
 */
export function validateIndex(raw) {
  const problems = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { index: { schemaVersion: PROJECT_SCHEMA_VERSION, generatedAt: 0, entries: [] }, problems: ['index.json 不是对象'] }
  }
  if (raw.schemaVersion !== PROJECT_SCHEMA_VERSION) {
    problems.push('index.json schemaVersion 是 ' + String(raw.schemaVersion) + '，期望 ' + PROJECT_SCHEMA_VERSION)
  }
  if (!Array.isArray(raw.entries)) {
    return { index: { schemaVersion: PROJECT_SCHEMA_VERSION, generatedAt: 0, entries: [] }, problems: problems.concat(['index.json 缺少 entries 数组']) }
  }
  const entries = []
  for (const entry of raw.entries) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.path !== 'string') {
      problems.push('索引里有一条没有 path 的记录')
      continue
    }
    entries.push({
      path: entry.path,
      revision: typeof entry.revision === 'string' ? entry.revision : '',
      bytes: Number.isInteger(entry.bytes) ? entry.bytes : 0,
      symbols: Array.isArray(entry.symbols) ? entry.symbols.filter((s) => s !== null && typeof s === 'object') : [],
      // 代码注释里的反向引用：旧库没有这个字段时就当没有链接，不报错。
      noteLinks: Array.isArray(entry.noteLinks)
        ? entry.noteLinks.filter((link) => link !== null && typeof link === 'object'
          && typeof link.noteId === 'string' && link.noteId !== ''
          && Number.isInteger(link.line) && link.line > 0)
        : [],
    })
  }
  return {
    index: {
      schemaVersion: PROJECT_SCHEMA_VERSION,
      generatedAt: Number.isInteger(raw.generatedAt) ? raw.generatedAt : 0,
      entries,
      noteLinks: Array.isArray(raw.noteLinks)
        ? raw.noteLinks.filter((link) => link !== null && typeof link === 'object'
          && typeof link.noteId === 'string' && link.noteId !== ''
          && Number.isInteger(link.line) && link.line > 0)
        : [],
    },
    problems,
  }
}

/**
 * 读取并校验整个项目目录。
 *
 * 三态：absent（目录不存在）、ok（三个文件齐全且通过校验）、damaged（存在但有问题）。
 * 缺任何一个文件也算 damaged 的一种，因为半套文件不能当作可用配置。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @returns {Promise<object>} 状态记录，带每个文件的 revision。
 */
export async function inspectProject(workspaceRoot) {
  let dir
  try {
    dir = await projectDir(workspaceRoot)
  } catch (error) {
    return { state: 'damaged', dir: join(workspaceRoot, PROJECT_DIR), files: {}, problems: [String(error.message || error)] }
  }

  let info
  try {
    info = await lstat(dir)
  } catch {
    return { state: 'absent', dir, files: {}, problems: [] }
  }
  if (info.isSymbolicLink()) {
    return { state: 'damaged', dir, files: {}, problems: ['项目目录是符号链接，已拒绝读取'] }
  }
  if (!info.isDirectory()) {
    return { state: 'damaged', dir, files: {}, problems: [PROJECT_DIR + ' 不是目录'] }
  }

  const problems = []
  const files = {}
  const missing = []

  for (const [key, name] of Object.entries(FILES)) {
    // 代码索引已退役：旧项目里的 index.json 保留在磁盘上，但不再参与完整性
    // 校验，也不再读取。缺了不算损坏，坏了也不拖垮 notes/config。
    if (key === 'index') {
      files[key] = { present: false, optional: true, retired: true }
      continue
    }
    const path = join(dir, name)
    // 读取时也不能跟随文件符号链接：否则一份链接到工作区外的 config
    // 可以让项目记忆继续注入，而写路径又拒绝改链接，用户永远关不掉。
    try {
      const info = await lstat(path)
      if (info.isSymbolicLink()) {
        files[key] = { present: true, broken: true }
        problems.push(name + ' 是符号链接，已拒绝读取')
        continue
      }
    } catch { /* 不存在留给 readTextIfExists 处理 */ }
    let text
    try {
      text = await readTextIfExists(path)
    } catch (error) {
      files[key] = { present: true, broken: true }
      problems.push(String(error.message || error))
      continue
    }
    if (text === null) {
      files[key] = { present: false }
      missing.push(name)
      continue
    }
    const revision = revisionOf(text)
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      files[key] = { present: true, broken: true, revision }
      problems.push(name + ' 不是合法 JSON')
      continue
    }
    if (key === 'config') {
      const checked = validateConfig(parsed)
      problems.push(...checked.problems)
      files[key] = { present: true, value: checked.value, raw: parsed, revision, valid: checked.problems.length === 0 }
    } else if (key === 'notes') {
      const checked = validateNotes(parsed)
      problems.push(...checked.problems)
      files[key] = { present: true, value: { schemaVersion: PROJECT_SCHEMA_VERSION, notes: checked.notes }, raw: parsed, revision, valid: checked.problems.length === 0 }
    } else {
      const checked = validateIndex(parsed)
      problems.push(...checked.problems)
      files[key] = { present: true, value: checked.index, raw: parsed, revision, valid: checked.problems.length === 0 }
    }
  }

  if (missing.length > 0 && problems.length === 0) {
    problems.push('缺少文件：' + missing.join('、'))
  }

  return {
    state: problems.length === 0 ? 'ok' : 'damaged',
    dir,
    files,
    missing,
    problems,
  }
}

/**
 * 一次写一个项目文件，带版本校验与文件锁。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @param {unknown} value - 要写入的文档。
 * @param {object} [options]
 * @param {string} [options.expectedRevision] - 期望的旧 revision；不符则抛冲突。
 * @returns {Promise<string>} 新 revision。
 */
export async function writeProjectFile(workspaceRoot, name, value, { expectedRevision } = {}) {
  const dir = await projectDir(workspaceRoot, { create: true })
  // 写路径和读路径一样要校验包含性：文件名是调用方给的，`../../x` 不能被接受。
  const path = await containedInside(dir, name)

  const release = await acquireLock(path + '.lock')
  try {
    const current = await readTextIfExists(path)
    if (expectedRevision !== undefined) {
      const actual = current === null ? '' : revisionOf(current)
      if (actual !== expectedRevision) {
        throw new ProjectConflictError('project file changed since it was read', {
          file: name,
          expectedRevision,
          actualRevision: actual,
        })
      }
    }
    const text = JSON.stringify(value, null, 2) + '\n'
    await writeAtomic(path, text)
    return revisionOf(text)
  } finally {
    await release()
  }
}

/**
 * 把一个文件名解析到给定目录内，并拒绝任何逃逸。
 *
 * 与 {@link containedPath} 的区别是基准目录已经是 `.plame/`：这里要挡的是
 * `../../x` 这种从项目目录往外写的名字。
 *
 * @param {string} dir - 已确认的 `.plame/` 目录。
 * @param {string} name - 调用方给的文件名。
 * @returns {Promise<string>} 目录内的绝对路径。
 */
async function containedInside(dir, name) {
  const relativeName = String(name ?? '')
  if (relativeName === '' || isAbsolute(relativeName)) {
    throw new PathEscapeError('project file name must be a plain name: ' + relativeName)
  }
  const target = resolve(dir, relativeName)
  if (!isInside(dir, target)) {
    throw new PathEscapeError('project file escapes the project directory: ' + relativeName)
  }
  // 目标若已存在且是符号链接，也要拒绝：链接可能指向工作区外。
  try {
    const info = await lstat(target)
    if (info.isSymbolicLink()) {
      throw new PathEscapeError('refusing to write through a symlink: ' + relativeName)
    }
  } catch (error) {
    if (error instanceof PathEscapeError) throw error
    // 文件不存在是正常情况。
  }
  return target
}

/**
 * 在锁内完成一次「读—改—写」。
 *
 * 项目便签是整文件重写的，如果先读、再改、再单独加锁写，两个并发请求会各自基于
 * 旧快照写回，后写的把先写的用户数据覆盖掉。这里把读也放进锁里，改写基于锁内的
 * 最新内容，最后按 expectedRevision 再确认一次。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @param {(current: string|null) => { value?: unknown, result?: unknown }} mutate - 锁内改写。
 * @param {object} [options]
 * @param {string} [options.expectedRevision] - 调用方基于的版本；不符则抛冲突。
 * @returns {Promise<{ result: unknown, revision: string }>} 结果与新版本。
 */
export async function mutateProjectFile(workspaceRoot, name, mutate, { expectedRevision } = {}) {
  const dir = await projectDir(workspaceRoot, { create: true })
  // 与 writeProjectFile 一样：文件名是调用方给的，必须重新过 containment，
  // 否则 config.json 是符号链接时会顺着链接读/写工作区外。
  const path = await containedInside(dir, name)
  const release = await acquireLock(path + '.lock')
  try {
    const current = await readTextIfExists(path)
    const actual = current === null ? '' : revisionOf(current)
    if (expectedRevision !== undefined && expectedRevision !== actual) {
      throw new ProjectConflictError('project file changed since it was read', {
        file: name,
        expectedRevision,
        actualRevision: actual,
      })
    }
    const outcome = mutate(current)
    if (outcome.value === undefined) {
      return { result: outcome.result, revision: actual }
    }
    const text = JSON.stringify(outcome.value, null, 2) + '\n'
    await writeAtomic(path, text)
    return { result: outcome.result, revision: revisionOf(text) }
  } finally {
    await release()
  }
}

/**
 * 把一个损坏文件挪到一边并保留原始字节。
 *
 * 这是「不静默覆盖损坏原件」的落地方式：改名而不是删除，用户仍能取回原文。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @param {number} [now] - 时间戳。
 * @returns {Promise<string|null>} 备份文件名，或 null。
 */
export async function preserveCorrupt(workspaceRoot, name, now = Date.now()) {
  const dir = await projectDir(workspaceRoot)
  const path = join(dir, name)
  const text = await readTextIfExists(path)
  if (text === null) return null
  const backup = name + '.corrupt-' + now
  await writeAtomic(join(dir, backup), text)
  await rename(path, join(dir, backup + '.moved'))
  return backup
}

/**
 * 删除项目目录；符号链接一律拒绝。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @returns {Promise<boolean>} 是否删除了东西。
 */
export async function removeProject(workspaceRoot) {
  const root = await safeRealpath(workspaceRoot)
  const dir = join(root, PROJECT_DIR)
  let info
  try {
    info = await lstat(dir)
  } catch {
    return false
  }
  if (info.isSymbolicLink()) throw new PathEscapeError('refusing to delete a symlinked ' + PROJECT_DIR)
  await rm(dir, { recursive: true, force: true })
  return true
}

/**
 * 解析项目内的一个文件路径并确认包含性。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {string} name - 文件名。
 * @returns {Promise<string>} 被包含的绝对路径。
 */
export async function projectFilePath(workspaceRoot, name) {
  return containedPath(workspaceRoot, join(PROJECT_DIR, name))
}

/**
 * 列出目录项。
 *
 * @param {string} dir - 目录。
 * @returns {Promise<string[]>} 排序后的名字。
 */
export async function listDir(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.map((entry) => entry.name).sort()
  } catch {
    return []
  }
}

/**
 * 判断路径是否存在。
 *
 * @param {string} path - 候选路径。
 * @returns {Promise<boolean>} 是否存在。
 */
export async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
