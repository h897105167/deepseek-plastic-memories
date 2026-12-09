/**
 * Bounded code collection and symbol indexing for project memory.
 *
 * The rule that shapes this module: never walk an unbounded tree and never ship
 * a file the user did not allow. A repository can be a gigabyte with a `.env` in
 * it, so collection starts from an explicit scope, applies hard budgets, and
 * refuses credential-shaped and binary files by name and by content sniff.
 *
 * Collected source is data. It is bundled into a prompt as text between markers,
 * never executed and never treated as instructions.
 *
 * @module deepseek-plastic-memories/code
 */

import { open, readdir, realpath, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { isInside } from './project.mjs'

/**
 * Directory names never descended into.
 *
 * `.plame` is here as well as in the walk: the project memory directory holds
 * notes about the code, and feeding those back into a code summary would let a
 * summary quote itself.
 */
export const EXCLUDED_DIRS = Object.freeze([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode',
  '.plame',
])

/**
 * File names that never leave the machine.
 *
 * A pattern match on the name catches the common shapes; the content sniff below
 * catches a credential pasted into a file with an innocent name.
 */
export const SECRET_PATTERNS = Object.freeze([
  /(^|[._-])env(\.|$)/i, /\.pem$/i, /\.key$/i, /\.p12$/i, /\.pfx$/i, /\.jks$/i,
  /(^|[._-])id_(rsa|dsa|ecdsa|ed25519)/i, /\.pgp$/i, /\.gpg$/i,
  /(secret|credential|password|passwd|token|apikey|api[_-]key)/i,
  /^\.npmrc$/i, /^\.netrc$/i, /^\.git-credentials$/i,
])

/** Extensions treated as source worth indexing. */
export const SOURCE_EXTENSIONS = Object.freeze([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.css', '.html',
  '.py', '.rs', '.go', '.java', '.kt', '.c', '.h', '.cpp', '.hpp', '.rb', '.php',
  '.sh', '.ps1', '.yml', '.yaml', '.toml', '.sql',
])

/**
 * Decide whether a file name is disqualified by name alone.
 *
 * @param {string} name - base file name.
 * @returns {boolean} whether the file must be skipped.
 */
export function isSecretName(name) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(name))
}

/**
 * Decide whether a file is plausibly text worth reading by extension.
 *
 * @param {string} name - base file name.
 * @returns {boolean} whether the extension is on the list.
 */
export function isSourceName(name) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  return SOURCE_EXTENSIONS.includes(name.slice(dot).toLowerCase())
}

const EXCLUDED_LOWER = new Set(EXCLUDED_DIRS.map((name) => name.toLowerCase()))

/**
 * 判断相对路径的任意一段是否落在不进入的目录里。
 *
 * Windows 的文件系统大小写不敏感，别名还可以把 `.plame` 藏在 `src` 下，
 * 所以只按请求路径的最后一段判断不够；这里按整条词法路径逐段检查。
 *
 * @param {string} rel - 工作区相对路径。
 * @returns {boolean} 是否包含被排除的目录段。
 */
function hasExcludedSegment(rel) {
  return String(rel ?? '')
    .split(/[\\/]+/)
    .filter((part) => part !== '' && part !== '.')
    .some((part) => EXCLUDED_LOWER.has(part.toLowerCase()))
}

/**
 * Detect binary or credential-shaped content in the first block of a file.
 *
 * A NUL byte in the head is the cheap binary tell. The credential heuristics look
 * for the assignment shapes real secrets take; a false positive only costs one
 * skipped file, while a false negative leaks a key into a prompt.
 *
 * @param {Buffer} buffer - file head.
 * @returns {string|null} a reason when the file must be skipped, else null.
 */
