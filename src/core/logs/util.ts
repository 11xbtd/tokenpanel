import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { numberValue } from '../util/json'

export { numberValue }

export const MAX_LOG_FILE_BYTES = 80 * 1024 * 1024

export function hashId(...parts: Array<string | number | undefined>): string {
  return createHash('sha1').update(parts.filter((part) => part !== undefined).join('|')).digest('hex').slice(0, 20)
}

export function displayPath(value: string): string {
  const home = os.homedir()
  return value.startsWith(home) ? `~${value.slice(home.length)}` : value
}

export function timestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim()
    if (/^\d+$/.test(text)) return timestampMs(Number(text))
    const parsed = Date.parse(text)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

export function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value))
}

export async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory()
  } catch {
    return false
  }
}

export async function statFile(file: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const stat = await fs.stat(file)
    if (!stat.isFile()) return null
    return { size: stat.size, mtimeMs: stat.mtimeMs }
  } catch {
    return null
  }
}

/**
 * SQLite 的新行先落在 -wal 里，主库文件的大小与时间都不变；
 * 只看主库会把新记录当缓存命中跳过，所以把 WAL 一起算进指纹。
 */
export async function statSqliteFile(file: string): Promise<{ size: number; mtimeMs: number } | null> {
  const stat = await statFile(file)
  if (!stat) return null
  const wal = await statFile(`${file}-wal`)
  return {
    size: stat.size + (wal?.size ?? 0),
    mtimeMs: Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0),
  }
}

export async function readJsonFile<T>(file: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    if (!raw.trim()) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export async function readJsonLines(file: string): Promise<unknown[]> {
  const raw = await fs.readFile(file, 'utf8')
  const items: unknown[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      items.push(JSON.parse(trimmed))
    } catch {
      // 日志里可能存在被截断的尾部，跳过坏行
    }
  }
  return items
}

export async function listDirs(root: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name))
  } catch {
    return []
  }
}

/**
 * 追加扫描根目录规范化：用户既可以填 Claude 的 `~/.claude` 根目录，
 * 也可以直接填 `.../projects` 子目录；返回去重后的实际子目录列表。
 */
export async function expandExtraRoots(extraRoots: string[] | undefined, subDir: string): Promise<string[]> {
  if (!extraRoots || extraRoots.length === 0) return []
  const out = new Set<string>()
  for (const raw of extraRoots) {
    const root = raw.trim()
    if (!root) continue
    const direct = path.basename(path.resolve(root)).toLowerCase() === subDir.toLowerCase()
    const candidate = direct ? path.resolve(root) : path.join(path.resolve(root), subDir)
    if (await exists(candidate)) out.add(candidate)
    else if (await exists(path.resolve(root))) out.add(path.resolve(root))
  }
  return [...out]
}

export function projectBasename(value?: string): string | undefined {
  if (!value) return undefined
  const clean = value.replace(/[\\/]+$/, '')
  const base = path.basename(clean) || path.win32.basename(clean)
  return base ? base.slice(0, 80) : undefined
}

/** 从 JSONL 文件向上找最近的 settings.json 读取 ANTHROPIC_BASE_URL（缓存结果，避免每行读盘）。 */
const baseUrlCache = new Map<string, { mtimeMs: number; value?: string }>()
export async function readAncestorClaudeBaseUrl(filePath: string): Promise<string | undefined> {
  let dir = path.dirname(filePath)
  for (let i = 0; i < 8; i += 1) {
    const settingsFile = path.join(dir, 'settings.json')
    const stat = await statFile(settingsFile)
    if (stat) {
      const cached = baseUrlCache.get(settingsFile)
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.value
      const data = await readJsonFile<Record<string, any>>(settingsFile)
      const value = typeof data?.env?.ANTHROPIC_BASE_URL === 'string' ? data.env.ANTHROPIC_BASE_URL.trim() : undefined
      baseUrlCache.set(settingsFile, { mtimeMs: stat.mtimeMs, value })
      return value
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

const tomlBaseUrlCache = new Map<string, { mtimeMs: number; value?: string }>()
export async function readAncestorCodexBaseUrl(filePath: string): Promise<string | undefined> {
  let dir = path.dirname(filePath)
  for (let i = 0; i < 8; i += 1) {
    const configFile = path.join(dir, 'config.toml')
    const stat = await statFile(configFile)
    if (stat) {
      const cached = tomlBaseUrlCache.get(configFile)
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.value
      try {
        const raw = await fs.readFile(configFile, 'utf8')
        const value = /^\s*base_url\s*=\s*["']([^"']+)["']/m.exec(raw)?.[1]?.trim()
        tomlBaseUrlCache.set(configFile, { mtimeMs: stat.mtimeMs, value })
        return value
      } catch {
        return undefined
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export async function listFiles(root: string, predicate: (name: string) => boolean, depth = 4): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, remaining: number) => {
    if (remaining < 0) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, remaining - 1)
      } else if (predicate(entry.name)) {
        found.push(full)
      }
    }
  }
  await walk(root, depth)
  return found
}

export function windowsAppData(): string {
  return process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
}

export function ascii(value: string): string {
  return value.replace(/[^\x20-\x7E]/g, '').trim() || 'unknown'
}
