import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from '../src/core/storage/store'
import { Pricing } from '../src/core/pricing/pricing'
import { readLogCache, resetLogSourceCache, scanLocalLogs } from '../src/core/logs/scanner'
import { resolveAccountForRecord } from '../src/core/logs/attribution'
import { filterOverlappingUsage } from '../src/core/services/overlap'
import { estimateQuotaDepletion } from '../src/core/services/quota-timeline'
import { estimateWeeklyQuota } from '../src/core/services/weekly-quota'
import type { LogFileStat, LogSourceAdapter } from '../src/core/logs/types'
import type { LogRecord } from '../src/core/logs/types'
import type { QuotaSnapshot, QuotaWindow, UsageRecord } from '../src/core/types'

let dir = ''
const HOUR = 3_600_000
const DAY = 86_400_000

function makeRecord(id: string, accountId: string, externalId: string, extra: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id,
    accountId,
    providerId: 'deepseek',
    ts: Date.now() - 60_000,
    model: 'deepseek-chat',
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsdMicros: 100,
    costEstimated: true,
    source: 'local-log',
    externalId,
    billingMode: 'api',
    ...extra,
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenpanel-p0-'))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('P0 数据正确性与可靠性回归', () => {
  it('两个独立 Store 实例交错写账户和用量不会互相覆盖（锁内重读磁盘）', async () => {
    const a = await Store.open(dir)
    const b = await Store.open(dir)
    const acc1 = await a.saveAccount({ providerId: 'deepseek', label: 'A', auth: { apiKey: 'key-a' } })
    const acc2 = await b.saveAccount({ providerId: 'deepseek', label: 'B', auth: { apiKey: 'key-b' } })
    expect(acc1.id).not.toBe(acc2.id)

    await a.appendUsage([makeRecord('r1', acc1.id, 'e1')])
    await b.appendUsage([makeRecord('r2', acc2.id, 'e2')])
    // 并发再写各 2 条
    await Promise.all([
      a.appendUsage([makeRecord('r3', acc1.id, 'e3'), makeRecord('r4', acc1.id, 'e4')]),
      b.appendUsage([makeRecord('r5', acc2.id, 'e5'), makeRecord('r6', acc2.id, 'e6')]),
    ])

    const fresh = await Store.open(dir)
    expect(fresh.listAccounts()).toHaveLength(2)
    expect(fresh.getUsageSince(0, Number.MAX_SAFE_INTEGER)).toHaveLength(6)
  })

  it('upsertUsage 用迟到权威账单覆盖旧估算值、保留原 id 且不新增行', async () => {
    const store = await Store.open(dir)
    const account = await store.saveAccount({ providerId: 'deepseek', auth: { apiKey: 'k' } })
    const first = await store.upsertUsage([makeRecord('keep-id', account.id, 'bill-1', { source: 'admin-api', costEstimated: true, costUsdMicros: 100 })])
    expect(first).toEqual({ added: 1, updated: 0 })
    const second = await store.upsertUsage([makeRecord('new-uuid', account.id, 'bill-1', { source: 'admin-api', costEstimated: false, costUsdMicros: 250, inputTokens: 120 })])
    expect(second).toEqual({ added: 0, updated: 1 })
    const all = store.getUsageSince(0, Number.MAX_SAFE_INTEGER)
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ id: 'keep-id', costUsdMicros: 250, costEstimated: false, inputTokens: 120 })
  })

  it('secret.key 内容损坏时拒绝启动并备份，绝不静默覆盖密钥导致密文永久不可解', async () => {
    const store = await Store.open(dir)
    await store.saveAccount({ providerId: 'deepseek', auth: { apiKey: 'secret-value' } })
    const keyFile = path.join(dir, 'secret.key')
    await fs.writeFile(keyFile, 'corrupted-key-bytes', 'utf8')

    await expect(Store.open(dir)).rejects.toThrow()
    expect(await fs.readFile(keyFile, 'utf8')).toBe('corrupted-key-bytes')
    const backups = (await fs.readdir(dir)).filter((name) => name.startsWith('secret.key.corrupt-'))
    expect(backups.length).toBeGreaterThanOrEqual(1)
  })

  it('staging 重建在源文件删除后保留历史；改绑定不重复插行；游标失败不提交', async () => {
    const store = await Store.open(dir)
    const acc1 = await store.saveAccount({ providerId: 'deepseek', label: '一号', auth: { apiKey: 'k1' } })
    const acc2 = await store.saveAccount({ providerId: 'deepseek', label: '二号', auth: { apiKey: 'k2' } })

    let files: LogFileStat[] = [{ path: '/tmp/mock-a.jsonl', sessionId: 's1', size: 100, mtimeMs: 1000 }]
    const payload: Record<string, LogRecord[]> = {
      '/tmp/mock-a.jsonl': [
        { externalId: 'm1', ts: Date.now() - 120_000, model: 'deepseek-chat', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, sessionId: 's1' },
        { externalId: 'm2', ts: Date.now() - 90_000, model: 'deepseek-chat', inputTokens: 20, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, sessionId: 's1' },
      ],
      '/tmp/mock-b.jsonl': [
        { externalId: 'm3', ts: Date.now() - 30_000, model: 'deepseek-chat', inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, sessionId: 's2' },
      ],
    }
    const adapter: LogSourceAdapter = {
      id: 'mock-client',
      name: 'Mock Client',
      description: 'test',
      version: 1,
      capabilities: { tokens: true, cache: true, speed: false, ttft: false },
      detect: async () => ({ available: true, paths: [] }),
      listFiles: async () => files,
      parseFile: async (file) => payload[file.path] ?? [],
    }
    const settings = await store.updateSettings({
      logSources: [{ id: 'mock-client', enabled: true, bindings: [{ accountId: acc1.id }] }],
    })
    const pricing = new Pricing({ updatedAt: 0, models: {} }, 7.2)

    const first = await scanLocalLogs({ store, pricing, settings, adapters: [adapter] })
    expect(first.imported).toBe(2)
    expect(store.listLogStaging('mock-client')).toHaveLength(2)
    const firstIds = store.getUsageSince(0, Number.MAX_SAFE_INTEGER).map((item) => item.id).sort()
    expect(firstIds).toHaveLength(2)

    // 仅补齐 sessionId / project 元数据（token/费用不变）也必须写盘，不能被差异比较漏掉。
    const metaUpdated = await store.reconcileLocalUsage(
      'mock-client',
      store
        .getUsageSince(0, Number.MAX_SAFE_INTEGER)
        .filter((item) => item.source === 'local-log')
        .map((item) => ({ ...item, sessionId: 'session-filled', project: 'proj-filled' })),
    )
    expect(metaUpdated.updated).toBe(2)
    const reopenedAfterMeta = await Store.open(dir)
    expect(reopenedAfterMeta.getUsageSince(0, Number.MAX_SAFE_INTEGER).filter((item) => item.sessionId === 'session-filled')).toHaveLength(2)

    // 1) 源文件消失 + 改绑定到 acc2：暂存层保留历史，已入库行原地改归属不重复。
    files = []
    const rebound = await store.updateSettings({
      logSources: [{ id: 'mock-client', enabled: true, bindings: [{ accountId: acc2.id, modelPattern: '.*' }] }],
    })
    await resetLogSourceCache(dir, 'mock-client')
    await scanLocalLogs({ store, pricing, settings: rebound, adapters: [adapter] })
    const afterMove = store.getUsageSince(0, Number.MAX_SAFE_INTEGER).filter((item) => item.source === 'local-log')
    expect(afterMove).toHaveLength(2)
    expect(afterMove.every((item) => item.accountId === acc2.id)).toBe(true)
    expect(afterMove.map((item) => item.id).sort()).toEqual(firstIds)

    // 2) 新文件写入时注入 reconcile 失败：游标不推进、未入库；下次正常扫描补入库。
    files = [{ path: '/tmp/mock-b.jsonl', sessionId: 's2', size: 50, mtimeMs: 2000 }]
    const originalReconcile = store.reconcileLocalUsage.bind(store)
    let shouldFail = true
    store.reconcileLocalUsage = (async (clientId: string, desired: UsageRecord[]) => {
      if (shouldFail) {
        shouldFail = false
        throw new Error('模拟写盘失败')
      }
      return originalReconcile(clientId, desired)
    }) as Store['reconcileLocalUsage']

    const failed = await scanLocalLogs({ store, pricing, settings: rebound, adapters: [adapter] })
    expect(failed.sources[0]?.errors.some((message) => message.includes('游标未推进'))).toBe(true)
    expect(store.getUsageSince(0, Number.MAX_SAFE_INTEGER).some((item) => item.externalId === 'm3')).toBe(false)
    const cacheAfterFail = await readLogCache(dir)
    expect(cacheAfterFail.files['mock-client']?.['/tmp/mock-b.jsonl']).toBeUndefined()

    const retry = await scanLocalLogs({ store, pricing, settings: rebound, adapters: [adapter] })
    expect(retry.imported).toBe(1)
    expect(store.getUsageSince(0, Number.MAX_SAFE_INTEGER).some((item) => item.externalId === 'm3' && item.accountId === acc2.id)).toBe(true)
  })

  it('providerPattern 绑定优先于日志 hint 与模型名规则，模型+厂商组合绑定优先于纯模型绑定', () => {
    const accA = { id: 'a', providerId: 'glm-plan', label: 'GLM', enabled: true, createdAt: 0, authMasked: {}, hasAuth: true, options: {} }
    const accB = { id: 'b', providerId: 'glm-plan', label: 'GLM 中转', enabled: true, createdAt: 0, authMasked: {}, hasAuth: true, options: { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' } }
    const setting = {
      id: 'claude-code',
      enabled: true,
      bindings: [
        { accountId: 'a', modelPattern: 'glm', providerPattern: 'my-relay.example.com' },
        { accountId: 'b', modelPattern: 'glm' },
      ],
    }
    const viaCombo = resolveAccountForRecord('glm-4.7', setting, [accA, accB], 'anthropic', { baseUrl: 'https://my-relay.example.com/v1' })
    expect(viaCombo.account?.id).toBe('a')
    expect(viaCombo.via).toBe('manual')
    const viaModel = resolveAccountForRecord('glm-4.7', setting, [accA, accB])
    expect(viaModel.account?.id).toBe('b')

    // 仅厂商/baseUrl 绑定：优先于模型名自动规则（如 deepseek 模型不会被通用规则抢走）。
    const deepseekAcc = { id: 'ds', providerId: 'deepseek', label: 'DS', enabled: true, createdAt: 0, authMasked: {}, hasAuth: true, options: {} }
    const onlyProvider = { id: 'c', enabled: true, bindings: [{ accountId: 'a', providerPattern: 'my-relay.example.com' }] }
    const viaProviderOnly = resolveAccountForRecord('deepseek-chat', onlyProvider, [accA, deepseekAcc], undefined, { baseUrl: 'https://my-relay.example.com/v1' })
    expect(viaProviderOnly.account?.id).toBe('a')
  })

  it('重叠计量过滤：同日同账户权威账单替代本机按量日志，套餐日志与 combine 模式不受影响', () => {
    const ts = Date.now() - 60_000
    const records: UsageRecord[] = [
      makeRecord('api', 'acc', 'a1', { source: 'local-log', billingMode: 'api', ts, inputTokens: 50 }),
      makeRecord('bill', 'acc', 'b1', { source: 'relay-log', billingMode: 'api', ts, inputTokens: 80 }),
      makeRecord('plan', 'acc', 'p1', { source: 'local-log', billingMode: 'plan', ts, inputTokens: 20 }),
      makeRecord('other-day', 'acc', 'a2', { source: 'local-log', billingMode: 'api', ts: ts - 2 * DAY, inputTokens: 30 }),
    ]
    const filtered = filterOverlappingUsage(records, 'prefer-authoritative')
    expect(filtered.filtered.map((item) => item.id).sort()).toEqual(['bill', 'other-day', 'plan'])
    expect(filtered.overlapHidden).toMatchObject({ records: 1, accountDays: 1, tokens: 100 })
    expect(filterOverlappingUsage(records, 'combine').filtered).toHaveLength(4)
  })

  it('滑动窗口（resetsAt 随时间前移）能识别周期并给出耗尽预测与周额度估算', () => {
    const now = Date.now()
    const keyWindow: QuotaWindow = { key: '5h', label: '5 小时', remainingPct: 70, resetsAt: now + 5 * HOUR }
    const history5h: QuotaSnapshot[] = [0, 1, 2, 3].map((index) => {
      const at = now - (4 - index) * 20 * 60_000
      return {
        id: `s-${index}`,
        accountId: 'acc',
        providerId: 'claude-plan',
        kind: 'plan',
        source: 'official',
        status: 'ok',
        latencyMs: 10,
        at,
        windows: [{ key: '5h', label: '5 小时', remainingPct: 100 - index * 10, resetsAt: at + 5 * HOUR }],
      }
    })
    const forecast = estimateQuotaDepletion(keyWindow, history5h, now)
    expect(forecast).toBeDefined()
    expect(forecast?.sampleCount).toBe(4)

    const weekWindow: QuotaWindow = { key: 'week', label: '7 天', usedPct: 20, resetsAt: now + 7 * DAY }
    const historyWeek: QuotaSnapshot[] = [0, 1, 2, 3, 4].map((index) => {
      const at = now - (5 - index) * 4 * HOUR
      return {
        id: `w-${index}`,
        accountId: 'acc',
        providerId: 'claude-plan',
        kind: 'plan',
        source: 'official',
        status: 'ok',
        latencyMs: 10,
        at,
        windows: [{ key: 'week', label: '7 天', usedPct: index * 4, resetsAt: at + 7 * DAY }],
      }
    })
    const usage = [0, 1, 2, 3].map((index) =>
      makeRecord(`wu-${index}`, 'acc', `wu-${index}`, {
        providerId: 'claude-plan',
        billingMode: 'plan',
        ts: now - (4.5 - index) * 4 * HOUR,
        inputTokens: 2_000_000,
        outputTokens: 0,
      }),
    )
    const estimate = estimateWeeklyQuota(weekWindow, usage, historyWeek, now, now)
    expect(estimate).toBeDefined()
    expect(estimate?.observedPct).toBeGreaterThanOrEqual(2)
  })
})
