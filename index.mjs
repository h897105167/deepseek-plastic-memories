/**
 * deepseek-plastic-memories —— 按模式管理的记忆便签、真实生效的技能门控、
 * 工作区 `.plame/` 项目记忆，以及隔离运行的后台便签生成。
 *
 * 模块分工：
 *
 * - `lib/model.mjs` 只管数据规则，不认识宿主也不碰磁盘。
 * - `lib/store.mjs` / `lib/project.mjs` 管文件。
 * - `lib/inject.mjs` 决定一次请求该被告知什么，并把「算载荷」与「记账」分开。
 * - `lib/skill-gate.mjs` 用同名遮蔽真正禁用技能。
 * - `lib/generator.mjs` 用宿主真实的 createAgent 跑隔离子会话。
 * - 本文件把上面这些接到宿主：一个 pre-step 监听做注入、一个 turn-stopping
 *   监听做自动生成、若干 HTTP 路由给面板用。
 *
 * @module deepseek-plastic-memories
 */

import { mkdir, open, readFile, readdir, lstat, realpath, stat } from 'node:fs/promises'
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  POLICIES, addMode, combineNotes, createNote, deleteMode, deleteNote, emptyState,
  dissolveGroup, findMode, renameGroup, renameMode,
  resolveMode, setActiveMode, setDefaultMode, setGroupEnabled, setNoteEnabled,
  setSkillEnabled, setAllSkills, skillNames, skillReport, updateNote, groupEnabled, removeFromGroup,
  orderedNotes, moveItem, topLevel, LockedNoteError, mergeSelection,
} from './lib/model.mjs'
import { commitDelivery, compileDecoration, decorateUserMessage, decorateUserText, dumpLedger, ledgerKey, loadLedger, previewPayload, pruneLedger } from './lib/inject.mjs'
import {
  ConflictError, CorruptError, fileStamp, loadState, mutateState, readSideFile,
  statePath, writeSideFile,
} from './lib/store.mjs'
import {
  FILES, PROJECT_DIR, PathEscapeError, ProjectConflictError, emptyConfig, inspectProject,
  isInside, normalizeRefs, validateConfig,
  mutateProjectFile, preserveCorrupt, projectDir, removeProject, validateNotes, writeProjectFile,
} from './lib/project.mjs'
import {
  collectCode, EXCLUDED_DIRS, isSecretName, isSourceName, revisionOfText, sniffUnsafe,
} from './lib/code.mjs'
import { GOAL_PRESET, assessGoal, assessRetro, deliveredTurn, goalForTurn } from './lib/project-goals.mjs'
import { GENERATOR_PRESET, LABELER_PRESET, PROBE_PRESET, createGenerator } from './lib/generator.mjs'
import { compressTurns } from './lib/generate.mjs'
import { createLabelStore, createLabeler, loadLabelSkill } from './lib/label.mjs'
import { GATE_PROVIDER, createSkillGate, messageOf, safeService } from './lib/skill-gate.mjs'
import { createInspector } from './lib/inspect.mjs'
import { collectParts, liveCatalog, toolPartFromDefinitions, toolPartOf } from './lib/parts.mjs'
import { createMachinePrompt, listInstructionFiles } from './lib/machine.mjs'
import { buildWire, historyOfMessages } from './lib/wire.mjs'
import { buildHistory } from './lib/history.mjs'
import { latestRequestInfo } from './lib/request-info.mjs'
import { createProbe } from './lib/probe.mjs'
import {
  applySourceAssembly, createSourceStore, pathKey, renderSourceInstructions, splitInstructionText,
} from './lib/sources.mjs'
import { createToolOverride } from './lib/tool-override.mjs'
import { createInstructionOverride } from './lib/instruction-override.mjs'
import { createOwnerScanner, originOf, scanSummaryText } from './lib/owner-scan.mjs'

/** Cordis 插件名，必须与 profile 里的 id 一致。 */
export const name = 'deepseek-plastic-memories'

/**
 * 本插件读取的服务。
 *
 * 宿主拒绝交出没有声明的服务（`cannot get property X without inject`），
 * 所以这份清单是契约而不是提示。四项标为非必需：headless 运行时没有 webServer，
 * 注入器仍应能工作。
 */
export const inject = {
  skills: { required: false },
  // webServer 不写在这里。这份清单的每一项都是「必需」的——对象形式只用来挂
  // intercept 配置，写成 { required: false } 并不会让它变成可选。headless 里没有
  // webServer，写进来整条插件就永远 pending，连记忆注入都不会跑。路由改在
  // apply 里用 ctx.inject(['webServer'], …) 按需挂载。
  workingDirectory: { required: false },
  llm: { required: false },
  agents: { required: false },
  tools: { required: false },
  // 透视页的「发送前预演」要用宿主自己的装配器按当前 scope 算一遍系统提示词。
  // 没有它就只能看上一次实发快照，新会话的第一条消息永远预览不到。
  systemPrompt: { required: false },
  // 生成子会话要用的隔离预设必须注册进宿主的预设注册表；不声明就拿不到这个服务，
  // 拿不到就只能报「无法注册隔离预设」，不能假装隔离成立。
  agentPresets: { required: false },
  // 后台生成要复用主会话的默认模型：子 agent 不会继承它，只能在建子会话时显式传。
  // 不声明这个服务，读它就会被宿主拒绝（cordis lib/index.js:1064），队列里的
  // model/provider 永远为空，于是子会话跑完一整轮却不产出文本。
  agentDefaultModel: { required: false },
}

/** 行配置默认值，都可以在 cordis.patch.yml 里覆盖。 */
const DEFAULTS = Object.freeze({
  dataDir: '',
  maxPayloadBytes: 60000,
  generationBudget: 12000,
  maxConcurrentGenerations: 1,
  /** 来源归属索引的缓存时长；插件增删会主动失效。 */
  ownerCacheMs: 300000,
  /** 手动指定内核包根目录；留空则按运行路径自动发现。 */
  kernelRoot: '',
  persistLedger: true,
  /** 自动生成的去重窗口，避免同一轮被重复生成。 */
  autoGenerate: true,
})

/**
 * 解析插件的数据目录。
 *
 * @param {string} configured - 行配置里的值。
 * @returns {string} 绝对目录。
 */
function dataDirectory(configured) {
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'plastic-memories')
}

/**
 * 读请求体。
 *
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {number} [limit] - 字节上限。
 * @returns {Promise<unknown>} 解析后的 JSON。
 */
async function readJsonBody(req, limit = 1000000) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() === '' ? {} : JSON.parse(text)
}

/**
 * 回一个 JSON。
 *
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} status - 状态码。
 * @param {unknown} payload - 内容。
 * @returns {void}
 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * 把异常映射成稳定的响应。
 *
 * @param {unknown} error - 捕获值。
 * @returns {{status:number, code:string, message:string, current?:unknown}} 响应描述。
 */
function classifyError(error) {
  if (error instanceof ConflictError) {
    return { status: 409, code: 'conflict', message: error.message, current: error.current }
  }
  if (error instanceof LockedNoteError) {
    return { status: 409, code: 'locked', message: error.message }
  }
  if (error instanceof ProjectConflictError) {
    return { status: 409, code: 'conflict', message: error.message }
  }
  if (error instanceof PathEscapeError) {
    return { status: 400, code: 'path_escape', message: error.message }
  }
  if (error instanceof CorruptError) {
    return { status: 500, code: 'corrupt', message: error.message + '（原件已保存到 ' + error.preservedTo + '）' }
  }
  const message = messageOf(error)
  const rules = [
    ['path escapes', 400, 'path_escape'],
    ['refusing', 400, 'refused'],
    ['must not be empty', 400, 'invalid'],
    ['no such', 404, 'not_found'],
    ['at least one mode', 400, 'invalid'],
    ['is not in group', 400, 'invalid'],
    ['cannot be combined', 400, 'invalid'],
    ['cannot contain another group', 400, 'invalid'],
    ['switched through the group', 400, 'invalid'],
    ['unknown policy', 400, 'invalid'],
    ['内核级便签不可删除', 400, 'kernel_locked'],
    ['完整段（complete）', 400, 'locked'],
    ['来源便签', 400, 'invalid'],
    ['locked', 409, 'locked'],
    ['未结束', 400, 'invalid'],
    ['已经生成过', 409, 'duplicate'],
    ['已关闭', 400, 'disabled'],
    ['没有选择', 400, 'invalid'],
    ['workspace', 400, 'workspace'],
    ['无法解析会话', 400, 'workspace'],
    ['需要会话标识', 400, 'workspace'],
    ['缺少 workspace 或 session', 400, 'workspace'],
  ]
  for (const [needle, status, code] of rules) {
    if (message.includes(needle)) return { status, code, message }
  }
  return { status: 500, code: 'internal', message }
}

/**
 * 取一页。
 *
 * 分页放在宿主侧，浏览器永远拿不到整库。
 *
 * @param {object[]} items - 全量。
 * @param {number} offset - 跳过条数。
 * @param {number} limit - 返回条数。
 * @returns {{items:object[], total:number, offset:number, limit:number, hasMore:boolean}} 一页。
 */
export function pageOf(items, offset, limit) {
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0
  const size = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 8
  const slice = items.slice(start, start + size)
  return { items: slice, total: items.length, offset: start, limit: size, hasMore: start + slice.length < items.length }
}

/**
 * 列表行：只带预览，不带全文。
 *
 * @param {object} note - 便签。
 * @param {object} state - 状态。
 * @param {string} modeId - 当前模式。
 * @returns {object} 列表行。
 */
export function noteRow(note, state, modeId) {
  const group = state.groups.find((entry) => entry.members.includes(note.id))
  const mode = findMode(state, modeId)
  const preview = note.body.length > 120 ? note.body.slice(0, 120) + '…' : note.body
  return {
    id: note.id,
    title: note.title,
    preview,
    policy: note.policy,
    version: note.version,
    enabled: mode !== undefined && mode.noteEnabled[note.id] === true,
    // 「使用中」= 当前预设启用且有正文。面板的「隐藏未使用」按这个字段过滤；
    // 编辑中的行由客户端额外保留，避免刚点开就消失。
    used: mode !== undefined && mode.noteEnabled[note.id] === true && String(note.body ?? '').trim() !== '',
    groupId: group === undefined ? null : group.id,
    category: group === undefined ? 'note' : 'group-member',
  }
}

/**
 * 面板列表的显示顺序。
 *
 * 分页必须按这个顺序切，而不能先按库里的保存顺序切再让前端在已加载的
 * 一小段里排序：否则沉在后面的便签即使启用了，也要等用户点很多次
 * 「加载更多」把它取回来，才会在眼前上浮。
 *
 * 顶层散装便签优先于组合成员（组合成员由 groups 单独携带），
 * 然后已启用优先、前缀优先、再按服务端序号。组内成员保持原有顺序。
 *
 * @param {object} a - 带 topIndex 的列表行。
 * @param {object} b - 带 topIndex 的列表行。
 * @returns {number} 排序值。
 */
export function compareNoteRows(a, b) {
  const loose = (row) => (row.topIndex === null || row.topIndex === undefined ? 0 : 1)
  const index = (row) => (Number.isInteger(row.topIndex) ? row.topIndex : Number.MAX_SAFE_INTEGER)
  return loose(b) - loose(a)
    || (b.used === true ? 1 : 0) - (a.used === true ? 1 : 0)
    || (a.policy === 'suffix' ? 1 : 0) - (b.policy === 'suffix' ? 1 : 0)
    || index(a) - index(b)
}

/**
 * 把面板传来的工作区相对路径变成可读的绝对路径。
 *
 * 拒绝绝对路径、盘符、NUL 和 `..`；再用 realpath 挡一次符号链接越界。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {unknown} raw - 面板传入的路径。
 * @returns {Promise<{ rel: string, full: string } | null>} 安全路径或 null。
 */
async function safeProjectPath(workspaceRoot, raw) {
  if (typeof raw !== 'string') return null
  const text = raw.replaceAll('\\', '/').trim()
  if (text === '' || text.includes('\0') || text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null
  const parts = text.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.length === 0 || parts.includes('..')) return null
  const full = join(workspaceRoot, ...parts)
  if (!isInside(workspaceRoot, full)) return null
  try {
    const [realRoot, realFile] = await Promise.all([realpath(workspaceRoot), realpath(full)])
    if (!isInside(realRoot, realFile)) return null
    const rel = relative(workspaceRoot, full).replaceAll('\\', '/')
    const realRel = relative(realRoot, realFile).replaceAll('\\', '/')
    const base = realFile.split(/[\\/]/).pop() ?? ''
    // 请求路径和真实路径都要过同一套规则：大小写别名、目录联接、符号链接
    // 都不能把 `.plame` 或凭据文件带进来。
    const excluded = (value) => value.split('/')
      .filter((part) => part !== '' && part !== '.')
      .some((part) => EXCLUDED_DIRS.includes(part.toLowerCase()))
    if (excluded(rel) || excluded(realRel)) return null
    if (isSecretName(base) || !isSourceName(realRel) || !isSourceName(rel)) return null
    return { rel, full, real: realFile, base }
  } catch {
    return null
  }
}

/**
 * 读取项目便签引用的代码片段。
 *
 * 只读：不落盘、不改索引。文件版本变化时先用保存的整行原文做唯一匹配，
 * 能唯一对上就重定位，对不上就让面板提示重选，绝不猜。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {object} body - 面板请求。
 * @returns {Promise<object>} 片段与定位信息。
 */
async function readProjectSource(workspaceRoot, path) {
  const target = await safeProjectPath(workspaceRoot, path)
  if (target === null) throw new Error('引用路径必须是工作区内的相对路径')
  if (target.rel.split('/').some((part) => EXCLUDED_DIRS.includes(part))) {
    throw new Error('这个目录不在可引用的源码范围里')
  }
  if (isSecretName(target.base) || !isSourceName(target.rel)) {
    throw new Error('这个文件不在可索引的源码类型里')
  }
  let handle
  let before
  try {
    before = await stat(target.real)
    // 打开已经 realpath 过的真实路径，不再打开可能被换掉的符号链接。
    handle = await open(target.real, 'r')
  } catch {
    throw new Error('文件不存在：' + target.rel)
  }
  let info
  let buffer
  try {
    info = await handle.stat()
    if (!info.isFile()) throw new Error('引用目标不是文件：' + target.rel)
    if (info.dev !== before.dev || info.ino !== before.ino) {
      throw new Error('引用目标在读取时发生了变化，请重试')
    }
    if (info.size > 400000) throw new Error('文件超过 400 KB，已拒绝读取')
    // 打开后再次核对真实路径：校验与 open 之间如果被换成目录联接，拒绝。
    const currentReal = await realpath(target.real)
    if (currentReal !== target.real) throw new Error('引用目标在读取时发生了变化，请重试')
    buffer = await handle.readFile()
  } finally {
    await handle.close()
  }
  const unsafe = sniffUnsafe(buffer)
  if (unsafe !== null) throw new Error('拒绝读取：' + unsafe)
  const text = buffer.toString('utf8')
  const revision = revisionOfText(text)
  return { target, revision, lines: text.split(/\r?\n/) }
}

// Cache only within this read operation. A later lookup or turn must see filesystem changes.
function sourceReader(workspaceRoot) {
  const files = new Map()
  return (path) => {
    if (!files.has(path)) files.set(path, readProjectSource(workspaceRoot, path))
    return files.get(path)
  }
}

async function readProjectSnippet(workspaceRoot, body) {
  return resolveSnippet(await readProjectSource(workspaceRoot, body.path), body)
}

function resolveSnippet({ target, revision, lines }, body) {
  let line = Number(body.line)
  if (!Number.isInteger(line) || line < 1) throw new Error('行号必须是正整数')
  let last = body.endLine ?? line
  if (!Number.isInteger(last) || last < line || last-line >= 100) throw new Error('引用范围须在 1–100 行内')
  let relocated = false
  const saved = typeof body.snippet === 'string' ? body.snippet : ''
  const changed = typeof body.revision === 'string' && body.revision !== '' && body.revision !== revision
  if (!changed && line > lines.length) throw new Error('行号超出文件末尾；请重新选择行')
  if (changed) {
    const width = last - line + 1
    const segment = saved.split('\n')
    if (segment.length !== width) throw new Error('文件已变更，范围需重新绑定')
    if (saved.trim() === '') throw new Error('文件已变更，原来引用的是空白行，无法唯一定位；请重新选择行')
    let hits = []
    for (let index = 0; index < lines.length; index += 1) if (lines[index] === segment[0] && segment.every((s,i) => lines[index+i] === s)) hits.push(index + 1)

    const before = Array.isArray(body.before)
      ? body.before.filter((item) => typeof item === 'string').slice(-2)
      : []
    const after = Array.isArray(body.after)
      ? body.after.filter((item) => typeof item === 'string').slice(0, 2)
      : []
    const anchored = (hits.length > 1 || before.length > 0 || after.length > 0)
      ? hits.filter((candidate) => {
        for (let index = 0; index < before.length; index += 1) {
          if (lines[candidate - 2 - (before.length - 1 - index)] !== before[index]) return false
        }
        for (let index = 0; index < after.length; index += 1) {
          if (lines[candidate + width - 1 + index] !== after[index]) return false
        }
        return true
      })
      : hits
    // 只有原文、没有上下文时，多处相同/唯一相同都可能绑错位置；要求重选。
    if (before.length === 0 && after.length === 0) {
      throw new Error('文件已变更，引用缺少上下文锚点，无法确认位置；请重新选择行')
    }
    if (anchored.length === 0) {
      throw new Error('文件已变更，原来的那一行或上下文找不到了；请重新选择行')
    }
    if (anchored.length > 1) {
      throw new Error('文件已变更，原来的那一行有多处相同内容；请重新选择行')
    }
    line = anchored[0]
    last = line + width - 1
    relocated = true
  }
  if (line > lines.length) throw new Error('行号超出文件末尾；请重新选择行')
  if (last > lines.length) throw new Error('引用范围超出文件末尾')
  const segment = lines.slice(line - 1, last)
  if (!changed && body.revision && typeof body.snippet === 'string' && segment.join('\n') !== body.snippet) {
    throw new Error('保存的范围与原文不符，请重新绑定')
  }
  if (segment.some(row => row.length > 2000) || segment.join('\n').length > 16000) {
    throw new Error('代码段过长，无法做稳定引用；请选择更短的范围')
  }
  const start = Math.max(1, line - 4)
  const end = Math.min(lines.length, last + 4)
  const window = []
  for (let index = start; index <= end; index += 1) window.push({ n: index, text: lines[index - 1] })
  return {
    path: target.rel,
    ...(body.endLine ? { endLine:last } : {}),
    line,
    start,
    end,
    total: lines.length,
    revision,
    relocated,
    drifted: false,
    snippet: lines.slice(line - 1, last).join('\n'),
    lines: window,
  }
}

/**
 * 宿主侧会影响“发送”文本的状态：当前 provider/model，以及沙盒策略。
 *
 * 这些状态不走插件自己的 revision：切模型、切沙盒都不会改便签或预设，但会直接
 * 改写注入给模型的 runtime-context。把它们拼成一个指纹，既给预演缓存做键，也
 * 让面板能在切完之后立刻发现“发送”页该重取。
 *
 * @param {object} ctx - 插件上下文。
 * @param {object|undefined|null} agent - 目标会话的 agent。
 * @returns {Promise<string>} 稳定指纹。
 */
async function hostFingerprint(ctx, agent) {
  const model = (() => {
    try {
      const value = agent?.model?.current?.()
      return value === null || value === undefined ? {} : value
    } catch { return {} }
  })()
  let sandbox = ''
  try {
    // `ctx[name]` 受 inject 声明约束；这里用 get 兜底读取，避免为了一个指纹
    // 把 sandboxPolicy 写成必需依赖（headless 里未必有）。两次查找分开捕获：
    // get 抛错时不能让下面那个安全回退也被跳过。
    let policy
    try {
      policy = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : undefined
    } catch { policy = undefined }
    if (policy === undefined) policy = safeService(ctx, 'sandboxPolicy')
    if (policy !== undefined && typeof policy.resolve === 'function') {
      const value = await policy.resolve({ session: agent?.session })
      if (value !== null && typeof value === 'object') {
        sandbox = JSON.stringify([
          value.mode ?? '',
          value.workspaceRoot ?? '',
          value.additionalWritableRoots ?? [],
        ])
      }
    }
  } catch { /* 没有沙盒服务或解析失败时只按模型区分 */ }
  return [model.provider ?? '', model.model ?? '', model.reasoningEffort ?? '', sandbox].join('|')
}

/**
 * 把 AI 给的 `path:line` 引用补成项目便签能用的完整引用。
 *
 * 模型只负责说“哪一行”，这里负责读文件、校验行号、保存当时原文与上下文；
 * 这样文件之后变化时，面板仍能按原文做唯一重定位，而不是相信一个裸行号。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {unknown} raw - 原始引用数组。
 * @returns {Promise<object[]>} 补全后的引用。
 */
async function enrichProjectRefs(workspaceRoot, raw) {
  const wanted = normalizeRefs(raw, { limit: 50 })
  if (raw != null && (!Array.isArray(raw) || wanted.length !== raw.length
    || raw.some(ref => ref.endLine != null && (!Number.isInteger(ref.endLine) || ref.endLine < ref.line)))) {
    throw new Error('无效的代码引用')
  }
  const source = sourceReader(workspaceRoot)
  const out = []
  for (const ref of wanted) {
    const snippet = resolveSnippet(await source(ref.path), ref)
    out.push(refFromSnippet(snippet))
  }
  return out
}

function refKey(ref) {
  return JSON.stringify([ref.path, ref.line, ref.endLine ?? ref.line])
}

function refFromSnippet(snippet) {
    // 上下文必须紧邻范围，且可由 normalizeRefs 无损保存。
    const before = snippet.lines
      .filter((row) => row.n < snippet.line)
      .map((row) => row.text)
      .slice(-2)
    const after = snippet.lines
      .filter((row) => row.n > (snippet.endLine ?? snippet.line))
      .map((row) => row.text)
      .slice(0, 2)
    return {
      path: snippet.path,
      ...(snippet.endLine ? { endLine: snippet.endLine } : {}),
      line: snippet.line,
      revision: snippet.revision,
      snippet: snippet.snippet,
      ...(before.length && before.every(s => s.length <= 300) ? { before } : {}),
      ...(after.length && after.every(s => s.length <= 300) ? { after } : {}),
    }
}

/**
 * 项目便签的统一读取/写入入口，供 HTTP 路由与模型工具共用。
 *
 * @param {object} input - { workspaceRoot, body, originModeId }。
 * @returns {Promise<object>} 操作结果。
 */
async function currentSnippet(source, ref) {
  if (!ref.revision || typeof ref.snippet !== 'string') throw new Error('旧引用缺少定位依据，需重新绑定')
  return resolveSnippet(await source(ref.path), ref)
}

// Derived positions are never written back by preview or lookup.
async function locateConstraints(workspaceRoot, notes) {
  const source = sourceReader(workspaceRoot)
  const located = []
  for (const note of notes) {
    if (note.kind !== 'constraint' || !note.refs.length) { located.push(note); continue }
    const locations = []
    for (const ref of note.refs) {
      try {
        const { path, line, endLine } = await currentSnippet(source, ref)
        locations.push({ path, line, ...(endLine ? { endLine } : {}) })
      } catch { locations.push({ path: ref.path, stale: true }) }
    }
    located.push({ ...note, locations })
  }
  return located
}

async function lookupConstraints(workspaceRoot, current, body) {
  const path = String(body.path ?? '').trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
  const candidates = current.filter(n => n.kind === 'constraint' && (n.status === undefined || n.status === 'approved') && n.refs.some(r => r.path === path))
  const read = sourceReader(workspaceRoot)
  let file
  try { file = await read(path) } catch (error) {
    if (!candidates.length) throw error
    return { notes: [], stale: candidates.map(n => n.id) }
  }
  const start = body.line ?? 1, end = body.endLine ?? (body.line == null ? file.lines.length : start)
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > file.lines.length) {
    throw new Error('查询范围超出文件')
  }
  const notes = [], stale = new Set()
  for (const n of candidates) {
    const matches = []
    for (const ref of n.refs.filter(r => r.path === path)) {
      try {
        const snippet = await currentSnippet(read, ref)
        if (snippet.line <= end && (snippet.endLine ?? snippet.line) >= start) matches.push(refFromSnippet(snippet))
      } catch { stale.add(n.id) }
    }
    if (matches.length) notes.push({ id: n.id, title: n.title, body: n.body, enabled: n.enabled, ...(n.reason ? { reason: n.reason } : {}), refs: matches })
  }
  return { notes, stale: [...stale] }
}

/**
 * 复盘提案的落盘格式：去重只看标题与正文，换行/空白/NFC 归一后比较。
 *
 * @param {unknown} value - 标题或正文。
 * @returns {string} 比较键。
 */
function retroKey(value) {
  return String(value ?? '')
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 复盘里的引用先校验再进锁；校验失败就丢掉引用，约束本身仍可保存。
 *
 * @param {string} workspaceRoot - 工作区。
 * @param {object[]} constraints - 评审器给出的约束。
 * @returns {Promise<object[]>} 带可信引用的约束。
 */
async function prepareRetroConstraints(workspaceRoot, constraints) {
  const out = []
  for (const entry of Array.isArray(constraints) ? constraints : []) {
    let refs = []
    if (Array.isArray(entry?.refs) && entry.refs.length) {
      try { refs = await enrichProjectRefs(workspaceRoot, entry.refs) } catch { refs = [] }
    }
    out.push({ ...entry, refs })
  }
  return out
}

/**
 * 在提交锁内复核复盘开关。
 *
 * 配置和便签是两份文件，无法把两把锁合成一把；但至少在真正写 notes 的
 * 回调里再读一次开关，缩小“评估完成后用户关掉开关”的窗口。配置损坏或
 * 项目目录已被删除时返回 false，绝不继续写。
 */
function retroEnabledOnDisk(workspaceRoot) {
  try {
    const path = join(workspaceRoot, PROJECT_DIR, FILES.config)
    if (lstatSync(path).isSymbolicLink()) return false
    const raw = readFileSync(path, 'utf8')
    const checked = validateConfig(JSON.parse(raw))
    return checked.problems.length === 0 && checked.value.retroEnabled === true
  } catch {
    return false
  }
}

/**
 * 在复盘写盘前同步复核项目总开关。
 *
 * `retroEnabled` 只存在项目配置里；项目总开关在插件状态文件里。两者是不同
 * 文件，不能用同一把锁，但至少要避免「评审排队时用户关掉项目」仍然落盘。
 *
 * @param {string} workspaceRoot - 工作区。
 * @param {string} stateFile - 插件状态文件路径。
 * @returns {boolean} 总开关是否仍开启。
 */
function projectEnabledOnDisk(workspaceRoot, stateFile) {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    return parsed?.workspaces?.[workspaceRoot]?.projectEnabled === true
  } catch {
    return false
  }
}

