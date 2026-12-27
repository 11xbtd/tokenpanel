import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  AccountPublic,
  DeviceQuotaBrief,
  DeviceSharedLog,
  DeviceSyncOverview,
  DeviceSyncPeerSummary,
  QuotaSnapshot,
  UsageRecord,
} from '../types'
import { writeJsonAtomic } from '../storage/files'
import { windowUsedPct } from '../util/quota'

const PREFIX = 'tokenpanel-sync-'
const STALE_MS = 24 * 3_600_000
/** 每台设备最多共享最近 30 天 8000 条套餐本地日志，超出按时间最新截断，防止同步文件无限膨胀。 */
const MAX_SHARED_LOGS = 8_000
/** 本机接收同步日志时使用的 clientId 前缀；带此前缀的记录绝不二次转发，避免多设备间回声重复。 */
export const SYNC_CLIENT_PREFIX = 'sync-'

interface DevicePayload {
  schemaVersion: 2
  deviceId: string
  label: string
  updatedAt: number
  quotas: DeviceQuotaBrief[]
  dailyTokens: Array<{ date: string; tokens: number }>
  planLogs?: DeviceSharedLog[]
}

export interface MergePeerLogsResult {
  added: number
  matchedCount: number
  skippedCount?: number
  skippedProviders?: string[]
}

export type MergePeerLogsFn = (deviceId: string, label: string, logs: DeviceSharedLog[]) => Promise<MergePeerLogsResult>

interface ParsedPeerSummary extends DeviceSyncPeerSummary {
  planLogs: DeviceSharedLog[]
}

function localDay(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function tokensOf(record: UsageRecord): number {
  return record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens
}

/** 只共享本机直接采集的套餐日志；从其他设备并入的记录（clientId 以 sync- 开头）不再转发。 */
export function isShareablePlanLog(record: UsageRecord): boolean {
  return (
    record.source === 'local-log' &&
    record.billingMode === 'plan' &&
    Boolean(record.clientId) &&
    !record.clientId!.startsWith(SYNC_CLIENT_PREFIX)
  )
}

export function buildDevicePayload(args: {
  deviceId: string
  label: string
  accounts: AccountPublic[]
  latest: Map<string, QuotaSnapshot>
  usage: UsageRecord[]
  now?: number
}): DevicePayload {
  const now = args.now ?? Date.now()
  const cutoff = now - 30 * 86_400_000
  const accountById = new Map(args.accounts.map((account) => [account.id, account]))
  const byDay = new Map<string, number>()
  const planLogsRaw: Array<DeviceSharedLog & { rawOrder: number }> = []

  for (const record of args.usage) {
    // 只汇总本机直接采集的本机客户端日志（排除从其他设备同步来的记录），避免跨设备重复统计。
    if (record.source !== 'local-log' || record.ts < cutoff || record.ts > now) continue
    if (record.clientId?.startsWith(SYNC_CLIENT_PREFIX)) continue
    const key = localDay(record.ts)
    byDay.set(key, (byDay.get(key) ?? 0) + tokensOf(record))

    if (!isShareablePlanLog(record)) continue
    const account = accountById.get(record.accountId)
    if (!account) continue
    planLogsRaw.push({
      eid: String(record.externalId).slice(0, 200),
      pid: account.providerId,
      alabel: account.label.slice(0, 80),
      ts: record.ts,
      m: String(record.model).slice(0, 120),
      i: Math.max(0, Math.round(record.inputTokens)),
      o: Math.max(0, Math.round(record.outputTokens)),
      cr: Math.max(0, Math.round(record.cacheReadTokens)),
      cw: Math.max(0, Math.round(record.cacheWriteTokens)),
      ...(record.reasoningTokens > 0 ? { r: Math.round(record.reasoningTokens) } : {}),
      ...(record.durationMs !== undefined && record.durationMs > 0 ? { d: Math.round(record.durationMs) } : {}),
      ...(record.ttftMs !== undefined && record.ttftMs >= 0 ? { t: Math.round(record.ttftMs) } : {}),
      ...(record.tokensPerSecond !== undefined && record.tokensPerSecond > 0 ? { s: Math.round(record.tokensPerSecond * 100) / 100 } : {}),
      rawOrder: 0,
    })
  }

  // 超出上限时保留时间最新的记录，再按时间升序排列。
  planLogsRaw.sort((a, b) => b.ts - a.ts)
  const planLogs = planLogsRaw.slice(0, MAX_SHARED_LOGS).sort((a, b) => a.ts - b.ts).map(({ rawOrder: _drop, ...log }) => log)

  const quotas: DeviceQuotaBrief[] = []
  for (const account of args.accounts) {
    if (!account.enabled) continue
    const plan = args.latest.get(`${account.id}:plan`)
    const bal = args.latest.get(`${account.id}:balance`) ?? args.latest.get(`${account.id}:relay`)
    const snapshot = plan?.windows?.length ? plan : bal ?? plan
    if (!snapshot || snapshot.status !== 'ok') continue
    const remaining = snapshot.windows?.length
      ? Math.min(...snapshot.windows.map((w) => w.remainingPct ?? (windowUsedPct(w) !== undefined ? 100 - windowUsedPct(w)! : 100)))
      : undefined
    quotas.push({
      label: account.label,
      providerId: account.providerId,
      ...(snapshot.balance !== undefined ? { balance: snapshot.balance, currency: snapshot.currency ?? 'USD' } : {}),
      ...(remaining !== undefined ? { remainingPct: Math.round(remaining * 10) / 10 } : {}),
      ...(snapshot.windows?.find((w) => w.resetsAt)?.resetsAt ? { resetsAt: snapshot.windows.find((w) => w.resetsAt)!.resetsAt } : {}),
      at: snapshot.at,
    })
  }

  return {
    schemaVersion: 2,
    deviceId: args.deviceId,
    label: args.label,
    updatedAt: now,
    quotas: quotas.slice(0, 50),
    dailyTokens: [...byDay.entries()].map(([date, tokens]) => ({ date, tokens })).sort((a, b) => a.date.localeCompare(b.date)),
    planLogs,
  }
}

const nonNegativeInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), 1e12) : undefined

