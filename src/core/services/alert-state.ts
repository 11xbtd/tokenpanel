import { randomUUID } from 'node:crypto'
import type { AccountPublic, AlertEvent, AlertType, QuotaSnapshot, Settings, SyncState } from '../types'
import { dateKey } from '../util/time'

export interface PersistedAlertItem {
  key: string
  accountId?: string
  type: AlertType
  severity: 'warn' | 'danger'
  message: string
  firstAt: number
  lastSentAt?: number
  threshold?: number
  windowKey?: string
  windowLabel?: string
}

export interface PersistedAlertState {
  version: 1
  active: Record<string, PersistedAlertItem>
  failureStreak: Record<string, number>
  failureSeenAt: Record<string, number>
}

export function emptyAlertState(): PersistedAlertState {
  return { version: 1, active: {}, failureStreak: {}, failureSeenAt: {} }
}

export interface CandidateArgs {
  accounts: AccountPublic[]
  latest: Map<string, QuotaSnapshot>
  sync: Record<string, SyncState>
  settings: Settings
  todayActualDisplay: number
  now: number
}

interface CandidateItem extends Omit<PersistedAlertItem, 'firstAt'> {
  severity: 'warn' | 'danger'
}

function baseCandidates(args: CandidateArgs, streaks?: Record<string, number>, ignoreFailureStreak = false): CandidateItem[] {
  const items: CandidateItem[] = []
  const alerts = args.settings.alerts
  for (const account of args.accounts) {
    if (!account.enabled) continue
    const balanceSnapshot = args.latest.get(`${account.id}:balance`) ?? args.latest.get(`${account.id}:relay`)
    const planSnapshot = args.latest.get(`${account.id}:plan`)
    const balanceThreshold = account.options.thresholds?.balanceBelow ?? alerts.balanceBelowDefault
    if (balanceThreshold !== undefined && balanceThreshold > 0 && balanceSnapshot?.balance !== undefined) {
      if (balanceSnapshot.balance < balanceThreshold) {
        items.push({
          key: `balance_low:${account.id}`,
          accountId: account.id,
          type: 'balance_low',
          severity: balanceSnapshot.balance <= 0 ? 'danger' : 'warn',
          message: `${account.label} 余额 ${balanceSnapshot.balance.toFixed(2)} ${balanceSnapshot.currency ?? ''}，低于阈值 ${balanceThreshold}`,
          threshold: balanceThreshold,
        })
      }
    }
    const remainingThreshold = account.options.thresholds?.remainingBelowPct ?? alerts.remainingBelowPct
    const windows = planSnapshot?.windows ?? balanceSnapshot?.windows ?? []
    for (const window of windows) {
      if (window.remainingPct === undefined) continue
      if (window.remainingPct < remainingThreshold) {
        items.push({
          key: `plan_low:${account.id}:${window.key}`,
          accountId: account.id,
          type: 'plan_low',
          severity: window.remainingPct <= 5 ? 'danger' : 'warn',
          message: `${account.label} · ${window.label} 剩余 ${window.remainingPct.toFixed(0)}%，低于阈值 ${remainingThreshold}%`,
          threshold: remainingThreshold,
          windowKey: window.key,
          windowLabel: window.label,
        })
      }
    }

    const planExpiresAt = account.options.planExpiresAt
    const expiresDays = alerts.planExpiresDays ?? 7
    if (planExpiresAt !== undefined && Number.isFinite(planExpiresAt) && expiresDays > 0) {
      const diffMs = planExpiresAt - args.now
      if (diffMs <= expiresDays * 86_400_000) {
        const label = new Date(planExpiresAt).toLocaleDateString('zh-CN')
        items.push({
          key: `plan_expiring:${account.id}`,
          accountId: account.id,
          type: 'plan_expiring',
          severity: diffMs <= 0 ? 'danger' : 'warn',
          message:
            diffMs <= 0
              ? `${account.label} 套餐已于 ${label} 到期`
              : `${account.label} 套餐将于 ${Math.max(1, Math.ceil(diffMs / 86_400_000))} 天内到期（${label}）`,
        })
      }
    }

    const sync = args.sync[account.id]
    if (sync?.status === 'error' && sync.message) {
      const auth = sync.code === 'auth'
      const streak = ignoreFailureStreak ? 1 : (streaks?.[account.id] ?? 1)
      const failureThreshold = alerts.failureThreshold ?? 2
      if (auth || streak >= failureThreshold || ignoreFailureStreak) {
        items.push({
          key: `${auth ? 'auth_error' : 'fetch_error'}:${account.id}`,
          accountId: account.id,
          type: auth ? 'auth_error' : 'fetch_error',
          severity: auth ? 'danger' : 'warn',
          message: `${account.label} 刷新失败：${sync.message}`,
        })
      }
    }
  }

  const daily = alerts.dailySpendAbove
  if (daily !== undefined && daily > 0 && args.todayActualDisplay > daily) {
    items.push({
      key: `spend_high:${dateKey(args.now)}`,
      type: 'spend_high',
      severity: 'warn',
      message: `今日实际计费 ${args.todayActualDisplay.toFixed(2)}，超过日限额 ${daily}`,
    })
  }
  return items
}