/**
 * 把一次轮末复盘写成项目便签：完成当前目标、追加若干待审目标与约束。
 *
 * 所有检查都在便签文件锁内完成：目标必须仍是本轮实际投递的那一版且仍启用；
 * 已完成才归档；待审项不生效；同一标题或正文在库内/同批内只留一条。
 *
 * @param {object} input - { workspaceRoot, ticket, proposal, signal, assertLive }。
 * @returns {Promise<{ archived: boolean, goals: number, constraints: number }>} 写入结果。
 */
async function applyRetro({ workspaceRoot, ticket, proposal, signal, assertLive }) {
  const now = Date.now()
  const prepared = await prepareRetroConstraints(workspaceRoot, proposal.constraints)
  const outcome = await mutateProjectFile(workspaceRoot, FILES.notes, (lockedText) => {
    signal?.throwIfAborted()
    // 排队等锁期间可能已经关掉复盘、结束本轮或切走工作区；这些都要在
    // 真正写盘前再确认一次，不能拿评估开始时的状态直接落盘。
    if (typeof assertLive === 'function') assertLive()
    const parsed = lockedText === null ? { schemaVersion: 1, notes: [] } : JSON.parse(lockedText)
    const { notes, problems } = validateNotes(parsed)
    if (problems.length) throw new Error('项目便签损坏，拒绝覆盖')
    const goal = ticket.id ? notes.find(n => n.id === ticket.id && n.kind === 'goal') : null
    if (ticket.id && ticket.completedExplicitly !== true) {
      if (!goal || goal.enabled === false || goal.status !== 'active' || goal.version !== ticket.version) {
        throw new Error('目标状态或版本已改变')
      }
    }
    // 显式 complete 已经归档过时，goal 可能已经是 done 或找不到；此时不再归档，
    // 但新草稿仍以它为 previousId，保留「从哪一步来」的链路。找不到又确实是
    // 用户删掉了目标时，不能凭空续写一条 previousId 为空的目标。
    const previousGoalId = goal?.id ?? ''
    const goalMissing = ticket.id !== undefined && ticket.id !== null && !goal
    const noSuccessor = ticket.final === true
    let archived = ''
    if (goal && goal.status === 'active' && proposal.done === true && proposal.evidence) {
      Object.assign(goal, { status: 'done', evidence: proposal.evidence, version: goal.version + 1, updatedAt: now })
      archived = goal.id
    }
    const titles = new Set(notes.map(n => retroKey(n.title)))
    const bodies = new Set(notes.map(n => retroKey(n.body)))
    const addedGoals = []
    for (const entry of Array.isArray(proposal.goals) ? proposal.goals : []) {
      if (goalMissing || noSuccessor) break
      if (addedGoals.length >= 3) break
      const title = retroKey(entry?.title), body = retroKey(entry?.body), criteria = retroKey(entry?.criteria)
      if (title === '' || body === '' || criteria === '' || titles.has(title) || bodies.has(body)) continue
      const note = {
        id: 'pnote_' + crypto.randomUUID(), kind: 'goal', status: 'draft', previousId: archived || previousGoalId,
        title: String(entry.title).trim(), body: String(entry.body).trim(), criteria: String(entry.criteria).trim(),
        source: 'retro', version: 1, policy: 'turn', enabled: true, refs: [], createdAt: now, updatedAt: now,
      }
      notes.push(note)
      addedGoals.push(note.id)
      titles.add(title)
      bodies.add(body)
    }
    const addedConstraints = []
    for (const entry of prepared) {
      if (addedConstraints.length >= 3) break
      const title = retroKey(entry?.title), body = retroKey(entry?.body), reason = retroKey(entry?.reason)
      if (title === '' || body === '' || reason === '' || titles.has(title) || bodies.has(body)) continue
      const note = {
        id: 'pnote_' + crypto.randomUUID(), kind: 'constraint', status: 'draft',
        title: String(entry.title).trim(), body: String(entry.body).trim(), reason: String(entry.reason).trim(),
        source: 'retro', version: 1, policy: 'first', enabled: true, refs: entry.refs ?? [], createdAt: now, updatedAt: now,
      }
      notes.push(note)
      addedConstraints.push(note.id)
      titles.add(title)
      bodies.add(body)
    }
    if (archived === '' && addedGoals.length === 0 && addedConstraints.length === 0) {
      return { result: { archived: false, goals: 0, constraints: 0 } }
    }
    return {
      value: { schemaVersion: 1, notes },
      result: { archived: archived !== '', goals: addedGoals.length, constraints: addedConstraints.length },
    }
  })
  return outcome.result
}

async function ensureProjectFiles(workspaceRoot, status) {
  // 只缺文件（例如首次初始化写到一半）可以补；内容损坏仍然必须走恢复。
  if (status.state === 'damaged' && !missingOnly(status)) return
  // 首次写设置或首条便签都能建完整项目；只补缺的文件，不覆盖并发写入。
  // status.files 的键是 config / notes，不是文件名，不能拿 FILES 的值去查。
  for (const [key, initial] of [['config', emptyConfig()], ['notes', { schemaVersion: 1, notes: [] }]]) {
    if (status.files[key]?.present === true) continue
    await mutateProjectFile(workspaceRoot, FILES[key], text => text === null ? { value: initial } : {})
  }
}

/**
 * 判断项目是否只是缺文件（而不是内容损坏）。
 *
 * 首次初始化分两次写 config / notes；中途断电或进程被杀会留下半套文件。
 * 这种状态要允许补缺，否则用户会永远卡在“项目目录损坏”，连开关都打不开。
 *
 * @param {object} status - inspectProject 的结果。
 * @returns {boolean} 是否只是缺文件。
 */
function missingOnly(status) {
  return status?.state === 'damaged'
    && Array.isArray(status.missing) && status.missing.length > 0
    && Array.isArray(status.problems) && status.problems.length === 1
    && String(status.problems[0]).startsWith('缺少文件：')
}

async function initForFirstNote(workspaceRoot, status) {
  await ensureProjectFiles(workspaceRoot, status)
}

function constraintReason(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请写明误改会造成问题的原因')
  return value.trim()
}

async function projectNoteCommand({ workspaceRoot, body, originModeId = '', assertDelivery }) {
  const status = await inspectProject(workspaceRoot)
  if (status.state === 'damaged') throw new Error('项目目录损坏，拒绝覆盖')
  const current = status.files.notes?.value?.notes ?? []
  const action = String(body.action ?? 'list')
  if (action === 'lookup') return lookupConstraints(workspaceRoot, current, body)
  if (action === 'list') return { notes: current }
  const now = Date.now()
  const id = String(body.id ?? '')
  if (action === 'complete') {
    if (typeof assertDelivery !== 'function') throw new Error('没有本轮目标的投递记录')
    const result = await mutateProjectFile(workspaceRoot, FILES.notes, raw => {
      assertDelivery() // 在拿到文件锁后再确认：排队时可能已经取消或切换了轮次。
      const { notes, problems } = validateNotes(JSON.parse(raw))
      if (problems.length) throw new Error('项目便签损坏，拒绝覆盖')
      const target = notes.find(n => n.id === id && n.kind === 'goal')
      if (!target?.enabled || target.status !== 'active' || target.version !== body.expectedVersion) throw new Error('目标状态或版本已改变')
      const evidence = typeof body.evidence === 'string' ? body.evidence.trim() : ''
      if (!evidence) throw new Error('缺少完成依据')
      let next
      if (body.final !== true) {
        if (![body.title, body.body, body.criteria].every(s => typeof s === 'string' && s.trim())) throw new Error('下一步需要标题、正文和验收条件')
        next = {
          id: 'pnote_' + crypto.randomUUID(), kind: 'goal', status: 'draft', previousId: id,
          title: body.title.trim(), body: body.body.trim(), criteria: body.criteria.trim(),
          source: 'ai', version: 1, policy: 'turn', enabled: true, refs: [], createdAt: now, updatedAt: now,
        }
        notes.push(next)
      }
      Object.assign(target, { status: 'done', evidence, version: target.version + 1, updatedAt: now })
      return { value: { schemaVersion: 1, notes }, result: { note: next ?? target } }
    })
    return result.result
  }
  if (action === 'create') {
    const title = String(body.title ?? '').trim()
    const text = typeof body.body === 'string' ? body.body.trim() : ''
    if (title === '') throw new Error('项目便签标题不能为空')
    if (text === '') throw new Error('项目便签正文不能为空')
    const refs = await enrichProjectRefs(workspaceRoot, body.refs)
    const note = {
      id: 'pnote_' + Math.random().toString(16).slice(2, 10),
      kind: ['constraint', 'goal', 'decision', 'context'].includes(body.kind) ? body.kind : 'constraint',
      title,
      body: text,
      ...(body.kind === 'goal' ? {} : { reason: constraintReason(body.reason) }),
      policy: 'first',
      version: 1,
      enabled: true,
      source: 'ai',
      ...(body.kind === 'goal' ? {status:'draft',criteria:String(body.criteria ?? '')} : {}),
      refs,
      createdAt: now,
      updatedAt: now,
      ...(originModeId === '' ? {} : { originModeId }),
    }
    await initForFirstNote(workspaceRoot, status)
    const outcome = await mutateProjectFile(workspaceRoot, FILES.notes, (lockedText) => {
      const parsed = lockedText === null ? { schemaVersion: 1, notes: [] } : JSON.parse(lockedText)
      const notes = validateNotes(parsed).notes
      if (notes.some((entry) => entry.title === title)) throw new Error('已经有同名项目便签：' + title)
      return { value: { schemaVersion: 1, notes: [...notes, note] }, result: { note } }
    })
    return outcome.result
  }
  if (action === 'update') {
    const nextRefs = body.refs === undefined
      ? undefined
      : body.refs === null ? [] : await enrichProjectRefs(workspaceRoot, body.refs)
    const outcome = await mutateProjectFile(workspaceRoot, FILES.notes, (lockedText) => {
      const parsed = lockedText === null ? { schemaVersion: 1, notes: [] } : JSON.parse(lockedText)
      const notes = validateNotes(parsed).notes
      const at = notes.findIndex((entry) => entry.id === id)
      if (at < 0) throw new Error('没有这张项目便签：' + id)
      if (notes[at].kind === 'goal' || body.kind === 'goal') throw new Error('目标请通过审核流程修改')
      const note = { ...notes[at] }
      if (body.title !== undefined) note.title = String(body.title).trim()
      if (body.body !== undefined) note.body = String(body.body)
      if (body.reason !== undefined) note.reason = constraintReason(body.reason)
      if (body.kind !== undefined) note.kind = ['constraint', 'goal', 'decision', 'context'].includes(body.kind) ? body.kind : note.kind
      if (nextRefs !== undefined) note.refs = nextRefs
      if (note.title === '') throw new Error('项目便签标题不能为空')
      if (String(note.body).trim() === '') throw new Error('项目便签正文不能为空')
      note.version = (Number(note.version) || 1) + 1
      note.updatedAt = now
      notes[at] = note
      return { value: { schemaVersion: 1, notes }, result: { note } }
    })
    return outcome.result
  }
  if (action === 'delete') {
    const outcome = await mutateProjectFile(workspaceRoot, FILES.notes, (lockedText) => {
      const parsed = lockedText === null ? { schemaVersion: 1, notes: [] } : JSON.parse(lockedText)
      const notes = validateNotes(parsed).notes
      if (notes.some(n=>n.id===id && n.kind==='goal')) throw new Error('AI 不可删除目标')
      const next = notes.filter((entry) => entry.id !== id)
      if (next.length === notes.length) throw new Error('没有这张项目便签：' + id)
      return { value: { schemaVersion: 1, notes: next }, result: { deleted: id, notes: next } }
    })
    return outcome.result
  }
  throw new Error('未知的项目便签操作：' + action)
}

/**
 * 给项目页补上子目录里的 AGENTS.md。
 *
 * 宿主只把「当前工作目录的祖先链」当成有效指令文件；项目页要管理整个项目，
 * 所以这里做一次有界发现：最多 4 层、80 个目录、单个文件 200 KB。发现结果只
 * 用于来源页 / 项目页的展示与扫描，不改变注入时宿主的文件清单。
 *
 * @param {string} workspaceRoot - 工作区根。
 * @param {object|null} listing - listInstructionFiles 的结果。
 * @returns {Promise<object|null>} 补全后的 listing。
 */
/**
 * 目录链上是否有符号链接 / 目录联接。
 *
 * 从联接启动的会话会让 `findProjectRoot` 把联接目标误认成项目根；这种路径
 * 不再参与项目子目录补扫，避免把另一个项目的 AGENTS.md 补进来。
 *
 * @param {string} target - 绝对路径。
 * @returns {Promise<boolean>} 目录链是否含链接。
 */
async function chainHasLink(target) {
  let current = resolve(target)
  while (true) {
    try {
      if ((await lstat(current)).isSymbolicLink()) return true
    } catch { /* 不存在的尾段没有链接 */ }
    const parent = dirname(current)
    if (parent === current) return false
    current = parent
  }
}

async function withProjectAgents(workspaceRoot, listing) {
  if (listing === null || listing === undefined || typeof workspaceRoot !== 'string' || workspaceRoot === '') return listing
  if (await chainHasLink(workspaceRoot)
    || await chainHasLink(String(listing.projectRoot || workspaceRoot))) return listing
  const files = Array.isArray(listing.files) ? listing.files.slice() : []
  const seen = new Set(files.map((file) => pathKey(file.path)))
  let realRoot = workspaceRoot
  try {
    // 补扫边界跟随项目根，而不是会话工作目录：工作目录本身可能是指向外部
    // 项目的目录联接，拿它当边界会把别项目的 AGENTS.md 补进来。
    realRoot = await realpath(String(listing.projectRoot || workspaceRoot))
    const realWorkspace = await realpath(workspaceRoot)
    if (!isInside(realRoot, realWorkspace)) return listing
  } catch { return listing }
  let budget = 80
  async function walk(dir, depth) {
    if (budget <= 0 || depth > 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (budget <= 0) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.includes(entry.name) || entry.isSymbolicLink()) continue
        try {
          const real = await realpath(full)
          if (!isInside(realRoot, real)) continue
        } catch { continue }
        budget -= 1
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile() || entry.name !== 'AGENTS.md') continue
      let info
      try {
        info = await lstat(full)
      } catch {
        continue
      }
      if (info.isSymbolicLink() || info.size > 200000) continue
      try {
        const real = await realpath(full)
        if (!isInside(realRoot, real)) continue
      } catch {
        continue
      }
      const rel = relative(workspaceRoot, full).replaceAll('\\', '/')
      if (seen.has(pathKey(full))) continue
      let text = ''
      try {
        text = (await readFile(full)).toString('utf8')
      } catch {
        continue
      }
      seen.add(pathKey(full))
      files.push({
        id: 'project:' + rel,
        path: full,
        display: rel,
        label: '项目子目录',
        scope: 'project',
        depth: depth + 1,
        exists: true,
        bytes: info.size,
        chars: text.length,
        canCreate: false,
        text,
      })
    }
  }
  await walk(workspaceRoot, 0)
  return { ...listing, files }
}

/**
 * 插件入口。
 *
 * 这里注册的一切都通过 `ctx.effect` 挂在插件 fiber 上，所以重载、禁用或卸载
 * 都会释放监听、定时器与路由，不需要重启进程。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {object} [raw] - 行配置。
 * @returns {Promise<void>}
 */
