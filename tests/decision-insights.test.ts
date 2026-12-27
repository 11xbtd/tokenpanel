import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildAccountDecision, buildQuotaDecisionBoard, paceOfWindow } from '../src/core/services/quota-decision'
import { buildSessionInsights, compareUsagePeriods } from '../src/core/services/session-insights'
import { reduceAlertState, emptyAlertState } from '../src/core/services/alert-state'
import { getProviderStatuses } from '../src/core/services/provider-status'
import { publishAndReadDeviceSync } from '../src/core/services/device-sync'
import { Pricing } from '../src/core/pricing/pricing'
import { DEFAULT_SETTINGS } from '../src/core/storage/defaults'
import type { AccountPublic, QuotaSnapshot, QuotaWindow, Settings, UsageRecord } from '../src/core/types'

const HOUR = 3_600_000
let dir = ''

function account(id: string, label = id, extraOptions: Partial<AccountPublic['options']> = {}, providerId = 'glm-plan'): AccountPublic {
  return {
    id,
    providerId,
    label,
    enabled: true,
    createdAt: 0,
    authMasked: {},
    hasAuth: true,
    options: extraOptions,
  }
}

function record(id: string, ts: number, extra: Partial<UsageRecord> = {}): UsageRecord {
  return {
    id,
    accountId: 'acc-1',
    providerId: 'glm-plan',
    ts,
    model: 'glm-4.7',
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 500,
    cacheWriteTokens: 100,
    reasoningTokens: 0,
    costUsdMicros: 0,
    costEstimated: false,
    source: 'local-log',
    externalId: id,
    billingMode: 'plan',
    ...extra,
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenpanel-dir7-'))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('方向 4：节奏、binding window 与用池建议', () => {
  const now = Date.now()

  it('paceOfWindow 计算消耗超前比例与预计剩余；未开始窗口不报负无穷节奏', () => {
    // 5h 窗口还剩 1h（已过 80% 时间），剩余 20%（已用 80%）→ paceRatio = 1.0 → pacePct = 0
    const onPace = paceOfWindow({ key: '5h', label: '5 小时', remainingPct: 20, resetsAt: now + HOUR }, now)
    expect(onPace?.pacePct).toBe(0)
    // 已过 80% 时间但剩余 48%（已用 52%）→ paceRatio = 0.65 → 慢于匀速 35%，预计重置还剩余 35%
    const slow = paceOfWindow({ key: '5h', label: '5 小时', remainingPct: 48, resetsAt: now + HOUR }, now)
    expect(slow?.pacePct).toBe(-35)
    expect(slow?.projectedLeftoverPct).toBe(35)
    // 窗口刚开始（剩余 99.9%）不报错
    const fresh = paceOfWindow({ key: '5h', label: '5 小时', remainingPct: 100, resetsAt: now + 4.99 * HOUR }, now)
    expect(fresh?.pacePct).toBeUndefined()
  })

  it('binding window 取最紧窗口；耗尽/限流标记时 usableNow=false 且 availableAt 取最晚阻塞重置时间', () => {
    const windows: QuotaWindow[] = [
      { key: '5h', label: '5 小时', remainingPct: 40, resetsAt: now + 2 * HOUR },
      { key: 'week', label: '7 天', remainingPct: 0, resetsAt: now + 3 * HOUR },
      { key: 'day', label: '每日', remainingPct: 0, resetsAt: now + 8 * HOUR },
    ]
    const decision = buildAccountDecision(account('a'), windows, now)
    expect(decision.bindingWindowKey).toBe('week')
    expect(decision.usableNow).toBe(false)
    expect(decision.availableAt).toBe(now + 8 * HOUR)

    const hit = buildAccountDecision(account('b', 'B', { limitHit: { at: now - 60_000, resetsAt: now + HOUR } }), [{ key: '5h', label: '5h', remainingPct: 90, resetsAt: now + 2 * HOUR }], now)
    expect(hit.usableNow).toBe(false)
    expect(hit.availableAt).toBe(now + HOUR)
  })

  it('用池建议把临近重置且预计用不完的池排在优先用，把限流池标为已受限', () => {
    const accWaste = account('waste', '快重置套餐')
    const accBlocked = account('blocked', '已限流套餐', { limitHit: { at: now - 1000, resetsAt: now + 2 * HOUR, reason: '429' } })
    const latest = new Map<string, QuotaSnapshot>([
      [`waste:plan`, {
        id: 's1', accountId: 'waste', providerId: 'glm-plan', kind: 'plan', source: 'official', status: 'ok', latencyMs: 1, at: now,
        windows: [{ key: '5h', label: '5 小时', remainingPct: 85, resetsAt: now + 1.5 * HOUR }],
      }],
      [`blocked:plan`, {
        id: 's2', accountId: 'blocked', providerId: 'glm-plan', kind: 'plan', source: 'official', status: 'ok', latencyMs: 1, at: now,
        windows: [{ key: '5h', label: '5 小时', remainingPct: 70, resetsAt: now + 3 * HOUR }],
      }],
    ])
    const board = buildQuotaDecisionBoard({ accounts: [accWaste, accBlocked], latest, now })
    const useItem = board.suggestions.find((item) => item.accountId === 'waste')
    const blockItem = board.suggestions.find((item) => item.accountId === 'blocked')
    expect(useItem?.action).toBe('use')
    expect(blockItem?.action).toBe('blocked')
    expect(board.headline).toBeTruthy()

    // 无额度窗口的纯按量账户被标记 limitHit 时也应生成 decision 与 blocked 建议
    const apiOnly = account('api-only', '按量账户', { limitHit: { at: now - 1000, resetsAt: now + HOUR } }, 'deepseek')
    const apiBoard = buildQuotaDecisionBoard({ accounts: [apiOnly], latest: new Map(), now })
    expect(apiBoard.accounts['api-only']?.limitHit).toBeDefined()
    expect(apiBoard.accounts['api-only']?.usableNow).toBe(false)
    expect(apiBoard.suggestions[0]?.action).toBe('blocked')
  })
})

