import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { QuotaWindow } from '../../types'
import type { LogFileStat, LogRecord, LogSourceAdapter } from '../types'
import { displayPath, exists, hashId, listFiles, numberValue, readJsonLines, statFile, timestampMs } from '../util'

function resolveHome(override?: string): string {
  return override ?? process.env.WORKBUDDY_HOME ?? path.join(os.homedir(), '.workbuddy')
}

interface ModelCallTiming {
  duration_ms?: number
  time_to_first_token_ms?: number
  output_tokens?: number
}

const UUID_RE = /^\d*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 会话主文件 sessionId 取文件名；子代理文件（…/<父会话ID>/subagents/agent-xxx.jsonl）归属父会话 ID。 */
function sessionIdForPath(file: string): { sessionId: string; agentId?: string; project: string } {
  const base = path.basename(file, '.jsonl')
  const dir = path.dirname(file)
  if (path.basename(dir) === 'subagents') {
    const parentSession = path.basename(path.dirname(dir))
    return { sessionId: parentSession, agentId: base, project: path.basename(path.dirname(path.dirname(dir))) }
  }
  return { sessionId: base, project: path.basename(dir) }
}

function collectUuids(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 10) return
  if (Array.isArray(value)) {
    for (const item of value) collectUuids(item, out, depth + 1)
    return
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectUuids(v, out, depth + 1)
    return
  }
  if (typeof value === 'string' && UUID_RE.test(value)) out.add(value)
}