export async function apply(ctx, raw = {}) {
  const options = { ...DEFAULTS, ...raw }
  const dataDir = dataDirectory(options.dataDir)
  await mkdir(dataDir, { recursive: true })

  const file = statePath(dataDir)
  const ledgerFile = join(dataDir, 'ledger.json')

  /** 上次读到的状态，避免一次请求反复解析。 */
  let cache = null
  /**
   * 磁盘上那份文件的真实版本号。
   *
   * 快照必须回报这个值，而不是用内存状态重新序列化算一个：文件可能是旧版本写的、
   * 手工改过的、或由别的工具生成的，它的字节与 serializeState 的输出不一定逐字
   * 相同。用重算的版本号，面板每次写都会被判成「文件已被外部修改」而失败。
   */
  let cacheRevision = ''
  /**
   * 缓存读入那一刻文件的指纹（lib/store.mjs 的 fileStamp）。
   *
   * 缓存新不新鲜不靠猜：每次 read() 先 stat 一下，指纹变了就重读。以前缓存只在
   * 撞上写冲突时才失效，于是文件被别的进程改过之后，面板要先把一次写入撞成 409
   * 才能看到新内容，注入也一直用着旧状态。
   */
  let cacheStamp = null
  /** 最近一次重读撞上的损坏：同一份坏文件不再反复解析、反复留档。 */
  let cacheError = null
  const ledger = loadLedger(await readSideFile(ledgerFile))
  const ownSessions = new Set()

  const log = (message) => {
    try {
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn('deepseek-plastic-memories: ' + message)
    } catch {
      // 记日志本身不能成为记忆操作失败的原因。
    }
  }

  /**
   * 本机系统提示词的改写状态。
   *
   * 状态放在插件自己的数据目录里，不碰安装目录的 preset YAML。装配时在瀑布
   * 返回之后替换 `deployment:persona-*` 的正文，并可按需追加一段本机补充。
   */
  const machine = createMachinePrompt({ file: join(dataDir, 'machine-prompt.json'), log })
  await machine.load()

  /**
   * 来源便签：系统提示词段 / 工作区指令 / 工具声明的只读镜像。
   *
   * 数据放在插件自己的目录里，不写内核、插件、技能或 profile 文件。首次加载
   * 会把旧人设页的改写继承过来；重新安装时 sources.json 还在，用户此前的开关
   * 与改写直接沿用。
   */
  const sources = createSourceStore({ file: join(dataDir, 'sources.json'), log })
  const sourceLoad = await sources.load()
  try {
    await sources.importMachine(machine.state())
  } catch (error) {
    // 旧人设迁移失败不该让整个插件加载失败；sources.json 本身仍可用，下一次
    // 启动会再试，已存在的用户改写在 importMachine 里不会被覆盖。
    log('旧人设迁移失败：' + messageOf(error))
  }
  if (sourceLoad.notes > 0) log('来源便签已继承 ' + sourceLoad.notes + ' 张')

  /** 只读归属索引：内核包与插件源码里谁声明了这个段 / 工具。 */
  const ownerScanner = createOwnerScanner({
    log,
    ttlMs: options.ownerCacheMs,
    kernelRoot: typeof options.kernelRoot === 'string' && options.kernelRoot.trim() !== '' ? options.kernelRoot.trim() : undefined,
    // 归属扫描要跳过本插件自己：源码里出现的段名只是「引用」，不是「提供」。
    selfDir: dirname(fileURLToPath(import.meta.url)),
  })

  /**
   * 提示词透视器。
   *
   * 它挂在 `system-prompt/assemble` 的 waterfall 上，只观察、不改写：调用 next()
   * 拿到下游全部处理后的结果，记一份快照，再原样传下去。这样面板看到的就是这一轮
   * 真要发出去的系统提示词，而不是「按当前配置应该是什么」。
   *
   * 观测失败一律吞掉——系统提示词是每轮的热路径，透视坏了不该让请求坏掉。
   */
  const inspector = createInspector({ dataDir })
  ctx.effect(
    () => ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const out = await next()
      const sid = String(context?.session?.id ?? context?.sessionId ?? '')
      // 基线必须在机器改写之前留一份：来源便签的「原文」是宿主真正提供的
      // 那份，而不是用户此前的改写。按会话分开存，两个工作区同时开会话时
      // 不会把这个会话的段标成另一个会话的缺失。
      sources.capture(out, sid)
      // 来源便签是唯一的最终出口：开关与正文替换都在这里做，人设页已移除。
      const final = applySourceAssembly(out, sources.raw(), {
        own: isOwn(sid),
        modeId: modeIdFor(sid),
      })
      try {
        // 透视页为了「发送前预览」会主动调一次 assemble。那一次也走这条瀑布，
        // 但它不是真正的一轮：不能覆盖「最近实发」。调用方用私有标记区分。
        if (context?.plasticMemoryPreview !== true) inspector.record(final, context)
        if (process.env.PM_TRACE_ASSEMBLE === '1') {
          const names = Array.isArray(final?.sections) ? final.sections.map((entry) => entry.name).join(' | ') : 'no-sections'
          console.error('[pm-trace] assemble session=' + JSON.stringify(context?.session?.id ?? null) + ' sections=' + names)
        }
      } catch (error) {
        log('提示词快照失败：' + messageOf(error))
      }
      return final
    }),
    'plastic-memories: prompt inspector',
  )

  /**
   * 读状态；缓存还新鲜则直接用。
   *
   * 新鲜的判据是文件指纹，不是「曾经读过」。文件被别的进程改过（桌面版与网页版共用
   * 一个 home、手工编辑、外部恢复）就重读，面板与注入看到的是磁盘上的真相。
   *
   * @returns {Promise<object>} 状态。
   */
  const read = async () => {
    const stamp = await fileStamp(file)
    if (cache !== null) {
      // 文件被外部删了：内存里这份是这条库仅存的副本，下一次写入会把它写回去。
      if (stamp === null) return cache
      if (stamp === cacheStamp) {
        if (cacheError !== null) throw cacheError
        return cache
      }
    }
    try {
      const loaded = await loadState(file)
      cache = loaded.state
      cacheRevision = loaded.revision
      cacheStamp = loaded.stamp
      cacheError = null
      return cache
    } catch (error) {
      if (cache !== null && error instanceof CorruptError) {
        // 这一份已经看过、是坏的：记住它，别让每次读都重新解析、再留一份档。
        cacheStamp = stamp
        cacheError = error
      }
      throw error
    }
  }

  /**
   * 走一次带锁的写，并刷新缓存。
   *
   * @param {(state: object) => unknown} mutate - 就地修改。
   * @param {string} [expectedRevision] - 面板带来的版本，用于冲突检测。
   * @returns {Promise<unknown>} 修改函数的返回值。
   */
  const write = async (mutate, expectedRevision) => {
    try {
      const outcome = await mutateState(file, mutate, { expectedRevision, seed: cache ?? undefined })
      cache = outcome.state
      cacheRevision = outcome.revision
      cacheStamp = outcome.stamp
      cacheError = null
      // The panel echoes this revision back with its next write. Without it a second
      // action right after the first (the panel often sends two: save, then reload)
      // compares an old revision against the new file and is refused as a conflict.
      //
      // Arrays must pass through untouched: `{ ...array }` turns [a, b] into
      // { 0: a, 1: b }, and the generator then dies on `created.map is not a
      // function` *after* the notes were already written. Object results carry
      // the revision; array results are metadata-only and do not need it.
      const result = outcome.result
      if (Array.isArray(result)) return result
      if (result !== null && typeof result === 'object') return { ...result, revision: outcome.revision }
      return { value: result, revision: outcome.revision }
    } catch (error) {
      // 文件被别的进程改过（桌面版与网页版共用一个 home、手工编辑、外部恢复）。
      // 这里必须丢掉缓存：否则面板「刷新」时读到的还是旧缓存和旧版本号，下一次写
      // 照样冲突，这个面板就再也写不进去。
      if (error instanceof ConflictError) cache = null
      throw error
    }
  }

  /**
   * 读当前可用的技能名。
   *
   * 必须在“首次落盘”之前可用：新建模式要把创建当刻真实已装的技能写成启用，
   * 初始模式也一样。所以它定义在 apply 顶部，而不是 exposeService 内部。
   *
   * @returns {Promise<string[]>} 去重后的技能名。
   */
  const installedSkills = async (cwd, agent) => {
    const skills = safeService(ctx, 'skills')
    if (skills === undefined || typeof skills.list !== 'function') return []
    try {
      // 带 cwd 才扫得到项目技能根（<workspace>/.dsh/skills 与 .agents/skills）：
      // 不带的话宿主只列全局与内置，面板的「项目技能」就永远是空的。没有 cwd
      // 时保持原样只列全局，不猜一个目录。
      //
      // 带 scope 才看得见这个 agent 那一层：宿主的技能表和工具表一样按作用域合并，
      // 只问没有作用域的那一层，内置技能（nsh、ui-*、dsh-doc 这些）全都不在名单里
      // ——面板上就只剩 profile 自己装的四个，开关也管不到其余十几个。
      const options = {}
      if (cwd !== undefined && cwd !== '') options.cwd = cwd
      if (agent !== undefined && agent !== null) options.scope = agent
      const rows = await skills.list(options)
      return skillNames(rows)
    } catch (error) {
      log('技能列举失败：' + messageOf(error))
      return []
    }
  }

  // 先读一次：损坏的文件要在这里失败，而不是在某个监听器里半途炸。
  try {
    const loaded = await loadState(file)
    cache = loaded.state
    cacheRevision = loaded.revision
    cacheStamp = loaded.stamp
    if (!loaded.existed) {
      // 首次运行也照“新模式 = 全部已装技能启用”来建初始模式。空表在这套语义里
      // 是「全部禁用」，所以不能靠缺省来放行。只在这一支里补默认值：已有存档
      // 原样加载，绝不被“顺手迁移”成全部启用。
      cache = emptyState({ installedSkills: await installedSkills() })
      // 立刻落盘。否则内存里的 id 只活在本进程，第一次真实写入会从磁盘重建一份
      // 全新的状态，面板拿到的 id 下次请求就不存在了。
      const outcome = await mutateState(file, () => {}, { seed: cache })
      cache = outcome.state
      cacheRevision = outcome.revision
      cacheStamp = outcome.stamp
    }
  } catch (error) {
    log('记忆存储不可用：' + messageOf(error))
    throw error
  }

  /**
   * 解析会话对应的工作区。
   *
   * 第一版在解析失败时退回 `process.cwd()`，那会让面板一直管理宿主启动目录。
   * 现在失败就是失败，由调用方决定是否降级，绝不悄悄换目录。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {string} 工作区绝对路径。
   */
  const workspaceForSession = (sessionId) => {
    const agents = safeService(ctx, 'agents')
    const workingDirectory = safeService(ctx, 'workingDirectory')
    if (sessionId === '' || sessionId === undefined || sessionId === null) {
      throw new Error('需要会话标识才能确定工作区')
    }
    // 优先走宿主的注册表拿到真实 session 对象，再问它自己的工作目录。
    // ctx.agents.get(id) 返回的是裸 Agent（不是 handle），可直接读它的 session。
    const live = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    const session = live?.session ?? live
    if (session !== undefined && typeof workingDirectory?.get === 'function') {
      const value = workingDirectory.get(session)
      if (typeof value === 'string' && value !== '') return value
    }
    // 注册表里的 agent 自己带着会话头，里面有 cwd。这条比下面那张「见过的主会话」
    // 表更权威：面板刚打开时插件还没等到这个会话的任何事件，表里是空的。
    if (live !== undefined) {
      try {
        return workspaceOf(ctx, live)
      } catch { /* 这个 agent 还没有工作区，往下试记录过的那个 */ }
    }
    const known = agentById.get(sessionId)
    if (known !== undefined) {
      const value = workspaceOf(ctx, known)
      if (typeof value === 'string' && value !== '') return value
    }
    throw new Error('无法解析会话 ' + sessionId + ' 的工作区')
  }

  /** 见过的主会话，按 id 记下，供工作区解析与轮次读取使用。 */
  const agentById = new Map()

  /**
   * 按会话 id 找 agent：先看自己记下的，再问宿主的注册表。
   *
   * 面板可能比第一条事件更早打开。那时 `agent/created` 还没来过，表是空的，
   * 只查表就会退化成「没有 agent」——技能列表只剩 profile 那一层。
   */
  const agentFor = (sessionId) => {
    if (sessionId === undefined || sessionId === null || sessionId === '') return undefined
    const id = String(sessionId)
    const known = agentById.get(id)
    if (known !== undefined) return known
    const agents = safeService(ctx, 'agents')
    return typeof agents?.get === 'function' ? agents.get(id) : undefined
  }

  /**
   * 解析项目半边。
   *
   * 总开关关着时，这里返回 enabled:false，后续就不采集、不建文件、不注入。
   *
   * @param {string} workspaceRoot - 工作区。
   * @returns {Promise<object>} 项目解析结果。
   */
  const projectFor = async (workspaceRoot) => {
    const state = await read()
    const record = state.workspaces[workspaceRoot]
    if (record === undefined || record.projectEnabled !== true) {
      return { enabled: false, notes: [], skills: [], skillsOverride: false, retroEnabled: false, boundModeId: '', scope: workspaceRoot }
    }
    const status = await inspectProject(workspaceRoot)
    if (status.state === 'absent') {
      return { enabled: true, missing: true, notes: [], skills: [], skillsOverride: false, retroEnabled: false, boundModeId: '', scope: workspaceRoot }
    }
    if (status.state === 'damaged' && !missingOnly(status)) {
      // 损坏就如实报，绝不拿旧缓存装作正常。
      return { enabled: true, damaged: true, problems: status.problems, notes: [], skills: [], skillsOverride: false, retroEnabled: false, boundModeId: '', scope: workspaceRoot }
    }
    if (status.state === 'damaged') {
      // 只有缺文件：当成可补全的 missing，而不是把用户挡在恢复流程里。
      const config = status.files.config?.value ?? emptyConfig()
      return {
        enabled: true, missing: true, notes: [], config,
        skills: config.skills, skillsOverride: config.skillsOverride,
        retroEnabled: config.retroEnabled === true, boundModeId: '', scope: workspaceRoot,
      }
    }
    const config = status.files.config?.value ?? emptyConfig()
    const notes = status.files.notes?.value?.notes ?? []
    return {
      enabled: true,
      config,
      notes: await locateConstraints(workspaceRoot, notes),
      skills: config.skills,
      skillsOverride: config.skillsOverride,
      retroEnabled: config.retroEnabled === true,
      scope: workspaceRoot,
      revisions: {
        config: status.files.config?.revision ?? '',
        notes: status.files.notes?.revision ?? '',
      },
    }
  }

  /**
   * 解析某个工作区当前生效的模式。
   *
   * 绑定优先，其次当前模式，最后默认模式；绑定到一个已删除的模式会解析失败并回退。
   *
   * @param {string} workspaceRoot - 工作区。
   * @returns {Promise<object>} { state, mode, project }。
   */
  const modeFor = async (workspaceRoot) => {
    const state = await read()
    const project = await projectFor(workspaceRoot)
    // 项目不再绑定记忆预设：工作区只决定项目便签/技能，不改变生效模式。
    const mode = resolveMode(state, undefined)
    return { state, mode, project }
  }

  /**
   * 当前预设会拼进用户消息的前缀 / 后缀。
   *
   * 只看全局记忆库，不依赖工作区：新会话还没选工作区、或磁盘推演失败时，面板
   * 仍然要能说明「现在按发送会把哪几条便签拼进去」。工作区只影响项目便签与
   * AGENTS.md，不参与这层标签。
   *
   * @returns {Promise<object|null>} compileDecoration 的结果；读取或编译失败时
   *   返回 null（客户端据此说「便签状态未知」），成功但一条都没有时是空段对象。
   */
  const decorationFor = async () => {
    try {
      const state = await read()
      // 以刚刚读到的状态为准解析激活预设：modeIdFor 是上一次解析的缓存，别的
      // 实例切了预设后它还是旧的，会按旧预设拼出这一轮根本不会发的那几条。
      // 会话不再绑定记忆预设，所以这里的全局激活预设就是 pre-step 用的那一个。
      const modeId = resolveMode(state, undefined).id
      return compileDecoration({ state, modeId })
    } catch (error) {
      log('发送页便签前后缀编译失败：' + messageOf(error))
      return null
    }
  }

  /**
   * 会话 → 生效预设的同步缓存。
   *
   * 装配瀑布与工具覆盖层都是同步热路径，不能在里面 await 读状态；pre-step 和
   * 面板路由解析过一次后就记下来，热路径读这一份。
   */
  const modeBySession = new Map()

  /**
   * 记下某个会话这一步生效的预设。
   *
   * @param {string} sessionId - 会话标识。
   * @param {string} modeId - 预设标识。
   * @returns {void}
   */
  const rememberMode = (sessionId, modeId) => {
    const id = String(sessionId ?? '')
    if (id !== '' && typeof modeId === 'string' && modeId !== '') modeBySession.set(id, modeId)
  }

  /**
   * 同步取某个会话的生效预设；没记过就退回当前激活的预设。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {string} 预设标识。
   */
  const modeIdFor = (sessionId) => {
    const id = String(sessionId ?? '')
    const remembered = id !== '' ? modeBySession.get(id) : undefined
    if (remembered !== undefined) return remembered
    try {
      if (cache !== null) return resolveMode(cache, undefined).id
    } catch { /* 状态还没读出来 */ }
    return ''
  }

  /**
   * 同步版生效预设：只给 `agent/created` 用。
   *
   * 宿主的 ToolStep.capture 在 pre-step 之前就把工具表拍下来了，异步解析
   * 项目绑定会晚一拍。这里用已加载的内存状态 + 同步读项目 config，尽量在
   * agent 刚创建时就把正确预设交给工具影子；读不到才退回全局激活预设。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {string} 预设标识，解析不了时为空串。
   */
  const modeIdForSessionSync = (sessionId) => {
    const state = cache
    if (state === null) return ''
    try {
      return resolveMode(state, undefined).id
    } catch {
      return ''
    }
  }

  /**
   * 给面板路由用：解析会话的工作区与生效预设（项目绑定优先）。
   *
   * @param {string} sessionId - 会话标识。
   * @returns {Promise<{state:object, mode:object, project:object}>} 解析结果。
   */
  const modeForSessionId = async (sessionId, knownRoot = '') => {
    const id = String(sessionId ?? '')
    let root = String(knownRoot ?? '')
    if (root === '') {
      try {
        // 这里必须用 apply 自己的 workspaceForSession：resolveWorkspace 只在
        // exposeService 的作用域里，跨作用域调用会 throw，然后被误当成「新会话」
        // 退回全局激活预设，项目绑定的会话就会读写错预设。
        root = workspaceForSession(id)
      } catch { /* 新会话可能还没有工作区 */ }
    }
    if (root !== '') {
      const resolved = await modeFor(root)
      rememberMode(id, resolved.mode?.id)
      return { ...resolved, workspace: root }
    }
    const state = await read()
    const mode = resolveMode(state, undefined)
    // 解析不到工作区时不要把这个「全局回退」写进会话缓存：等 agent 出现后
    // 还要重新按项目绑定解析，缓存会把错误答案钉住。
    return { state, mode, workspace: '', project: { enabled: false, notes: [], skills: [], skillsOverride: false, retroEnabled: false, boundModeId: '', scope: '' } }
  }

  /**
   * 取某个 agent 的工作区。
   *
   * @param {object} _ctx - 宿主上下文（保留参数位）。
   * @param {object} agent - agent。
   * @returns {string} 工作区。
   */
  const workspaceOfAgent = (agent) => workspaceOf(ctx, agent)

  const workspaceOf = (context, agent) => {
    const workingDirectory = safeService(context, 'workingDirectory')
    try {
      if (typeof workingDirectory?.get === 'function' && agent?.session !== undefined) {
        const value = workingDirectory.get(agent.session)
        if (typeof value === 'string' && value !== '') return value
      }
    } catch {
      // 继续尝试下一个来源。
    }
    const cwd = agent?.session?.meta?.cwd
      ?? agent?.session?.header?.cwd
      ?? agent?.cwd
      ?? agent?.options?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
    throw new Error('无法解析 agent 的工作区')
  }

  /** 判断某个 session 是否本插件自己创建的生成子会话。 */
  const isOwn = (agentOrId) => {
    const id = typeof agentOrId === 'string' ? agentOrId : String(agentOrId?.session?.id ?? agentOrId?.id ?? '')
    return id !== '' && ownSessions.has(id)
  }

  // 来源便签的两个运行时出口：工具声明在 agent 作用域里挂影子；工作区指令
  // 在 pre-step 里替换宿主注入的那条消息。两者都只在内存里生效。
  let projectNoteTool = null
  const INTERNAL_PRESET_IDS = new Set([GENERATOR_PRESET, PROBE_PRESET, LABELER_PRESET, GOAL_PRESET])
  const presetOfAgent = (agent) => String(
    agent?.session?.header?.agentPreset
      ?? agent?.session?.header?.meta?.agentPreset
      ?? agent?.session?.meta?.agentPreset
      ?? '',
  )
  const projectNoteExtraTools = (agent) => {
    const id = String(agent?.session?.id ?? agent?.id ?? '')
    if (id === '' || isOwn(id) || INTERNAL_PRESET_IDS.has(presetOfAgent(agent)) || projectNoteTool === null) return []
    return [projectNoteTool]
  }
  const ptcRootFor = (agent) => {
    try {
      const tools = agent?.ctx?.tools
      const root = tools?.selectRoot?.(agent)
      if (root === undefined || root === null) return undefined
      if (typeof root.include !== 'function' || typeof root.bindings !== 'function') return undefined
      return root
    } catch {
      return undefined
    }
  }
  let projectNoteRootOff = null
  const releaseProjectNoteRoot = () => {
    const off = projectNoteRootOff
    projectNoteRootOff = null
    if (off === null) return
    try { off() } catch (error) { log('project_note 根注册回收失败：' + messageOf(error)) }
  }
  const sourceTools = createToolOverride({
    ctx,
    store: sources,
    log,
    isOwn,
    modeIdOf: (agent) => modeIdFor(agent?.session?.id ?? agent?.id ?? ''),
    extraTools: projectNoteExtraTools,
    onPtcRoot: releaseProjectNoteRoot,
  })
  const sourceInstructions = createInstructionOverride({ store: sources, log })
  ctx.effect(() => () => sourceTools.dispose(), 'plastic-memories: source tools disposal')

  /**
   * 按「每个会话真正生效的预设」重装工具影子。
   *
   * 不能清掉 modeBySession 再让 refreshAll 用全局激活预设兜底：项目绑定的会话
   * 会因此拿到全局预设的工具表，首轮尤其明显。这里逐个解析工作区与绑定关系，
   * 把答案写回缓存后，带着明确 modeId 刷新对应 agent。
   *
   * @param {object[]} [extra] - 注册表可能还没列出的 agent。
   * @returns {Promise<void>}
   */
  const refreshToolAgents = async (extra = []) => {
    let live = []
    try {
      live = typeof ctx?.agents?.list === 'function' ? ctx.agents.list() : []
    } catch {
      live = []
    }
    const seen = new Set()
    for (const entry of [...live, ...extra]) {
      const agent = entry?.agent ?? entry
      const id = String(agent?.session?.id ?? agent?.id ?? '')
      if (id === '' || seen.has(id) || isOwn(id)) continue
      seen.add(id)
      try {
        const resolved = await modeForSessionId(id)
        // 没有工作区就不要拿全局预设回退去装工具：那会把项目绑定会话已经生效的
        // deny 撤掉。等 pre-step 或下一次事件解析出工作区再装。
        if (String(resolved.workspace ?? '') === '') continue
        rememberMode(id, resolved.mode?.id)
        sourceTools.refresh(agent, resolved.mode?.id)
      } catch (error) {
        log('工具覆盖刷新失败：' + messageOf(error))
      }
    }
  }

  const skillGate = createSkillGate(ctx, {
    modeFor,
    workspaceOf: (agent) => workspaceOfAgent(agent),
    log,
    isOwn,
  })

  // 门控必须真的挂上：只写逻辑不安装，技能开关在运行时就是个摆设。
  // agent/created 覆盖此后创建的每个 agent；启动时再补一遍已存在的。
  ctx.effect(
    () => ctx.on('agent/created', async (payload) => {
      const created = payload?.agent ?? payload
      if (created === undefined || created === null) return
      skillGate.refresh(created)
      // ToolStep.capture 比 pre-step 早；先同步按已加载状态与项目 config 装一次，
      // 否则项目绑定的会话首轮会先看到全局预设的工具表。
      const sessionId = String(created?.session?.id ?? created?.id ?? '')
      const syncModeId = modeIdForSessionSync(sessionId)
      if (syncModeId !== '') {
        try { sourceTools.refresh(created, syncModeId) } catch (error) { log('工具覆盖刷新失败：' + messageOf(error)) }
      }
      // 宿主用 serial 广播 agent/created，会等监听器返回；这里必须 return/await，
      // 否则异步解析完之前首轮已经 capture 了工具表。签名相同不会重复装卸。
      await refreshToolAgents([created])
    }),
    'plastic-memories: skill gate install',
  )
  ctx.effect(() => () => skillGate.dispose(), 'plastic-memories: skill gate disposal')

  /**
   * 让浏览器端的技能目录立刻重取。
   *
   * 宿主的技能界面只监听 plugin-manager/changed（以及预设切换）来清掉它按会话
   * 缓存的技能表；宿主的 skills/change 只在进程内传播，不会转发到浏览器。
   * 所以设置写成功后借用这条已转发的通知。插件管理页收到它最多多刷一次列表，
   * 没有副作用；不这么做，斜杠菜单会继续显示修改前的技能，和面板勾选状态矛盾。
   */
  const announceCatalogRefresh = () => {
    try { ctx.emit('plugin-manager/changed', { reason: 'plugin' }) } catch (error) { log('技能目录刷新通知失败：' + messageOf(error)) }
  }

  // 先注册隔离预设：没有它，后面的子会话不可能真的隔离。
  const preset = await registerGeneratorPreset(ctx, log)
  if (!preset.ok) {
    log('生成功能受限：' + (preset.reason ?? '未知原因') + '（不会静默降级到主会话）')
  }
  const probePreset = await registerProbePreset(ctx, log)
  if (!probePreset.ok) {
    // 探测不再依赖这个预设：真正的零提示词基线是在子会话的 scope 里挂一个
    // complete 空段。预设注册失败只影响「宿主预设列表里多不多一项」，不该
    // 让探测直接不可用。这里只记日志，运行路径继续。
    log('探测预设未注册（不影响探测）：' + (probePreset.reason ?? '未知原因'))
  }
  // 把隔离能力的结论写到磁盘，便于从外部核实，而不是只看日志里有没有报错。
  void writeSideFile(join(dataDir, 'isolation.json'), {
    preset: GENERATOR_PRESET,
    registered: preset.ok,
    // 重名复用是正常结果，单独记一个字段，读日志的人不必猜。
    alreadyPresent: preset.alreadyPresent === true,
    reason: preset.reason ?? '',
    at: Date.now(),
  }).catch(() => {})

  const generator = createGenerator(ctx, {
    read,
    write,
    ownSessions,
    options,
    dataDir,
    log,
    modeFor,
    workspaceOf: (agent) => workspaceOfAgent(agent),
    /**
     * 项目生成写 `.plame/notes.json`，与全局库完全隔离。
     *
     * @param {string} workspaceRoot - 工作区。
     * @param {object[]} candidates - 生成的便签。
     * @param {string} originModeId - 来源模式（仅记录用途）。
     * @returns {Promise<{ids:string[]}>} 写入的 id。
     */
    /**
     * 隔离不可用时如实拒绝，而不是退回主会话。
     *
     * @returns {{ ok: boolean, reason?: string }} 当前隔离能力。
     */
    isolation: () => (preset.ok
      ? { ok: true }
      : { ok: false, reason: '生成器预设未注册成功：' + (preset.reason ?? '未知原因') }),

    writeProjectNotes: async (workspaceRoot, candidates, originModeId) => {
      const state = await read()
      const record = state.workspaces[workspaceRoot]
      if (record === undefined || record.projectEnabled !== true) {
        throw new Error('项目管理已关闭，拒绝写入')
      }
      const status = await inspectProject(workspaceRoot)
      if (status.state === 'damaged') {
        throw new Error('项目目录损坏，拒绝覆盖')
      }
      // 从历史直接生成项目约束时，项目可能还没有 .plame/。不能只建 notes.json：
      // inspectProject 会把“缺 config”判成 damaged，下一次写入就全被拒绝。
      // 复用同一个补缺函数，并发首写时由文件锁决定，不覆盖已经出现的文件。
      if (status.state === 'absent') await ensureProjectFiles(workspaceRoot, status)
      // 手动提炼也必须有原因；引用是可选参数，能校验就带上，校验失败就留空。
      const now = Date.now(), added = []
      for (const candidate of candidates) {
        let refs = []
        try { refs = await enrichProjectRefs(workspaceRoot, candidate.refs) } catch { refs = [] }
        added.push({
          id: 'pnote_' + crypto.randomUUID(), kind: 'constraint', title: candidate.title,
          body: candidate.body, reason: constraintReason(candidate.reason), refs, policy: 'first',
          version: 1, enabled: true, source: 'ai', createdAt: now, updatedAt: now, originModeId,
        })
      }
      const result = await mutateProjectFile(workspaceRoot, FILES.notes, raw => {
        const current = raw === null ? [] : validateNotes(JSON.parse(raw)).notes
        return { value: { schemaVersion: 1, notes: [...current, ...added] }, result: { ids: added.map(n => n.id) } }
      })
      return result.result
    },
  })
  ctx.effect(() => () => generator.close(), 'plastic-memories: generator teardown')
  await generator.restore()

  // --- 标签 -----------------------------------------------------------------
  //
  // 标签只做「历史页的索引」：它不写记忆库，也不排队——一次点击就是一单。隔离与
  // 便签生成同源（复用 generator 的 runLabelled），但预设与提示词各自独立，任何
  // 一边改了都不会串味。

  const labelerPreset = await registerLabelerPreset(ctx, log)
  if (!labelerPreset.ok) log('标签生成不可用：' + (labelerPreset.reason ?? '未知原因'))

  // skill 直接读插件目录里的 SKILL.md：子会话没有工具，装成宿主技能它也调不到。
  const labelSkill = await loadLabelSkill(join(dirname(fileURLToPath(import.meta.url)), 'skills', 'label'))
  if (!labelSkill.ok) log('标签 skill 读取失败，改用内置默认提示词：' + (labelSkill.reason ?? '未知原因'))

  const labelStore = createLabelStore({ file: join(dataDir, 'labels.json'), log })
  await labelStore.load()

  const labeler = createLabeler({
    store: labelStore,
    skill: labelSkill,
    log,
    defaultSelection: () => generator.defaultSelection(),
    run: async (input) => (labelerPreset.ok
      ? generator.runLabelled(input)
      : { ok: false, reason: '标签预设未注册成功：' + (labelerPreset.reason ?? '未知原因') }),
  })
  ctx.effect(() => () => labeler.close(), 'plastic-memories: labeler teardown')

  /**
   * 上游探测：干净子会话 + 用量对照。
   *
   * 不依赖探测预设是否注册成功：置空发生在 `runBareProbe` 的子会话 setup 里
   * （complete 空段 + 关闭运行时上下文），预设只是宿主列表里的一项元数据。
   * 这样宿主版本没有 agentPresets、或重复注册失败时，探测仍然可用。
   */
  const probe = createProbe({
    dataDir,
    log,
    defaultSelection: () => generator.defaultSelection(),
    probeRun: (input) => generator.runBareProbe(input),
  })
  await probe.load()

  // --- 注入 -----------------------------------------------------------------

  const goalTurns = new Map(), reviewingGoals = new Set(), shutdown = new AbortController()
  const reviewPreset = await registerGeneratorPreset(ctx, log, {
    id: GOAL_PRESET, name: '项目目标审核助手', order: 1003,
    description: '只检查本轮结果，不使用工具、不批准目标。', prefix: '仅依据给出的验收条件与结果返回 JSON。',
  })
  ctx.effect(() => () => { shutdown.abort(); goalTurns.clear(); reviewPreset.dispose?.() }, 'plastic-memories: goal review cleanup')
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    const ticket = goalTurns.get(session.id)
    if (ticket && event.type === 'turn/end' && event.data.turn === ticket.turn) goalTurns.delete(session.id)
  }), 'plastic-memories: forget ended goal turns')
  function checkTicket(sid, ticket, root, body, signal) {
    if (shutdown.signal.aborted || signal?.aborted || ticket?.signal?.aborted) throw new Error('目标完成操作已取消')
    if (!ticket?.messageId || goalTurns.get(sid) !== ticket || ticket.workspaceRoot !== root ||
      ticket.id !== body.id || ticket.version !== body.expectedVersion) throw new Error('本轮未收到这个目标版本，不能完成')
  }
  ctx.effect(
    () =>
      ctx.on('agent/pre-step', async (payload, next) => {
        const agent = payload.agent
        const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
        // 生成器自己的会话不注入记忆：它只能看到提示词和压缩后的轮次。
        if (sessionId === '' || isOwn(sessionId)) return next()
        agentById.set(sessionId, agent)

        let workspaceRoot
        try {
          workspaceRoot = workspaceOfAgent(agent)
        } catch (error) {
          log('注入跳过：' + messageOf(error))
          return next()
        }

        // 必须在 next() 之前解析并记下这一步生效的预设：`next()` 里面就是
        // system-prompt/assemble 瀑布，它按 modeBySession 同步取预设；晚一步
        // 记，首轮装配就会退回「上次激活」的预设，来源开关看起来跟错了人。
        let resolved = null
        try {
          resolved = await modeFor(workspaceRoot)
          rememberMode(sessionId, resolved.mode?.id)
          // `agent/created` 与配置写入都可能与首轮抢跑：这里无条件按刚解析出的
          // 预设重装一次，signature 相同会自己跳过，不靠缓存比较来省这一步。
          try { sourceTools.refresh(agent, resolved.mode?.id) } catch (error) { log('工具覆盖刷新失败：' + messageOf(error)) }
        } catch (error) {
          log('预设解析失败，按默认预设继续：' + messageOf(error))
        }

        const decision = await next()
        if (decision === null || decision === undefined || decision.kind !== 'enter') return decision

        // 工作区指令先替：这一步宿主可能刚注入 AGENTS.md，替换必须发生在
        // 它后面；即使下面的记忆载荷不发送，这一步的替换也要保留。
        let handled = decision
        try {
          const listing = await listInstructionFiles(workspaceRoot)
          handled = sourceInstructions.rewrite(handled, { sessionId, files: listing.files, modeId: resolved?.mode?.id ?? '' })
        } catch (error) {
          log('工作区指令便签替代跳过：' + messageOf(error))
        }

        try {
          const { state, mode } = resolved ?? await modeFor(workspaceRoot)
          handled = decorateIncomingUser(handled, payload, compileDecoration({ state, modeId: mode.id }))
        } catch (error) {
          log('便签前后缀拼接跳过：' + messageOf(error))
        }

        try {
          const { state, mode, project: current } = resolved ?? await modeFor(workspaceRoot)
          let ticket = goalTurns.get(sessionId)
          if (!ticket || ticket.turn !== payload.turn || ticket.workspaceRoot !== workspaceRoot) {
            const initial = payload.step === 1 && current?.enabled && current.notes?.find(n => n.kind === 'goal' && n.status === 'active' && n.enabled)
            ticket = {
              workspaceRoot, turn: payload.turn, id: initial?.id, version: initial?.version, signal: payload.signal,
              // 复盘模式在轮次开始时冻结：中途改开关不能把这一轮变成另一种收尾方式。
              retro: current?.retroEnabled === true,
            }
            goalTurns.set(sessionId, ticket)
          }
          const project = goalForTurn(current, ticket)
          // 本轮是否按复盘注入，用「轮初票据 ∩ 当前开关」：轮中打开从下一轮
          // 生效，轮中关闭立即停止注入；不能只按实时开关，否则票据仍是关闭态，
          // 投递了锚点却永远不会复盘。
          const previewProject = project === null || project === undefined
            ? project
            : { ...project, retroEnabled: ticket.retro === true && project.retroEnabled === true }
          const preview = previewPayload({
            state,
            modeId: mode.id,
            sessionId,
            turn: payload.turn,
            step: payload.step,
            project: previewProject,
            ledger,
          })
          if (preview === null) return handled

          if (preview.bytes > options.maxPayloadBytes) {
            // 超预算就整条不发，并且不记账：下次条件合适时还能发出去。
            log('记忆载荷超预算，本次不注入：' + preview.bytes + ' 字节')
            return handled
          }

          // 先把消息构造出来，再记账：memoryMessage 抛错时不能留下「已投递」记录，
          // 否则下一次会因为账本里那条记录被跳过。
          const projectIds = new Set([...(current?.notes ?? []).map(n => n.id), 'project-marker'])
          const touchesProject = ticket.retro === true && preview.entries.some(e => projectIds.has(e.noteId))
          // 装配期间用户可能已经关掉项目或项目记忆；写入请求前再读一次磁盘，
          // 不能拿 await next() 前的内存开关继续追加项目便签。
          if (touchesProject && (!projectEnabledOnDisk(workspaceRoot, file) || !retroEnabledOnDisk(workspaceRoot))) {
            return handled
          }
          const message = memoryMessage(preview.text)
          const deliveredGoal = ticket.id && preview.entries.some(e => e.noteId === ticket.id && e.version === ticket.version)
          const deliveredProject = ticket.retro === true && preview.entries.some(e => projectIds.has(e.noteId))
          // 一轮可能分多步注入。复盘要看整轮，锚点必须留在第一次投递上；
          // 后续步骤覆盖 messageId 会把前面的失败和用户输入切掉。
          if ((deliveredGoal || deliveredProject) && !ticket.messageId) {
            ticket.messageId = message.id
            ticket.messageText = preview.text
          }
          commitDelivery(ledger, preview.entries)
          return { ...handled, messages: [...handled.messages, message] }
        } catch (error) {
          log('注入跳过：' + messageOf(error))
          return handled
        }
      }),
    'plastic-memories: injection',
  )

  // 宿主在 turn/end 前通知。没有本轮已提交的目标消息和正常结束的可见结果，就不评估。
  ctx.effect(() => ctx.on('agent/turn-stopping', async payload => {
    const agent = payload.agent, sid = String(agent?.session?.id ?? ''), ticket = goalTurns.get(sid)
    const reason = payload.reason?.kind ?? payload.reason
    if (!ticket?.messageId || ticket.turn !== payload.turn || (ticket.attempted && !(ticket.retro === true && ticket.completedExplicitly === true)) || ticket.reviewed || isOwn(sid) || !reviewPreset.ok ||
      payload.signal?.aborted || (reason && !['done', 'completed', 'stop', 'end_turn'].includes(reason))) return
    const { workspaceRoot, id, version, retro } = ticket
    const key = JSON.stringify([workspaceRoot, sid, ticket.turn, id ?? '', version ?? '', retro === true ? 'retro' : 'goal'])
    if (reviewingGoals.has(key)) return
    reviewingGoals.add(key)
    ticket.reviewed = true
    try {
      const signal = AbortSignal.any([shutdown.signal, ...(payload.signal ? [payload.signal] : []), AbortSignal.timeout(options.childTimeoutMs ?? 60000)])
      const readEvents = a => readSessionEvents(ctx, a)
      const turn = deliveredTurn(await readEvents(agent), ticket)
      if (!turn?.reviewText) return
      if (retro === true) {
        const project = await projectFor(workspaceRoot)
        if (project.retroEnabled !== true) return
        const goal = id ? project.notes?.find(n => n.kind === 'goal' && n.enabled && n.id === id && n.version === version && n.status === 'active') : null
        // 显式 complete 已经把目标归档时，goal 会是 null；这不是状态被改，
        // 仍要继续复盘并生成后续草稿。只有「没显式完成却找不到目标」才中止。
        if (id && !goal && ticket.completedExplicitly !== true) return
        const constraints = (project.notes ?? []).filter(n => n.kind === 'constraint'
          && n.enabled !== false && (n.status === undefined || n.status === 'approved'))
        const proposal = await assessRetro({
          agents: safeService(ctx, 'agents'), ownSessions, selection: generator.defaultSelection(),
          cwd: workspaceRoot, goal: goal ?? null, constraints, reviewText: turn.reviewText, signal, readEvents,
        })
        if (proposal === null) return
        // 评估期间用户可能已经关掉复盘、关闭项目或结束本轮；写盘前再取一次
        // 活状态，真正的“最后一关”在 applyRetro 的文件锁里。
        if ((await projectFor(workspaceRoot)).retroEnabled !== true) return
        await applyRetro({
          workspaceRoot, ticket, proposal, signal,
          assertLive: () => {
            if (goalTurns.get(sid) !== ticket) throw new Error('本轮已结束，不再写入复盘')
            if (!projectEnabledOnDisk(workspaceRoot, file)) throw new Error('项目管理已关闭，不再写入复盘')
            if (!retroEnabledOnDisk(workspaceRoot)) throw new Error('项目记忆复盘已关闭')
          },
        })
        return
      }
      const liveGoal = async () => (await projectFor(workspaceRoot)).notes?.find(n => n.kind === 'goal' && n.enabled && n.id === id && n.version === version && n.status === 'active')
      const goal = await liveGoal()
      if (!goal) return
      const proposal = await assessGoal({ agents: safeService(ctx, 'agents'), ownSessions, selection: generator.defaultSelection(),
        cwd: workspaceRoot, goal, reviewText: turn.reviewText, signal, readEvents })
      if (!proposal || !await liveGoal()) return
      const body = { ...proposal, action: 'complete', id, expectedVersion: version }
      const assertDelivery = () => {
        checkTicket(sid, ticket, workspaceRoot, body, signal)
        if (ticket.attempted) throw new Error('本轮已显式提交，不再补判')
      }
      await projectNoteCommand({ workspaceRoot, body, assertDelivery })
    } catch (error) { log('目标评估未写入：' + messageOf(error)) }
    finally { reviewingGoals.delete(key) }
  }), 'plastic-memories: goal review')
  // 自动生成已移除：便签只由用户手动创建 / 手动从轮次生成，不再在每轮结束时
  // 偷偷排队。历史 AI 标签与上游探测走各自的隔离路径，不受这里影响。

  /**
   * ledger 持久化。
   *
   * 丢了只会在重启后多发一次「首次」记忆，不会丢数据。
   */
  ctx.effect(
    () => {
      if (options.persistLedger !== true) return () => {}
      const timer = setInterval(() => {
        pruneLedger(ledger)
        void writeSideFile(ledgerFile, dumpLedger(ledger)).catch(() => {})
      }, 15000)
      if (typeof timer.unref === 'function') timer.unref()
      return () => {
        clearInterval(timer)
        pruneLedger(ledger)
        void writeSideFile(ledgerFile, dumpLedger(ledger)).catch(() => {})
      }
    },
    'plastic-memories: ledger',
  )

  /**
   * 项目目录外部变动监听。
   *
   * 只在工作区启用项目时监听；关闭、切换或卸载时释放。
   * 用法：applyProjectWatcher(workspaceRoot) 返回一个释放函数。
   *
   * @param {string} workspaceRoot - 工作区。
   * @returns {Promise<Function>} 释放函数。
   */
  const watchProject = async (workspaceRoot) => {
    const fsModule = await import('node:fs')
    let dir
    try {
      dir = await projectDir(workspaceRoot)
    } catch {
      return () => {}
    }
    let watcher
    try {
      watcher = fsModule.watch(dir, { persistent: false }, () => {
        // 外部改动只让缓存失效；下一次读会重新解析文件并如实报告损坏。
        cache = null
        // 项目技能列表可能被外部编辑器改了；门控也必须丢掉宿主的目录缓存，
        // 否则模型看到的仍是旧集合。
        try {
          skillGate.invalidate()
          announceCatalogRefresh()
        } catch { /* 门控未装好时忽略 */ }
      })
    } catch {
      return () => {}
    }
    return () => {
      try { watcher.close() } catch { /* 已关闭 */ }
    }
  }

  /** 项目目录监听器：apply 与 web 路由共用同一份，避免一个工作区挂两次。 */
  const watchers = new Map()
  const ensureWatched = async (workspaceRoot) => {
    if (watchers.has(workspaceRoot)) return
    const release = await watchProject(workspaceRoot)
    watchers.set(workspaceRoot, release)
  }
  const releaseWatched = (workspaceRoot) => {
    const release = watchers.get(workspaceRoot)
    if (release === undefined) return
    try { release() } catch { /* 已释放 */ }
    watchers.delete(workspaceRoot)
  }
  ctx.effect(() => () => {
    for (const release of watchers.values()) {
      try { release() } catch { /* 已释放 */ }
    }
    watchers.clear()
  }, 'plastic-memories: watchers')

  // 项目便签的写入口：只给模型一个工具，不再让人在面板里手写标签和源码引用。
  // AI 先读代码，再把 title/body/path:line 一起交进来；引用由服务端读文件校验
  // 并保存上下文，模型不需要自己维护 snippet / revision。
  ctx.inject(['tools'], (scoped) => {
    projectNoteTool = {
      name: 'project_note',
      // Deep PTC 等带工具目录的预设默认把外部插件工具折叠进 deep_ptc_tools，
      // 项目便签是每轮都要读的约束入口，标记常驻后才会直接出现在 PTC SDK 里。
      resident: true,
      description: '维护当前工作区的项目便签（.plame/notes.json）。项目便签是长期约束/决定/背景，不随单轮对话消失。写之前先 list 查重；新建约束须用 body 说明误改风险、reason 解释原因；refs 是可选参数，能确认位置时再传。改源码前用 lookup(path,line,endLine) 查看约束。完成当前已批准目标后调用 complete(id,expectedVersion,evidence,title,body,criteria) 归档并提交下一步草稿；无后续目标才传 final=true。项目记忆复盘模式开启时仍允许 complete，轮末复盘会继续补齐新目标与约束。草稿必须由用户批准。标题和正文由你根据用户提示与源码事实写，refs 用工作区相对路径和从 1 起的行号，服务端会校验并保存原文。项目记忆未启用或项目目录损坏时会拒绝。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'lookup', 'create', 'update', 'delete','complete'] },
          path:{type:'string'}, line:{type:'integer'}, endLine:{type:'integer'}, expectedVersion:{type:'integer'}, criteria:{type:'string'}, evidence:{type:'string'}, final:{type:'boolean'},
          id: { type: 'string', description: 'update/delete 的目标便签 id' },
          title: { type: 'string', description: '一句话标题；create 必填' },
          body: { type: 'string', description: '要长期保留的正文；create 必填' },
          kind: { type: 'string', enum: ['constraint', 'goal', 'decision', 'context'], description: '便签类型，默认 constraint' },
          reason: { type: 'string', description: '误改为什么会出问题；新建约束必填' },
          refs: {
            type: 'array',
            description: '可选的代码引用；只写路径与行号，服务端补全 snippet',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string' },
                line: { type: 'integer' }, endLine:{type:'integer'},
              },
              required: ['path', 'line'],
            },
          },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            text: { type: 'string' },
          },
          required: ['ok', 'text'],
        },
        render: (_args, value) => [{ type: 'text', text: value.text }],
      },
      async execute(args, exec) {
        const agent = exec.agent
        const sessionId = String(agent?.session?.id ?? '')
        if (agent === undefined || agent === null || sessionId === '') {
          throw new Error('project_note 需要一个活跃会话')
        }
        // 工具注册发生在 apply 作用域里，这里没有 exposeService 的
        // resolveWorkspace；必须用同作用域的 workspaceForSession，失败再退回
        // 当前 agent 自己的 cwd。跨作用域调用会在真实会话里直接 ReferenceError。
        let workspaceRoot
        try {
          workspaceRoot = workspaceForSession(sessionId)
        } catch {
          workspaceRoot = workspaceOf(ctx, agent)
        }
        const state = await read()
        if (state.workspaces[workspaceRoot]?.projectEnabled !== true) {
          throw new Error('项目记忆未启用；先打开项目总开关')
        }
        // 本轮开始后用户关掉项目记忆时，同一个 ticket 仍然存在；必须在归档前
        // 复核开关，否则“关闭只影响下一轮”会变成关闭后还能提交。
        if (args?.action === 'complete' && !retroEnabledOnDisk(workspaceRoot)) {
          throw new Error('项目记忆已关闭，不能归档目标')
        }
        await ensureWatched(workspaceRoot)
        let assertDelivery
        let completeTicket
        if (args?.action === 'complete') {
          completeTicket = goalTurns.get(sessionId)
          // 显式 complete 仍然允许，但它不再是唯一的收尾路径：标记 attempted 后
          // 轮末复盘仍会跑（见 turn-stopping），所以不会绕过新目标/约束的生成。
          if (completeTicket) completeTicket.attempted = true
          assertDelivery = () => {
            checkTicket(sessionId, completeTicket, workspaceRoot, args, exec.signal)
            // 排队等 notes 锁期间用户可能关掉项目或复盘；锁内再复核一次，
            // 不能拿进入工具时读到开关放行归档。
            if (!projectEnabledOnDisk(workspaceRoot, file)) throw new Error('项目管理已关闭，不能归档目标')
            if (!retroEnabledOnDisk(workspaceRoot)) throw new Error('项目记忆已关闭，不能归档目标')
          }
          assertDelivery()
          if (!deliveredTurn(await readSessionEvents(ctx, agent), completeTicket)) throw new Error('没有本轮实际收到目标的消息记录')
        }
        const result = await projectNoteCommand({
          workspaceRoot, assertDelivery,
          body: args ?? {},
          originModeId: modeIdFor(sessionId),
        })
        // 只有真正写成功才记下，供轮末复盘区分「用户已显式完成」与「目标被别人改掉」。
        // final=true 表示明确不要后继目标，轮末只允许补约束草稿。
        if (completeTicket) {
          completeTicket.completedExplicitly = true
          completeTicket.final = args.final === true
        }
        if (args.action === 'lookup' || args.action === 'list') return {ok:true,text:JSON.stringify(result)}
        if (args.action === 'delete') {
          return { ok: true, text: '已删除项目便签 ' + result.deleted }
        }
        if (Array.isArray(result.notes)) {
          return {
            ok: true,
            text: '项目便签 ' + result.notes.length + ' 张：\n' + result.notes.map((note) => '- [' + note.kind + '] ' + note.title + ' (' + note.id + ')' + (note.refs?.length ? ' · ' + note.refs.length + ' 处引用' : '')).join('\n'),
          }
        }
        const note = result.note
        return {
          ok: true,
          text: '已写入项目便签 ' + note.title + ' (' + note.id + ')' + (note.refs?.length ? '，含 ' + note.refs.length + ' 处代码引用' : ''),
        }
      },
    }
    // 根注册只留给没有 agent 工具作用域的旧宿主/测试替身；真实 web 的 agent
    // 都有自己的 tools 作用域，native 由 tool-override 直接注册，PTC 由 binding
    // provider 注入。这样根注册不会在 PTC 根建立前被快照进去，按 agent 的禁用
    // 也不会失效。
    const knownAgents = (() => { try { return typeof ctx.agents?.list === 'function' ? ctx.agents.list() : [] } catch { return [] } })()
    const hasPtcAgent = knownAgents.some((agent) => ptcRootFor(agent) !== undefined)
    const needsRootFallback = knownAgents.length > 0 && knownAgents.some((agent) => agent?.ctx?.tools === undefined)
    projectNoteRootOff = needsRootFallback && !hasPtcAgent ? scoped.tools.register(projectNoteTool) : () => {}
    // 工具定义到这里才可用，之前创建的 agent 由这里补一次刷新。
    void refreshToolAgents([...agentById.values()]).catch((error) => log('project_note 补装刷新失败：' + messageOf(error)))
    return () => {
      releaseProjectNoteRoot()
    }
  }, 'plastic-memories: project note tool')

  // 路由只在有 webServer 时才挂。headless / tui 没有 web 服务，注入与透视照常工作。
  ctx.inject(['webServer'], (web) => exposeService(web, {
    read, write, modeFor, projectFor, decorationFor, ledger, ownSessions, options, dataDir, log,
    generator, skillGate, workspaceForSession, ensureWatched, releaseWatched, agentById, installedSkills,
    agentFor, announceCatalogRefresh, inspector, machine, probe, readSessionEvents, isOwn,
    labelStore, labeler, labelSkill, labelerPreset,
    sources, sourceTools, sourceInstructions, ownerScanner,
    rememberMode, modeIdFor, modeForSessionId, modeBySession,
    refreshToolAgents,
    // 版本号是 apply 里的可变变量，必须用取值函数传进去：直接传值只会拿到启动
    // 那一刻的空串，之后每次写都更新不到。
    revision: () => cacheRevision,
  }))
}

