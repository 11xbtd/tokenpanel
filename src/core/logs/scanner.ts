import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AccountPublic, LogScanResult, LogScanSourceResult, LogStagingRecord, Settings, UsageRecord } from '../types'
import type { Store } from '../storage/store'
import type { Pricing } from '../pricing/pricing'
import { readJson, writeJsonAtomic } from '../storage/files'
import { redact } from '../util/redact'
import { logBillingModeForAccount, resolveAccountForRecord } from './attribution'
import type { LogSourceAdapter } from './types'
import { MAX_LOG_FILE_BYTES } from './util'

const CACHE_VERSION = 1
const CACHE_FILE = 'log-file-cache.json'

interface FileCacheEntry {
  size: number
  mtimeMs: number
  parserVersion?: number
}

export interface LogFileCache {
  version: number
  files: Record<string, Record<string, FileCacheEntry>>
  lastScanAt: Record<string, number>
  /** 各来源当前未匹配归属的暂存记录条数（由暂存层实时汇总，不依赖本次重扫了哪些文件）。 */
  lastUnattributed: Record<string, number>
}

export async function readLogCache(dataDir: string): Promise<LogFileCache> {
  const cache = await readJson<LogFileCache>(path.join(dataDir, CACHE_FILE), {
    version: CACHE_VERSION,
    files: {},
    lastScanAt: {},
    lastUnattributed: {},
  })
  if (cache.version !== CACHE_VERSION) {
    return { version: CACHE_VERSION, files: {}, lastScanAt: {}, lastUnattributed: {} }
  }
  if (!cache.files) cache.files = {}
  if (!cache.lastScanAt) cache.lastScanAt = {}
  if (!cache.lastUnattributed) cache.lastUnattributed = {}
  return cache
}

export async function resetLogSourceCache(dataDir: string, sourceId: string): Promise<void> {
  const cache = await readLogCache(dataDir)
  delete cache.files[sourceId]
  delete cache.lastScanAt[sourceId]
  await writeJsonAtomic(path.join(dataDir, CACHE_FILE), cache)
}

function stagingFromLog(clientId: string, record: {
  externalId: string
  ts: number
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens?: number
  reasoningTokens: number
  ttftMs?: number
  durationMs?: number
  tokensPerSecond?: number
  sessionId?: string
  project?: string
  meta?: Record<string, string | number>
}): LogStagingRecord {
  return {
    clientId,
    externalId: record.externalId,
    ts: record.ts,
    model: record.model,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    ...(record.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: record.cacheWrite1hTokens } : {}),
    reasoningTokens: record.reasoningTokens,
    ...(record.ttftMs !== undefined ? { ttftMs: record.ttftMs } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.tokensPerSecond !== undefined ? { tokensPerSecond: record.tokensPerSecond } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.project ? { project: record.project } : {}),
    ...(record.meta ? { meta: record.meta } : {}),
  }
}

function stagingFromUsage(record: UsageRecord): LogStagingRecord {
  return {
    clientId: record.clientId ?? '',
    externalId: record.externalId,
    ts: record.ts,
    model: record.model,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    ...(record.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: record.cacheWrite1hTokens } : {}),
    reasoningTokens: record.reasoningTokens,
    ...(record.ttftMs !== undefined ? { ttftMs: record.ttftMs } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.tokensPerSecond !== undefined ? { tokensPerSecond: record.tokensPerSecond } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.project ? { project: record.project } : {}),
    ...(record.meta ? { meta: record.meta } : {}),
  }
}

