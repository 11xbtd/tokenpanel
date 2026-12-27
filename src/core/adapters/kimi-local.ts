import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

interface JwtMeta {
  token: string
  expMs: number
}

function decodePayload(jwt: string): Record<string, unknown> | undefined {
  try {
    const part = jwt.split('.')[1]
    if (!part) return undefined
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export function kimiDesktopLevelDbDirs(): string[] {
  if (process.env.KIMI_DESKTOP_LEVELDB) return [process.env.KIMI_DESKTOP_LEVELDB]
  const dirs: string[] = []
  if (process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, 'kimi-desktop', 'Local Storage', 'leveldb'))
    dirs.push(path.join(process.env.APPDATA, 'Kimi', 'Local Storage', 'leveldb'))
  }
  dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'kimi-desktop', 'Local Storage', 'leveldb'))
  dirs.push(path.join(os.homedir(), '.config', 'kimi-desktop', 'Local Storage', 'leveldb'))
  return [...new Set(dirs)]
}

/**
 * 从 Kimi 桌面版 Local Storage (LevelDB) 只读提取当前未过期的 access token（按过期时间从近到远排序返回候选）。
 * - 只读扫描 .log / .ldb 原始字节，绝不写桌面版数据库文件；
 * - 严格过滤 payload.typ === 'access'（排除 refresh token）与 exp 余量 > 30 秒；
 * - 桌面版在后台会自动续写新 token，所以每次刷新重新扫描即可持续拿到有效 token。
 */
export function readDesktopKimiAccessTokens(now = Date.now()): string[] {
  const found = new Map<string, number>()
  for (const dir of kimiDesktopLevelDbDirs()) {
    if (!existsSync(dir)) continue
    let files: string[] = []
    try {
      files = readdirSync(dir)
        .filter((name) => name.endsWith('.log') || name.endsWith('.ldb'))
        .map((name) => {
          try {
            return { name, mtimeMs: statSync(path.join(dir, name)).mtimeMs }
          } catch {
            return { name, mtimeMs: 0 }
          }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 30)
        .map((item) => path.join(dir, item.name))
    } catch {
      continue
    }

    for (const file of files) {
      let text = ''
      try {
        text = readFileSync(file).toString('latin1')
      } catch {
        continue
      }
      const matches = text.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g)
      if (!matches) continue
      for (const token of matches) {
        if (found.has(token)) continue
        const payload = decodePayload(token)
        if (!payload || payload.typ !== 'access') continue
        if (payload.app_id !== undefined && payload.app_id !== 'kimi') continue
        const exp = payload.exp
        if (typeof exp !== 'number' || !Number.isFinite(exp)) continue
        const expMs = exp > 1e12 ? exp : exp * 1000
        if (expMs <= now + 30_000) continue
        found.set(token, expMs)
      }
    }
  }
  return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([token]) => token)
}

/** 只读读取本机官方 Kimi CLI 的未过期 access_token（不碰 refresh_token，避免轮换后顶掉官方 CLI 登录）。 */
export function readLocalKimiCliToken(now = Date.now()): string | undefined {
  try {
    const home = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code')
    const raw = JSON.parse(readFileSync(path.join(home, 'credentials', 'kimi-code.json'), 'utf8')) as {
      access_token?: string
      expires_at?: number
    }
    const token = raw.access_token?.trim()
    if (!token) return undefined
    if (typeof raw.expires_at === 'number' && Number.isFinite(raw.expires_at) && raw.expires_at > 0) {
      const expiresAtMs = raw.expires_at > 1e12 ? raw.expires_at : raw.expires_at * 1000
      if (expiresAtMs <= now + 60_000) return undefined
    }
    return token
  } catch {
    return undefined
  }
}