/**
 * 把前缀/后缀标签拼进本轮真正的用户消息。
 *
 * `agent/pre-step` 的 `decision.messages` 是这一步要进入模型的完整消息集；
 * `payload.messages` 才是刚从收件箱取出的新消息。只改后者里最后一条普通用户
 * 消息，避免把历史消息或插件注入的通知当成用户输入重新装饰。
 *
 * 装饰结果写进 `source.plasticMemories`：重试再次经过 pre-step 时据此跳过，
 * 不会出现「前缀套前缀」。消息 id 不变，历史记录与 KV 缓存不用重写。
 *
 * @param {object} decision - pre-step 决策（kind === 'enter'）。
 * @param {object} payload - pre-step 入参。
 * @param {{prefix:string,suffix:string,prefixIds:string[],suffixIds:string[]}} decoration - 两侧文本。
 * @returns {object} 可能替换了 messages 的新决策。
 */
export function decorateIncomingUser(decision, payload, decoration) {
  if (decoration.prefix === '' && decoration.suffix === '') return decision
  const messages = Array.isArray(decision?.messages) ? decision.messages : []
  const incomingList = Array.isArray(payload?.messages) ? payload.messages : []
  // 没有新输入（空收件箱、重试、后台续跑）时什么都不改。不能退化成「最后一条
  // 历史用户消息」：那会把上一轮已经发过的话重新套一遍标签，历史被悄悄改写。
  if (incomingList.length === 0) return decision
  const incomingIds = new Set(incomingList
    .map((message) => message?.id)
    .filter((id) => typeof id === 'string' && id !== ''))
  const incomingObjects = new Set(incomingList)
  let target = -1
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    const kind = message.source?.kind ?? 'user'
    if (kind !== 'user') continue
    if (!incomingObjects.has(message) && !(typeof message.id === 'string' && incomingIds.has(message.id))) continue
    target = i
  }
  if (target < 0) return decision
  const message = messages[target]
  if (message.source?.plasticMemories?.decorated === true) return decision
  const decorated = decorateUserMessage(message, decoration)
  if (decorated === message) return decision
  const source = message.source !== null && typeof message.source === 'object'
    ? { ...message.source }
    : { kind: 'user' }
  source.plasticMemories = {
    decorated: true,
    prefixIds: decoration.prefixIds,
    suffixIds: decoration.suffixIds,
  }
  const copy = messages.slice()
  copy[target] = { ...decorated, source }
  return { ...decision, messages: copy }
}

/**
 * 造一条记忆注入消息。
 *
 * 宿主的 UserMessage 需要 id、content 块数组和 source。source.kind 是生产者
 * 自己声明的，所以这里如实标成 'plastic-memory'——下游据此知道这段话来自记忆
 * 便签，而不是用户刚打的字。正文里同样写明「这是记忆」，避免模型把它当成
 * 用户的最新指令。
 *
 * @param {string} text - 已编译的载荷。
 * @returns {object} 一条符合 UserMessage 形状的消息。
 */
function memoryMessage(text) {
  return {
    role: 'user',
    id: 'plastic-memory-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    content: [{ type: 'text', text }],
    source: { kind: 'plastic-memory' },
  }
}

/**
 * 取一个 agent 所属会话的事件快照。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} agent - 目标 agent。
 * @returns {Promise<object[]|null>} 事件数组或 null。
 */
async function readSessionEvents(ctx, agent) {
  const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
  if (sessionId === '') return null

  const query = safeService(ctx, 'sessionQuery')
  if (query !== undefined && typeof query.observeSession === 'function') {
    try {
      const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
      try {
        const events = observation?.events ?? observation?.snapshot?.events
        if (Array.isArray(events)) return events
      } finally { observation?.[Symbol.dispose]?.() }
    } catch {
      // 退回快照路径。
    }
  }

  const session = agent?.session
  if (session !== undefined && typeof session?.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) return events
    } catch {
      // 读不到就当没有。
    }
  }
  return null
}

/**
 * 把消息内容压成文本。
 *
 * @param {unknown} content - 字符串或块数组。
 * @returns {string} 文本。
 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .filter((part) => part !== '')
    .join('\n')
}

/**
 * 注册面板需要的 HTTP 路由。
 *
 * 所有路由都默认要求认证：宿主 web server 的 WebRoute 默认 auth 为 required，
 * 这里没有任何一条例外，所以未认证的浏览器在读不到任何记忆。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} api - 闭包。
 * @returns {void}
 */