function buildDesiredRecord(
  staged: LogStagingRecord,
  account: AccountPublic,
  via: string,
  pricing: Pricing,
): UsageRecord {
  const mode = logBillingModeForAccount(account)
  const estimate =
    mode === 'api'
      ? pricing.estimateCost({
          model: staged.model,
          providerId: account.providerId,
          inputTokens: staged.inputTokens,
          outputTokens: staged.outputTokens + staged.reasoningTokens,
          cacheReadTokens: staged.cacheReadTokens,
          cacheWriteTokens: staged.cacheWriteTokens,
          cacheWrite1hTokens: staged.cacheWrite1hTokens,
        })
      : undefined
  return {
    id: randomUUID(),
    accountId: account.id,
    providerId: account.providerId,
    ts: staged.ts,
    model: staged.model,
    inputTokens: staged.inputTokens,
    outputTokens: staged.outputTokens,
    cacheReadTokens: staged.cacheReadTokens,
    cacheWriteTokens: staged.cacheWriteTokens,
    ...(staged.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: staged.cacheWrite1hTokens } : {}),
    reasoningTokens: staged.reasoningTokens,
    costUsdMicros: mode === 'plan' ? 0 : estimate?.usdMicros ?? 0,
    costEstimated: mode !== 'plan',
    provenance: 'local-exact',
    source: 'local-log',
    externalId: staged.externalId,
    billingMode: mode,
    clientId: staged.clientId,
    ...(staged.sessionId ? { sessionId: staged.sessionId } : {}),
    ...(staged.project ? { project: staged.project } : {}),
    ...(staged.ttftMs !== undefined ? { ttftMs: staged.ttftMs } : {}),
    ...(staged.durationMs !== undefined ? { durationMs: staged.durationMs } : {}),
    ...(staged.tokensPerSecond !== undefined ? { tokensPerSecond: staged.tokensPerSecond } : {}),
    meta: {
      client: staged.clientId,
      source: via,
      ...(mode === 'plan' ? { subscription: 1 } : {}),
      ...(estimate?.missingPrice ? { priceMissing: 1 } : {}),
      ...(staged.meta ?? {}),
    },
  }
}

/**
 * 扫描流程（保证失败可重入）：
 * 1. 把已有入库记录播种进暂存层（保留磁盘已被客户端清理、但之前已入库的历史）。
 * 2. 解析变更文件，原始事实先 upsert 到暂存层。
 * 3. 基于全量暂存层计算归属与未归属数，reconcile 到用量表（事务写盘）。
 * 4. 只有第 2、3 步都成功后，才推进 log-file-cache 的文件游标；任何写失败下次都会重扫同一批文件。
 */
