/**
 * Durable store for the global memory library.
 *
 * The file is ordinary JSON with a schema version, written through a temporary
 * file and a rename so a crash mid-write cannot leave half a document. Two
 * writers are serialized by a lock file, and every write re-reads the file first
 * so an edit made elsewhere (another window, an external editor) is detected and
 * reported instead of being overwritten.
 *
 * @module deepseek-plastic-memories/store
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { emptyState, normalizeState } from './model.mjs'

/**
 * Error raised when the in-memory state is older than the file on disk.
 *
 * It carries the loaded state so the caller can show a conflict instead of
 * losing the other writer's work, and the revision so the panel can retry.
 */
export class ConflictError extends Error {
  constructor(message, { expectedRevision, actualRevision, current }) {
    super(message)
    this.name = 'ConflictError'
    this.expectedRevision = expectedRevision
    this.actualRevision = actualRevision
    this.current = current
  }
}

/**
 * Error raised when the file exists but cannot be understood.
 *
 * A corrupt file is never silently replaced: the raw bytes are preserved beside
 * it so the user can recover anything the repair pass dropped.
 */
export class CorruptError extends Error {
  constructor(message, { path, preservedTo, raw }) {
    super(message)
    this.name = 'CorruptError'
    this.path = path
    this.preservedTo = preservedTo
    this.raw = raw
  }
}

/**
 * Ensure a directory exists.
 *
 * @param {string} path - directory path.
 * @returns {Promise<void>}
 */
async function ensureDir(path) {
  await mkdir(path, { recursive: true })
}

/**
 * Write a file atomically: temp file in the same directory, then rename.
 *
 * The rename is the commit point, so a reader never observes a partial document
 * even if the process dies mid-write. The temp name carries the pid so two
 * writers cannot collide on it.
 *
 * @param {string} path - destination.
 * @param {string} text - content.
 * @returns {Promise<void>}
 */