function exposeService(ctx, api) {
  const {
    read, write, modeFor, projectFor, decorationFor, ledger, ownSessions, options, dataDir, log,
    generator, skillGate, workspaceForSession, ensureWatched, releaseWatched, agentById, installedSkills,
    agentFor, announceCatalogRefresh, revision, inspector, machine, probe,
    readSessionEvents, isOwn, labelStore, labeler, labelSkill, labelerPreset,
    sources, sourceTools, sourceInstructions, ownerScanner,
    rememberMode, modeIdFor, modeForSessionId, modeBySession,
    refreshToolAgents,
  } = api

  /**
   * 包装一个路由体。
   *
   * @param {import('node:http').IncomingMessage} req - 请求。
   * @param {import('node:http').ServerResponse} res - 响应。
   * @param {Function} handler - 路由体。
   * @returns {Promise<void>}
   */
  const serve = async (req, res, handler) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const body = req.method === 'POST' ? await readJsonBody(req) : {}
      sendJson(res, 200, await handler(body, url))
    } catch (error) {
      const info = classifyError(error)
      sendJson(res, info.status, info)
    }
  }

  /**
   * 注册一条精确路由。
   *
   * @param {string} path - 路径。
   * @param {Function} handler - 路由体。
   * @returns {void}
   */
  const route = (path, handler) => {
    const server = safeService(ctx, 'webServer')
    if (server === undefined || typeof server.register !== 'function') return
    ctx.effect(
      () => server.register({ kind: 'exact', path, handler: (req, res) => serve(req, res, handler) }),
      'plastic-memories: route ' + path,
    )
  }

  /**
   * 读真实模型列表。
   *
   * 不回显任何凭据：只取 provider 与 model 的标识。
   *
   * @returns {Promise<object[]>} { provider, model } 列表。
   */
  const installedModels = async () => {
    const llm = safeService(ctx, 'llm')
    if (llm === undefined) return []
    const out = []
    try {
      const providers = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
      for (const entry of providers) {
        const providerId = typeof entry === 'string' ? entry : entry.id ?? entry.name
        if (providerId === undefined) continue
        let models = []
        try {
          models = typeof llm.listModels === 'function' ? await llm.listModels(providerId) : entry.models ?? []
        } catch {
          models = []
        }
        for (const model of models) {
          const modelId = typeof model === 'string' ? model : model.id ?? model.model
          if (modelId !== undefined) out.push({ provider: String(providerId), model: String(modelId) })
        }
      }
    } catch (error) {
      log('模型列举失败：' + messageOf(error))
    }
    return out
  }

  /**
   * 取会话对应的工作区；失败时回落到该会话 agent 记录的目录。
   *
   * @param {string} sessionId - 会话。
   * @param {object} agent - 已知 agent。
   * @returns {Promise<string>} 工作区。
   */
  const resolveWorkspace = async (sessionId, agent) => {
    if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
      // A named session is an explicit request: only fall back to the agent's own
      // record when the host registry no longer knows that id, never to "some
      // other live agent" — that would manage a different workspace silently.
      try {
        return workspaceForSession(String(sessionId))
      } catch (error) {
        const known = agentById.get(String(sessionId))
        if (agent !== undefined) return workspaceOfAgent(ctx, agent)
        if (known !== undefined) {
          const value = workspaceOf(ctx, known)
          if (typeof value === 'string' && value !== '') return value
        }
        throw error
      }
    }
    if (agent !== undefined) return workspaceOfAgent(ctx, agent)

    // 面板可能还没来得及提供会话（例如宿主刚启动、还没有活动会话）。此时若恰好
    // 只有一个活跃 agent，用它是确定的，不会串到别的工作区。
    const agents = safeService(ctx, 'agents')
    if (agents !== undefined && typeof agents.list === 'function') {
      const live = agents.list()
      if (live.length === 1) return workspaceOfAgent(ctx, live[0])
      if (live.length > 1) {
        // 多个活跃会话时，用「最近创建的那个」而不是报错：面板从左侧栏打开时
        // 拿不到会话 id，而用户此刻正在看的几乎总是最近打开的那个会话。按创建
        // 时间取最新，是确定且可解释的选择；解析不到工作区的会话跳过。
        const newest = live
          .map((entry) => ({ entry, at: Number(entry?.session?.header?.createdAt ?? 0) }))
          .sort((a, b) => b.at - a.at)
        for (const { entry } of newest) {
          try {
            const value = workspaceOfAgent(ctx, entry)
            if (typeof value === 'string' && value !== '') return value
          } catch { /* 这个会话解析不到工作区，试下一个 */ }
        }
        throw new Error('有 ' + live.length + ' 个活跃会话，请从某个会话打开记忆面板以明确工作区')
      }
    }
    throw new Error('缺少 workspace 或 session：当前没有活跃会话，请先新建或打开一个会话')
  }

  /**
   * 按面板的显示顺序列出所有便签行（含组合成员）。
   *
   * @param {object} state - 状态。
   * @param {string} modeId - 当前模式。
   * @returns {object[]} 已排序的列表行。
   */
  const displayNoteRows = (state, modeId) => {
    const top = topLevel(state)
    const slot = new Map(top.map((row, index) => [row.kind + ':' + row.id, index]))
    return orderedNotes(state)
      .map((note) => {
        const loose = slot.has('note:' + note.id)
        return Object.assign(noteRow(note, state, modeId), { topIndex: loose ? slot.get('note:' + note.id) : null })
      })
      .sort(compareNoteRows)
  }

  /**
   * 组装面板快照。
   *
   * @param {object} body - 请求体。
   * @param {URL} url - URL。
   * @returns {Promise<object>} 快照。
   */
  const snapshotOf = async (body, url) => {
    const sessionId = url.searchParams.get('session') ?? body.session ?? ''
    const agent = agentFor(sessionId)
    const workspaceRoot = await resolveWorkspace(sessionId, agent)
    const offset = Number(url.searchParams.get('offset') ?? '0')
    const limit = Number(url.searchParams.get('limit') ?? '8')

    const { state, mode, project } = await modeFor(workspaceRoot)
    rememberMode(sessionId, mode.id)
    // 快照是面板里「已安装技能」的唯一来源，必须按当前工作区扫描，否则项目
    // 技能不会出现在列表里；也必须带上这个 agent，否则只剩 profile 装的那几个。
    const installed = await installedSkills(workspaceRoot, agent)
    const skills = skillReport(state, mode.id, installed)

    // 面板的顶层列表只有两类行：组合和散装便签。这里把真实的顶层序列算成序号发给
    // 面板，面板照着序号把分页来的便签插进组合之间。分页本身按显示顺序切：
    // 启用的便签无论原来沉多深，都会出现在第一页。
    const top = topLevel(state)
    const allRows = displayNoteRows(state, mode.id)

    const groupRows = top.flatMap((row, index) => {
      if (row.kind !== 'group') return []
      const group = state.groups.find((entry) => entry.id === row.id)
      const members = group.members
        .map((noteId) => {
          const note = state.notes.find((entry) => entry.id === noteId)
          return note === undefined ? null : noteRow(note, state, mode.id)
        })
        .filter((member) => member !== null)
      const enabledCount = members.filter((member) => member.enabled).length
      const usedCount = members.filter((member) => member.used === true).length
      return [{
        id: group.id,
        name: group.name,
        state: enabledCount === 0 ? 'off' : enabledCount === members.length ? 'on' : 'mixed',
        memberTotal: members.length,
        // 「使用中」按成员算：全部成员都没开时，整组都是未使用，可以一起隐藏。
        used: usedCount > 0,
        usedCount,
        // 组的显示位置按第一个成员的前缀/后缀决定：混合组仍能拼接，但面板
        // 只把它挂在最靠前的那一侧，避免同一组在列表里出现两次。
        policy: members[0]?.policy ?? 'prefix',
        // 这块组合在顶层序列里的位置。
        index,
        // 组合成员按窗口预带前 limit 名；面板要看更多时把窗口拉大再整取。
        members: members.slice(0, limit),
        hasMoreMembers: members.length > limit,
      }]
    })

    if (project.enabled === true && project.damaged !== true) await ensureWatched(workspaceRoot)

    const projectNotes = project.notes ?? []
    const completedGoals = new Map(projectNotes.filter(n => n.kind === 'goal' && n.status === 'done')
      .map(n => [n.id, { title: n.title, evidence: n.evidence }]))
    return {
      revision: revision(),
      sourceRevision: sources.revision(),
      hostFingerprint: await hostFingerprint(ctx, agent),
      workspace: workspaceRoot,
      modes: state.modes.map((entry) => ({
        id: entry.id,
        name: entry.name,
        isDefault: entry.id === state.defaultModeId,
        isActive: entry.id === state.activeModeId,
      })),
      activeModeId: state.activeModeId,
      defaultModeId: state.defaultModeId,
      effectiveModeId: mode.id,
      policies: POLICIES,
      notes: pageOf(allRows, offset, limit),
      groups: groupRows,
      skills: { enabled: skills.enabled, missing: skills.missing, installed },
      models: await installedModels(),
      generation: state.generation,
      project: {
        enabled: project.enabled === true,
        missing: project.missing === true,
        damaged: project.damaged === true,
        problems: project.problems ?? [],
        skillsOverride: project.skillsOverride === true,
        skills: project.skills ?? [],
        retroEnabled: project.retroEnabled === true,
        revisions: project.revisions ?? {},
        // 普通便签的正文按需取；待审目标需在点击批准前看到本版本的完整提案。
        notes: pageOf(
          projectNotes.map((note) => ({
            id: note.id,
            kind: note.kind,
            ...(note.kind === 'goal' ? { status: note.status, criteria: note.criteria, evidence: note.evidence, previousId: note.previousId } : {}),
            ...(note.kind !== 'goal' && note.status !== undefined ? { status: note.status } : {}),
            ...(note.status === 'draft' ? { review: {
              body: note.body,
              previous: note.kind === 'goal' ? (completedGoals.get(note.previousId) ?? null) : null,
            } } : {}),
            title: note.title,
            policy: note.policy,
            version: note.version,
            enabled: note.enabled !== false,
            // 保留轻量预览供列表使用。
            preview: String(note.body ?? '').slice(0, 120),
            ...(note.reason ? { reason: note.reason } : {}),
            // 引用本身很小，直接随列表下发；正文仍靠单条 get 取。
            refs: Array.isArray(note.refs) ? note.refs : [],
            locations: note.locations ?? [],
          })),
          offset,
          limit,
        ),
      },
    }
  }

  route('/plastic-memories/snapshot', async (body, url) => snapshotOf(body, url))

  /**
   * 只需要版本号的轻量核对。
   *
   * 面板空闲时每 15 秒问一次「磁盘变了没有」：这里只读记忆文件与项目文件，
   * 不扫技能目录、不拼快照、不算分页。版本没变，面板一个字节都不用重画。
   */
  route('/plastic-memories/revision', async (body, url) => {
    const sessionId = url.searchParams.get('session') ?? body.session ?? ''
    const agent = agentFor(sessionId)
    const workspaceRoot = await resolveWorkspace(sessionId, agent)
    const { mode, project } = await modeFor(workspaceRoot)
    rememberMode(sessionId, mode.id)
    return {
      revision: revision(),
      sourceRevision: sources.revision(),
      hostFingerprint: await hostFingerprint(ctx, agent),
      project: project.enabled === true ? (project.revisions ?? {}) : null,
    }
  })

  route('/plastic-memories/mode', async (body) => {
    const result = await modeCommand(body)
    // 没有 skills 服务的宿主（headless / tui / 精简测试替身）不应该因为刷新目录失败
    // 把已经落盘的预设操作报成 500：预设本身已经写成功，刷新是尽力而为。
    try { skillGate.invalidate() } catch (error) { log('技能目录失效失败：' + messageOf(error)) }
    try { announceCatalogRefresh() } catch (error) { log('技能目录刷新失败：' + messageOf(error)) }
    // 全局激活/默认/删除预设之后，没有项目绑定的会话要按新预设重算；项目绑定
    // 的会话仍按绑定关系重算。统一走逐会话解析，不能用全局预设兜底。
    await refreshToolAgents([...agentById.values()])
    return result
  })

  const modeCommand = async (body) => {
    const action = String(body.action ?? '')
    if (action === 'create') {
      // 创建当刻真实已装的技能全部写为启用。列表在写锁之外读一次：技能目录
      // 不是本插件的数据，读它不该延长状态锁的持有时长。
      const skills = await installedSkills()
      return write((state) => ({ mode: addMode(state, body.name, Date.now(), skills) }))
    }
    if (action === 'rename') return write((state) => ({ mode: renameMode(state, String(body.modeId), body.name) }))
    if (action === 'delete') return write((state) => deleteMode(state, String(body.modeId)))
    if (action === 'default') return write((state) => ({ defaultModeId: setDefaultMode(state, String(body.modeId)) }))
    if (action === 'activate') return write((state) => ({ activeModeId: setActiveMode(state, String(body.modeId)) }))
    throw new Error('未知的模式操作：' + action)
  }

  route('/plastic-memories/note', async (body) => {
    const action = String(body.action ?? '')
    if (action === 'get') {
      const state = await read()
      const note = state.notes.find((entry) => entry.id === body.id)
      if (note === undefined) throw new Error('no such note: ' + String(body.id))
      return { note }
    }
    if (action === 'create') {
      return write((state) => ({
        // modeId 是面板的写法（当前生效模式），originModeId 是内部名，两个都认：
        // 新便签只在创建它的那个模式里默认启用，传错模式用户会以为「存了但没生效」。
        note: createNote(state, {
          title: body.title,
          body: body.body,
          policy: body.policy,
          originModeId: body.originModeId ?? body.modeId,
        }),
      }))
    }
    if (action === 'update') {
      // Editing a note must not depend on whether the panel happened to have
      // loaded its body: a patch replaces exactly the fields it names.
      return write((state) => ({ note: updateNote(state, String(body.id), (body.patch ?? {})) }), body.revision)
    }
    if (action === 'delete') return write((state) => deleteNote(state, String(body.id)), body.revision)
    if (action === 'toggle') {
      return write((state) => ({ mode: setNoteEnabled(state, String(body.modeId), String(body.id), body.enabled === true) }), body.revision)
    }
    throw new Error('未知的便签操作：' + action)
  })

  route('/plastic-memories/group', async (body) => {
    const action = String(body.action ?? '')
    if (action === 'combine') {
      return write((state) => ({
        group: combineNotes(state, {
          sourceNoteId: String(body.sourceNoteId),
          targetNoteId: String(body.targetNoteId),
          groupId: body.groupId === undefined || body.groupId === null ? undefined : String(body.groupId),
          name: body.name,
          // 同 move：正在编辑的便签不能作为合并的一端，也不能被并进组合。
          lockedNoteId: body.lockedNoteId === undefined || body.lockedNoteId === null || body.lockedNoteId === '' ? null : String(body.lockedNoteId),
        }),
      }), body.revision)
    }
    if (action === 'merge') {
      // 面板的「合并」按钮走这里：一次请求把整个选择折成一个组合。
      return write((state) => ({
        group: mergeSelection(state, {
          noteIds: Array.isArray(body.noteIds) ? body.noteIds.map(String) : [],
          groupIds: Array.isArray(body.groupIds) ? body.groupIds.map(String) : [],
          modeId: body.modeId === undefined || body.modeId === null ? undefined : String(body.modeId),
          name: body.name,
          lockedNoteId: body.lockedNoteId === undefined || body.lockedNoteId === null || body.lockedNoteId === '' ? null : String(body.lockedNoteId),
        }),
        }), body.revision)
    }
    if (action === 'rename') return write((state) => ({ group: renameGroup(state, String(body.groupId), body.name) }), body.revision)
    if (action === 'dissolve') return write((state) => dissolveGroup(state, String(body.groupId), { modeId: body.modeId }), body.revision)
    if (action === 'remove') {
      return write((state) => removeFromGroup(state, { groupId: String(body.groupId), noteId: String(body.noteId), modeId: body.modeId }), body.revision)
    }
    if (action === 'toggle') {
      return write((state) => ({ mode: setGroupEnabled(state, String(body.modeId), String(body.groupId), body.enabled === true) }), body.revision)
    }
    if (action === 'toggleMember') {
      // 组合内成员的独立开关：先把它移出组合再改变，语义才不会与组合推导冲突。
      return write((state) => {
        const group = state.groups.find((entry) => entry.id === body.groupId)
        if (group === undefined) throw new Error('no such group: ' + String(body.groupId))
        const mode = findMode(state, String(body.modeId))
        if (mode === undefined) throw new Error('no such mode: ' + String(body.modeId))
        if (body.enabled === true) mode.noteEnabled[String(body.noteId)] = true
        else delete mode.noteEnabled[String(body.noteId)]
        return { groupEnabled: groupEnabled(state, mode.id, group.id) }
      }, body.revision)
    }
    throw new Error('未知的组合操作：' + action)
  })

  /**
   * 换位：把一条便签或一整个组合放到某一行的前面或后面。
   *
   * 面板只说「放在哪一行旁边」；是同层换位还是跨组合，由模型按两张表来判。
   * 换位只关心落点，不依赖面板手里的旧内容，所以撞上外部改动时直接拿磁盘上的
   * 最新内容重做一次即可，不必让用户再拖一遍。
   */
  route('/plastic-memories/move', async (body) => {
    const optional = (value) => (value === undefined || value === null || value === '' ? null : String(value))
    const move = (revision) => write((state) => {
      const moved = moveItem(state, {
        id: String(body.id ?? ''),
        side: body.side === 'after' ? 'after' : 'before',
        target: { kind: body.targetKind === 'group' ? 'group' : 'note', id: String(body.targetId ?? '') },
        modeId: body.modeId,
        lockedNoteId: optional(body.lockedNoteId),
      })
      return {
        moved,
        // 被拖的这一行换位后在显示顺序里的行号，和面板列表的分页是同一个顺序；拖的是
        // 组合时为 -1。面板拿它判断这一行是否落到了已加载的窗口之外，好把窗口拉大到它。
        rowIndex: moved !== undefined && state.notes.includes(moved)
          ? displayNoteRows(state, body.modeId).findIndex((note) => note.id === moved.id)
          : -1,
      }
    }, revision)
    return move(body.revision).catch((error) => {
      if (error instanceof ConflictError) return move(undefined)
      throw error
    })
  })

  route('/plastic-memories/skill', async (body) => {
    // 面板只列「这个会话看得见的全部技能」，写的时候必须按同一个视角数：不带
    // agent 只会看到没有作用域的那一层，全选就会把另外十来个悄悄关掉。
    const sessionId = body.session === undefined || body.session === null ? '' : String(body.session)
    const agent = agentFor(sessionId)
    let cwd
    try {
      cwd = agent === undefined ? undefined : workspaceOfAgent(ctx, agent)
    } catch {
      cwd = undefined
    }
    const result = await skillCommand({
      read,
      write,
      installedSkills: () => installedSkills(cwd, agent),
      // 写成功后必须让宿主重收技能目录：它按 revision 缓存，自己不会发现模式表变了；
      // 浏览器端也只会因为这条转发事件才清掉斜杠菜单的会话缓存。
      changed: () => {
        skillGate.invalidate()
        announceCatalogRefresh()
      },
    }, body)
    // 重新采样再撤一次缓存：遮蔽靠「同名覆盖」，名字不在样本里就关不掉。等采样
    // 完成再回包，面板紧接着取到的透视才是这一次开关之后的目录。
    try {
      await skillGate.resample()
    } catch (error) {
      log('技能门控重采样失败：' + messageOf(error))
    }
    announceCatalogRefresh()
    return result
  })

  route('/plastic-memories/generation', async (body) => {
    return write((state) => {
      const next = { ...state.generation }
      if (body.enabled !== undefined) next.enabled = body.enabled === true
      if (body.provider !== undefined) next.provider = String(body.provider)
      if (body.model !== undefined) next.model = String(body.model)
      if (body.prompt !== undefined) next.prompt = String(body.prompt)
      state.generation = next
      return { generation: next }
    }, body.revision)
  })

  route('/plastic-memories/generate', async (body) => {
    const action = String(body.action ?? 'queue')
    if (action === 'queue') return { rows: generator.state() }
    if (action === 'cancel') return { cancelled: generator.cancel(String(body.id)) }
    if (action === 'turns') {
      // 手动选择：轮次列表由宿主日志提供，客户端只能挑，不能伪造成 done。
      const sessionId = String(body.session ?? '')
      const agent = agentFor(sessionId)
      if (agent === undefined) throw new Error('该会话没有可读的轮次记录')
      const turns = await listFinishedTurns(agent)
      return { turns }
    }
    if (action === 'submit') {
      const sessionId = String(body.session ?? '')
      const agent = agentFor(sessionId)
      if (agent === undefined) throw new Error('该会话没有可读的轮次记录')
      const workspaceRoot = await resolveWorkspace(sessionId, agent)
      const state = await read()

      // 选中编号对应的轮次内容从宿主日志重新取，不接受客户端正文。
      const selected = Array.isArray(body.turns) ? body.turns.map(Number) : []
      if (selected.length === 0) throw new Error('没有选择任何轮次')
      const available = await listFinishedTurns(agent)
      const byNumber = new Map(available.map((turn) => [turn.turn, turn]))
      const turns = []
      for (const number of selected) {
        const turn = byNumber.get(number)
        if (turn === undefined) throw new Error('第 ' + number + ' 轮不存在或尚未结束')
        turns.push(await readTurnContent(agent, number))
      }

      const row = await generator.submit({
        turns,
        originModeId: state.activeModeId,
        cwd: workspaceRoot,
        target: body.target === 'project' ? 'project' : 'global',
        manual: true,
        model: body.model ?? state.generation.model,
        provider: body.provider ?? state.generation.provider,
        prompt: body.prompt ?? state.generation.prompt,
      })
      return { row: { id: row.id, status: row.status } }
    }
    throw new Error('未知的生成操作：' + action)
  })

  route('/plastic-memories/project', async (body) => {
    const sessionId = String(body.session ?? '')
    const agent = agentFor(sessionId)
    const workspaceRoot = await resolveWorkspace(sessionId, agent)
    if (typeof body.workspace === 'string' && body.workspace !== '' && body.workspace !== workspaceRoot) {
      throw new Error('工作区已切换，请刷新面板后重试')
    }
    const action = String(body.action ?? 'status')

    if (action === 'toggle') {
      const result = await write((state) => {
        const current = state.workspaces[workspaceRoot] ?? { projectEnabled: false }
        state.workspaces[workspaceRoot] = { ...current, projectEnabled: body.enabled === true }
        return { enabled: state.workspaces[workspaceRoot].projectEnabled }
      }, body.revision)
      if (result.enabled === true) await ensureWatched(workspaceRoot)
      else releaseWatched(workspaceRoot)
      // 项目总开关变化会影响「是否采用项目技能列表」，同样要重收目录。
      try { skillGate.invalidate() } catch (error) { log('技能目录失效失败：' + messageOf(error)) }
      try { announceCatalogRefresh() } catch (error) { log('技能目录刷新失败：' + messageOf(error)) }
      // 项目总开关会改变「项目绑定预设是否生效」，工具影子必须按每个会话
      // 重新解析后的预设重算，不能先清缓存再用全局激活预设兜底。
      await refreshToolAgents([...agentById.values()])
      return result
    }

    const status = await inspectProject(workspaceRoot)
    const state = await read()
    const enabled = state.workspaces[workspaceRoot]?.projectEnabled === true

    if (action === 'open') {
      if (typeof body.workspace === 'string' && body.workspace !== '' && body.workspace !== workspaceRoot) {
        throw new Error('工作区已切换，请刷新面板后重试')
      }
      if (status.state === 'damaged' && !missingOnly(status)) throw new Error('项目目录损坏，请先走恢复流程')
      const fresh = await inspectProject(workspaceRoot)
      if (fresh.state === 'damaged' && !missingOnly(fresh)) throw new Error('项目目录损坏，请先走恢复流程')
      await ensureProjectFiles(workspaceRoot, fresh)
      // 补件后必须再查一次：notes 可能在两次检查之间坏掉；此时绝不能
      // 先写配置或总开关，留下一个看起来成功、实际不可用的项目。
      const ready = await inspectProject(workspaceRoot)
      if (ready.state !== 'ok') throw new Error('项目目录不完整，请先走恢复流程')
      let previousRetro = false
      const outcome = await mutateProjectFile(workspaceRoot, FILES.config, (lockedText) => {
        const parsed = lockedText === null ? emptyConfig() : JSON.parse(lockedText)
        const checked = validateConfig(parsed)
        if (checked.problems.length) throw new Error('项目配置损坏，拒绝覆盖')
        previousRetro = checked.value.retroEnabled === true
        return { value: { ...checked.value, retroEnabled: true }, result: { ...checked.value, retroEnabled: true } }
      }, { expectedRevision: body.expectedRevision || undefined })
      // 配置写成功后再提交总开关：配置锁冲突/超时时不能把项目先打开。
      let stateWritten = false
      try {
        if (enabled !== true) {
          await write((next) => {
            const current = next.workspaces[workspaceRoot] ?? { projectEnabled: false }
            next.workspaces[workspaceRoot] = { ...current, projectEnabled: true }
            return { enabled: true }
          }, body.revision)
          stateWritten = true
          await ensureWatched(workspaceRoot)
        }
      } catch (error) {
        // 总开关没写成时，把刚写下的 retroEnabled 回滚；否则只打开项目管理
        // 也会意外开始注入项目便签。
        if (!stateWritten) {
          await mutateProjectFile(workspaceRoot, FILES.config, (lockedText) => {
            const parsed = lockedText === null ? emptyConfig() : JSON.parse(lockedText)
            const checked = validateConfig(parsed)
            if (checked.problems.length) throw new Error('项目配置损坏，拒绝回滚')
            return { value: { ...checked.value, retroEnabled: previousRetro }, result: { ...checked.value, retroEnabled: previousRetro } }
          }, { expectedRevision: outcome.revision }).catch(() => {})
        }
        throw error
      }
      try { skillGate.invalidate() } catch (error) { log('技能目录失效失败：' + messageOf(error)) }
      try { announceCatalogRefresh() } catch (error) { log('技能目录刷新失败：' + messageOf(error)) }
      await refreshToolAgents([...agentById.values()])
      return { enabled: true, config: outcome.result, retroEnabled: true, revision: outcome.revision }
    }

    if (enabled !== true && action !== 'status') {
      // 关着的时候拒绝一切采集与写入，这是总开关的意义。
      throw new Error('项目管理已关闭，拒绝采集或写入')
    }

    if (status.state === 'damaged' && !missingOnly(status) && action !== 'status' && action !== 'recover') {
      // 配置或便签损坏时只能看状态或走恢复：不能让“改设置/技能/便签”
      // 拿默认值覆盖坏文件，那会把仅存的原件也弄丢。
      throw new Error('项目目录损坏，请先走恢复流程')
    }

    if (action === 'status') return { project: await projectFor(workspaceRoot) }

    if (action === 'lookup') return projectNoteCommand({workspaceRoot,body})
    if (action === 'snippet') {
      return { snippet: await readProjectSnippet(workspaceRoot, body) }
    }

    if (action === 'generate') {
      // 只在用户点击时发生；已有可用文件绝不覆盖。
      if (status.state === 'ok') throw new Error('项目文件已存在且可用，不覆盖')
      if (status.state === 'damaged' && !missingOnly(status)) throw new Error('项目目录损坏，请先走恢复流程')

      // 先建骨架，再真正去采集与生成；骨架本身不代表生成成功。
      // 用补缺函数而不是直接 writeProjectFile：并发首写时后者会把刚出现的
      // 文件覆盖掉，前者看到文件已存在就停手。
      await ensureProjectFiles(workspaceRoot, status)
      await ensureWatched(workspaceRoot)

      // 有界采集：范围与预算来自配置，绝不无界扫仓库。
      const config = emptyConfig()
      const collected = await collectCode({
        workspaceRoot,
        include: config.codeScope.include,
        ignore: config.codeScope.ignore,
        maxFiles: config.codeScope.maxFiles,
        maxBytesPerFile: config.codeScope.maxBytesPerFile,
      })

      // 把「项目摘要」当作这一单的输入，交给隔离子会话去提炼。
      const digest = collected.files
        .slice(0, 12)
        .map((file) => '## ' + file.path + '\n' + file.text.slice(0, 800))
        .join('\n\n')

      const state = await read()
      const row = await generator.submit({
        // 采集结果作为「一轮」，让生成器走同一条压缩与校验路径。
        turns: [{ turn: 0, status: 'done', messages: [{ role: 'user', content: digest || '（工作区没有可采集的源码）' }] }],
        originModeId: state.activeModeId,
        cwd: workspaceRoot,
        target: 'project',
        manual: true,
        model: state.generation.model,
        provider: state.generation.provider,
        prompt: state.generation.prompt,
      })

      return {
        created: true,
        collected: collected.files.length,
        skipped: collected.skipped.length,
        truncated: collected.truncated,
        job: row.id,
      }
    }

    if (action === 'recover') {
      // 保留原件再重建：把坏文件改名留档，然后写一份干净的。
      const preserved = []
      if (status.state === 'damaged') {
        for (const name of Object.values(FILES)) {
          const kept = await preserveCorrupt(workspaceRoot, name).catch(() => null)
          if (kept !== null) preserved.push(kept)
        }
        await writeProjectFile(workspaceRoot, FILES.config, emptyConfig())
        await writeProjectFile(workspaceRoot, FILES.notes, { schemaVersion: 1, notes: [] })
      }
      return { preserved, recovered: status.state === 'damaged' }
    }

    if (action === 'settings') {
      await ensureProjectFiles(workspaceRoot, status)
      // 必须在配置锁内读取并合并：两个窗口同时打开复盘 / 技能覆盖时，
      // 不能拿锁外的 status 快照整份写回，否则后写者会抹掉先写者。
      const outcome = await mutateProjectFile(workspaceRoot, FILES.config, (lockedText) => {
        const parsed = lockedText === null ? emptyConfig() : JSON.parse(lockedText)
        const checked = validateConfig(parsed)
        if (checked.problems.length) throw new Error('项目配置损坏，拒绝覆盖')
        const current = checked.value
        const next = { ...current }
        // 项目不再绑定记忆预设。旧客户端即使还传 boundModeId 也忽略，不再写回，
        // 避免把“项目一开就换预设”的旧行为重新激活。
        if (body.skillsOverride !== undefined) next.skillsOverride = body.skillsOverride === true
        if (Array.isArray(body.skills)) next.skills = body.skills.filter((s) => typeof s === 'string')
        if (body.retroEnabled !== undefined) next.retroEnabled = body.retroEnabled === true
        if (body.codeScope !== undefined && typeof body.codeScope === 'object') {
          next.codeScope = { ...current.codeScope, ...body.codeScope }
        }
        return { value: next, result: next }
      }, { expectedRevision: body.expectedRevision || undefined })
      // 覆盖开关或项目技能列表变了：门控要立刻重收，不然模型还读旧集合。
      try { skillGate.invalidate() } catch (error) { log('技能目录失效失败：' + messageOf(error)) }
      try { announceCatalogRefresh() } catch (error) { log('技能目录刷新失败：' + messageOf(error)) }
      return { config: outcome.result, revision: outcome.revision }
    }

    if (action === 'note') {
      const sub = String(body.subAction ?? '')
      const now = Date.now()

      if (sub === 'get') {
        const current = status.files.notes?.value?.notes ?? []
        const note = current.find((entry) => entry.id === body.id)
        if (note === undefined) throw new Error('no such note: ' + String(body.id))
        return { note }
      }

      if (status.state === 'damaged') throw new Error('项目目录损坏，拒绝覆盖')
      if (sub === 'update' && body.refsAdd) body.refsAdd = await enrichProjectRefs(workspaceRoot, body.refsAdd)
      if (sub === 'update' && Array.isArray(body.refsReplace)) {
        for (const patch of body.refsReplace) [patch.to] = await enrichProjectRefs(workspaceRoot,[patch.to])
      }
      const verifiedRefs = sub === 'create' ? await enrichProjectRefs(workspaceRoot, body.refs) : []
      if (sub === 'create') {
        if (!String(body.title ?? '').trim() || typeof body.body !== 'string' || !body.body.trim()) throw new Error('项目便签标题与正文不能为空')
        if (body.kind !== 'goal') constraintReason(body.reason)
        await initForFirstNote(workspaceRoot, status)
      }
      // 读也放进锁里：整文件重写时，基于旧快照写回会覆盖别人的改动。
      const outcome = await mutateProjectFile(workspaceRoot, FILES.notes, (lockedText) => {
        const parsed = lockedText === null ? { schemaVersion: 1, notes: [] } : JSON.parse(lockedText)
        const current = validateNotes(parsed).notes
        let notes = current

        // 更新前先在锁里核对目标还在、版本还是面板读到的那一版：双窗口、
        // 或 AI 先改过之后，旧稿不能静默覆盖新内容，也不能对已删目标返回成功。
        if (sub === 'update' || sub === 'delete' || sub === 'toggle') {
          const target = current.find((note) => note.id === body.id)
          if (target === undefined) throw new Error(sub === 'update' ? '便签已被删除，请刷新后再试' : '没有这张项目便签：' + String(body.id))
          if (sub === 'update' && target.kind === 'goal' && !Number.isInteger(body.expectedVersion)) {
            throw new Error('编辑目标须提供预期版本，请刷新后再试')
          }
          if (sub !== 'toggle' && body.expectedVersion !== undefined) {
            const version = Number.isInteger(target.version) ? target.version : 1
            if (Number(body.expectedVersion) !== version) {
              throw new Error('便签已被其他改动更新，请刷新后再试')
            }
          }
        }

        if (sub === 'approve' || sub === 'reject') {
          // 待审目标与复盘生成的待审约束共用同一套批准/驳回动作。
          const draft = current.find(n => n.id === body.id && (n.kind === 'goal' || n.kind === 'constraint'))
          if (!draft || draft.status !== 'draft' || draft.version !== body.expectedVersion) throw new Error('待审便签已更新，请刷新后再试')
          if (sub === 'approve') {
            if (!draft.body.trim()) throw new Error('批准前请填好正文')
            if (draft.kind === 'goal') {
              if (!draft.criteria.trim()) throw new Error('批准前请填好目标正文和验收条件')
              if (current.some(n => n.kind === 'goal' && n.status === 'active')) throw new Error('请先完成当前目标')
            }
            draft.enabled = true
          }
          Object.assign(draft, {
            status: sub === 'approve' ? (draft.kind === 'goal' ? 'active' : 'approved') : 'rejected',
            updatedAt: now,
            version: draft.version + 1,
          })
        } else if (sub === 'create') {
          const title = String(body.title ?? '').trim()
          const text = String(body.body ?? '')
          if (title === '') throw new Error('项目便签标题不能为空')
          if (text.trim() === '') throw new Error('项目便签正文不能为空')
          notes = [...current, {
            id: 'pnote_' + Math.random().toString(16).slice(2, 10),
            kind: body.kind === 'goal' ? 'goal' : 'constraint',
            title: title,
            body: text,
            ...(body.kind === 'goal' ? {} : { reason: constraintReason(body.reason) }),
            policy: ['first', 'turn', 'step'].includes(body.policy) ? body.policy : 'first',
            version: 1,
            enabled: true,
            source: 'manual',
            ...(body.kind === 'goal' ? {status:'draft',criteria:String(body.criteria ?? '')} : {}),
            // 代码引用随便签一起落盘，不再固定空数组。
            refs: verifiedRefs,
            createdAt: now,
            updatedAt: now,
          }]
        } else if (sub === 'update') {
          if (body.title !== undefined && String(body.title).trim() === '') throw new Error('项目便签标题不能为空')
          if (body.body !== undefined && String(body.body).trim() === '') throw new Error('项目便签正文不能为空')
          notes = current.map((note) => {
            if (note.id !== body.id) return note
            // 引用维护走追加 / 删除 / 替换补丁，在锁内基于最新 note.refs 计算；
            // 整数组覆盖会让并发追加互相抹掉。整数组 body.refs 仍兼容旧客户端。
            let refs = normalizeRefs(note.refs)
            // 整组覆盖会抹掉并发追加；引用更新只接受带条件的补丁动作。
            if (Array.isArray(body.refs)) {
              throw new Error('引用更新请使用 refsAdd / refsRemove / refsReplace 补丁')
            }
            if (Array.isArray(body.refsRemove)) {
              const drop = new Set(normalizeRefs(body.refsRemove).map(refKey))
              refs = refs.filter(ref => !drop.has(refKey(ref)))
            }
            if (Array.isArray(body.refsAdd)) {
              const additions = normalizeRefs(body.refsAdd, { limit: Number.MAX_SAFE_INTEGER })
              for (const ref of additions) {
                if (refs.some(item => refKey(item) === refKey(ref))) continue
                if (refs.length >= 50) throw new Error('一张项目便签最多保存 50 条代码引用，请先删掉几条')
                refs.push(ref)
              }
            }
            if (Array.isArray(body.refsReplace)) {
              for (const patch of body.refsReplace) {
                const from = normalizeRefs([patch?.from])[0]
                if (from === undefined) continue
                const next = normalizeRefs([patch.to])[0]
                if (next === undefined) continue
                const at = refs.findIndex(ref => refKey(ref) === refKey(from))
                if (at < 0) throw new Error('引用已被其他改动更新，请刷新后再试')
                const current = refs[at]
                // 条件更新必须比对完整快照：path + line 没变、但版本/原文/上下文
                // 已经变了时，旧面板的迟到结果不能覆盖新结果。字段缺失也算不等，
                // 不接受“只知道 path 和 line”的旧客户端静默改绑。
                if (from.revision !== current.revision
                  || from.snippet !== current.snippet
                  || from.endLine !== current.endLine
                  || JSON.stringify(from.before ?? []) !== JSON.stringify(current.before ?? [])
                  || JSON.stringify(from.after ?? []) !== JSON.stringify(current.after ?? [])) {
                  throw new Error('引用已被其他改动更新，请刷新后再试')
                }
                refs = refs.map((ref, index) => (index === at ? next : ref))
              }
            }
            if(note.kind==='goal' && body.criteria!==undefined) note.criteria=String(body.criteria)
            const contentChanged = body.reason !== undefined || body.criteria!==undefined || body.title !== undefined || body.body !== undefined
            return {
              ...note,
              title: body.title !== undefined ? String(body.title).trim() : note.title,
              body: body.body ?? note.body,
              ...(note.kind === 'constraint' && body.reason !== undefined ? { reason: constraintReason(body.reason) } : {}),
              refs,
              // 只改引用不该让模型重新收到一遍正文；正文/标题变了才递增版本。
              version: contentChanged ? (Number.isInteger(note.version) ? note.version : 1) + 1 : note.version,
              updatedAt: now,
            }
          })
        } else if (sub === 'delete') {
          notes = current.filter((note) => note.id !== body.id)
        } else if (sub === 'toggle') {
          notes = current.map((note) => (note.id === body.id ? { ...note, enabled: body.enabled === true } : note))
        } else {
          throw new Error('未知的项目便签操作：' + sub)
        }

        const checked = validateNotes({ schemaVersion: 1, notes })
        if (checked.problems.length > 0) {
          throw new Error('项目便签校验失败：' + checked.problems.join('；'))
        }
        return { value: { schemaVersion: 1, notes: checked.notes }, result: { notes: checked.notes } }
      }, { expectedRevision: body.expectedRevision })
      return outcome.result
    }

    if (action === 'remove') return { removed: await removeProject(workspaceRoot) }

    throw new Error('未知的项目操作：' + action)
  })

  route('/plastic-memories/models', async () => ({ models: await installedModels() }))

  /**
   * 自检：用真实模型跑一次生成，并回报子会话收到的东西。
   *
   * 这是诊断口，不是产品功能：它存在的理由是把「真实模型 + 真实隔离」从断言变成
   * 可在真实宿主里复现的证据。它只跑一次，只喂一段固定文本，不读任何用户数据。
   */
  route('/plastic-memories/selfcheck', async (body) => {
    const ability = generator.isolation !== undefined ? generator.isolation() : { ok: true }
    if (ability.ok !== true) return { ok: false, stage: 'isolation', reason: ability.reason }

    const model = body.model ?? (await read()).generation.model
    const provider = body.provider ?? (await read()).generation.provider
    const columns = await generator.probe({
      model: model || undefined,
      provider: provider || undefined,
      text: String(body.text ?? '我们决定用 pnpm 而不是 npm。'),
    })
    return columns
  })

  /**
   * 系统提示词之外、同样进入请求的那些部分。
   *
   * 透视原先只看 `system-prompt/assemble` 那条瀑布：工作区指令（AGENTS.md）、技能
   * 目录、别的插件挂的通知、工具声明都不在瀑布里——它们是作为 user / developer
   * 消息进入会话的，工具则随请求的 `tools` 参数发出去。只看瀑布，面板上就只有
   * 半张图。
   *
   * 这里从宿主自己的会话日志读回来：日志里记的是真正发出去的那几条消息，不是
   * 按当前配置重算的结果。读不到就如实回报读不到，不猜一份「应该是这样」的内容。
   *
   * @param {string} session - 会话标识。
   * @returns {Promise<object>} { parts, tools, elsewhere }。
   */
  const elsewhereOf = async (session, options = {}) => {
    let agent
    try {
      agent = agentFor(session)
    } catch {
      agent = undefined
    }
    if (agent === undefined || agent === null) {
      return { parts: [], liveParts: [], tools: null, catalog: null, catalogHint: '', workspace: '', elsewhere: '还没有拿到这个会话的 agent，发一条消息后再看。' }
    }

    const providedEvents = Object.prototype.hasOwnProperty.call(options, 'events')
    let events = providedEvents && Array.isArray(options.events) ? options.events : null
    if (!providedEvents) {
      try {
        events = await readSessionEvents(ctx, agent)
      } catch (error) {
        log('读取会话消息失败：' + messageOf(error))
      }
    }
    // 工具声明不在会话日志里：它是每次请求单独带上的那一份，只能问宿主的工具表。
    let tools = null
    try {
      tools = toolPartOf(agent.ctx?.get?.('tools') ?? safeService(ctx, 'tools'), agent)
    } catch (error) {
      log('读取工具声明失败：' + messageOf(error))
    }
    const parts = collectParts(events)
    // 实发要从同一份事件快照里先裁到选中的 request/header，再归并片段。
    // 归并会保留首次 seq 却用后续事件覆盖正文，先归并再按 seq 过滤仍会把
    // 下一轮的新输入/新记忆混进上一轮。
    const cutSeq = Number(options.cutSeq) || 0
    const liveParts = cutSeq > 0
      ? collectParts(events.filter((event) => (Number(event?.seq) || 0) <= cutSeq))
      : parts
    // 技能目录按当前开关重算。宿主只在 `agent/pre-step` 里重发目录，拨一个开关不会
    // 触发一次步骤——若只显示日志里的那一份，开与关看起来都没反应。这里用宿主的
    // 技能快照（已经过本插件的门控合并）现算一份「下一次请求会发的内容」。
    const sent = parts.find((part) => part.kind === 'skill-catalog') ?? null
    let catalog = null
    let catalogHint = ''
    try {
      const skills = agent.ctx?.get?.('skills') ?? safeService(ctx, 'skills')
      if (skills === undefined || typeof skills.snapshot !== 'function') {
        catalogHint = '宿主没有提供技能目录，技能开关的效果只能等下一次请求再核对。'
      } else {
        const snapshot = await skills.snapshot({
          cwd: workspaceOfAgent(ctx, agent),
          scope: agent,
          signal: AbortSignal.timeout(8000),
        })
        catalog = {
          ...liveCatalog(snapshot.skills, sent === null ? [] : sent.entryList),
          complete: snapshot.complete !== false,
          sentCount: sent === null ? 0 : sent.entries,
          sentAt: sent === null ? null : sent.seq,
        }
      }
    } catch (error) {
      log('重算技能目录失败：' + messageOf(error))
      catalogHint = '重算技能目录失败，先显示上一次实际发出的那一份。'
    }
    // 新会话可能还没有工作目录：此时工具表、技能目录都可能拿得到，不能因为
    // 推演不了 AGENTS.md 就把整页打成 500。宿主的 agent-instructions 在 pre-step
    // 里用 workingDirectory.ensure(agent) 拿 cwd；预演也走同一条路，第一条消息
    // 发出前就能把 AGENTS.md 摆出来。
    let workspace = ''
    try {
      workspace = workspaceOfAgent(ctx, agent)
    } catch {
      const workingDirectory = safeService(ctx, 'workingDirectory')
      if (typeof workingDirectory?.ensure === 'function') {
        try {
          const value = await workingDirectory.ensure(agent, AbortSignal.timeout(8000))
          if (typeof value === 'string' && value !== '') workspace = value
        } catch (error) {
          log('预演工作区失败：' + messageOf(error))
        }
      }
    }
    return {
      parts,
      liveParts,
      tools,
      catalog,
      catalogHint,
      workspace,
      elsewhere: events === null ? '宿主没有交出这个会话的消息日志，系统提示词之外的部分这次读不到。' : '',
    }
  }

  /** 预演结果的两秒缓存：一次面板刷新会同时问 prompt 与 machine，不必装两遍。 */
  const previewCache = new Map()

  /**
   * 「上游内容」的探测摘要。
   *
   * 上游往请求里塞了什么，本地报文看不到；`lib/probe.mjs` 用一次干净子会话的
   * token 对照给出证据。这里只搬运结论，不在透视页偷偷发起一次付费请求。
   *
   * @returns {object} 给面板的只读摘要。
   */
  const probeUpstream = () => {
    let status
    try {
      status = probe.status()
    } catch {
      return { state: 'unprobed', message: '探测服务不可用。' }
    }
    if (status.running !== null && status.running !== undefined) {
      return {
        state: 'running',
        message: '正在探测上游注入…',
        startedAt: status.running.startedAt,
        prompt: status.running.prompt,
      }
    }
    const last = status.last
    if (last === null || last === undefined) {
      return {
        state: 'unprobed',
        message: '还没探测过。上游内容不在本地报文里，只能用一个干净子会话的 token 对照来估算。',
        prompt: status.defaultPrompt,
      }
    }
    const verdict = last.verdict ?? null
    return {
      state: verdict?.state ?? 'unknown',
      message: verdict?.message ?? (last.status === 'failed' ? '上次探测失败：' + (last.reason ?? '未知原因') : '没有可用的探测结论。'),
      extraTokens: verdict?.extraTokens ?? null,
      actualTokens: verdict?.actualTokens ?? null,
      refused: verdict?.refused === true,
      estimate: last.estimate ?? null,
      answer: last.answer ?? '',
      provider: last.provider ?? '',
      model: last.model ?? '',
      at: last.finishedAt ?? last.startedAt ?? 0,
      failed: last.status === 'failed',
      prompt: last.prompt ?? status.defaultPrompt,
    }
  }

  /**
   * 按当前状态预演一次系统提示词装配。
   *
   * 用宿主自己的 `systemPrompt.assemble({ scope: agent })`，与真实请求走同一条
   * 源码路径（包括部署人设、工具说明、技能、运行时上下文这些 section provider），
   * 因此不需要先发一条假消息去「拼出来」。和真正发送的差别只有发送期才发生的
   * 步骤（首轮消息、指令文件、字节预算），面板会把它标成「预演」而不是「实发」。
   *
   * 装配会经过 `system-prompt/assemble` 瀑布，透视监听器会看到它；用私有标记
   * 让监听器别把这轮记成「最近实发」。
   *
   * @param {string} session - 会话标识。
   * @returns {Promise<object>} { ok, snapshot?, reason? }。
   */
  const previewAssembly = async (session, revision = '') => {
    const id = String(session ?? '')
    if (id === '') return { ok: false, reason: '没有会话标识' }
    // 预演也走装配瀑布，瀑布读的是同步的 modeBySession；先把生效预设记好，
    // 否则刚切过预设的会话会拿旧开关预演。
    let modeId = ''
    try {
      const resolved = await modeForSessionId(id)
      modeId = resolved.mode?.id ?? ''
      rememberMode(id, modeId)
    } catch { /* 新会话还没有工作区时按默认预设 */ }
    // revision 一起进缓存键：便签、预设、人设、来源便签一改，版本号就变，旧的
    // 预演不能再被当成「现在按发送会发的东西」返回。宿主侧模型/沙盒同理由
    // hostFingerprint 参与键：它们不产生插件 revision，但会改写注入文本。
    const agent = agentFor(id)
    const hostKey = await hostFingerprint(ctx, agent)
    const cacheKey = id + '\u0000' + String(revision ?? '') + '\u0000' + modeId + '\u0000' + String(sources.revision()) + '\u0000' + hostKey
    const cached = previewCache.get(cacheKey)
    if (cached !== undefined && Date.now() - cached.cachedAt < 2000) return cached.result
    if (agent === undefined || agent === null) {
      return { ok: false, reason: '还没有拿到这个会话的 agent。新会话的第一条消息发出前，宿主不会建立装配作用域。' }
    }
    const systemPrompt = safeService(ctx, 'systemPrompt')
    if (systemPrompt === undefined || typeof systemPrompt.assemble !== 'function') {
      return { ok: false, reason: '宿主没有提供 systemPrompt.assemble，这一版无法预演系统提示词。' }
    }
    try {
      let presentation
      try {
        presentation = await systemPrompt.assemble({
          agent,
          session: agent.session,
          scope: agent,
          plasticMemoryPreview: true,
        })
      } catch {
        // 有些版本只认 scope，不认 agent/session；退回最小调用形态，仍然带 scope。
        presentation = await systemPrompt.assemble({ scope: agent, plasticMemoryPreview: true })
      }
      const full = inspector.preview(presentation, id)
      const result = full === null
        ? { ok: false, reason: '宿主返回的装配结果里没有 sections/contexts。' }
        : { ok: true, snapshot: inspector.latestPreview(id), full }
      previewCache.set(cacheKey, { cachedAt: Date.now(), result })
      return result
    } catch (error) {
      log('预演系统提示词失败：' + messageOf(error))
      return { ok: false, reason: '预演装配失败：' + messageOf(error) }
    }
  }

  /**
   * 列出某个作用域当前真正可用的工具声明。
   *
   * 先看工具覆盖层保存的「影子安装前」的基线；没有覆盖层就直接问宿主。
   *
   * @param {object|undefined} agent - agent。
   * @returns {object[]|null} 工具表。
   */
  const sourceToolRows = (agent) => {
    if (agent === undefined || agent === null) return null
    const base = sourceTools.baseTools(agent)
    if (base !== null) return base
    const service = safeService(ctx, 'tools')
    if (service === undefined || typeof service.getAll !== 'function') return null
    try {
      const rows = service.getAll(agent)
      return Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object' && typeof row.name === 'string') : null
    } catch {
      return null
    }
  }

  /**
   * 扫描三块来源并合并进来源库。
   *
   * 只读：系统提示词读最近一次装配基线（没有就预演一次），工作区指令读磁盘，
   * 工具读宿主工具表；归属索引只扫内核 / 插件 / 技能文件。任何一块暂时拿不到
   * 就跳过那一块，不把该类型全部标成缺失。
   *
   * @param {object} [input] - { session, agent, force }。
   * @returns {Promise<object>} 合并摘要与扫描范围。
   */
  const scanSourceNotes = async ({ session = '', agent = undefined, force = false } = {}) => {
    const sessionId = String(session ?? '')
    const resolvedAgent = agent ?? (sessionId !== '' ? agentFor(sessionId) : undefined)
    let workspaceRoot = ''
    try {
      workspaceRoot = await resolveWorkspace(sessionId, resolvedAgent)
    } catch {
      workspaceRoot = ''
    }

    let base = sources.sections(sessionId)
    if (base.length === 0 && resolvedAgent !== undefined && resolvedAgent !== null && sessionId !== '') {
      const preview = await previewAssembly(sessionId, revision())
      if (preview.ok === true) base = sources.sections(sessionId)
    }
    const tools = sourceToolRows(resolvedAgent)

    let listing = null
    if (workspaceRoot !== '') {
      try {
        listing = await listInstructionFiles(workspaceRoot)
        listing = await withProjectAgents(workspaceRoot, listing)
      } catch (error) {
        log('来源扫描读指令文件失败：' + messageOf(error))
      }
    }

    const owners = await ownerScanner.scan(force)
    const discovered = []
    for (const section of base) {
      if (section.name === '') continue
      const origin = originOf(owners, 'system', section.name)
      discovered.push({
        key: 'sys:' + section.name,
        type: 'system',
        title: section.name,
        body: section.text,
        origin,
        meta: {
          section: section.name,
          order: section.order,
          complete: section.complete === true,
          package: origin.detail,
        },
      })
    }
    for (const file of listing?.files ?? []) {
      if (file === null || typeof file !== 'object' || file.exists !== true) continue
      if (String(file.text ?? '').trim() === '') continue
      const parts = splitInstructionText(file.text)
      for (const part of parts) {
        discovered.push({
          key: 'ins:' + pathKey(file.path) + '#' + (part.keyTag ?? (part.index + ':' + part.slug)),
          type: 'instructions',
          title: part.title,
          body: part.body,
          origin: { kind: 'custom', name: '自定义', detail: file.path },
          meta: {
            path: file.path,
            display: file.display,
            scope: file.scope,
            index: part.index,
            level: part.level,
          },
        })
      }
    }
    for (const tool of tools ?? []) {
      const name = String(tool.name ?? '')
      if (name === '') continue
      const origin = originOf(owners, 'tool', name)
      let paramsBytes = 0
      try {
        paramsBytes = Buffer.byteLength(JSON.stringify(tool.parameters ?? {}), 'utf8')
      } catch {
        paramsBytes = 0
      }
      discovered.push({
        key: 'tool:' + name,
        type: 'tool',
        title: name,
        body: String(tool.description ?? '').trim() === '' ? '（无说明）' : String(tool.description),
        origin,
        meta: { paramsBytes, package: origin.detail },
      })
    }

    const families = {
      system: base.length > 0,
      instructions: listing !== null,
      tool: tools !== null,
    }
    if (!families.system && !families.instructions && !families.tool) {
      return { skipped: true, reason: '还没有可扫描的来源：先发一条消息或打开一个工作区会话', ...(sources.state().lastScan ?? {}) }
    }
    const summary = await sources.merge(discovered, {
      ...(owners.stats ?? {}),
      sections: base.length,
      instructionFiles: listing?.files?.length ?? 0,
      tools: tools?.length ?? 0,
      summary: scanSummaryText(owners.stats),
    }, families, {
      paths: families.instructions ? (listing?.files ?? []).filter((file) => file.exists === true).map((file) => file.path) : null,
    })
    // 扫描可能新增/更新了工具便签；影子层按每个会话的预设重装一次。
    await refreshToolAgents([...agentById.values()])
    return { ...summary, scan: owners.stats, families }
  }

  /**
   * 面板的「来源」页数据。
   *
   * @param {object} input - { session, agent, force }。
   * @returns {Promise<object>} 列表与统计。
   */
  const viewSources = async ({ session = '', agent = undefined, force = false } = {}) => {
    const sessionId = String(session ?? '')
    const resolvedAgent = agent ?? (sessionId !== '' ? agentFor(sessionId) : undefined)
    let workspaceRoot = ''
    try {
      workspaceRoot = await resolveWorkspace(sessionId, resolvedAgent)
    } catch {
      workspaceRoot = ''
    }
    const resolved = await modeForSessionId(sessionId, workspaceRoot)
    const mode = resolved.mode
    const last = Number(sources.state().lastScan?.at ?? 0)
    let scan = null
    if (force || Date.now() - last > 10000) {
      scan = await scanSourceNotes({ session: sessionId, agent: resolvedAgent, force })
    }
    let base = sources.sections(sessionId)
    if (base.length === 0 && resolvedAgent !== undefined && resolvedAgent !== null && sessionId !== '') {
      const preview = await previewAssembly(sessionId, revision())
      if (preview.ok === true) base = sources.sections(sessionId)
    }
    const tools = sourceToolRows(resolvedAgent)
    let listing = null
    // 补扫项目子目录只为「项目页能看见」。当前会话真正的注入链仍只由补扫前
    // 的候选决定，两者必须分开：子目录里的 AGENTS.md 可以被管理，不能在
    // 工作区之外的会话里被当成已注入的段落高亮。
    let nativeListing = null
    if (workspaceRoot !== '') {
      try {
        nativeListing = await listInstructionFiles(workspaceRoot)
        listing = await withProjectAgents(workspaceRoot, nativeListing)
      } catch { /* 没有工作区就只显示系统与工具 */ }
    }
    const injectedPaths = new Set((nativeListing?.files ?? []).map((file) => pathKey(file.path)))
    // 允许集合只取当前工作区的候选（含尚未创建的文件）。别的项目里的手工
    // 指令块不能因为全局库里有记录就漏进这个项目的列表。
    // 解析不出工作区时不能用 null 关掉路径过滤：全局库里别的项目的指令块
    // 会因此整段漏给当前会话。空允许集只保留系统段和工具声明。
    const paths = listing === null ? [] : listing.files.map((file) => file.path)
    const listed = sources.list({ baseSections: base, tools: tools ?? [], toolsKnown: tools !== null, paths, modeId: mode?.id ?? '', selfName: name })
    // 每条指令便签补上「当前工作区是否真的会注入它」。项目页据此把子目录里
    // 只供管理的 AGENTS.md 标成「本会话不注入」，不再触发一个空高亮。
    const listingFiles = new Map((listing?.files ?? []).map((file) => [pathKey(file.path), file]))
    const notes = listed.notes.map((note) => {
      if (note.type !== 'instructions') return note
      const file = listingFiles.get(pathKey(note.path))
      return {
        ...note,
        depth: file === undefined ? 0 : Number(file.depth) || 0,
        inInstructionChain: injectedPaths.has(pathKey(note.path)),
      }
    })
    const owners = ownerScanner.cached()
    const pluginNames = [...new Set(listed.notes.map((note) => note.origin?.name).filter((name) => typeof name === 'string' && name !== ''))]
    return {
      ok: true,
      revision: sources.revision(),
      sourceRevision: sources.revision(),
      mode: mode === undefined ? null : { id: mode.id, name: mode.name },
      presetName: mode?.name ?? '',
      workspace: workspaceRoot,
      lastScan: sources.state().lastScan,
      scan,
      notes,
      counts: listed.counts,
      // AGENTS.md 的作用域清单要完整给出，包括「尚未创建」的候选。系统页与发送页
      // 都靠它解释「为什么只有工作区这一条」：未创建不是被隐藏，而是宿主读不到。
      instructionFiles: listing === null ? [] : listing.files.map((file) => ({
        id: file.id,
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
      })),
      instructionRoot: listing === null ? null : {
        projectRoot: listing.projectRoot,
        workspace: listing.workspace,
        homes: listing.homes,
      },
      filters: [
        { id: 'all', label: '全部', count: listed.counts.all },
        { id: 'kernel', label: '内核', count: listed.counts.kernel },
        { id: 'plugin', label: '插件', count: listed.counts.plugin },
        { id: 'custom', label: '自定义', count: listed.counts.custom },
      ],
      types: [
        { id: 'system', label: '系统提示词', count: listed.counts.system },
        { id: 'instructions', label: '工作区指令', count: listed.counts.instructions },
        { id: 'tool', label: '工具声明', count: listed.counts.tool },
      ],
      pluginNames,
      scanned: owners?.stats ?? null,
      scanSummary: scanSummaryText(owners?.stats),
      capabilities: {
        system: base.length > 0,
        tools: tools !== null,
        instructions: listing !== null,
      },
    }
  }

  // 新 agent 一建好就做一次来源扫描：这就是「安装后自动扫描」的运行期入口。
  // 不阻塞会话创建；扫描失败只记日志。
  ctx.effect(
    () => ctx.on('agent/created', (payload) => {
      const created = payload?.agent ?? payload
      if (created === undefined || created === null) return
      sourceTools.refresh(created)
      const id = String(created?.session?.id ?? created?.id ?? '')
      void scanSourceNotes({ session: id, agent: created }).catch((error) => {
        log('来源自动扫描失败：' + messageOf(error))
      })
    }),
    'plastic-memories: source auto scan',
  )
  ctx.effect(
    () => ctx.on('plugin-manager/changed', () => { ownerScanner.invalidate() }),
    'plastic-memories: owner scan invalidation',
  )
  let toolRefreshTimer = null
  ctx.effect(
    () => {
      const off = ctx.on('tools/change', () => {
        if (toolRefreshTimer !== null) clearTimeout(toolRefreshTimer)
        toolRefreshTimer = setTimeout(() => {
          toolRefreshTimer = null
          void refreshToolAgents([...agentById.values()]).catch((error) => log('工具覆盖刷新失败：' + messageOf(error)))
        }, 80)
      })
      return () => {
        off()
        if (toolRefreshTimer !== null) clearTimeout(toolRefreshTimer)
      }
    },
    'plastic-memories: tool override refresh',
  )

  /**
   * 来源便签：列表、扫描、改写、开关、移除、恢复。
   *
   * 写操作之后立刻刷新工具影子并让工作区指令在下一次 pre-step 重新送一版；
   * 系统提示词不用通知——下一次装配会直接读新状态。
   *
   * @param {object} body - { action, session, key, body, enabled, force }。
   * @param {URL} url - 查询串。
   * @returns {Promise<object>} 最新列表。
   */
  route('/plastic-memories/sources', async (body, url) => {
    const action = String(body.action ?? url.searchParams.get('action') ?? 'list')
    const session = String(body.session ?? url.searchParams.get('session') ?? '')
    const agent = agentFor(session)
    if (action === 'list' || action === 'scan') {
      return viewSources({
        session,
        agent,
        force: action === 'scan' || body.force === true,
      })
    }
    const { mode } = await modeForSessionId(session)
    const modeId = String(body.modeId ?? '') || mode?.id || ''
    const key = String(body.key ?? '')
    if (action === 'create') {
      const type = body.type === 'instructions' ? 'instructions' : body.type === 'tool' ? 'tool' : 'system'
      // 系统提示词与工具声明改成「只能关、不能加/改」：工具改写没有可靠的
      // handler 可转发，系统段改写又会动到宿主骨架。新标签只允许建在 AGENTS.md。
      if (type !== 'instructions') {
        throw new Error('系统提示词与工具声明已改为只读；只能启用或禁用，不能再新建')
      }
      let file = null
      if (type === 'instructions') {
        const workspaceRoot = await resolveWorkspace(session, agent)
        const listing = await withProjectAgents(workspaceRoot, await listInstructionFiles(workspaceRoot))
        const fileId = String(body.fileId ?? '')
        const path = String(body.path ?? '')
        const byId = fileId !== '' ? listing.files.find((entry) => entry.id === fileId) ?? null : null
        const byPath = path !== '' ? listing.files.find((entry) => pathKey(entry.path) === pathKey(path)) ?? null : null
        if (byId !== null && byPath !== null && pathKey(byId.path) !== pathKey(byPath.path)) {
          throw new Error('fileId 与 path 指向了不同的 AGENTS.md')
        }
        file = byId ?? byPath
        if (file === null) throw new Error('找不到目标 AGENTS.md，先在项目里创建或重新扫描')
      }
      await sources.create({
        type,
        title: body.title,
        body: body.body,
        modeId,
        path: file?.path ?? '',
        display: file?.display ?? '',
        scope: file?.scope ?? '',
        toolName: body.toolName,
      })
      sourceInstructions.invalidate()
      return viewSources({ session, agent, force: false })
    }
    if (action === 'move') {
      await sources.moveManual(String(body.key ?? ''), String(body.targetKey ?? ''), body.side === 'after' ? 'after' : 'before')
      return viewSources({ session, agent, force: false })
    }
    if (action === 'rename-instruction') {
      await sources.renameInstruction(String(body.key ?? ''), body.label)
      sourceInstructions.invalidate()
      return viewSources({ session, agent, force: false })
    }
    if (action === 'move-instruction') {
      await sources.moveInstruction(String(body.key ?? ''), String(body.targetKey ?? ''), body.side === 'after' ? 'after' : 'before')
      sourceInstructions.invalidate()
      return viewSources({ session, agent, force: false })
    }
    if (key === '') throw new Error('缺少来源便签 key')
    const existing = sources.state().notes[key]
    if (existing?.type === 'instructions') {
      // 来源库是全局的；指令便签的读写边界必须是当前工作区的候选文件，
      // 不能让 A 项目的便签从 B 项目里被改写或删除。
      const workspaceRoot = await resolveWorkspace(session, agent)
      const listing = await withProjectAgents(workspaceRoot, await listInstructionFiles(workspaceRoot))
      const allowed = new Set((listing.files ?? []).map((file) => pathKey(file.path)))
      if (!allowed.has(pathKey(existing.meta.path))) throw new Error('这张指令便签不属于当前工作区')
    }
    let note
    const disableOnly = existing !== undefined && (existing.type === 'system' || existing.type === 'tool')
    if (action === 'update' && disableOnly && body.body !== undefined) {
      throw new Error('系统提示词与工具声明已改为只读；只能启用或禁用，不能再改写正文')
    }
    if (action === 'reset' && disableOnly) {
      throw new Error('系统提示词与工具声明已改为只读；没有可恢复的改写')
    }
    if ((action === 'delete' || action === 'restore') && disableOnly && existing.meta?.manual !== true) {
      throw new Error('系统提示词与工具声明不能从库里删除；只能禁用')
    }
    if (action === 'update') note = await sources.update(key, { body: body.body, enabled: body.enabled }, modeId)
    else if (action === 'toggle') note = await sources.toggle(key, body.enabled === true, modeId)
    else if (action === 'reset') note = await sources.reset(key, modeId)
    else if (action === 'delete') note = await sources.remove(key, modeId)
    else if (action === 'restore') note = await sources.restore(key, modeId)
    else throw new Error('未知的来源便签操作：' + action)

    await refreshToolAgents([...agentById.values()])
    sourceInstructions.invalidate()
    return viewSources({ session, agent, force: false })
  })

  /**
   * 系统提示词透视：预演 + 最近一次实发。
   *
   * 预演走宿主自己的 `systemPrompt.assemble({ scope: agent })`，和真实请求同一条
   * 源码路径；实发仍只信 waterfall 采到的那一份。两者都返回，面板默认看预演，
   * 并明确标注来源——不拿预演冒充「已经发出去的内容」。
   *
   * @param {object} body - { session }。
   * @param {URL} url - 查询串里也接受 session。
   * @returns {Promise<object>} 快照视图。
   */
  route('/plastic-memories/prompt', async (body, url) => {
    const session = String(url.searchParams.get('session') ?? body.session ?? '')
    const revision = String(body.revision ?? url.searchParams.get('revision') ?? '')
    let agent
    try {
      agent = agentFor(session)
    } catch {
      agent = undefined
    }
    const live = inspector.latest(session)
    const preview = await previewAssembly(session, revision)
    const snapshot = preview.ok === true ? preview.snapshot : live
    // 同一份事件快照同时喂给请求概要、片段归并与实发边界，避免三处各读一次
    // 日志后拼出「A 的模型 + B 的正文」。
    let sessionEvents = null
    try {
      sessionEvents = agent !== undefined && agent !== null ? await readSessionEvents(ctx, agent) : null
    } catch (error) {
      log('发送页读取会话事件失败：' + messageOf(error))
    }
    const liveRequestInfo = live === null ? null : latestRequestInfo(sessionEvents, {}, { strict: true })
    const elsewhere = await elsewhereOf(session, { events: sessionEvents, cutSeq: liveRequestInfo?.seq })
    let instructions = null
    let instructionError = ''
    const sentInstructions = elsewhere.parts
      .filter((part) => part.kind === 'agent-instructions' || part.kind === 'plastic-memory-instructions')
      // 基线 → 临时替代 → 更新基线会出现同一 kind 多条；按最后一次真正发出的
      // 位置选，而不是首次出现的位置，否则回退会拿错替代版本。
      .sort((a, b) => (Number(a.lastSeq ?? a.seq) || 0) - (Number(b.lastSeq ?? b.seq) || 0))
      .pop()
    // 历史里有 AGENTS.md 消息，不代表它就是「现在按发送会发的东西」：来源页刚改写 /
    // 停用之后，预演必须按磁盘 + 当前预设重新渲染，否则右栏一直显示旧正文。
    if (typeof elsewhere.workspace === 'string' && elsewhere.workspace !== '') {
      try {
        const listing = await listInstructionFiles(elsewhere.workspace)
        const effective = sourceInstructions.effective(listing.files, modeIdFor(session))
        // 渲染失败时 effective.text 可能是空串；不能把它当成「磁盘上现在就没有指令」
        // 这一有效状态显示，应该退回最近一次实际发过的内容并标明来源是历史。
        if (effective.failed === true) {
          instructionError = effective.error || '工作区指令渲染失败'
          log('推演工作区指令失败：' + instructionError)
        } else {
          instructions = {
            text: effective.text,
            files: effective.files,
            // 每张 AGENTS.md 原生便签在正文里的 UTF-16 区间；发送页据此只点亮
            // 命中的那一节，而不是把整张卡涂色。
            spans: effective.spans ?? [],
            candidates: effective.candidates ?? listing.files.map((file) => ({
              display: file.display, label: file.label, scope: file.scope, depth: file.depth,
              path: file.path, exists: file.exists === true, bytes: Number(file.bytes) || 0,
              chars: Number(file.chars) || 0, canCreate: file.canCreate === true,
            })),
            projectRoot: listing.projectRoot,
            workspace: listing.workspace,
            bytes: effective.bytes,
            source: effective.overridden ? 'notes' : 'disk',
            overridden: effective.overridden,
          }
        }
      } catch (error) {
        log('推演工作区指令失败：' + messageOf(error))
      }
    }
    // 没有工作区可读时才退回历史消息，至少让面板能显示上一轮发过什么。
    if (instructions === null && sentInstructions !== undefined) {
      instructions = {
        text: sentInstructions.text,
        files: [],
        candidates: [],
        bytes: sentInstructions.bytes,
        source: 'history',
        overridden: false,
        failed: instructionError !== '',
        error: instructionError,
      }
    }
    // 发送页把便签画在用户输入两侧，而不是另起一条记忆消息：这里给出当前预设
    // 真正会拼进去的前后缀文本与可定位区间。草稿为空时客户端会只显示这段拼好的
    // 内容（「仅便签」），所以它不能依赖工作区是否存在。
    const decoration = await decorationFor()
    // 发送页也要显示「这一轮发给谁」：模型、参数、上下文窗口与上一次 usage。
    // 预演用当前模型；「上次实发」必须从同一条 request/header 取，切模型或停用
    // 工具后不能显示成马上要用的新配置。
    let requestInfo = null
    try {
      const current = agent !== undefined && agent !== null && typeof agent.model?.current === 'function'
        ? agent.model.current()
        : null
      requestInfo = latestRequestInfo(sessionEvents, current ?? {})
    } catch (error) {
      log('发送页请求概要失败：' + messageOf(error))
    }
    const liveTools = liveRequestInfo === null ? null : toolPartFromDefinitions(liveRequestInfo.tools)
    // 发送页的「预演」用当前工具表；只有实发才用 request/header 里的旧清单。
    if (requestInfo !== null && elsewhere.tools !== null) {
      requestInfo.toolCount = elsewhere.tools.count
      requestInfo.toolNames = (elsewhere.tools.entries ?? []).map((entry) => entry.name).filter((name) => name !== '')
    }
    const liveParts = liveRequestInfo !== null && liveRequestInfo.seq > 0 ? elsewhere.liveParts : []
    // 装配快照只在装配跑过之后才有：刚重启、或这个进程还没轮到这一轮时，系统提示词
    // 是空的，但会话日志里的 AGENTS.md、技能目录早就有了。缺一半不该把另一半也藏起来。
    // 便签非空时不能在这里整页返回：用户输入卡不依赖装配快照，新会话还没跑过装配
    // 时也要能看到「这一轮只由哪几条便签拼成」。
    if (snapshot === null && elsewhere.parts.length === 0 && elsewhere.tools === null && elsewhere.catalog === null
      && (decoration === null || (decoration.prefix === '' && decoration.suffix === ''))) {
      return {
        ok: false,
        session,
        // 便签已经算过（只是恰好为空）：客户端据此判断「确认没有启用便签」，
        // 而不是「便签状态还没读到」。
        decoration,
        reason: preview.reason || elsewhere.elsewhere || '这个会话还没有产生装配快照。',
      }
    }
    const upstream = probeUpstream()
    return {
      ok: true,
      session,
      ...(snapshot ?? {
        at: Date.now(),
        source: 'preview',
        bytes: 0,
        chars: 0,
        contextBytes: 0,
        completeCount: 0,
        completeName: '',
        superseded: 0,
        effectiveBytes: 0,
        sections: [],
        contexts: [],
      }),
      decoration,
      mode: preview.ok === true ? 'preview' : live !== null ? 'live' : 'empty',
      pending: snapshot === null,
      previewError: preview.ok === true ? '' : (preview.reason ?? ''),
      observed: live,
      instructions,
      request: requestInfo,
      liveRequest: liveRequestInfo,
      liveTools,
      upstream,
      ...elsewhere,
      liveParts,
    }
  })

  /**
   * 完整报文：把系统提示词、工具声明、消息序列按发送顺序拼成一份全文。
   *
   * 客户端在「报文」页按需请求，并把手里的输入框草稿一起传来。草稿不落库、不进
   * 会话日志——它只用于这次预览，关掉面板就没了。
   *
   * @param {object} body - { session, draft, mode }。
   * @returns {Promise<object>} { ok, text, bytes, chars, segments, mode }。
   */
  route('/plastic-memories/prompt/wire', async (body) => {
    const session = String(body.session ?? '')
    if (session === '') return { ok: false, reason: '没有会话标识' }
    const revision = String(body.revision ?? '')
    const mode = body.mode === 'live' ? 'live' : 'preview'
    let sessionAgent
    let sessionEvents = null
    let liveRequestInfo = null
    const live = inspector.latest(session)
    // 明确要看「上次实发」却没有快照时，不能悄悄回落到预演：那会把当前草稿、
    // 磁盘指令和当前记忆混进一份看起来像实发的报文。
    if (mode === 'live' && live === null) {
      return { ok: false, reason: '还没有实发快照；请先发送一条消息，或切到「预演」。' }
    }
    let snapshot = live
    let fullSnapshot = inspector.latestFull(session)
    if (mode === 'preview') {
      const preview = await previewAssembly(session, revision)
      if (preview.ok === true && preview.snapshot !== null) {
        snapshot = preview.snapshot
        fullSnapshot = preview.full ?? fullSnapshot
      }
    }
    const elsewhere = await (async () => {
      const target = agentFor(session)
      sessionAgent = target
      if (target !== undefined && target !== null) {
        try {
          sessionEvents = await readSessionEvents(ctx, target)
        } catch (error) {
          log('报文读取会话事件失败：' + messageOf(error))
        }
      }
      const info = live === null ? null : latestRequestInfo(sessionEvents, {}, { strict: true })
      liveRequestInfo = info
      return elsewhereOf(session, { events: sessionEvents, cutSeq: info?.seq })
    })()
    const agent = sessionAgent
    // 请求概要与工具声明必须来自同一条 request/header。切模型或停用工具后，
    // 「上次实发」不能显示成当前配置——那是预演，不是已经发出去的那一份。
    let requestInfo = null
    try {
      const current = agent !== undefined && agent !== null && typeof agent.model?.current === 'function'
        ? agent.model.current()
        : null
      requestInfo = latestRequestInfo(sessionEvents, mode === 'preview' ? (current ?? {}) : {}, mode === 'live' ? { strict: true } : {})
    } catch (error) {
      log('报文请求概要失败：' + messageOf(error))
    }
    let tools = null
    if (mode === 'live') {
      tools = toolPartFromDefinitions(requestInfo?.tools, { full: true })
    } else if (agent !== undefined && agent !== null) {
      tools = toolPartOf(agent.ctx?.get?.('tools') ?? safeService(ctx, 'tools'), agent, { full: true })
    }
    // 预演要显示「现在按发送会用哪些工具」，不是上一条请求头里的旧清单。
    if (mode === 'preview' && tools !== null && requestInfo !== null) {
      requestInfo.toolCount = tools.count
      requestInfo.toolNames = (tools.entries ?? []).map((entry) => entry.name).filter((name) => name !== '')
    }
    // 实发缺少请求头边界时无法判断哪些日志属于上一轮，宁可明确报不可用，
    // 也不能退回未截断的片段/当前 deriveMessages 冒充实发。
    if (mode === 'live' && (requestInfo === null || !(Number(requestInfo.seq) > 0))) {
      return { ok: false, reason: '上次实发缺少 request/header 边界，无法还原这一轮的消息；请重新发送一条后再看。' }
    }
    const wireParts = mode === 'live' ? elsewhere.liveParts : elsewhere.parts

    const sections = Array.isArray(fullSnapshot?.sections) ? fullSnapshot.sections : []
    const complete = sections.filter((entry) => entry.complete === true)
    const effective = complete.length === 1 ? complete : sections
    const system = effective
      .map((entry) => (typeof entry.text === 'string' ? entry.text.trim() : ''))
      .filter((text) => text !== '')
      .join('\n\n')

    let instructions = ''
    // 推演成功但结果为空（没有 AGENTS.md、全被删光）也是有效状态：报文不能再
    // 把历史里的旧指令补回来，否则看起来像这一轮还会发。
    let instructionsKnown = false
    // 报文要按「现在按发送会发的东西」算：磁盘 + 来源便签优先，历史里的旧
    // AGENTS.md 只在推演不出来时兜底，否则改完指令报文还是旧正文。
    if (typeof elsewhere.workspace === 'string' && elsewhere.workspace !== '') {
      try {
        const listing = await listInstructionFiles(elsewhere.workspace)
        const effective = sourceInstructions.effective(listing.files, modeIdFor(session))
        // 渲染异常时不要拿空串冒充「磁盘现在为空」；保留历史条目，让报文按
        // 「上一次实际发过的东西」兜底，而不是一段标题写着“按磁盘推演”的旧正文。
        if (effective.failed !== true) {
          instructions = effective.text
          instructionsKnown = true
        }
      } catch (error) {
        log('报文推演工作区指令失败：' + messageOf(error))
      }
    }
    // 推演失败时不在 instructions 里塞旧正文：交给 buildWire 按 parts 里的历史条目
    // 原样列出，保留它自己的标题与实际来源。

    // 项目便签在记忆载荷里，报文必须按实发位置补上；预览用与真实注入相同的
    // previewPayload，并避开账本里已投递的轮次。编译成功但结果为空（全部停用 /
    // 超预算）同样是有效状态，不能再拿历史里的旧载荷冒充本轮。
    let memory = ''
    let memoryKnown = false
    if (typeof elsewhere.workspace === 'string' && elsewhere.workspace !== '') {
      try {
        const resolved = await modeFor(elsewhere.workspace)
        const preview = previewPayload({
          state: resolved.state,
          modeId: modeIdFor(session) || resolved.mode.id,
          sessionId: session,
          turn: 1000000000,
          step: 1000000000,
          project: resolved.project,
          ledger,
          candidates: true,
        })
        if (preview !== null && preview.bytes <= options.maxPayloadBytes) memory = preview.text
        memoryKnown = true
      } catch (error) {
        log('报文推演记忆载荷失败：' + messageOf(error))
      }
    }

    const wireMode = mode
    // 宿主的 messages 派生：这是上一次请求真正发出去的完整消息序列。没有它，
    // 报文页只能拼“本轮新增”，无法让用户看到历史上下文。
    let history = []
    if (mode === 'live') {
      if (liveRequestInfo !== null && liveRequestInfo.seq > 0 && Array.isArray(sessionEvents)) {
        // 实发历史必须从同一请求头之前的事件派生。deriveMessages 没有边界，
        // 下一轮输入甚至图片消息都可能已经写进会话，按正文裁尾既会误删图片，
        // 也会留下重复文本。事件本身带 seq，按 seq 截断最稳。
        const messages = []
        for (const event of sessionEvents) {
          if ((Number(event?.seq) || 0) > liveRequestInfo.seq) break
          if (event?.type === 'user/message' || event?.type === 'developer/message') {
            messages.push(event.data?.source !== undefined ? event.data : event.data?.message)
          } else if (event?.type === 'assistant/message') {
            messages.push(event.data?.message ?? event.data)
          } else if (event?.type === 'tool/result') {
            const message = event.data?.message ?? event.data
            if (message !== null && typeof message === 'object') {
              const callId = String(message.toolCallId ?? event.data?.toolCallId ?? '')
              const blocks = Array.isArray(message.content) ? message.content : []
              const content = blocks.map((block) => {
                if (block !== null && typeof block === 'object' && block.type === 'text') {
                  return { ...block, type: 'tool-result', toolCallId: callId }
                }
                return block
              })
              messages.push({ ...message, content })
            }
          }
        }
        history = historyOfMessages(messages.filter((message) => message !== null && message !== undefined))
      }
    } else if (agent !== undefined && agent !== null && typeof agent.session?.deriveMessages === 'function') {
      try {
        history = historyOfMessages(agent.session.deriveMessages())
      } catch (error) {
        log('报文历史派生失败：' + messageOf(error))
      }
    }
    // 报文页要回答「这一轮到底发给谁、用什么参数、窗口还剩多少」。这些事实
    // 宿主已经写进 request/header、request/context 与 assistant/message.usage，
    // 直接读日志，不重新猜一份配置。
    // 报文页同样把便签按用户输入的前后缀铺开；草稿为空时这段就是「仅便签」，
    // 与发送页保持同一份推演，不让两个页对同一轮请求给出两种说法。
    const decoration = await decorationFor()
    const wire = buildWire({
      session,
      mode: wireMode,
      system,
      tools: tools?.json ?? null,
      toolCount: tools?.count ?? 0,
      parts: wireParts,
      // 「上次实发」只认日志里已经记录的那一份；磁盘推演和当前草稿只属于
      // 「预演」，不能混进实发报文，否则用户会以为上一轮真的发了这些内容。
      instructions: wireMode === 'preview' ? instructions : '',
      instructionsKnown: wireMode === 'preview' ? instructionsKnown : false,
      memory: wireMode === 'preview' ? memory : '',
      memoryKnown: wireMode === 'preview' ? memoryKnown : false,
      // 技能开关拨完还没发下一条时，预演要按重算后的目录显示，而不是日志里
      // 上一次的旧目录；实发仍只读日志。
      catalog: wireMode === 'preview' && elsewhere.catalog !== null ? elsewhere.catalog.text : '',
      catalogKnown: wireMode === 'preview' && elsewhere.catalog !== null,
      contexts: Array.isArray(fullSnapshot?.contexts) ? fullSnapshot.contexts : [],
      // 草稿为空时也把便签拼出来：这一轮的用户消息就只剩两侧标签，报文里不能
      // 装作什么都没有；真的一条都没有时 decorateUserText 会回空串，由
      // buildWire 继续走原来的空输入说明。
      user: wireMode === 'preview' ? decorateUserText(decoration, String(body.draft ?? '')) : '',
      // 预演的空草稿是「算出来就是空」，不能回填日志里的旧输入：发送页那边
      // 显示的是「本轮没有用户内容」，报文页不能还是上一句。
      // 便签读取失败时 decoration 为 null：预演仍不回填旧输入，另标「便签状态未知」。
      userKnown: wireMode === 'preview',
      userUnknown: wireMode === 'preview' && decoration === null,
      userTitle: wireMode === 'preview' && decoration !== null && String(body.draft ?? '') === ''
        && (decoration.prefix !== '' || decoration.suffix !== '')
        ? '用户输入（仅便签）'
        : '',
      history,
      request: requestInfo,
    })
    return {
      ok: true,
      session,
      mode: wireMode,
      decoration,
      ...wire,
    }
  })

  /**
   * 某一段的全文。
   *
   * @param {object} body - { session, name }。
   * @returns {Promise<object>} 段落详情。
   */
  route('/plastic-memories/prompt/section', async (body) => {
    const session = String(body.session ?? '')
    const name = String(body.name ?? '')
    if (name === '') throw new Error('段名不能为空')
    if (body.mode !== 'live') {
      // 预演快照有明确的这次装配结果；不能只按「最近一次」在预演和实发之间猜，
      // 否则列表已经是 V2，展开的全文还停在 V1。请求 preview 时更不能用旧实发
      // 兜底：那会把已经停用/删除的段重新显示出来。
      const preview = await previewAssembly(session, String(body.revision ?? ''))
      if (preview.ok !== true) {
        return { found: false, name, source: 'preview', reason: preview.reason || '预演还没有装配结果' }
      }
      const sections = Array.isArray(preview?.full?.sections) ? preview.full.sections : []
      const found = sections.find((entry) => entry.name === name)
      if (found === undefined) {
        return { found: false, name, source: 'preview', reason: '这段不在当前预演里（可能已停用、删除或未启用）' }
      }
      return {
        found: true,
        name: found.name,
        order: found.order,
        complete: found.complete,
        interpolate: found.interpolate,
        chars: found.chars,
        bytes: found.bytes,
        text: found.text,
        source: 'preview',
      }
    }
    const found = inspector.section(session, name)
    if (found === null) return { found: false, name, reason: '这段不在最近一轮装配里（可能刚被卸载或被覆盖）' }
    return { found: true, ...found, source: 'live' }
  })

  /**
   * 把一段切成便签建议。
   *
   * 只返回建议，不写库：切分是启发式的，落库必须由用户逐个确认。
   *
   * @param {object} body - { session, name, maxChars }。
   * @returns {Promise<object>} { found, section, notes }。
   */
  route('/plastic-memories/prompt/slice', async (body) => {
    const session = String(body.session ?? '')
    const name = String(body.name ?? '')
    if (name === '') throw new Error('段名不能为空')
    const maxChars = Number(body.maxChars ?? 300)
    const sliced = inspector.slice(session, name, {
      maxChars: Number.isFinite(maxChars) && maxChars >= 40 ? maxChars : 300,
    })
    if (sliced === null) return { found: false, name, reason: '这段不在最近一轮装配里' }
    return { found: true, ...sliced }
  })

  // 人设页已移除：部署人设、AGENTS.md 与工具声明统一由「系统」页的来源便签管理。
  // 旧的 /instructions 与 /machine 写入口一并下线，插件不再提供「直接改磁盘文件」
  // 或「另存一份人设」的第二条通道；所有替换都只发生在运行期。

  /**
   * 当前会话的对话历史。
   *
   * 透视原先只看「这一轮的请求」，用户看不到这轮请求前面压着多少上下文。这里从
   * 宿主日志折出轮次与消息；只读，不重排、不补写。
   *
   * @param {object} body - { session, maxTurns }。
   * @param {URL} url - 查询串。
   * @returns {Promise<object>} 折叠后的历史。
   */
  route('/plastic-memories/history', async (body, url) => {
    const session = String(body.session ?? url.searchParams.get('session') ?? '')
    let agent
    try {
      agent = agentFor(session)
    } catch {
      agent = undefined
    }
    if (agent === undefined || agent === null) {
      return { ok: false, session, reason: '还没有拿到这个会话的 agent，发一条消息后再看。' }
    }
    const events = await readSessionEvents(ctx, agent)
    if (!Array.isArray(events)) {
      return { ok: false, session, reason: '宿主没有返回这个会话的日志。' }
    }
    const history = buildHistory(events, { maxTurns: Number(body.maxTurns ?? 0) || undefined })
    return { ok: true, session, eventCount: events.length, ...history }
  })

  /**
   * 历史页的标签：读、删、清空，以及默认提示词的读写。
   *
   * 标签按会话存，跟便签库完全分开：删标签不会动任何记忆，改默认提示词也不
   * 影响便签生成。`settings.prompt` 为空表示用 skill 里的默认提示词——默认值
   * 只有一份，在这里只存覆盖。
   *
   * @param {object} body - { session, action: 'list'|'remove'|'clear'|'settings'|'save-settings', id, prompt }。
   * @returns {Promise<object>} 标签与工单状态。
   */
  route('/plastic-memories/labels', async (body) => {
    const action = String(body.action ?? 'list')
    if (action === 'settings' || action === 'save-settings') {
      const saved = action === 'settings'
        ? await labelStore.settings()
        : await labelStore.saveSettings({ prompt: String(body.prompt ?? '') })
      return {
        ok: true,
        settings: saved,
        defaultPrompt: labelSkill.defaultPrompt,
        skill: { ok: labelSkill.ok === true, reason: labelSkill.reason ?? '', file: labelSkill.file },
      }
    }
    const session = String(body.session ?? '')
    if (session === '') return { ok: false, reason: '没有会话标识' }
    if (action === 'remove') {
      const removed = await labelStore.remove(session, String(body.id ?? ''))
      return { ok: true, removed, tags: await labelStore.list(session) }
    }
    if (action === 'clear') {
      const cleared = await labelStore.clear(session)
      return { ok: true, cleared, tags: [] }
    }
    if (action !== 'list') throw new Error('未知的标签动作：' + action)
    return {
      ok: true,
      session,
      tags: await labelStore.list(session),
      job: labeler.status(session),
      settings: await labelStore.settings(),
      defaultPrompt: labelSkill.defaultPrompt,
      skill: { ok: labelSkill.ok === true, reason: labelSkill.reason ?? '', file: labelSkill.file },
    }
  })

  /**
   * 给选中的轮次生成标签。
   *
   * 轮次内容从宿主日志重新取，客户端只能挑编号：不接受客户端伪造正文。未结束的
   * 轮次拒绝——半轮没有结论，硬标一个标签等于描述没发生过的事。
   *
   * @param {object} body - { action: 'run'|'status'|'cancel', session, turns, prompt, model, provider }。
   * @returns {Promise<object>} 工单。
   */
  route('/plastic-memories/label', async (body) => {
    const action = String(body.action ?? 'run')
    const session = String(body.session ?? '')
    if (session === '') return { ok: false, reason: '没有会话标识' }

    if (action === 'status') return { ok: true, job: labeler.status(session), tags: await labelStore.list(session) }
    if (action === 'cancel') return { ok: true, cancelled: labeler.cancel(session), job: labeler.status(session) }
    if (action !== 'run') throw new Error('未知的标签操作：' + action)

    const agent = agentFor(session)
    if (agent === undefined || agent === null) return { ok: false, reason: '该会话没有可读的轮次记录' }
    const selected = (Array.isArray(body.turns) ? body.turns : [])
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0)
    if (selected.length === 0) return { ok: false, reason: '没有选择任何轮次' }

    const events = await readSessionEvents(ctx, agent)
    if (!Array.isArray(events)) return { ok: false, reason: '宿主没有返回这个会话的日志' }
    const history = buildHistory(events, { maxTurns: Number.MAX_SAFE_INTEGER })
    const known = new Map(history.turns.map((turn) => [turn.turn, turn]))
    const missing = selected.filter((number) => !known.has(number))
    if (missing.length > 0) return { ok: false, reason: '第 ' + missing.join('、') + ' 轮不存在' }
    const open = selected.filter((number) => known.get(number).status !== 'done')
    if (open.length > 0) return { ok: false, reason: '未结束的轮次不能生成标签：第 ' + open.join('、') + ' 轮' }

    const turns = selected.map((number) => {
      const turn = known.get(number)
      return {
        turn: turn.turn,
        status: turn.status,
        // 注入消息（运行时上下文、技能目录、记忆载荷）不是这一轮说的话，标注时
        // 只会把「前面压了什么」当成用户意图，所以只留人和助手。
        messages: turn.messages
          .filter((message) => message.role === 'user' || message.role === 'assistant')
          .map((message) => ({ role: message.role, text: message.text })),
      }
    })
    const compressed = compressTurns({ turns, budget: options.generationBudget })
    const workspaceRoot = await resolveWorkspace(session, agent)
    let job
    try {
      job = await labeler.start({
        session,
        turns: selected,
        transcript: compressed.text,
        prompt: body.prompt,
        model: body.model,
        provider: body.provider,
        cwd: workspaceRoot,
      })
    } catch (error) {
      return { ok: false, reason: messageOf(error) }
    }
    return { ok: true, job, skipped: compressed.skipped }
  })

  /**
   * 上游探测：干净的裸子会话 + prompt token 对照。
   *
   * @param {object} body - { action: 'status'|'configure'|'run'|'cancel', prompt, provider, model }。
   * @param {URL} url - 查询串。
   * @returns {Promise<object>} 当前探测状态。
   */
  route('/plastic-memories/probe', async (body, url) => {
    const action = String(body.action ?? url.searchParams.get('action') ?? 'status')
    if (action === 'status') return { ok: true, ...probe.status() }
    if (action === 'configure') return { ok: true, config: await probe.configure(body), ...probe.status() }
    if (action === 'run') return { ok: true, ...(await probe.run(body)) }
    if (action === 'cancel') return { ok: true, cancelled: probe.cancel(), ...probe.status() }
    throw new Error('未知的探测动作：' + action)
  })

  /**
   * 这一轮真正会注入的载荷。
   *
   * 和透视页是两件事：透视看的是系统提示词（别的插件的段），这里看的是本插件
   * 自己挂上去的那条记忆消息。两者合起来，用户才能回答「模型这一轮到底收到了
   * 什么」。走的是与注入完全相同的 `previewPayload`，所以预览不会和实际发送分叉。
   *
   * @param {object} body - { session, workspace, modeId, turn, step }。
   * @returns {Promise<object>} { empty, text, bytes, notes, entries, spans, overBudget }。
   */
  route('/plastic-memories/payload', async (body) => {
    let root = String(body.workspace ?? '')
    if (root === '') {
      try {
        root = workspaceForSession(String(body.session ?? ''))
      } catch {
        root = ''
      }
    }
    const { state, mode, project } = await modeFor(root)
    // 预览的是「下一次发送」，不是「第 1 轮第 1 步」。固定 1/1 会撞上账本里
    // 已经投递过的记录，把「每轮 / 每步」便签误判成不必再发，于是预览里少了
    // 「时区设置」「回答风格」这类便签。用一个不会与真实轮次相等的探测值，
    // 同时仍然如实排除首轮已投递的便签。
    const probeTurn = Number.isInteger(Number(body.turn)) && Number(body.turn) > 0 ? Number(body.turn) : 1000000000
    const probeStep = Number.isInteger(Number(body.step)) && Number(body.step) > 0 ? Number(body.step) : 1000000000
    const preview = previewPayload({
      state,
      modeId: String(body.modeId ?? '') || mode.id,
      sessionId: String(body.session ?? ''),
      turn: probeTurn,
      step: probeStep,
      project,
      ledger,
      candidates: true,
    })
    if (preview === null) return { empty: true, text: '', bytes: 0, notes: 0, entries: 0, spans: [], candidates: [] }
    const overBudget = preview.bytes > options.maxPayloadBytes
    const candidates = overBudget
      ? preview.candidates.map((row) => ({ ...row, due: false, reason: '超出注入预算，整条上下文载荷不发送' }))
      : preview.candidates
    return {
      empty: preview.entries.length === 0,
      text: preview.text,
      bytes: preview.bytes,
      notes: preview.noteIds.length,
      entries: preview.entries.length,
      // 每条便签在载荷里的位置：面板据此高亮悬停的便签。项目便签没有全局组合，
      // 这里固定 group:null——按 noteId 查 state.groups 只会撞上同 id 的全局便签。
      // origin 让客户端把「用户输入卡的全局便签」与「项目记忆载荷的项目便签」分开，
      // 两边 id 恰好相同时也不会亮错卡。
      spans: preview.spans.map((span) => ({
        id: span.noteId,
        start: span.start,
        end: span.end,
        group: null,
        origin: 'project',
      })),
      // 全部启用便签（含这次不发的）与原因：预览不能只显示会进载荷的那几条，
      // 否则用户会以为「时区设置」这类便签坏了。
      candidates,
      // 超出预算时真实注入会整条放弃（见 agent/pre-step），这里如实告诉面板。
      overBudget,
    }
  })

  // 安装或热重载时补一次来源扫描。已有 agent 不会重新触发 agent/created，
  // 不补这一下，来源页第一次打开前库里可能还是空的。扫描是合并式的：继承
  // 旧便签、更新基线、跨文件去重，不会重置用户的开关 / 改写 / 删除。
  void (async () => {
    try {
      const agents = safeService(ctx, 'agents')
      const live = agents !== undefined && typeof agents.list === 'function' ? agents.list() : []
      // 只扫最近几个会话：内核归属索引有 5 分钟缓存，多个工作区各扫一次已经足够。
      for (const entry of live.slice(0, 4)) {
        const agent = entry?.agent ?? entry
        const sessionId = String(agent?.session?.id ?? entry?.session?.id ?? '')
        try {
          await scanSourceNotes({ session: sessionId, agent })
        } catch (error) {
          log('来源安装扫描失败：' + messageOf(error))
        }
      }
      // 上次安装留下的工具改写/关闭要跟着插件一起回来；扫描只补数据，不装影子。
      try {
        await refreshToolAgents([...live, ...agentById.values()])
      } catch (error) {
        log('来源工具覆盖恢复失败：' + messageOf(error))
      }
    } catch (error) {
      log('来源安装扫描跳过：' + messageOf(error))
    }
  })()
}

