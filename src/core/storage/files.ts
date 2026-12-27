import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const fileQueues = new Map<string, Promise<void>>()
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 15_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function serializeInProcess<T>(file: string, task: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(file) ?? Promise.resolve()
  const result = previous.then(task, task)
  const settled = result.then(
    () => undefined,
    () => undefined,
  )
  fileQueues.set(file, settled)
  void settled.then(() => {
    if (fileQueues.get(file) === settled) fileQueues.delete(file)
  })
  return result
}

async function isStaleLock(lockPath: string, raw: string, mtimeMs: number): Promise<boolean> {
  if (Date.now() - mtimeMs > LOCK_STALE_MS) return true
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; host?: unknown }
    if (typeof parsed.pid !== 'number' || typeof parsed.host !== 'string') return false
    if (parsed.host !== os.hostname()) return false
    try {
      process.kill(parsed.pid, 0)
      return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
  } catch {
    // 内容还没写完的锁不要立刻判死，交给 mtime 超时兜底。
    return false
  }
}

/**
 * 跨进程排他锁：uTools preload 与浏览器服务可能同时写同一个数据目录，
 * 进程内 Promise 队列挡不住它们，因此再叠一层 `<file>.lock` 原子创建锁。
 */
export async function withFileLock<T>(file: string, task: () => Promise<T>): Promise<T> {
  const lockPath = `${file}.lock`
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const token = `${process.pid}-${randomUUID()}`
  const deadline = Date.now() + LOCK_WAIT_MS
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined

  while (!handle) {
    try {
      handle = await fs.open(lockPath, 'wx')
      await handle.writeFile(JSON.stringify({ token, pid: process.pid, host: os.hostname(), at: Date.now() }), 'utf8')
      await handle.close()
      handle = undefined
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (handle) {
        await handle.close().catch(() => undefined)
        await fs.rm(lockPath, { force: true }).catch(() => undefined)
        handle = undefined
      }
      if (code !== 'EEXIST') throw error
      try {
        const [raw, stat] = await Promise.all([fs.readFile(lockPath, 'utf8'), fs.stat(lockPath)])
        if (await isStaleLock(lockPath, raw, stat.mtimeMs)) {
          const nowRaw = await fs.readFile(lockPath, 'utf8').catch(() => undefined)
          if (nowRaw === raw) await fs.rm(lockPath, { force: true }).catch(() => undefined)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() > deadline) throw new Error(`等待文件锁超时：${path.basename(lockPath)}`)
      await sleep(20 + Math.floor(Math.random() * 25))
    }
  }

  try {
    return await task()
  } finally {
    try {
      const current = await fs.readFile(lockPath, 'utf8')
      if (current.includes(token)) await fs.rm(lockPath, { force: true })
    } catch {
      // 锁已不存在时无需处理
    }
  }
}

/** 进程内串行 + 跨进程锁；回调里只能用 *Unlocked 原语，不能再次锁同一文件。 */
export function serializeFile<T>(file: string, task: () => Promise<T>): Promise<T> {
  return serializeInProcess(file, () => withFileLock(file, task))
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    if (!raw.trim()) return fallback
    return JSON.parse(raw) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeFileAtomicUnlocked(file: string, body: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await fs.writeFile(tmp, body, 'utf8')
  try {
    // Windows 上杀软/其他进程短暂占用句柄会报 EPERM/EBUSY；先重试而不是删原文件。
    let lastError: unknown
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await fs.rename(tmp, file)
        return
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'EEXIST') throw error
        await sleep(25 * (attempt + 1))
      }
    }
    throw lastError
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
  }
}

export function writeJsonAtomicUnlocked(file: string, value: unknown): Promise<void> {
  return writeFileAtomicUnlocked(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  return serializeFile(file, () => writeJsonAtomicUnlocked(file, value))
}

export async function readNdjson<T>(file: string): Promise<{ items: T[]; skipped: number }> {
  let raw = ''
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], skipped: 0 }
    throw error
  }
  const items: T[] = []
  let skipped = 0
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      items.push(JSON.parse(trimmed) as T)
    } catch {
      skipped++
    }
  }
  return { items, skipped }
}

export async function appendNdjsonUnlocked(file: string, items: unknown[]): Promise<void> {
  if (items.length === 0) return
  await fs.mkdir(path.dirname(file), { recursive: true })
  const body = items.map((item) => JSON.stringify(item)).join('\n') + '\n'
  await fs.appendFile(file, body, 'utf8')
}

export function appendNdjson(file: string, items: unknown[]): Promise<void> {
  if (items.length === 0) return Promise.resolve()
  return serializeFile(file, () => appendNdjsonUnlocked(file, items))
}

export async function writeNdjsonUnlocked(file: string, items: unknown[]): Promise<void> {
  const body = items.map((item) => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '')
  await writeFileAtomicUnlocked(file, body)
}

export function writeNdjson(file: string, items: unknown[]): Promise<void> {
  return serializeFile(file, () => writeNdjsonUnlocked(file, items))
}