export async function scanLocalLogs(input: {
  store: Store
  pricing: Pricing
  settings: Settings
  adapters: LogSourceAdapter[]
  now?: number
}): Promise<LogScanResult> {
  const now = input.now ?? Date.now()
  const accounts = input.store.listAccounts()
  const cache = await readLogCache(input.store.dataDir)
  const results: LogScanSourceResult[] = []

  for (const adapter of input.adapters) {
    const setting = input.settings.logSources.find((item) => item.id === adapter.id)
    if (!setting?.enabled) continue
    const detect = await adapter.detect()
    const result: LogScanSourceResult = {
      id: adapter.id,
      name: adapter.name,
      available: detect.available,
      imported: 0,
      skipped: 0,
      unattributed: 0,
      files: 0,
      errors: [],
    }
    if (!detect.available) {
      results.push(result)
      continue
    }
    const previousSourceCache = cache.files[adapter.id] ?? {}
    const nextSourceCache: Record<string, FileCacheEntry> = {}
    let files
    try {
      files = await adapter.listFiles(setting.paths)
    } catch (error) {
      result.errors.push(redact(error, 160))
      results.push(result)
      continue
    }
    result.files = files.length

    try {
      // 1. 播种：把此前已入库、但源文件可能已被客户端轮转/删除的记录保留进暂存层。
      const seeds = input.store
        .getUsageSince(0, Number.MAX_SAFE_INTEGER)
        .filter((record) => record.source === 'local-log' && record.clientId === adapter.id)
        .map(stagingFromUsage)
      if (seeds.length > 0) await input.store.upsertLogStaging(seeds, { keepExisting: true })

      // 2. 解析变更文件并暂存原始事实（解析失败的文件不更新游标，下次自动重试）。
      // 解析器版本升级时先清适配器内部游标缓存（如 DSH 的 parsedSizes），确保从文件头完整重读以回填新字段。
      const hasParserUpgrade = files.some((file) => {
        const previous = previousSourceCache[file.path]
        return previous && (previous.parserVersion ?? 1) !== (adapter.version ?? 1)
      })
      if (hasParserUpgrade) adapter.reset?.()
      const parsedStaging: LogStagingRecord[] = []
      for (const file of files) {
        const maxBytes = (adapter as { maxFileBytes?: number }).maxFileBytes ?? MAX_LOG_FILE_BYTES
        if (file.size > maxBytes) {
          result.errors.push(`${path.basename(file.path)} 超过 ${Math.round(maxBytes / 1024 / 1024)}MB，已跳过`)
          if (previousSourceCache[file.path]) nextSourceCache[file.path] = previousSourceCache[file.path]
          continue
        }
        const previous = previousSourceCache[file.path]
        if (previous && previous.size === file.size && previous.mtimeMs === file.mtimeMs && (previous.parserVersion ?? 1) === (adapter.version ?? 1)) {
          result.skipped++
          nextSourceCache[file.path] = previous
          continue
        }
        try {
          const parsed = await adapter.parseFile(file)
          for (const record of parsed) {
            parsedStaging.push(stagingFromLog(adapter.id, {
              ...record,
              sessionId: record.sessionId ?? file.sessionId,
              project: record.project ?? file.project,
            }))
          }
          nextSourceCache[file.path] = { size: file.size, mtimeMs: file.mtimeMs, parserVersion: adapter.version ?? 1 }
        } catch (error) {
          result.errors.push(`${path.basename(file.path)}: ${redact(error, 120)}`)
          if (previous) nextSourceCache[file.path] = previous
        }
      }

      if (parsedStaging.length > 0) {
        await input.store.upsertLogStaging(parsedStaging)
      }

      // 3. 全量暂存层统一归属 + 未归属计数。
      const stagedAll = input.store.listLogStaging(adapter.id)
      const desired: UsageRecord[] = []
      let unattributed = 0
      for (const staged of stagedAll) {
        const hint = typeof staged.meta?.provider === 'string' ? staged.meta.provider : undefined
        const baseUrl = typeof staged.meta?.baseUrl === 'string' ? staged.meta.baseUrl : undefined
        const resolved = resolveAccountForRecord(staged.model, setting, accounts, hint, { baseUrl })
        if (!resolved.account) {
          unattributed += 1
          continue
        }
        desired.push(buildDesiredRecord(staged, resolved.account, resolved.via, input.pricing))
      }
      result.unattributed = unattributed

      const existingByExt = new Map(
        input.store
          .getUsageSince(0, Number.MAX_SAFE_INTEGER)
          .filter((record) => record.source === 'local-log' && record.clientId === adapter.id)
          .map((record) => [record.externalId, record]),
      )
      const reconciled = await input.store.reconcileLocalUsage(adapter.id, desired)
      result.imported = reconciled.added
      let timingChanged = 0
      for (const item of desired) {
        const existing = existingByExt.get(item.externalId)
        if (existing && (existing.durationMs !== item.durationMs || existing.tokensPerSecond !== item.tokensPerSecond || existing.ttftMs !== item.ttftMs)) {
          timingChanged += 1
        }
      }
      result.updated = timingChanged
      try {
        await input.store.removeUnattributedByClient(adapter.id)
      } catch {
        // 旧数据里理论上已无空 accountId 记录；失败不影响本次一致结果。
      }

      // 4. 持久化全部成功后才提交游标缓存。
      cache.files[adapter.id] = nextSourceCache
      cache.lastScanAt[adapter.id] = now
      cache.lastUnattributed[adapter.id] = result.unattributed
    } catch (error) {
      result.errors.push(`写入失败（文件游标未推进，下次自动重扫）：${redact(error, 120)}`)
      // 出错时保留上一次成功游标，避免把“已解析但未落库”的文件标成已同步。
      cache.files[adapter.id] = previousSourceCache
      const stagedAll = input.store.listLogStaging(adapter.id)
      cache.lastUnattributed[adapter.id] = stagedAll.filter((staged) => {
        const hint = typeof staged.meta?.provider === 'string' ? staged.meta.provider : undefined
        const baseUrl = typeof staged.meta?.baseUrl === 'string' ? staged.meta.baseUrl : undefined
        return !resolveAccountForRecord(staged.model, setting, accounts, hint, { baseUrl }).account
      }).length
    }

    result.errors = result.errors.slice(0, 5)
    results.push(result)
  }

  await writeJsonAtomic(path.join(input.store.dataDir, CACHE_FILE), cache)
  const updated = results.reduce((total, item) => total + (item.updated ?? 0), 0)
  return {
    at: now,
    sources: results,
    imported: results.reduce((total, item) => total + item.imported, 0),
    ...(updated > 0 ? { updated } : {}),
    unattributed: results.reduce((total, item) => total + item.unattributed, 0),
  }
}
