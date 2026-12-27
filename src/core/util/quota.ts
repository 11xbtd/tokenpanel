import type { QuotaColorThresholds, QuotaSnapshot, QuotaWindow } from '../types'

const RESET_TOLERANCE_MS = 60_000

export const DEFAULT_QUOTA_COLORS: QuotaColorThresholds = { warningPct: 50, dangerPct: 20 }

export function validQuotaColors(value: unknown): value is QuotaColorThresholds {
  if (!value || typeof value !== 'object') return false
  const { warningPct, dangerPct } = value as QuotaColorThresholds
  return Number.isFinite(warningPct) && Number.isFinite(dangerPct)
    && dangerPct >= 0 && warningPct <= 100 && dangerPct < warningPct
}

/** 旧配置和旧备份缺少颜色分级时补默认值，独立于通知告警阈值。 */
export function quotaColorThresholds(value?: Partial<QuotaColorThresholds> | null): QuotaColorThresholds {
  return validQuotaColors(value) ? { warningPct: value.warningPct, dangerPct: value.dangerPct } : { ...DEFAULT_QUOTA_COLORS }
}

/** 从 key/label 推断窗口时长（小时），认不出来返回 undefined。 */
export function windowPeriodHours(window: QuotaWindow): number | undefined {
  const text = `${window.key} ${window.label}`.toLowerCase()
  const hours = /(\d+(?:\.\d+)?)\s*(?:小时|hours?|h\b)/.exec(text)
  if (hours) return Number(hours[1])
  const days = /(\d+)\s*(?:天|days?|d\b)/.exec(text)
  if (days) return Number(days[1]) * 24
  if (/周|week|7d/.test(text)) return 24 * 7
  if (/月|month|30d/.test(text)) return 24 * 30
  return undefined
}

/** 各厂商返回的窗口顺序不一样，这里固定成短周期在前，卡片行序才能对齐。 */
export function sortQuotaWindows(windows: QuotaWindow[]): QuotaWindow[] {
  return [...windows].sort((a, b) => {
    const pa = windowPeriodHours(a) ?? Number.MAX_SAFE_INTEGER
    const pb = windowPeriodHours(b) ?? Number.MAX_SAFE_INTEGER
    if (pa !== pb) return pa - pb
    if (a.resetsAt !== undefined && b.resetsAt !== undefined && a.resetsAt !== b.resetsAt) return a.resetsAt - b.resetsAt
    return a.label.localeCompare(b.label, 'zh-CN')
  })
}

export function windowUsedPct(window: QuotaWindow): number | undefined {
  if (window.usedPct !== undefined) return window.usedPct
  if (window.remainingPct !== undefined) return 100 - window.remainingPct
  if (window.used !== undefined && window.total && window.total > 0) return (window.used / window.total) * 100
  return undefined
}

/**
 * 判断窗口是否属于“滑动窗口”（每次查询返回的绝对 resetsAt 都在往后滑，但距现在的时间长度近似固定）。
 * 显式 `rolling` 优先；否则用历史快照中“剩余时长近似不变而绝对重置点移动超过 5 分钟”的证据自动识别。
 */
export function isSlidingWindow(window: QuotaWindow, history: QuotaSnapshot[], referenceAt: number): boolean {
  if (window.rolling !== undefined) return window.rolling
  if (!window.resetsAt) return false
  const currentSpan = window.resetsAt - referenceAt
  return history.some((snapshot) => {
    if (snapshot.status !== 'ok' || snapshot.at >= referenceAt) return false
    const past = snapshot.windows?.find((item) => item.key === window.key)
    if (!past?.resetsAt) return false
    if (Math.abs(past.resetsAt - window.resetsAt!) <= 5 * 60_000) return false
    return Math.abs((past.resetsAt - snapshot.at) - currentSpan) <= 30 * 60_000
  })
}

/** 固定窗口按重置时间对齐；滑动窗口按“距重置剩余时长”对齐，避免把历史样本全部滤掉。 */
export function sameWindowCycle(
  pastResetsAt: number | undefined,
  pastAt: number,
  window: QuotaWindow,
  referenceAt: number,
  resetsAt: number,
  sliding: boolean,
): boolean {
  if (!pastResetsAt) return false
  if (!sliding) return Math.abs(pastResetsAt - resetsAt) <= RESET_TOLERANCE_MS
  if (pastAt > referenceAt) return false
  return Math.abs((pastResetsAt - pastAt) - (resetsAt - referenceAt)) <= 30 * 60_000
}

/** 接口本次漏给 resetsAt、但用量没有回退且上次重置时间仍在未来时，沿用上次值并打 carriedReset 标记。 */
export function carryForwardResets(
  previousWindows: QuotaWindow[] | undefined,
  currentWindows: QuotaWindow[] | undefined,
  now: number,
): QuotaWindow[] | undefined {
  if (!currentWindows) return currentWindows
  if (!previousWindows || previousWindows.length === 0) return currentWindows
  return currentWindows.map((window) => {
    if (window.resetsAt !== undefined) return window
    const past = previousWindows.find((item) => item.key === window.key)
    if (!past?.resetsAt || past.resetsAt <= now) return window
    const curUsed = windowUsedPct(window)
    const pastUsed = windowUsedPct(past)
    if (curUsed !== undefined && pastUsed !== undefined && curUsed < pastUsed - 1) return window
    return { ...window, resetsAt: past.resetsAt, carriedReset: true }
  })
}


export function quotaWindowRemainingPct(window: QuotaWindow): number | undefined {
  if (window.remainingPct !== undefined && Number.isFinite(window.remainingPct)) return Math.min(100, Math.max(0, window.remainingPct))
  const used = windowUsedPct(window)
  return used !== undefined && Number.isFinite(used) ? Math.min(100, Math.max(0, 100 - used)) : undefined
}

export interface GatingWindowInfo {
  key: string
  label: string
  /** 限制窗口的重置时间，即真正恢复可用的参考时刻。 */
  resumesAt?: number
}

/**
 * 长窗口额度耗尽时，短窗口即便先重置也无法真正使用。
 * 当 target 在自身重置时刻仍处于某个“更长周期且当前已耗尽”的窗口重置时间之前时，返回最晚解除的限制窗口。
 */
export function gatingWindowForWindow(target: QuotaWindow, allWindows: QuotaWindow[], now = Date.now()): GatingWindowInfo | undefined {
  const targetPeriod = windowPeriodHours(target)
  if (!targetPeriod || !target.resetsAt || target.resetsAt <= now) return undefined
  const blockers = allWindows.filter((item) => {
    if (item.key === target.key) return false
    const period = windowPeriodHours(item)
    if (!period || period <= targetPeriod) return false
    const remaining = quotaWindowRemainingPct(item)
    if (remaining === undefined || remaining > 0) return false
    // 限制窗口若在本窗口重置之前已经重置，届时它已恢复，不再构成阻塞。
    if (item.resetsAt !== undefined && item.resetsAt <= target.resetsAt!) return false
    return true
  })
  if (blockers.length === 0) return undefined
  blockers.sort((a, b) => (b.resetsAt ?? Number.MAX_SAFE_INTEGER) - (a.resetsAt ?? Number.MAX_SAFE_INTEGER))
  const top = blockers[0]
  return { key: top.key, label: top.label, ...(top.resetsAt !== undefined ? { resumesAt: top.resetsAt } : {}) }
}