export async function writeAtomic(path, text) {
  await ensureDir(dirname(path))
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, text, 'utf8')
  try {
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

/**
 * Read a file, returning null when it does not exist.
 *
 * @param {string} path - file path.
 * @returns {Promise<string|null>} the content or null.
 */
async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * 文件的「指纹」：inode、大小、修改时间、状态变更时间。
 *
 * 判断「磁盘上还是不是缓存读的那一份」用不着把文件再读一遍。原子写是先写临时
 * 文件再改名，替换之后 inode 就变了；原地编辑则 mtime / ctime 必变。四样任一
 * 不同就是另一份文件。文件不存在时返回 null。
 *
 * @param {string} path - 文件路径。
 * @returns {Promise<string|null>} 指纹；文件不存在时为 null。
 */
export async function fileStamp(path) {
  try {
    const info = await stat(path, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Load and normalize the state file.
 *
 * A missing file yields a fresh state with the initial mode already created. A
 * file that is not valid JSON is preserved under a timestamped name and reported,
 * because the alternative - starting over on top of it - is how user data dies.
 *
 * @param {string} path - state file path.
 * @param {object} [options]
 * @param {number} [options.now] - timestamp for a fresh state.
 * @returns {Promise<{ state: object, revision: string, repairs: string[], existed: boolean, stamp: string|null }>}
 */
export async function loadState(path, { now = Date.now() } = {}) {
  const text = await readIfExists(path)
  if (text === null) {
    return { state: emptyState({ now }), revision: '', repairs: [], existed: false, stamp: null }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    const preservedTo = `${path}.corrupt-${now}`
    await writeAtomic(preservedTo, text)
    throw new CorruptError('memory store is not valid JSON', { path, preservedTo, raw: text })
  }
  const { state, repairs } = normalizeState(parsed, { now })
  // 指纹在读完之后取：若此刻别的进程恰好写了一笔，指纹是新的、状态是旧的，下一次
  // 比对会判成「变了」再读一遍——错的方向是「多读一次」，不是「守着旧的不放」。
  return { state, revision: revisionOf(text), repairs, existed: true, stamp: await fileStamp(path) }
}

/**
 * Derive a cheap change token from file content.
 *
 * A full content hash is unnecessary: the guard only has to notice that the file
 * changed between read and write, and equality of a short digest has the same
 * practical effect at a fraction of the cost on every save.
 *
 * @param {string} text - file content.
 * @returns {string} revision tag.
 */
/**
 * 把状态序列化成「落盘用的那一种」文本。
 *
 * 版本号必须由同一份序列化产生：如果写盘用 pretty+换行、比较时用紧凑 JSON，
 * 同一个状态就会算出两个不同版本，于是每次带版本的写入都被判成冲突。
 *
 * @param {object} state - 状态。
 * @returns {string} 与 {@link writeAtomic} 落盘内容完全一致的文本。
 */
export function serializeState(state) {
  return `${JSON.stringify(state, null, 2)}\n`
}

export function revisionOf(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`
}

/**
 * Serialize one mutation of the state file.
 *
 * Everything happens inside a lock file so two concurrent panel actions cannot
 * interleave read-modify-write. The mutation receives the freshly loaded state
 * and its return value is passed back to the caller, which is how a note create
 * can hand the new record straight to the UI.
 *
 * @param {string} path - state file path.
 * @param {(state: object) => unknown} mutate - mutate in place, return a result.
 * @param {object} [options]
 * @param {string} [options.expectedRevision] - guard against a stale panel.
 * @param {object} [options.seed] - state to adopt when no file exists yet.
 * @param {number} [options.now] - timestamp.
 * @returns {Promise<{ result: unknown, state: object, revision: string, stamp: string|null }>}
 */
export async function mutateState(path, mutate, { expectedRevision, seed, now = Date.now() } = {}) {
  await ensureDir(dirname(path))
  const lockPath = `${path}.lock`
  const release = await acquireLock(lockPath)
  try {
    const loaded = await loadState(path, { now })
    // A caller that already holds a state (the plugin primes one at startup) hands
    // it in as `seed`. Without this, the first write would build a second state and
    // every id the caller had already published would stop existing.
    if (!loaded.existed && seed !== undefined) {
      loaded.state = seed
      loaded.revision = ''
    }
    if (expectedRevision !== undefined && loaded.existed && loaded.revision !== expectedRevision) {
      throw new ConflictError('memory store changed since it was read', {
        expectedRevision,
        actualRevision: loaded.revision,
        current: loaded.state,
      })
    }
    const result = mutate(loaded.state)
    const text = serializeState(loaded.state)
    await writeAtomic(path, text)
    // 指纹在锁内取：锁外此刻再有写入，拿到的就是别人的指纹，缓存会被当成新鲜的。
    return { result, state: loaded.state, revision: revisionOf(text), stamp: await fileStamp(path) }
  } finally {
    await release()
  }
}

/**
 * Take an exclusive lock, waiting briefly for a competing writer.
 *
 * A lock left behind by a dead process would block the file forever, so a lock
 * older than the stale timeout is broken. The window is short because the work
 * under the lock is a single JSON write.
 *
 * @param {string} lockPath - lock file path.
 * @param {object} [options]
 * @param {number} [options.timeoutMs] - total wait before giving up.
 * @param {number} [options.staleMs] - age at which an existing lock is broken.
 * @returns {Promise<() => Promise<void>>} the release function.
 */
export async function acquireLock(lockPath, { timeoutMs = 2000, staleMs = 15000 } = {}) {
  const started = Date.now()
  for (;;) {
    try {
      await writeFile(lockPath, String(process.pid), { flag: 'wx' })
      return async () => { await rm(lockPath, { force: true }) }
    } catch (error) {
      if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > staleMs) {
          await rm(lockPath, { force: true })
          continue
        }
      } catch {
        continue
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`memory store is locked: ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
}

/**
 * Store a small side file such as the delivery ledger.
 *
 * @param {string} path - file path.
 * @param {unknown} value - JSON-serializable value.
 * @returns {Promise<void>}
 */
export async function writeSideFile(path, value) {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Read a side file, tolerating absence and corruption.
 *
 * The ledger and the generation queue are conveniences: losing one must never
 * stop the plugin from loading, so a bad file reads as empty rather than throwing.
 *
 * @param {string} path - file path.
 * @returns {Promise<unknown>} parsed value, or null.
 */
export async function readSideFile(path) {
  const text = await readIfExists(path)
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Path of the state file inside a data directory.
 *
 * @param {string} dataDir - the plugin's data directory.
 * @returns {string} the state file path.
 */
export function statePath(dataDir) {
  return join(dataDir, 'memories.json')
}