/** 用 workbuddy.db 的 sessions.user_id 补全会话归属；只读副本避免锁库，node:sqlite 不可用时安全降级。 */
async function readOwnersFromDb(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const dbPath = path.join(root, 'workbuddy.db')
  if (!(await exists(dbPath))) return result
  let DatabaseSync: typeof import('node:sqlite').DatabaseSync
  try {
    ;({ DatabaseSync } = await import('node:sqlite'))
  } catch {
    return result
  }
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenpanel-wb-'))
  const snapshot = path.join(tempDir, 'workbuddy.db')
  try {
    await fs.copyFile(dbPath, snapshot)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`
      if (await exists(sidecar)) await fs.copyFile(sidecar, `${snapshot}${suffix}`).catch(() => undefined)
    }
    const db = new DatabaseSync(snapshot, { readOnly: true })
    try {
      const rows = db.prepare('SELECT id, user_id FROM sessions WHERE user_id IS NOT NULL').all() as Array<{ id?: string; user_id?: string }>
      for (const row of rows) {
        if (row && typeof row.id === 'string' && typeof row.user_id === 'string' && row.user_id) result.set(row.id, row.user_id)
      }
    } finally {
      db.close()
    }
  } catch {
    // 数据库被占用或 schema 变化时退回纯 JSON 映射
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
  }
  return result
}

/** 构建「会话 ID → WorkBuddy 账号 user_id」映射：侧边栏快照（纯 JSON）+ sessions 表（精确）。 */
async function buildSessionOwners(root: string): Promise<Map<string, string>> {
  const owners = new Map<string, string>()
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue
    const file = path.join(root, entry.name, 'sidebar-list-snapshot.json')
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8')) as { items?: unknown }
      const ids = new Set<string>()
      collectUuids(data.items ?? [], ids)
      for (const id of ids) owners.set(id, entry.name)
    } catch {
      // 无快照则忽略
    }
  }
  const fromDb = await readOwnersFromDb(root)
  for (const [id, uid] of fromDb) owners.set(id, uid)
  return owners
}

let ownersMemo: { root: string; at: number; promise: Promise<Map<string, string>> } | undefined

function sessionOwnersOf(root: string): Promise<Map<string, string>> {
  if (ownersMemo && ownersMemo.root === root && Date.now() - ownersMemo.at < 15_000) return ownersMemo.promise
  const promise = buildSessionOwners(root)
  ownersMemo = { root, at: Date.now(), promise }
  return promise
}

/** 列出磁盘上出现过的 WorkBuddy 账号 user_id（按最近活跃排序，供按用户建立绑定）。 */
export async function listWorkBuddyUserIds(homeOverride?: string): Promise<string[]> {
  const root = resolveHome(homeOverride)
  const owners = await sessionOwnersOf(root)
  const counts = new Map<string, number>()
  const files = await listFiles(path.join(root, 'projects'), (name) => name.endsWith('.jsonl'), 4)
  const stats = await Promise.all(files.map(async (file) => ({ file, stat: await statFile(file) })))
  const latestTs = new Map<string, number>()
  for (const { file, stat } of stats) {
    if (!stat) continue
    const uid = owners.get(sessionIdForPath(file).sessionId)
    if (!uid) continue
    counts.set(uid, (counts.get(uid) ?? 0) + 1)
    latestTs.set(uid, Math.max(latestTs.get(uid) ?? 0, stat.mtimeMs))
  }
  return [...counts.keys()].sort((a, b) => (latestTs.get(b) ?? 0) - (latestTs.get(a) ?? 0))
}

/**
 * WorkBuddy 会话 JSONL（~/.workbuddy/projects/<项目目录>/<会话>.jsonl）。
 * 每个模型步骤（stepSeq / messageId）在一条 function_call 或 message 行的 providerData.rawUsage 里带 token；
 * 外层 providerData.usage 只有 { requests } 计数，context-usage 行是上下文快照，两者都不能累加。
 * 记录按所属 WorkBuddy 账号打上 meta.provider = `workbuddy:<uid>` 标签，供多账号分开归属。
 */
export function createWorkBuddyAdapter(homeOverride?: string): LogSourceAdapter {
  const root = resolveHome(homeOverride)
  const projectsDir = path.join(root, 'projects')

  return {
    id: 'workbuddy',
    version: 2,
    name: 'WorkBuddy',
    description: '读取 WorkBuddy 会话日志，按 WorkBuddy 登录账号区分 token、缓存、首字与速度，并读取模型限额进度条（消耗 WorkBuddy 平台额度）。',
    capabilities: { tokens: true, cache: true, speed: true, ttft: true },
    reset() {
      ownersMemo = undefined
    },
    async detect() {
      return {
        available: await exists(projectsDir),
        paths: [displayPath(projectsDir)],
        note: '只读取 rawUsage 与计时字段，不保存对话正文或凭证；多账号按会话归属分开统计。',
      }
    },
    async listFiles(extraRoots?: string[]): Promise<LogFileStat[]> {
      const roots = [projectsDir, ...(extraRoots ?? []).map((item) => path.join(item, 'projects'))]
      const seen = new Set<string>()
      const stats: LogFileStat[] = []
      for (const dir of roots) {
        const files = await listFiles(dir, (name) => name.endsWith('.jsonl'), 5)
        for (const file of files) {
          if (seen.has(file)) continue
          seen.add(file)
          const stat = await statFile(file)
          if (!stat) continue
          const { sessionId, agentId, project } = sessionIdForPath(file)
          stats.push({ path: file, sessionId, ...(agentId ? { agentId } : {}), project, size: stat.size, mtimeMs: stat.mtimeMs })
        }
      }
      return stats.sort((a, b) => b.mtimeMs - a.mtimeMs)
    },
    async parseFile(file: LogFileStat): Promise<LogRecord[]> {
      const lines = await readJsonLines(file.path)
      const owners = await sessionOwnersOf(root)
      const resolvedSession = sessionIdForPath(file.path).sessionId
      const wbUserId = owners.get(file.sessionId) ?? owners.get(resolvedSession) ?? owners.get(file.sessionId)
      const records: LogRecord[] = []
      const seenMessages = new Set<string>()

      for (const raw of lines) {
        const item = raw as Record<string, any>
        if (!item || typeof item !== 'object') continue
        const pd = item.providerData as Record<string, any> | undefined
        const usage = pd?.rawUsage as Record<string, any> | undefined
        if (!pd || !usage || typeof usage.prompt_tokens !== 'number') continue

        const messageKey = typeof pd.messageId === 'string' && pd.messageId
          ? pd.messageId
          : `${pd.conversationRequestId ?? ''}:${pd.stepSeq ?? ''}:${item.id ?? ''}`
        if (seenMessages.has(messageKey)) continue
        seenMessages.add(messageKey)

        const promptTokens = Math.max(0, numberValue(usage.prompt_tokens))
        const output = Math.max(0, numberValue(usage.completion_tokens))
        const cacheHit = Math.max(
          numberValue(usage.prompt_cache_hit_tokens),
          numberValue(usage.cache_read_input_tokens),
          numberValue(usage.cached_tokens),
        )
        const cacheRead = Math.min(promptTokens, Math.max(0, cacheHit))
        const cacheWrite = Math.max(0, numberValue(usage.cache_creation_input_tokens), numberValue(usage.prompt_cache_write_tokens))
        const input = Math.max(0, promptTokens - cacheRead)
        const details = (usage.completion_tokens_details ?? {}) as Record<string, unknown>
        const reasoning = Math.max(0, numberValue(usage.completion_thinking_tokens) || numberValue(details.reasoning_tokens))
        if (input + output + cacheRead + cacheWrite === 0) continue

        const calls: ModelCallTiming[] = Array.isArray(usage.model_calls) ? usage.model_calls : []
        let durationMs = 0
        let ttftMs: number | undefined
        for (const call of calls) {
          if (!call || typeof call !== 'object') continue
          durationMs += numberValue(call.duration_ms)
          if (ttftMs === undefined && numberValue(call.time_to_first_token_ms) > 0) ttftMs = numberValue(call.time_to_first_token_ms)
        }
        if (durationMs <= 0) durationMs = numberValue(pd.duration_ms) || 0

        // 纯解码速度：扣除首字等待时间；首字占满整段耗时等异常边界退回总耗时口径。
        let tokensPerSecond: number | undefined
        if (output > 0 && durationMs > 0) {
          const decodeMs = ttftMs !== undefined && durationMs - ttftMs >= 100 ? durationMs - ttftMs : durationMs
          tokensPerSecond = output / (decodeMs / 1000)
        }

        const ts = timestampMs(item.timestamp) ?? Date.now()
        const model = (typeof pd.model === 'string' && pd.model) || (typeof pd.requestModelId === 'string' && pd.requestModelId) || 'unknown'
        const cwd = typeof item.cwd === 'string' ? item.cwd : undefined
        const project = cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) || undefined : file.project
        const credit = numberValue(usage.credit)
        const sessionId = resolvedSession || (typeof item.sessionId === 'string' ? item.sessionId : file.sessionId)

        records.push({
          externalId: `workbuddy:${hashId(file.sessionId, messageKey)}`,
          ts,
          model,
          inputTokens: input,
          outputTokens: output,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          reasoningTokens: reasoning,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          ...(durationMs > 0 ? { durationMs } : {}),
          ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
          sessionId,
          ...(project ? { project } : {}),
          requestId: typeof pd.conversationRequestId === 'string' ? pd.conversationRequestId : undefined,
          meta: {
            provider: wbUserId ? `workbuddy:${wbUserId}` : 'workbuddy:unknown',
            ...(file.agentId ? { agent: file.agentId } : {}),
            ...(typeof pd.requestModelName === 'string' && pd.requestModelName ? { requestModel: pd.requestModelName } : {}),
            ...(credit > 0 ? { credit } : {}),
          },
        })
      }
      return records
    },
  }
}

async function readTailLines(file: string, maxBytes = 256 * 1024): Promise<string[]> {
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    const length = Math.min(stat.size, maxBytes)
    if (length <= 0) return []
    const startOffset = stat.size - length
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, startOffset)
    const lines = buffer.toString('utf8').split('\n')
    return (startOffset > 0 ? lines.slice(1) : lines).filter((line) => line.trim().length > 0)
  } finally {
    await handle.close()
  }
}

export interface WorkBuddyUserQuota {
  wbUserId: string
  windows: QuotaWindow[]
  observedAt: number
}

/**
 * 按 WorkBuddy 账号分别提取各模型限额池（rawUsage.quota）的最新快照。
 * percent 为已用百分比；reset_at <= now 的过期窗口属于上一周期，直接丢弃。
 */
export async function readLatestWorkBuddyLocalQuotaByUser(homeOverride?: string, now = Date.now()): Promise<WorkBuddyUserQuota[]> {
  const root = resolveHome(homeOverride)
  const projectsDir = path.join(root, 'projects')
  const owners = await sessionOwnersOf(root)
  const files = await listFiles(projectsDir, (name) => name.endsWith('.jsonl'), 5)
  const withStat = await Promise.all(files.map(async (file) => ({ file, stat: await statFile(file) })))
  // 每个账号各自取最近 12 个文件，避免某个账号高频运行时把另一个账号的限额文件挤出样本。
  const filesByUser = new Map<string, string[]>()
  const sortedFiles = withStat
    .filter((entry): entry is { file: string; stat: NonNullable<Awaited<ReturnType<typeof statFile>>> } => Boolean(entry.stat))
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
  for (const { file } of sortedFiles) {
    const uid = owners.get(sessionIdForPath(file).sessionId)
    if (!uid) continue
    const list = filesByUser.get(uid) ?? []
    if (list.length >= 12) continue
    list.push(file)
    filesByUser.set(uid, list)
  }

  const byUser = new Map<string, { latestByPool: Map<string, { ts: number; pct: number; resetsAt: number }>; observedAt: number }>()
  // 很多会话后半段 quota 字段为 null：小窗口读不到未过期额度时逐层扩大尾部读取范围。
  for (const [wbUserId, filesForUser] of filesByUser) {
    for (const tailBytes of [256 * 1024, 2 * 1024 * 1024, 6 * 1024 * 1024]) {
      const bucket = byUser.get(wbUserId) ?? { latestByPool: new Map<string, { ts: number; pct: number; resetsAt: number }>(), observedAt: 0 }
      byUser.set(wbUserId, bucket)
      for (const file of filesForUser) {
        let lines: string[] = []
        try {
          lines = await readTailLines(file, tailBytes)
        } catch {
          continue
        }
        for (const line of lines) {
          if (!line.includes('"quota"')) continue
          try {
            const item = JSON.parse(line) as Record<string, any>
            const quota = item?.providerData?.rawUsage?.quota
            if (!quota || typeof quota !== 'object') continue
            const model = typeof quota.model === 'string' && quota.model.trim() ? quota.model.trim() : ''
            const rawPct = typeof quota.percent === 'number' ? quota.percent : Number(quota.percent)
            const rawReset = Number(quota.reset_at)
            if (!model || !Number.isFinite(rawPct) || !Number.isFinite(rawReset) || rawReset <= 0) continue
            const resetsAt = rawReset < 1e12 ? rawReset * 1000 : rawReset
            if (resetsAt <= now) continue
            const ts = timestampMs(item.timestamp) ?? now
            const prev = bucket.latestByPool.get(model)
            if (!prev || ts >= prev.ts) bucket.latestByPool.set(model, { ts, pct: Math.min(100, Math.max(0, rawPct)), resetsAt })
            bucket.observedAt = Math.max(bucket.observedAt, ts)
          } catch {
            // 忽略截断半行
          }
        }
      }
      if (bucket.latestByPool.size > 0) break
    }
  }

  const result: WorkBuddyUserQuota[] = []
  for (const [wbUserId, bucket] of byUser) {
    if (bucket.latestByPool.size === 0) continue
    const windows: QuotaWindow[] = [...bucket.latestByPool.entries()]
      .sort((a, b) => a[1].resetsAt - b[1].resetsAt)
      .map(([model, entry]) => ({
        key: `wb-quota:${model}`,
        label: `${model} 额度`,
        usedPct: entry.pct,
        remainingPct: Math.round((100 - entry.pct) * 100) / 100,
        resetsAt: entry.resetsAt,
      }))
    result.push({ wbUserId, windows, observedAt: bucket.observedAt })
  }
  return result.sort((a, b) => b.observedAt - a.observedAt)
}
