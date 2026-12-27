import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function decodeJwtPayload(jwt: string): Record<string, any> | undefined {
  try {
    const part = jwt.split('.')[1]
    if (!part) return undefined
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  } catch {
    return undefined
  }
}

export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
}

export interface LocalCodexAuth {
  oauthToken: string
  accountId?: string
  expiresAt: number
}

/**
 * 只读读取 Codex CLI / Codex 桌面版的 ~/.codex/auth.json（或 $CODEX_HOME/auth.json）。
 * 绝不代刷或回写 refresh_token（归 Codex 官方客户端所有，代刷会把官方登录顶掉）；
 * access_token 过期后由用户运行 codex / codex login 续期，下次刷新自动读到新值。
 */
export function readLocalCodexAuth(now = Date.now()): LocalCodexAuth | undefined {
  try {
    const raw = JSON.parse(readFileSync(path.join(codexHomeDir(), 'auth.json'), 'utf8'))
    const token = typeof raw?.tokens?.access_token === 'string' ? raw.tokens.access_token.trim() : ''
    if (!token || token.split('.').length !== 3) return undefined
    const payload = decodeJwtPayload(token)
    const expSec = payload?.exp
    if (typeof expSec !== 'number' || !Number.isFinite(expSec)) return undefined
    const expMs = expSec > 1e12 ? expSec : expSec * 1000
    if (expMs <= now + 60_000) return undefined
    const accountIdRaw = raw.tokens.account_id ?? payload?.['https://api.openai.com/auth']?.chatgpt_account_id
    const accountId = typeof accountIdRaw === 'string' && accountIdRaw.trim() ? accountIdRaw.trim() : undefined
    return { oauthToken: token, ...(accountId ? { accountId } : {}), expiresAt: expMs }
  } catch {
    return undefined
  }
}

export interface LocalClaudeAuth {
  oauthToken: string
  expiresAt: number
  subscriptionType?: string
}

function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
}

function claudeKeychainService(): string {
  const secureDir = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  const configDir = process.env.CLAUDE_CONFIG_DIR
  const dir = secureDir !== undefined ? secureDir : configDir !== undefined ? configDir : ''
  if (!dir) return 'Claude Code-credentials'
  const hash = createHash('sha256').update(dir.normalize('NFC')).digest('hex').slice(0, 8)
  return `Claude Code-credentials-${hash}`
}

function parseClaudeCredentials(raw: any, now: number): LocalClaudeAuth | undefined {
  const oauth = raw?.claudeAiOauth ?? (raw?.accessToken ? raw : undefined)
  const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken.trim() : ''
  if (!token) return undefined
  const rawExp = oauth.expiresAt
  if (typeof rawExp !== 'number' || !Number.isFinite(rawExp) || rawExp <= 0) return undefined
  const expMs = rawExp > 1e12 ? rawExp : rawExp * 1000
  if (expMs <= now + 30_000) return undefined
  return {
    oauthToken: token,
    expiresAt: expMs,
    ...(typeof oauth.subscriptionType === 'string' ? { subscriptionType: oauth.subscriptionType } : {}),
  }
}

/**
 * 只读读取 Claude Code 登录态：优先 ~/.claude/.credentials.json（尊重 CLAUDE_CONFIG_DIR），
 * macOS 下无文件时可从钥匙串 Claude Code-credentials 只读查询；不代刷 refresh_token。
 */