describe('方向 3：5m/1h 缓存分开计价与模型别名', () => {
  it('5m 写与 1h 写按不同倍率计费（1h = 5m × 1.6 或显式价格），别名命中规范模型价目', () => {
    const pricing = new Pricing({ updatedAt: 0, models: {} }, 7.2)
    pricing.setOverrides({
      updatedAt: 1,
      models: {
        'real-model': { inputPerM: 10, outputPerM: 20, cacheReadPerM: 1, cacheWritePerM: 12.5, cacheWrite1hPerM: 20, currency: 'USD' },
      },
    })
    pricing.setModelAliases({ 'alias-model': 'real-model' })
    const result = pricing.estimateCost({
      model: 'alias-model',
      inputTokens: 1_000_000, // $10
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 200, // 其中 100 是 1h、100 是 5m
      cacheWrite1hTokens: 100,
    })
    // 1h: 100 * 20/1e6 = $0.002；5m: 100 * 12.5/1e6 = $0.00125 → 合计 $10.00325 = 10_003_250 micros
    expect(result.usdMicros).toBe(10_003_250)
    expect(result.matchKey).toBe('real-model')
  })
})

describe('方向 5：会话/项目拆解与区间对比', () => {
  it('按项目与 sessionId 聚合，峰值上下文取单次最大输入（含缓存）', () => {
    const t = Date.now() - 10 * HOUR
    const records: UsageRecord[] = [
      record('r1', t, { project: 'alpha', sessionId: 'sess-1', inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 100 }),
      record('r2', t + HOUR, { project: 'alpha', sessionId: 'sess-1', inputTokens: 2000, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 500 }),
      record('r3', t + 2 * HOUR, { project: 'beta', sessionId: 'sess-2', inputTokens: 500, outputTokens: 100 }),
    ]
    const insights = buildSessionInsights(records, { from: t - HOUR, to: t + 3 * HOUR })
    expect(insights.projects.map((row) => row.project)).toEqual(['alpha', 'beta'])
    expect(insights.projects[0]?.tokens).toBe(100 + 900 + 100 + 2000 + 3000 + 500)
    const session = insights.sessions.find((row) => row.sessionId === 'sess-1')
    expect(session?.peakContextTokens).toBe(2000 + 3000)
    expect(session?.calls).toBe(2)
  })

  it('compareUsagePeriods 返回两个区间差值百分比', () => {
    const now = Date.now()
    const records: UsageRecord[] = [
      record('old', now - 10 * HOUR, { inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      record('new1', now - 2 * HOUR, { inputTokens: 150, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
      record('new2', now - 1 * HOUR, { inputTokens: 150, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    ]
    const cmp = compareUsagePeriods(records, { from: now - 4 * HOUR, to: now }, { from: now - 12 * HOUR, to: now - 8 * HOUR })
    expect(cmp.a.stats.calls).toBe(2)
    expect(cmp.b.stats.calls).toBe(1)
    expect(cmp.deltaPct.tokens).toBeCloseTo(200, 1)
  })
})

describe('方向 7：持久化告警状态机、厂商状态与多设备同步', () => {
  it('非鉴权失败按阈值门控、冷却落盘持久、恢复带迟滞并发送一次恢复通知、套餐到期提醒', () => {
    const settings: Settings = structuredClone(DEFAULT_SETTINGS)
    settings.alerts.enabled = true
    settings.alerts.failureThreshold = 2
    settings.alerts.cooldownHours = 6
    settings.alerts.hysteresisPct = 5
    settings.alerts.recoveryNotify = true
    settings.alerts.planExpiresDays = 7

    const acc = account('acc1', '测试账户', { planExpiresAt: Date.now() + 3 * 24 * HOUR })
    const planWindow: QuotaWindow = { key: '5h', label: '5 小时', remainingPct: 10, resetsAt: Date.now() + 2 * HOUR }
    const snap: QuotaSnapshot = {
      id: 's', accountId: 'acc1', providerId: 'glm-plan', kind: 'plan', source: 'official', status: 'ok', latencyMs: 1, at: Date.now(),
      windows: [planWindow],
    }
    let state = emptyAlertState()

    // 第一次非鉴权失败：streak=1 < 2，不推送 fetch_error（但 plan_low 与 plan_expiring 会推）
    const r1 = reduceAlertState(state, {
      accounts: [acc],
      latest: new Map([[`acc1:plan`, snap]]),
      sync: { acc1: { accountId: 'acc1', at: 1000, status: 'error', code: 'network', message: 'ETIMEDOUT' } },
      settings,
      todayActualDisplay: 0,
      now: Date.now(),
    }, { push: true })
    state = r1.next
    expect(r1.toNotify.some((event) => event.type === 'fetch_error')).toBe(false)
    expect(r1.toNotify.some((event) => event.type === 'plan_expiring')).toBe(true)
    expect(r1.toNotify.some((event) => event.type === 'plan_low')).toBe(true)

    // 同一 sync.at 重复归约不会重复累计失败次数
    const r2 = reduceAlertState(state, {
      accounts: [acc],
      latest: new Map([[`acc1:plan`, snap]]),
      sync: { acc1: { accountId: 'acc1', at: 1000, status: 'error', code: 'network', message: 'ETIMEDOUT' } },
      settings,
      todayActualDisplay: 0,
      now: Date.now() + 1000,
    }, { push: true })
    expect(r2.next.failureStreak.acc1).toBe(1)
    // 冷却期内不重复推 plan_low
    expect(r2.toNotify.filter((event) => event.type === 'plan_low')).toHaveLength(0)

    // 新一次失败（不同 sync.at）→ streak=2 触发 fetch_error
    const r3 = reduceAlertState(state, {
      accounts: [acc],
      latest: new Map([[`acc1:plan`, snap]]),
      sync: { acc1: { accountId: 'acc1', at: 2000, status: 'error', code: 'network', message: 'ETIMEDOUT' } },
      settings,
      todayActualDisplay: 0,
      now: Date.now() + 2000,
    }, { push: true })
    state = r3.next
    expect(r3.toNotify.some((event) => event.type === 'fetch_error')).toBe(true)

    // 余量回升到 13%（高于阈值 20%? 未高于；设 remainingBelowPct=12 则 threshold+hysteresis=17，13% 仍在迟滞区）
    settings.alerts.remainingBelowPct = 12
    const hysteresisSnap = { ...snap, windows: [{ ...planWindow, remainingPct: 13 }] }
    const r4 = reduceAlertState(state, {
      accounts: [acc],
      latest: new Map([[`acc1:plan`, hysteresisSnap]]),
      sync: { acc1: { accountId: 'acc1', at: 3000, status: 'ok' } },
      settings,
      todayActualDisplay: 0,
      now: Date.now() + 3000,
    }, { push: true })
    state = r4.next
    expect(Object.keys(state.active).some((key) => key.startsWith('plan_low:'))).toBe(true)
    expect(r4.toNotify.some((event) => event.resolved && event.message.includes('5 小时'))).toBe(false)

    // 余量升到 18%（≥ 12+5=17）→ 判定恢复并发一次 recovery
    const recoveredSnap = { ...snap, windows: [{ ...planWindow, remainingPct: 18 }] }
    const r5 = reduceAlertState(state, {
      accounts: [acc],
      latest: new Map([[`acc1:plan`, recoveredSnap]]),
      sync: { acc1: { accountId: 'acc1', at: 4000, status: 'ok' } },
      settings,
      todayActualDisplay: 0,
      now: Date.now() + 4000,
    }, { push: true })
    expect(Object.keys(r5.next.active).some((key) => key.startsWith('plan_low:'))).toBe(false)
    expect(r5.toNotify.filter((event) => event.type === 'recovery' && event.message.includes('5 小时')).length).toBe(1)
  })

  it('厂商状态拉取 Statuspage JSON 并缓存 5 分钟（TTL 内不重复请求）', async () => {
    let calls = 0
    const fakeFetch = (async () => {
      calls++
      return new Response(JSON.stringify({ status: { indicator: 'minor', description: 'Elevated error rates' }, incidents: [{ name: 'Claude API 延迟升高', status: 'investigating' }, { name: '旧故障', status: 'resolved' }] }), { status: 200 })
    }) as typeof fetch
    const accounts = [account('c1', 'Claude', {}, 'claude-plan')]

    const first = await getProviderStatuses(accounts, dir, fakeFetch, { now: 100_000 })
    expect(first).toHaveLength(1)
    expect(first[0]?.indicator).toBe('minor')
    expect(first[0]?.incidents).toEqual(['Claude API 延迟升高'])
    expect(calls).toBe(1)

    const second = await getProviderStatuses(accounts, dir, fakeFetch, { now: 200_000 })
    expect(second[0]?.indicator).toBe('minor')
    expect(calls).toBe(1)
  })

  it('多设备文件夹同步只交换本机日志日汇总与额度，不含密钥/正文，并识别对端设备', async () => {
    const folder = path.join(dir, 'shared')
    const now = Date.now()
    const latest = new Map<string, QuotaSnapshot>([['a1:plan', {
      id: 's', accountId: 'a1', providerId: 'glm-plan', kind: 'plan', source: 'official', status: 'ok', latencyMs: 1, at: now,
      windows: [{ key: '5h', label: '5h', remainingPct: 66, resetsAt: now + HOUR }],
    }]])
    const usage = [
      record('local1', now - HOUR, { source: 'local-log', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, meta: { prompt: 'SECRET_PROMPT_TEXT' } }),
      record('api1', now - HOUR, { source: 'admin-api', inputTokens: 999999, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }),
    ]
    const accs = [account('a1', '电脑账户')]

    await publishAndReadDeviceSync({ folder, enabled: true, deviceId: 'devA', label: 'A 电脑', accounts: accs, latest, usage, publish: true, now })
    await publishAndReadDeviceSync({ folder, enabled: true, deviceId: 'devB', label: 'B 电脑', accounts: accs, latest, usage, publish: true, now })
    const viewA = await publishAndReadDeviceSync({ folder, enabled: true, deviceId: 'devA', label: 'A 电脑', accounts: accs, latest, usage, publish: false, now })

    expect(viewA.peers).toHaveLength(2)
    expect(viewA.peers.find((peer) => peer.source === 'local')?.deviceId).toBe('devA')
    expect(viewA.peers.find((peer) => peer.source === 'peer')?.label).toBe('B 电脑')
    // 只统计本机日志（1200 token），不含官方 API 的 999999
    expect(viewA.peers.find((peer) => peer.source === 'local')?.totalTokens30d).toBe(1200)

    const rawFile = await fs.readFile(path.join(folder, 'tokenpanel-sync-devA.json'), 'utf8')
    expect(rawFile).not.toContain('SECRET_PROMPT_TEXT')
    expect(rawFile).not.toContain('apiKey')
  })
})