/**
 * 一次技能开关请求。
 *
 * 单条与批量走同一条代码路径：批量时 `all: true`，由这里读取完整的已装列表，
 * 在一次带锁写入里替换整张表。前端不传名单，所以“全选”覆盖的永远是后端看到的
 * 全部技能，而不是浏览器当前渲染出来的那一页。
 *
 * 写失败（含版本冲突）时直接抛出，磁盘保持写前的内容；不会逐条重试，也就不会
 * 留下半开半关的状态。
 *
 * @param {object} api - { read, write, installedSkills }，都可注入以便测试。
 * @param {object} body - 请求体：modeId、可选 name、可选 all、enabled、revision。
 * @returns {Promise<{installed: string[], enabled: string[]}>} 写入后的真实结果。
 */
export async function skillCommand(api, body) {
  const modeId = String(body.modeId || '')
  const skillName = String(body.name || '')
  const all = body.all === true
  if (modeId === '') throw new Error('no such mode: (empty)')
  if (!all && skillName === '') throw new Error('技能名不能为空')
  const installed = await api.installedSkills()
  await api.write((state) => {
    if (all) return setAllSkills(state, modeId, installed, body.enabled === true)
    return setSkillEnabled(state, modeId, skillName, body.enabled === true)
  }, body.revision)
  const state = await api.read()
  // 写成功才通知；冲突会在这里之前抛出，调用方的旧设置保持原样。
  if (typeof api.changed === 'function') {
    try { api.changed() } catch { /* 刷新失败不影响已落盘的设置 */ }
  }
  return { installed, enabled: skillReport(state, modeId, installed).enabled }
}