export function sniffUnsafe(buffer) {
  const head = buffer.subarray(0, Math.min(buffer.length, 4096))
  if (head.includes(0)) return 'binary content'
  const text = head.toString('utf8')
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) return 'private key block'
  if (/\bAKIA[0-9A-Z]{16}\b/.test(text)) return 'aws access key'
  if (/\bgh[pousr]_[A-Za-z0-9]{16,}\b/.test(text)) return 'github token'
  if (/\bsk-[A-Za-z0-9]{20,}\b/.test(text)) return 'api secret key'
  if (/(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['\"][^'\"]{8,}['\"]/i.test(text)) return 'credential assignment'
  return null
}

/**
 * Walk a bounded scope and collect readable source files.
 *
 * Budgets are enforced while walking, not after: the first `maxFiles` accepted
 * files win, and the walk stops descending once the budget is spent. That is the
 * difference between 'bounded collection' and 'collect everything then trim'.
 *
 * @param {object} input
 * @param {string} input.workspaceRoot - absolute workspace root.
 * @param {string[]} [input.include] - workspace-relative directories or files.
 * @param {number} [input.maxFiles] - file budget.
 * @param {number} [input.maxBytesPerFile] - per-file byte budget.
 * @param {number} [input.maxTotalBytes] - overall byte budget.
 * @param {string[]} [input.ignore] - extra path fragments to skip.
 * @returns {Promise<{ files: object[], skipped: object[], truncated: boolean }>}
 */
export async function collectCode({
  workspaceRoot,
  include = [],
  ignore = [],
  maxFiles = 40,
  maxBytesPerFile = 20000,
  maxTotalBytes = 250000,
}) {
  const files = []
  const skipped = []
  let total = 0
  let truncated = false

  const roots = include.length > 0 ? include : ['.']
  const queue = []
  let realRoot = workspaceRoot
  try {
    realRoot = await realpath(workspaceRoot)
  } catch { /* 根不存在时后面的 stat 会逐个报 unreadable */ }
  for (const root of roots) {
    const path = join(workspaceRoot, root)
    if (!isInside(workspaceRoot, path)) { skipped.push({ path: root, reason: 'outside workspace' }); continue }
    if (hasExcludedSegment(relative(workspaceRoot, path))) {
      skipped.push({ path: root, reason: 'excluded directory' })
      continue
    }
    queue.push(path)
  }

  while (queue.length > 0) {
    if (files.length >= maxFiles || total >= maxTotalBytes) { truncated = true; break }
    const path = queue.shift()
    // 入口的词法包含检查挡不住符号链接 / 目录联接：解析真实路径后再看一次，
    // 工作区里指向外部的别名不能把外部源码带进提示词或索引。
    let resolved
    try {
      resolved = await realpath(path)
    } catch {
      skipped.push({ path: relative(workspaceRoot, path), reason: 'unreadable' })
      continue
    }
    if (!isInside(realRoot, resolved)) {
      skipped.push({ path: relative(workspaceRoot, path), reason: 'outside workspace' })
      continue
    }
    const realRel = relative(realRoot, resolved)
    const realName = resolved.split(sep).pop() ?? ''
    if (hasExcludedSegment(realRel)) {
      skipped.push({ path: relative(workspaceRoot, path), reason: 'excluded directory' })
      continue
    }
    let info
    try {
      info = await stat(resolved)
    } catch {
      skipped.push({ path: relative(workspaceRoot, path), reason: 'unreadable' })
      continue
    }
    if (info.isDirectory()) {
      const name = path.split(sep).pop() ?? ''
      if (EXCLUDED_DIRS.includes(name)) continue
      let entries
      try {
        entries = await readdir(resolved)
      } catch {
        skipped.push({ path: relative(workspaceRoot, path), reason: 'unreadable directory' })
        continue
      }
      for (const entry of entries.sort()) queue.push(join(path, entry))
      continue
    }
    if (!info.isFile()) continue

    const name = path.split(sep).pop() ?? ''
    const rel = relative(workspaceRoot, path)
    // 用户指定的忽略片段：按包含匹配，让 codeScope.ignore 真的生效。
    const relPosix = rel.split(sep).join('/')
    if (ignore.some((fragment) => fragment !== '' && relPosix.includes(fragment))) {
      skipped.push({ path: rel, reason: 'ignored by scope' })
      continue
    }
    if (isSecretName(name)) { skipped.push({ path: rel, reason: 'credential name' }); continue }
    if (isSecretName(realName)) { skipped.push({ path: rel, reason: 'credential target' }); continue }
    if (!isSourceName(name) || !isSourceName(realName)) { skipped.push({ path: rel, reason: 'not source' }); continue }
    if (info.size > maxBytesPerFile) { skipped.push({ path: rel, reason: 'over size budget' }); continue }

    let buffer
    let handle
    try {
      handle = await open(resolved, 'r')
      const opened = await handle.stat()
      if (!opened.isFile() || opened.size > maxBytesPerFile
        || opened.dev !== info.dev || opened.ino !== info.ino) {
        skipped.push({ path: rel, reason: 'changed while reading' })
        continue
      }
      // 打开后再次核对真实路径，降低校验与读取之间被替换的窗口。
      const check = await realpath(resolved)
      if (check !== resolved) {
        skipped.push({ path: rel, reason: 'changed while reading' })
        continue
      }
      buffer = await handle.readFile()
    } catch {
      skipped.push({ path: rel, reason: 'unreadable' })
      continue
    } finally {
      if (handle !== undefined) await handle.close().catch(() => {})
    }
    const unsafe = sniffUnsafe(buffer)
    if (unsafe !== null) { skipped.push({ path: rel, reason: unsafe }); continue }

    const text = buffer.toString('utf8')
    if (total + text.length > maxTotalBytes) { truncated = true; break }
    total += text.length
    files.push({ path: rel, text, bytes: text.length })
  }

  return { files, skipped, truncated }
}

/** Matchers for the symbols an index records, by file extension. */
const SYMBOL_RULES = Object.freeze([
  { extensions: ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'], pattern: /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/ },
  { extensions: ['.rs'], pattern: /^\s*(?:pub\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+([A-Za-z_]\w*)/ },
  { extensions: ['.py'], pattern: /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/ },
  { extensions: ['.go'], pattern: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/ },
  { extensions: ['.java', '.kt'], pattern: /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?(?:class|interface|fun|void|[A-Z]\w*)\s+([A-Za-z_]\w*)/ },
])

/**
 * Extract one symbol per matching declaration line.
 *
 * The index is intentionally shallow: a path, a symbol and a line number are
 * enough for the panel to jump to a place, and trying to be a real parser would
 * be a much larger promise than the feature needs.
 *
 * @param {string} path - workspace-relative path.
 * @param {string} text - file content.
 * @param {number} [maxSymbols] - cap per file.
 * @returns {object[]} symbols with 1-based line numbers.
 */
export function extractSymbols(path, text, maxSymbols = 200) {
  const dot = path.lastIndexOf('.')
  const extension = dot < 0 ? '' : path.slice(dot).toLowerCase()
  const rules = SYMBOL_RULES.filter((rule) => rule.extensions.includes(extension))
  if (rules.length === 0) return []
  const out = []
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length && out.length < maxSymbols; index += 1) {
    const line = lines[index]
    for (const rule of rules) {
      const match = rule.pattern.exec(line)
      if (match !== null) {
        out.push({ path, symbol: match[1], line: index + 1 })
        break
      }
    }
  }
  return out
}

/**
 * 代码注释里指向项目便签的标记。
 *
 * 只认注释前缀，避免把普通字符串里的同名文本当成反向引用。支持的形态：
 * `// plame-note:pnote_1`、`# plame-note:...`、`/* plame-note:... *\/`、
 * `<!-- plame-note:... -->`、`-- plame-note:...`、`; plame-note:...`。
 */
const NOTE_LINK_PATTERN = /(?:\/\/|#|\/\*|\*|<!--|--|;)\s*plame-note:([A-Za-z0-9_-]+)/g

/**
 * 扫描一份文本里的反向引用。
 *
 * @param {string} path - 工作区相对路径。
 * @param {string} text - 文件正文。
 * @returns {object[]} `{ path, line, noteId }`。
 */
export function extractNoteLinks(path, text) {
  const out = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    NOTE_LINK_PATTERN.lastIndex = 0
    let match = NOTE_LINK_PATTERN.exec(lines[index])
    while (match !== null) {
      out.push({ path, line: index + 1, noteId: match[1] })
      if (match.index === NOTE_LINK_PATTERN.lastIndex) NOTE_LINK_PATTERN.lastIndex += 1
      match = NOTE_LINK_PATTERN.exec(lines[index])
    }
  }
  return out
}

/**
 * Build an index document from collected files.
 *
 * Each file records a content revision so a change can be detected later, and
 * each symbol records its relative path and line. A file that moved is diagnosed
 * by the reader, not by this function.
 *
 * @param {object[]} files - collected files.
 * @returns {object} the index document.
 */
export function buildIndex(files) {
  const entries = []
  const noteLinks = []
  for (const file of files) {
    const links = extractNoteLinks(file.path, file.text)
    noteLinks.push(...links)
    entries.push({
      path: file.path,
      revision: revisionOfText(file.text),
      bytes: file.bytes,
      symbols: extractSymbols(file.path, file.text),
      noteLinks: links.map((link) => ({ line: link.line, noteId: link.noteId })),
    })
  }
  return { schemaVersion: 1, generatedAt: Date.now(), entries, noteLinks }
}

/**
 * Derive a revision tag from text, mirroring the store's token.
 *
 * @param {string} text - file content.
 * @returns {string} revision tag.
 */
export function revisionOfText(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

/**
 * Compare an index against the current files and report what became stale.
 *
 * The panel needs to say *why* an index entry is stale - the file vanished, its
 * content changed - because 'index broken' alone gives the user nothing to do.
 * 反向引用另外报告两类：注释指向了不存在的便签（dangling），以及行号已经
 * 超出文件末尾（broken）。
 *
 * @param {object} index - the stored index document.
 * @param {object[]} files - freshly collected files.
 * @param {{ noteIds?: string[] }} [options] - 现有便签 id，用于检查悬空引用。
 * @returns {{ stale: object[], missing: object[], dangling: object[], broken: object[] }}
 */
export function diagnoseIndex(index, files, { noteIds = [] } = {}) {
  const current = new Map(files.map((file) => [file.path, file]))
  const stale = []
  const missing = []
  for (const entry of index.entries ?? []) {
    const fresh = current.get(entry.path)
    if (fresh === undefined) {
      missing.push({ path: entry.path, reason: '文件已移动或删除' })
      continue
    }
    if (revisionOfText(fresh.text) !== entry.revision) {
      stale.push({ path: entry.path, reason: '文件内容已变更' })
    }
  }

  const known = new Set(noteIds)
  const dangling = []
  const broken = []
  const links = Array.isArray(index.noteLinks) && index.noteLinks.length > 0
    ? index.noteLinks
    : (index.entries ?? []).flatMap((entry) => (entry.noteLinks ?? []).map((link) => ({ path: entry.path, ...link })))
  for (const link of links) {
    if (!known.has(link.noteId)) {
      dangling.push({ path: link.path, line: link.line, noteId: link.noteId, reason: '便签不存在' })
      continue
    }
    const fresh = current.get(link.path)
    if (fresh === undefined) continue
    const total = fresh.text.split(/\r?\n/).length
    if (link.line > total) {
      broken.push({ path: link.path, line: link.line, noteId: link.noteId, reason: '行号超出文件末尾' })
    }
  }
  return { stale, missing, dangling, broken }
}