function parseSharedLog(value: unknown, now: number): DeviceSharedLog | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Partial<Record<keyof DeviceSharedLog, unknown>>
  if (typeof raw.eid !== 'string' || !raw.eid || raw.eid.length > 200) return undefined
  if (typeof raw.pid !== 'string' || !raw.pid || raw.pid.length > 60) return undefined
  if (typeof raw.m !== 'string' || raw.m.length > 120) return undefined
  if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts) || raw.ts < 946_684_800_000 || raw.ts > now + 86_400_000) return undefined
  const i = nonNegativeInt(raw.i)
  const o = nonNegativeInt(raw.o)
  const cr = nonNegativeInt(raw.cr)
  const cw = nonNegativeInt(raw.cw)
  if (i === undefined || o === undefined || cr === undefined || cw === undefined) return undefined
  const r = nonNegativeInt(raw.r)
  const d = nonNegativeInt(raw.d)
  const t = nonNegativeInt(raw.t)
  const s = typeof raw.s === 'number' && Number.isFinite(raw.s) && raw.s > 0 && raw.s < 100_000 ? raw.s : undefined
  return {
    eid: raw.eid,
    pid: raw.pid,
    alabel: typeof raw.alabel === 'string' ? raw.alabel.slice(0, 80) : '',
    ts: raw.ts,
    m: raw.m,
    i,
    o,
    cr,
    cw,
    ...(r !== undefined && r > 0 ? { r } : {}),
    ...(d !== undefined && d > 0 ? { d } : {}),
    ...(t !== undefined ? { t } : {}),
    ...(s !== undefined ? { s } : {}),
  }
}