/** 面板即时展示用：不做持久化、不做失败次数门控，但包含套餐到期提醒。 */
export function currentCandidateAlerts(args: Omit<CandidateArgs, 'now'> & { now?: number }): AlertEvent[] {
  if (!args.settings.alerts.enabled) return []
  const now = args.now ?? Date.now()
  return baseCandidates({ ...args, now }, undefined, true).map(toEvent)
}

function toEvent(item: Pick<PersistedAlertItem, 'key' | 'type' | 'message' | 'severity'> & { accountId?: string }): AlertEvent {
  return {
    id: randomUUID(),
    at: Date.now(),
    ...(item.accountId ? { accountId: item.accountId } : {}),
    type: item.type,
    severity: item.severity,
    message: item.message,
    dedupeKey: item.key,
  }
}

/**
 * 持久化告警状态机：
 * - Webhook 冷却（lastSentAt）落盘，重启后不会重发；
 * - 非鉴权类错误连续失败 N 次才推送；auth 错误立即推送；
 * - 余量恢复带迟滞（默认 5 个百分点）；
 * - 已推送过的告警恢复时，按配置发一次“已恢复”通知（恢复事件不落冷却表，避免循环）。
 */
export function reduceAlertState(
  prev: PersistedAlertState,
  args: CandidateArgs,
  options: { push: boolean },
): { next: PersistedAlertState; active: AlertEvent[]; toNotify: AlertEvent[] } {
  const now = args.now
  const next = emptyAlertState()
  next.failureStreak = { ...prev.failureStreak }
  next.failureSeenAt = { ...prev.failureSeenAt }

  if (!args.settings.alerts.enabled) {
    return { next, active: [], toNotify: [] }
  }

  // 按 sync.at 去重累计连续失败次数（同一轮失败的快照被多次查看不会重复计数）。
  for (const account of args.accounts) {
    if (!account.enabled) continue
    const sync = args.sync[account.id]
    if (sync?.status === 'error') {
      if (prev.failureSeenAt[account.id] !== sync.at) {
        next.failureStreak[account.id] = (prev.failureStreak[account.id] ?? 0) + 1
        next.failureSeenAt[account.id] = sync.at
      }
    } else {
      delete next.failureStreak[account.id]
      delete next.failureSeenAt[account.id]
    }
  }

  const rawCandidates = baseCandidates(args, next.failureStreak, false)

  const activeMap = new Map<string, PersistedAlertItem>()
  for (const item of rawCandidates) {
    const previous = prev.active[item.key]
    activeMap.set(item.key, {
      ...item,
      firstAt: previous?.firstAt ?? now,
      ...(previous?.lastSentAt !== undefined ? { lastSentAt: previous.lastSentAt } : {}),
    })
  }

  // 迟滞：低于阈值的 plan_low 只有在余量回升到 threshold + hysteresisPct 以上才算恢复。
  const hysteresis = args.settings.alerts.hysteresisPct ?? 5
  for (const [key, previous] of Object.entries(prev.active)) {
    if (activeMap.has(key) || previous.type !== 'plan_low' || !previous.accountId || !previous.windowKey || previous.threshold === undefined) continue
    const snapshot = args.latest.get(`${previous.accountId}:plan`) ?? args.latest.get(`${previous.accountId}:balance`) ?? args.latest.get(`${previous.accountId}:relay`)
    const window = snapshot?.windows?.find((item) => item.key === previous.windowKey)
    const account = args.accounts.find((item) => item.id === previous.accountId)
    const currentThreshold = account?.options.thresholds?.remainingBelowPct ?? args.settings.alerts.remainingBelowPct ?? previous.threshold
    if (window?.remainingPct !== undefined && window.remainingPct < currentThreshold + hysteresis) {
      activeMap.set(key, {
        ...previous,
        threshold: currentThreshold,
        message: previous.message.replace(/剩余 \d+%/, `剩余 ${window.remainingPct.toFixed(0)}%`),
      })
    }
  }

  const cooldownMs = args.settings.alerts.cooldownHours * 3_600_000
  const toNotify: AlertEvent[] = []
  for (const [key, item] of activeMap) {
    const lastSent = item.lastSentAt
    const due = lastSent === undefined || now - lastSent >= cooldownMs
    if (options.push && due) {
      toNotify.push(toEvent(item))
      item.lastSentAt = now
    }
    next.active[key] = item
  }

  for (const [key, previous] of Object.entries(prev.active)) {
    if (key in next.active) continue
    if (options.push && previous.lastSentAt !== undefined && args.settings.alerts.recoveryNotify !== false) {
      toNotify.push({
        id: randomUUID(),
        at: now,
        ...(previous.accountId ? { accountId: previous.accountId } : {}),
        type: 'recovery',
        severity: 'warn',
        resolved: true,
        message: `已恢复：${previous.message}`,
        dedupeKey: `recovered:${key}:${now}`,
      })
    }
  }

  const active = [...activeMap.values()].map((item) => ({
    ...toEvent(item),
    id: `active:${item.key}`,
    at: item.firstAt,
  }))
  return { next, active, toNotify }
}