/**
 * 列出某个 agent 已结束的轮次编号。
 *
 * @param {object} agent - agent。
 * @returns {Promise<object[]>} 轮次摘要。
 */
async function listFinishedTurns(agent) {
  const log = agent?.session?.log
  const events = typeof log?.events === 'function' ? log.events() : log?.events
  if (!Array.isArray(events)) return []
  const started = new Set()
  const ended = new Set()
  for (const event of events) {
    if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn)) started.add(event.data.turn)
    if (event?.type === 'turn/end' && Number.isInteger(event.data?.turn)) ended.add(event.data.turn)
  }
  return [...started]
    .sort((a, b) => a - b)
    .map((turn) => ({ turn, status: ended.has(turn) ? 'done' : 'open', open: !ended.has(turn) }))
}

/**
 * 读一轮的正文内容。
 *
 * @param {object} agent - agent。
 * @param {number} turn - 轮次编号。
 * @returns {Promise<object>} 轮次记录。
 */
async function readTurnContent(agent, turn) {
  const log = agent?.session?.log
  const events = typeof log?.events === 'function' ? log.events() : log?.events
  const messages = []
  let open = false
  if (!Array.isArray(events)) return { turn, status: 'done', open: false, messages }
  for (const event of events) {
    if (event?.type === 'turn/start' && event.data?.turn === turn) { open = true; continue }
    if (event?.type === 'turn/end' && event.data?.turn === turn) { open = false; continue }
    if (!open) continue
    if (event?.type === 'user/message') messages.push({ role: 'user', content: textOf(event.data?.message?.content ?? event.data?.content) })
    else if (event?.type === 'assistant/message') messages.push({ role: 'assistant', content: textOf(event.data?.message?.content ?? event.data?.content) })
    else if (event?.type === 'tool/result') messages.push({ role: 'tool', content: '' })
  }
  return { turn, status: open ? 'open' : 'done', open, messages }
}