export function parsePeerPayload(value: unknown, now: number): ParsedPeerSummary | undefined {
  const raw = (value ?? {}) as Partial<Omit<DevicePayload, 'schemaVersion'>> & { schemaVersion?: number }
  if ((raw.schemaVersion !== 1 && raw.schemaVersion !== 2) || typeof raw.deviceId !== 'string' || typeof raw.updatedAt !== 'number') return undefined
  if (!Array.isArray(raw.dailyTokens) || !Array.isArray(raw.quotas)) return undefined
  const dailyTokens = raw.dailyTokens
    .filter((row) => row && typeof row.date === 'string' && typeof row.tokens === 'number')
    .map((row) => ({ date: row.date, tokens: row.tokens }))
  const planLogs = Array.isArray(raw.planLogs)
    ? raw.planLogs.map((item) => parseSharedLog(item, now)).filter((item): item is DeviceSharedLog => Boolean(item)).slice(0, MAX_SHARED_LOGS)
    : []
  return {
    deviceId: raw.deviceId,
    label: typeof raw.label === 'string' && raw.label ? raw.label.slice(0, 80) : raw.deviceId,
    updatedAt: raw.updatedAt,
    stale: now - raw.updatedAt > STALE_MS,
    source: 'peer',
    quotas: raw.quotas.filter((q): q is DeviceQuotaBrief => Boolean(q && typeof q.label === 'string' && typeof q.providerId === 'string')).slice(0, 50),
    dailyTokens,
    totalTokens30d: dailyTokens.reduce((sum, row) => sum + row.tokens, 0),
    sharedPlanCount: planLogs.length,
    sharedPlanTokens: planLogs.reduce((sum, log) => sum + log.i + log.o + log.cr + log.cw, 0),
    planLogs,
  }
}

export async function publishAndReadDeviceSync(args: {
  folder?: string
  enabled: boolean
  deviceId: string
  label: string
  accounts: AccountPublic[]
  latest: Map<string, QuotaSnapshot>
  usage: UsageRecord[]
  publish?: boolean
  now?: number
  mergePeerLogs?: MergePeerLogsFn
}): Promise<DeviceSyncOverview> {
  const now = args.now ?? Date.now()
  const folder = args.folder?.trim()
  const base: DeviceSyncOverview = {
    enabled: Boolean(args.enabled && folder),
    folder,
    deviceId: args.deviceId,
    deviceLabel: args.label,
    peers: [],
    errors: [],
  }
  if (!base.enabled || !folder) return base

  try {
    await fs.mkdir(folder, { recursive: true })
    if (args.publish !== false) {
      const payload = buildDevicePayload({
        deviceId: args.deviceId,
        label: args.label,
        accounts: args.accounts,
        latest: args.latest,
        usage: args.usage,
        now,
      })
      await writeJsonAtomic(path.join(folder, `${PREFIX}${encodeURIComponent(args.deviceId)}.json`), payload)
    }

    const files = (await fs.readdir(folder)).filter((name) => name.startsWith(PREFIX) && name.endsWith('.json')).slice(0, 50)
    const peers: DeviceSyncPeerSummary[] = []
    let mergedPlanAdded = 0
    const skippedProviders = new Set<string>()
    for (const file of files) {
      try {
        const raw = JSON.parse(await fs.readFile(path.join(folder, file), 'utf8')) as unknown
        const parsed = parsePeerPayload(raw, now)
        if (parsed) {
          const { planLogs, ...summary } = parsed
          summary.source = parsed.deviceId === args.deviceId ? 'local' : 'peer'
          if (summary.source === 'peer' && args.mergePeerLogs && planLogs.length > 0) {
            const merged = await args.mergePeerLogs(parsed.deviceId, parsed.label, planLogs)
            mergedPlanAdded += merged.added
            summary.mergedPlanCount = merged.matchedCount
            for (const pid of merged.skippedProviders ?? []) skippedProviders.add(pid)
          }
          peers.push(summary)
        } else {
          base.errors.push(`${file}：格式不兼容`)
        }
      } catch {
        base.errors.push(`${file}：读取失败`)
      }
    }
    base.peers = peers.sort((a, b) => (a.source === b.source ? b.updatedAt - a.updatedAt : a.source === 'local' ? -1 : 1))
    if (args.mergePeerLogs) {
      base.mergedPlanAdded = mergedPlanAdded
      if (skippedProviders.size > 0) {
        base.skippedHints = [`有远端套餐日志未并入：本机缺少对应套餐账户（${[...skippedProviders].join('、')}），请先在「账户」中添加同名厂商套餐`]
      }
    }
  } catch (error) {
    base.errors.push(error instanceof Error ? error.message : String(error))
  }
  return base
}
