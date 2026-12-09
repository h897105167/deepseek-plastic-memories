/**
 * 来源归属扫描：只读内核、插件与技能文件，建立「这个名字是谁提供的」索引。
 *
 * 目的只有两个：
 * - 系统提示词的段名 → 内核包 / 插件名；
 * - 工具名 → 内核包 / 插件名。
 *
 * 扫描只读，绝不写这些目录；找不到内核根目录也不影响功能，只是来源显示为
 * 「内核」或「未识别来源」。索引缓存在内存里，插件卸载即消失。
 *
 * @module deepseek-plastic-memories/owner-scan
 */

import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

/** 只读这些扩展名的文件。 */
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])

/** 单文件读取上限：客户端的 bundle 不需要参与归属扫描。 */
const MAX_FILE_BYTES = 700 * 1024

/** 扫描缓存的有效期；插件增删后由调用方 invalidate。 */
const CACHE_MS = 5 * 60 * 1000

/** 明确由内核提供的段名前缀；扫描没命中时按它兜底。 */
const KERNEL_PREFIXES = Object.freeze([
  'harness:', 'deployment:', 'context:', 'ui:', 'app:', 'runtime:', 'skills:', 'mcp:',
])

/** 段名 / 工具名的合法形状。 */
const SECTION_LITERAL = /["']([a-z][a-z0-9-]*(?::[a-z0-9][a-z0-9-]*)+)["']/g
const DEFINE_TOOL = /defineTool\(\s*\{[\s\S]{0,4000}?\bname\s*:\s*["']([^"']+)["']/g
const REGISTER_OBJECT = /tools\.register\(\s*\{[\s\S]{0,3000}?\bname\s*:\s*["']([^"']+)["']/g
const REGISTER_TOOL = /\bregisterTool\(\s*["']([^"']+)["']/g

/**
 * 从运行中的宿主找出内核包根目录。
 *
 * 依次尝试：`process.argv[1]` 向上找 `@deepseek-ai`、当前目录向上找
 * `node_modules/@deepseek-ai`、环境变量。找不到就返回 null，后续降级。
 *
 * @returns {Promise<string|null>} 内核包根目录。
 */
export async function findKernelRoot() {
  const candidates = []
  const argv = Array.isArray(process.argv) ? process.argv[1] : ''
  if (typeof argv === 'string' && argv !== '') {
    let dir = dirname(resolve(argv))
    for (let i = 0; i < 8; i += 1) {
      if (basename(dir) === '@deepseek-ai') candidates.push(dir)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const envRoot = process.env.DSH_KERNEL_ROOT
  if (typeof envRoot === 'string' && envRoot !== '') candidates.push(resolve(envRoot))
  let dir = process.cwd()
  for (let i = 0; i < 6; i += 1) {
    candidates.push(join(dir, 'node_modules', '@deepseek-ai'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const candidate of candidates) {
    if (await isKernelRoot(candidate)) return candidate
  }
  return null
}

/**
 * 判断一个目录是不是内核包根（含 dsh 包）。
 *
 * @param {string} dir - 候选目录。
 * @returns {Promise<boolean>} 是否是。
 */
async function isKernelRoot(dir) {
  try {
    await stat(join(dir, 'dsh-system-prompt', 'package.json'))
    return true
  } catch {
    return false
  }
}

/**
 * 列出目录下的子目录名。
 *
 * @param {string} dir - 目录。
 * @returns {Promise<string[]>} 子目录。
 */
async function subdirs(dir) {
  try {
    const rows = await readdir(dir, { withFileTypes: true })
    return rows.filter((row) => row.isDirectory() || row.isSymbolicLink()).map((row) => row.name)
  } catch {
    return []
  }
}

/**
 * 读一个 JSON 文件；坏了就当不存在。
 *
 * @param {string} file - 文件。
 * @returns {Promise<object|null>} 内容。
 */
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * 收集一个包里的源码文件。
 *
 * @param {string} root - 包根。
 * @param {object} [options] - { limit }。
 * @returns {Promise<string[]>} 文件。
 */
async function codeFiles(root, { limit = 120 } = {}) {
  const out = []
  const queue = [{ dir: root, depth: 0 }]
  while (queue.length > 0 && out.length < limit) {
    const current = queue.shift()
    let rows
    try {
      rows = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const row of rows) {
      if (out.length >= limit) break
      if (row.name === 'node_modules' || row.name === 'types' || row.name === 'typert') continue
      const full = join(current.dir, row.name)
      if (row.isDirectory()) {
        if (current.depth < 2) queue.push({ dir: full, depth: current.depth + 1 })
        continue
      }
      if (!row.isFile()) continue
      const lower = row.name.toLowerCase()
      if (lower.endsWith('.map') || lower.endsWith('.d.ts') || lower.includes('.test.') || lower.includes('.spec.')) continue
      if (!CODE_EXTENSIONS.has(lower.slice(lower.lastIndexOf('.')))) continue
      out.push(full)
    }
  }
  return out
}

/**
 * 把名字记到索引里。同一个名字可能同时出现在内核与插件里，保留多个候选，
 * 解析时插件优先（更具体的那一层应该赢）。
 *
 * @param {object} index - 索引对象。
 * @param {string} name - 名字。
 * @param {object} owner - 归属。
 * @returns {void}
 */
function addOwner(index, name, owner) {
  if (typeof name !== 'string' || name === '') return
  const list = index[name] ?? []
  if (!list.some((entry) => entry.kind === owner.kind && entry.name === owner.name)) list.push(owner)
  index[name] = list
}

/**
 * 扫一个包的源码，把段名与工具名记进索引。
 *
 * @param {object} input - { root, owner, sections, tools, stats }。
 * @returns {Promise<void>}
 */
async function scanPackage({ root, owner, sections, tools, stats }) {
  const files = await codeFiles(root)
  for (const file of files) {
    let info
    try {
      info = await stat(file)
    } catch {
      continue
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) continue
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      continue
    }
    stats.files += 1
    stats.bytes += info.size
    let match
    SECTION_LITERAL.lastIndex = 0
    while ((match = SECTION_LITERAL.exec(text)) !== null) addOwner(sections, match[1], owner)
    DEFINE_TOOL.lastIndex = 0
    while ((match = DEFINE_TOOL.exec(text)) !== null) addOwner(tools, match[1], owner)
    REGISTER_OBJECT.lastIndex = 0
    while ((match = REGISTER_OBJECT.exec(text)) !== null) addOwner(tools, match[1], owner)
    REGISTER_TOOL.lastIndex = 0
    while ((match = REGISTER_TOOL.exec(text)) !== null) addOwner(tools, match[1], owner)
  }
}

/**
 * 扫一个插件目录：读 package.json 得到插件名，再扫它的源码。
 *
 * @param {object} input - { dir, sections, tools, stats }。
 * @returns {Promise<string|null>} 插件名。
 */
async function scanPlugin({ dir, sections, tools, stats }) {
  const pkg = await readJson(join(dir, 'package.json'))
  const name = typeof pkg?.name === 'string' && pkg.name !== '' ? pkg.name : basename(dir)
  const owner = { kind: 'plugin', name, detail: dir }
  await scanPackage({ root: dir, owner, sections, tools, stats })
  stats.pluginPackages += 1
  return name
}

/**
 * 列出一个 profile 里安装的插件目录。
 *
 * @param {string} profileDir - profile 根。
 * @returns {Promise<string[]>} 插件目录。
 */
async function pluginDirs(profileDir) {
  const out = []
  const roots = [join(profileDir, 'node_modules'), join(profileDir, 'plugins')]
  for (const root of roots) {
    for (const name of await subdirs(root)) {
      if (name.startsWith('.')) continue
      if (name.startsWith('@')) {
        for (const scoped of await subdirs(join(root, name))) {
          out.push(join(root, name, scoped))
        }
        continue
      }
      out.push(join(root, name))
    }
  }
  return out
}

/**
 * 扫技能文件，记录技能名 → 来源。
 *
 * 技能不生成便签（它们已有自己的开关），这里只用于统计「扫描了哪些文件」，
 * 以及给将来的归属展示留一份索引。
 *
 * @param {object} input - { roots, kernelRoot, pluginRoots, stats }。
 * @returns {Promise<object>} 技能索引。
 */
async function scanSkills({ roots, kernelRoot, pluginRoots, stats }) {
  const skills = {}
  const walk = async (dir, depth) => {
    if (depth > 4) return
    let rows
    try {
      rows = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const row of rows) {
      if (row.name === 'node_modules' || row.name.startsWith('.')) continue
      if (row.isDirectory() && ['lib', 'types', 'typert', 'dist', 'test', 'tests', 'docs', 'client', 'bin'].includes(row.name)) continue
      const full = join(dir, row.name)
      if (row.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (row.name !== 'SKILL.md') continue
      stats.skillFiles += 1
      let head = ''
      try {
        head = (await readFile(full, 'utf8')).slice(0, 4000)
      } catch {
        continue
      }
      const match = /^---\s*[\r\n]+([\s\S]*?)[\r\n]+---/m.exec(head)
      let name = basename(dirname(full))
      if (match !== null) {
        const field = /^name\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(match[1])
        if (field !== null && field[1].trim() !== '') name = field[1].trim()
      }
      let owner
      if (kernelRoot !== null && pathInside(kernelRoot, full)) {
        owner = { kind: 'kernel', name: '内核', detail: relative(kernelRoot, full) }
      } else {
        const plugin = pluginRoots.find((root) => pathInside(root, full))
        owner = plugin === undefined
          ? { kind: 'custom', name: '自定义', detail: full }
          : { kind: 'plugin', name: basename(plugin), detail: full }
      }
      skills[name] = owner
    }
  }
  for (const root of roots) await walk(root, 0)
  return skills
}

/**
 * path 是否在 dir 里面（大小写按平台）。
 *
 * @param {string} dir - 目录。
 * @param {string} path - 路径。
 * @returns {boolean} 是否在里面。
 */
function pathInside(dir, path) {
  const rel = relative(dir, path)
  return rel !== '' && !rel.startsWith('..') && !rel.includes(':')
}

/**
 * 两个路径是否指向同一个包根。
 *
 * Windows 盘符大小写不固定，且插件目录可能是符号链接；这里只做轻量的
 * realpath 兜底，失败就退回 resolve + 小写比较，不让归属扫描因为读不到
 * 链接目标而崩掉。
 *
 * @param {string} left - 路径。
 * @param {string} right - 路径。
 * @returns {Promise<boolean>} 是否同一个目录。
 */
async function sameDirectory(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  if (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b) return true
  try {
    const [ra, rb] = await Promise.all([realpath(a), realpath(b)])
    return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
  } catch {
    return false
  }
}

/**
 * 默认的 home 与 profile 目录。
 *
 * @returns {{home:string, profiles:string}} 目录。
 */
function homeDirs() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return { home, profiles: join(home, 'profiles') }
}

/**
 * 扫一遍所有来源。
 *
 * @param {object} [options]
 * @param {string} [options.kernelRoot] - 内核根；不传则自动发现。
 * @param {string} [options.selfDir] - 本插件的包根；扫描时跳过，避免自己的源码
 *   里引用的段名 / 工具名把自己记成提供者。
 * @param {string[]} [options.extraSkillRoots] - 额外技能根。
 * @param {(message:string)=>void} [options.log] - 日志。
 * @returns {Promise<object>} 索引与统计。
 */
export async function scanOwnership(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  const started = Date.now()
  const stats = {
    kernelRoot: '',
    kernelPackages: 0,
    pluginPackages: 0,
    skillFiles: 0,
    files: 0,
    bytes: 0,
    durationMs: 0,
    reason: '',
  }
  const sections = {}
  const tools = {}
  let kernelRoot = options.kernelRoot ?? (await findKernelRoot())
  if (kernelRoot === null || !(await isKernelRoot(kernelRoot))) kernelRoot = null
  if (kernelRoot !== null) {
    stats.kernelRoot = kernelRoot
    for (const name of await subdirs(kernelRoot)) {
      if (name.startsWith('.')) continue
      const dir = join(kernelRoot, name)
      const pkg = await readJson(join(dir, 'package.json'))
      if (pkg === null) continue
      const ownerName = typeof pkg.name === 'string' && pkg.name !== ''
        ? pkg.name.replace(/^@deepseek-ai\//, '')
        : name
      await scanPackage({
        root: dir,
        owner: { kind: 'kernel', name: ownerName, detail: join('@deepseek-ai', name) },
        sections,
        tools,
        stats,
      })
      stats.kernelPackages += 1
    }
  } else {
    stats.reason = '没有找到内核包目录，来源只能按段名前缀推断'
    log('来源归属扫描：' + stats.reason)
  }

  const { home, profiles } = homeDirs()
  const selfDir = typeof options.selfDir === 'string' && options.selfDir !== '' ? resolve(options.selfDir) : null
  const pluginRoots = []
  for (const profile of await subdirs(profiles)) {
    const dir = join(profiles, profile)
    for (const plugin of await pluginDirs(dir)) {
      // 本插件只是「消费者」：它的源码里出现某个段名，不代表它提供了那个段。
      // 不排除自己时，`deployment:persona-prefix` 这类被本插件读写的内核段会
      // 被误记成 deepseek-plastic-memories，来源旗标和删除权限都会跟着错。
      if (selfDir !== null && await sameDirectory(plugin, selfDir)) continue
      await scanPlugin({ dir: plugin, sections, tools, stats })
      pluginRoots.push(plugin)
    }
  }

  const skillRoots = [
    join(home, 'skills'),
    join(home, '.agents', 'skills'),
    ...(kernelRoot !== null ? [kernelRoot] : []),
    ...pluginRoots,
    ...(Array.isArray(options.extraSkillRoots) ? options.extraSkillRoots : []),
  ]
  const skills = await scanSkills({ roots: skillRoots, kernelRoot, pluginRoots, stats })

  stats.durationMs = Date.now() - started
  return { sections, tools, skills, stats }
}

/**
 * 带缓存的归属扫描器。
 *
 * @param {object} [options] - { log, ttlMs, kernelRoot }。
 * @returns {object} 扫描器。
 */
export function createOwnerScanner(options = {}) {
  const ttl = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : CACHE_MS
  let cached = null
  let at = 0
  let stale = true
  let running = null

  const scan = async (force = false) => {
    if (!force && cached !== null && !stale && Date.now() - at < ttl) return cached
    if (running !== null) return running
    running = scanOwnership({ log: options.log, kernelRoot: options.kernelRoot, selfDir: options.selfDir })
      .then((result) => {
        cached = result
        at = Date.now()
        stale = false
        return result
      })
      .catch((error) => {
        const reason = '来源归属扫描失败：' + (error?.message ?? String(error))
        if (typeof options.log === 'function') options.log(reason)
        cached = { sections: {}, tools: {}, skills: {}, stats: { reason, durationMs: 0 } }
        at = Date.now()
        stale = false
        return cached
      })
      .finally(() => { running = null })
    return running
  }

  return {
    scan,
    invalidate: () => { stale = true },
    cached: () => cached,
    stats: () => cached?.stats ?? null,
  }
}

/**
 * 按类型与名字解析来源。
 *
 * @param {object} owners - {@link scanOwnership} 的返回值。
 * @param {'system'|'instructions'|'tool'} type - 类型。
 * @param {string} name - 段名 / 工具名 / 路径。
 * @returns {{kind:string, name:string, detail:string}} 来源。
 */
export function originOf(owners, type, name) {
  if (type === 'instructions') return { kind: 'custom', name: '自定义', detail: '' }
  const index = type === 'system' ? owners?.sections : owners?.tools
  const list = index?.[name]
  if (Array.isArray(list) && list.length > 0) {
    const plugin = list.find((entry) => entry.kind === 'plugin')
    return { ...(plugin ?? list[0]) }
  }
  if (type === 'system') {
    if (name.startsWith('tool:')) {
      const tool = name.slice('tool:'.length)
      const toolList = owners?.tools?.[tool]
      if (Array.isArray(toolList) && toolList.length > 0) {
        const plugin = toolList.find((entry) => entry.kind === 'plugin')
        return { ...(plugin ?? toolList[0]) }
      }
      return { kind: 'kernel', name: '内核', detail: '工具说明段' }
    }
    if (KERNEL_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      return { kind: 'kernel', name: '内核', detail: '' }
    }
    return { kind: 'plugin', name: '未识别来源', detail: name }
  }
  // 工具名不在索引里：绝大多数是内核工具；不把归属随便扣到某个插件头上。
  return { kind: 'kernel', name: '内核', detail: '' }
}

/**
 * 扫描范围的一句话摘要，面板顶栏用。
 *
 * @param {object} stats - scanOwnership 的 stats。
 * @returns {string} 摘要。
 */
export function scanSummaryText(stats) {
  if (stats === null || typeof stats !== 'object') return ''
  const parts = []
  if (Number(stats.kernelPackages) > 0) parts.push('内核 ' + stats.kernelPackages + ' 包')
  if (Number(stats.pluginPackages) > 0) parts.push('插件 ' + stats.pluginPackages + ' 个')
  if (Number(stats.skillFiles) > 0) parts.push('技能 ' + stats.skillFiles + ' 个')
  return parts.join(' · ')
}

export { pathInside }