export function readLocalClaudeToken(now = Date.now(), opts?: { allowKeychain?: boolean }): LocalClaudeAuth | undefined {
  try {
    const raw = JSON.parse(readFileSync(path.join(claudeDir(), '.credentials.json'), 'utf8'))
    const parsed = parseClaudeCredentials(raw, now)
    if (parsed) return parsed
  } catch {
    // 文件不存在或不可读时继续尝试钥匙串
  }
  const allowKeychain = opts?.allowKeychain ?? (process.platform === 'darwin' && !process.env.CLAUDE_CONFIG_DIR)
  if (!allowKeychain || process.platform !== 'darwin') return undefined
  try {
    const output = execFileSync('security', ['find-generic-password', '-s', claudeKeychainService(), '-w'], {
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseClaudeCredentials(JSON.parse(output), now)
  } catch {
    return undefined
  }
}

function ghConfigDir(): string {
  if (process.env.GH_CONFIG_DIR) return process.env.GH_CONFIG_DIR
  if (process.platform === 'win32' && process.env.APPDATA) return path.join(process.env.APPDATA, 'GitHub CLI')
  return path.join(os.homedir(), '.config', 'gh')
}

function tokenFromGhHostsYaml(text: string): string | undefined {
  const match = text.match(/^\s*oauth_token:\s*["']?([^\s"']+)["']?\s*$/m)
  const token = match?.[1]?.trim()
  if (!token || token.length < 10 || token.startsWith('<')) return undefined
  return token
}

/**
 * 读取本机 GitHub CLI（gh）登录 token：先读 hosts.yml 明文 token，再兜底调用 `gh auth token`
 * （覆盖 gh 默认把 token 存进系统钥匙串的情况）。只读，不执行 gh auth refresh。
 */
export async function readLocalCopilotToken(): Promise<string | undefined> {
  try {
    const yaml = readFileSync(path.join(ghConfigDir(), 'hosts.yml'), 'utf8')
    const token = tokenFromGhHostsYaml(yaml)
    if (token) return token
  } catch {
    // 继续尝试 gh auth token
  }
  const commands: Array<{ file: string; shell: boolean }> =
    process.platform === 'win32'
      ? [
          { file: 'gh.exe', shell: false },
          { file: 'gh', shell: true },
          { file: 'gh.cmd', shell: true },
        ]
      : [{ file: 'gh', shell: false }]
  for (const cmd of commands) {
    try {
      const output = execFileSync(cmd.file, ['auth', 'token', '--hostname', 'github.com'], {
        encoding: 'utf8',
        timeout: 5000,
        shell: cmd.shell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (output && output.length >= 10 && !/\s/.test(output)) return output
    } catch {
      // 尝试下一个 gh 启动方式
    }
  }
  return undefined
}

function openCodeDataDir(): string {
  if (process.env.OPENCODE_DATA_DIR && path.isAbsolute(process.env.OPENCODE_DATA_DIR)) return process.env.OPENCODE_DATA_DIR
  const xdg = process.env.XDG_DATA_HOME
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'opencode')
  return path.join(os.homedir(), '.local', 'share', 'opencode')
}

function openCodeDatabasePath(dataDir: string): string | undefined {
  const override = process.env.OPENCODE_DB
  if (override === ':memory:') return undefined
  if (override && path.isAbsolute(override)) return override
  if (override) return path.resolve(dataDir, override)
  return path.join(dataDir, 'opencode.db')
}

function parseOpenCodeCredentialValue(rawValue: unknown, now: number): string {
  if (typeof rawValue !== 'string') throw new Error('OpenCode 本地凭证格式异常（非文本）')
  let parsed: any
  try {
    parsed = JSON.parse(rawValue)
  } catch {
    throw new Error('OpenCode 本地凭证 JSON 解析失败')
  }
  const cleanToken = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() && !/[\r\n]/.test(value) ? value.trim() : undefined
  if (parsed?.type === 'key') {
    const key = cleanToken(parsed.key)
    if (!key) throw new Error('OpenCode 本地 API Key 凭证为空或格式异常')
    return key
  }
  if (parsed?.type === 'oauth') {
    const access = cleanToken(parsed.access)
    const expires = parsed.expires
    if (!access || typeof expires !== 'number' || !Number.isInteger(expires)) {
      throw new Error('OpenCode 本地 OAuth 凭证缺少 access 或 expires 字段')
    }
    if (expires <= now + 30_000) throw new Error('OpenCode 本地 OAuth 登录已过期，请在终端运行 opencode 重新登录')
    return access
  }
  throw new Error('OpenCode 本地凭证类型不受支持（仅支持 key / oauth）')
}

/**
 * 只读读取 OpenCode CLI 本地凭证（供 OpenCode Go 额度接口使用）：
 * - 优先新版 SQLite opencode.db 的 credential 表（OPENCODE_DB / XDG_DATA_HOME 规则与官方一致）；
 * - credential 表存在但无激活记录或凭证过期/损坏时直接失败，绝不回退去捡旧的 auth.json；
 * - 仅在数据库不存在或还没有 credential 表时回退旧版 auth.json 的 opencode-go (type=api) Key。
 */
export async function readLocalOpenCodeGoToken(now = Date.now()): Promise<string | undefined> {
  const dataDir = openCodeDataDir()
  const dbPath = openCodeDatabasePath(dataDir)
  let hasCredentialTable: boolean | undefined

  if (dbPath && existsSync(dbPath)) {
    let DatabaseSync: typeof import('node:sqlite').DatabaseSync
    try {
      ;({ DatabaseSync } = await import('node:sqlite'))
    } catch {
      throw new Error('读取 OpenCode 本地凭证数据库需要 Node 22+（当前运行时不支持 node:sqlite）')
    }
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const table = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'")
        .get() as { name?: string } | undefined
      hasCredentialTable = Boolean(table)
      if (hasCredentialTable) {
        const rows = db
          .prepare("SELECT integration_id AS integration, value FROM credential WHERE active = 1 AND integration_id IN ('opencode-go', 'opencode')")
          .all() as Array<{ integration: string; value: unknown }>
        const specific = rows.filter((row) => row.integration === 'opencode-go')
        const generic = rows.filter((row) => row.integration === 'opencode')
        const chosen = specific.length > 0 ? specific : generic
        if (chosen.length === 0) return undefined
        if (chosen.length > 1) throw new Error('OpenCode 本地存在多个同组激活凭证，请先确认默认登录账号')
        return parseOpenCodeCredentialValue(chosen[0].value, now)
      }
    } finally {
      db.close()
    }
  }

  // 仅当现代 credential 表不存在时才尝试旧版 auth.json
  if (hasCredentialTable === false || !dbPath || !existsSync(dbPath)) {
    try {
      const legacy = JSON.parse(readFileSync(path.join(dataDir, 'auth.json'), 'utf8'))
      const entry = legacy?.['opencode-go']
      const key = entry?.type === 'api' && typeof entry.key === 'string' ? entry.key.trim() : ''
      if (key && !/[\r\n]/.test(key)) return key
    } catch {
      // 无旧版 auth.json
    }
  }
  return undefined
}