/**
 * 注册上游探测专用预设。
 *
 * 注意：`agents.create` 的 `meta.agentPreset` 只是一条元数据，不会替调用者挂载
 * 预设；探测真正的零提示词基线来自 `runBareProbe` 在子会话 setup 里挂的
 * `complete` 空段。这里的注册只让宿主预设列表里有一项可识别的标签，并给未来
 * 需要「按预设启动」的宿主版本留一个入口；注册失败不影响探测。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {Function} log - 日志。
 * @returns {Promise<{ ok: boolean, reason?: string }>} 注册结果。
 */
export async function registerProbePreset(ctx, log) {
  const registry = safeService(ctx, 'agentPresets')
  if (registry === undefined || typeof registry.register !== 'function') {
    return { ok: false, reason: '宿主没有暴露 agentPresets，无法注册探测预设' }
  }
  try {
    const dispose = await registry.register({
      id: PROBE_PRESET,
      name: '上游探测器',
      description: '只用于 deepseek-plastic-memories 的上游探测：空系统提示词、无工具、无技能、无 AGENTS.md。',
      order: 1001,
      plugins: [
        {
          id: 'persona',
          name: '@deepseek-ai/dsh-persona',
          config: {
            // 空串 + complete：显式撤回所有系统提示词段。不要改成省略 prefix，
            // 那样宿主会回落到内置身份，探测基线就不干净了。
            prefix: '',
            complete: true,
            includeRuntimeContext: false,
          },
        },
        { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' },
      ],
    })
    log('已注册探测预设 ' + PROBE_PRESET)
    return { ok: true, dispose }
  } catch (error) {
    const reason = messageOf(error)
    if (/Duplicate agent preset/i.test(reason)) {
      log('探测预设已存在，复用现有注册：' + PROBE_PRESET)
      return { ok: true, alreadyPresent: true }
    }
    log('注册探测预设失败：' + reason)
    return { ok: false, reason }
  }
}

/**
 * 取一个 agent 的工作区。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {object} agent - agent。
 * @returns {string} 工作区。
 */
function workspaceOfAgent(ctx, agent) {
  const workingDirectory = safeService(ctx, 'workingDirectory')
  try {
    if (typeof workingDirectory?.get === 'function' && agent?.session !== undefined) {
      const value = workingDirectory.get(agent.session)
      if (typeof value === 'string' && value !== '') return value
    }
  } catch {
    // 继续尝试下一个来源。
  }
  const cwd = agent?.session?.meta?.cwd
    ?? agent?.session?.header?.cwd
    ?? agent?.cwd
    ?? agent?.options?.cwd
  if (typeof cwd === 'string' && cwd !== '') return cwd
  throw new Error('无法解析 agent 的工作区')
}

/**
 * 注册生成器专用预设。
 *
 * 隔离不能只靠 meta.agentPreset 里写个名字——宿主必须先真的认得这个预设，否则
 * 创建出来的子会话仍会落到默认组合上，把主会话的插件、技能、提示词一起继承走。
 *
 * 这里注册一个最小组合：只有 harness 运行一个 agent 所必需的核心件，没有任何
 * 用户插件、没有技能提供者、没有项目记忆。注册失败就如实报错，不假装隔离成功。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {Function} log - 日志。
 * @param {object} [spec] - 预设文案与 id；默认就是便签生成器那一套。
 * @returns {Promise<{ ok: boolean, reason?: string }>} 注册结果。
 */
export async function registerGeneratorPreset(ctx, log, spec = {}) {
  const id = typeof spec.id === 'string' && spec.id !== '' ? spec.id : GENERATOR_PRESET
  const name = typeof spec.name === 'string' && spec.name !== '' ? spec.name : '记忆生成器'
  const description = typeof spec.description === 'string' && spec.description !== ''
    ? spec.description
    : '只用于 deepseek-plastic-memories 的后台便签生成：无工具、无技能、无项目记忆。'
  const order = Number.isInteger(spec.order) ? spec.order : 1000
  const prefix = typeof spec.prefix === 'string' && spec.prefix !== ''
    ? spec.prefix
    : '你是一个记忆提炼器。你不使用任何工具，只输出 JSON。'
  const registry = safeService(ctx, 'agentPresets')
  if (registry === undefined || typeof registry.register !== 'function') {
    return { ok: false, reason: '宿主没有暴露 agentPresets，无法注册隔离预设' }
  }
  try {
    const dispose = await registry.register({
      id,
      name,
      description,
      order,
      plugins: [
        // 一个 agent 跑起来所必需的核心件。刻意不含：技能提供者、记忆注入、
        // 项目记忆、以及任何用户插件——那些正是要被隔在外面的东西。
        // 每一行都必须带 name：dsh-agent-preset-registry/lib/index.js:21 要求一个
        // 非空 name 字符串，只有 id 的行是非法的。旧版写裸 id，宿主装不上插件，
        // 子会话于是只有 turn/start 与 turn/end、没有 assistant/message，自检报
        // 「子会话没有产生文本」。组合仍保持最小：人设 + 默认模型，不带工具、
        // 技能提供者、记忆注入或任何用户插件。
        {
          id: 'persona',
          name: '@deepseek-ai/dsh-persona',
          config: {
            prefix,
            complete: true,
            includeRuntimeContext: false,
          },
        },
        { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model' },
      ],
    })
    log('已注册生成器预设 ' + id)
    return { ok: true, dispose }
  } catch (error) {
    const reason = messageOf(error)
    // 宿主在 id 已存在时直接抛 "Duplicate agent preset: <id>"
    // （dsh-agent-preset-registry/lib/index.js:494），并且不提供查询接口。热重载时上一次
    // 注册的预设仍在注册表里，第二次注册必然撞上。这不代表隔离不可用：同名同内容的
    // 预设确实已经在场，所以按可用处理，并用 alreadyPresent 如实留下重名这件事。
    if (/Duplicate agent preset/i.test(reason)) {
      log('生成器预设已存在，复用现有注册：' + id)
      return { ok: true, alreadyPresent: true }
    }
    log('注册生成器预设失败：' + reason)
    return { ok: false, reason }
  }
}

/**
 * 注册标签子会话的预设。
 *
 * 与便签生成器同构，只是人设换成「对话标注器」：它不写记忆，只把几轮对话收成
 * 标签。单独一个 id 而不是复用生成器，是为了让两边的提示词与人设各自演进。
 *
 * @param {object} ctx - 宿主上下文。
 * @param {Function} log - 日志。
 * @returns {Promise<{ ok: boolean, reason?: string }>} 注册结果。
 */
export async function registerLabelerPreset(ctx, log) {
  return registerGeneratorPreset(ctx, log, {
    id: LABELER_PRESET,
    name: '对话标注器',
    description: '只用于 deepseek-plastic-memories 的历史标签：无工具、无技能、无项目记忆。',
    order: 1002,
    prefix: '你是一个对话标注器。你不使用任何工具，只输出 JSON。',
  })
}
