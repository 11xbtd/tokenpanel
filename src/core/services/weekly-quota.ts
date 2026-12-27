import type { QuotaSnapshot, QuotaWindow, UsageRecord, WeeklyQuotaEstimate } from '../types'
import { isSlidingWindow, sameWindowCycle, windowPeriodHours, windowUsedPct } from '../util/quota'
import { DAY_MS } from '../util/time'

const WEEK_HOURS = 168
/** 百分比接口一般保留两位小数，0.5 个百分点的区间舍入误差已很小，可在不足 2% 时兜底。 */
const MIN_DELTA_PCT = 2
const FALLBACK_DELTA_PCT = 0.5
const RECENT_SPAN_COUNT = 8

/**
 * 从窗口 key 里认模型限定词：Claude 的 `week-opus`、MiniMax 的 `模型:week`。
 * `general`/`pool` 这类是厂商的通用池，不对应日志里的模型名，按全账户统计。
 */
function windowModelHint(window: QuotaWindow): string | undefined {
  const pair = /^(.*):(?:week|5h)$/i.exec(window.key)
  if (pair && pair[1] && !/^(general|pool)$/i.test(pair[1])) return pair[1]
  return /^week-(.+)$/i.exec(window.key)?.[1]
}

function recordTokens(record: UsageRecord): number {
  return record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens
}


const clampPct = (value: number): number => Math.min(100, Math.max(0, value))

interface Observation {
  at: number
  pct: number
}

/** 同一周期内的百分比观测点，起点固定为重置时刻的 0%。 */
function observationsOf(
  window: QuotaWindow,
  history: QuotaSnapshot[],
  measuredAt: number,
  resetsAt: number,
  cycleStart: number,
  sliding: boolean,
): Observation[] {
  const points = new Map<number, number>()
  for (const snapshot of history) {
    if (snapshot.status !== 'ok' || snapshot.at < cycleStart || snapshot.at > measuredAt) continue
    const past = snapshot.windows?.find((item) => item.key === window.key)
    // 固定窗口重置时间对不上的属于别的周期；滑动窗口改按剩余时长跨度匹配。
    if (!past?.resetsAt || !sameWindowCycle(past.resetsAt, snapshot.at, window, measuredAt, resetsAt, sliding)) continue
    const pct = windowUsedPct(past)
    if (pct === undefined || !Number.isFinite(pct)) continue
    points.set(snapshot.at, clampPct(pct))
  }
  const current = windowUsedPct(window)
  if (current !== undefined && Number.isFinite(current)) points.set(measuredAt, clampPct(current))
  // 滑动窗口没有固定“周期起点归零”时刻，不能人为塞入 0% 锚点。
  if (!sliding) points.set(cycleStart, 0)
  return [...points.entries()]
    .map(([at, pct]) => ({ at, pct }))
    .sort((a, b) => a.at - b.at)
}

/**
 * 周/月额度总量未知，厂商只给百分比。用「本机 token 增量 ÷ 额度百分比增量」折算到 100%（按原始 token 口径）。
 * 只看相邻两次刷新会被高频刷新切碎，因此对最近若干锚点到当前的跨度求估计值并取中位数平滑，
 * 优先用涨幅 ≥ 2% 的跨度，不足时放宽到 ≥ 0.5%。同时给出本机日志解释掉的已用额度占比（localCoveragePct）。
 */
export function estimateWeeklyQuota(
  window: QuotaWindow,
  records: UsageRecord[],
  history: QuotaSnapshot[],
  measuredAt: number,
  now: number,
): WeeklyQuotaEstimate | undefined {
  // 厂商已经给出 token 绝对总量时直接看官方值，不需要反推。
  if (window.total !== undefined && window.total > 0 && /token/i.test(window.unit ?? '')) return undefined
  const periodHours = windowPeriodHours(window)
  // 短窗口（如 5 小时）波动快、权重噪音大，只对周窗口和月窗口这类 ≥7 天窗口做总量反推。
  if (!periodHours || periodHours < WEEK_HOURS) return undefined
  const periodMs = periodHours * 3_600_000
  const resetsAt = window.resetsAt
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= now) return undefined
  const currentPct = windowUsedPct(window)
  if (currentPct === undefined || !Number.isFinite(currentPct)) return undefined
  const usedPct = clampPct(currentPct)
  const cutoff = Math.min(measuredAt, now)
  const sliding = isSlidingWindow(window, history, cutoff)
  const cycleStart = sliding ? cutoff - periodMs : resetsAt - periodMs
  if (usedPct <= 0 || cutoff <= cycleStart) return undefined

  const hint = windowModelHint(window)
  const needle = hint?.toLowerCase()
  const scoped = records
    .filter(
      (record) =>
        record.ts >= cycleStart &&
        record.ts <= cutoff &&
        (!needle || record.model.toLowerCase().includes(needle)),
    )
    .sort((a, b) => a.ts - b.ts)

  const points = observationsOf(window, history, cutoff, resetsAt, cycleStart, sliding)
  if (points.length < 2) return undefined

  // 每个观测点对应的本机累计原始 token 与缓存读取 token，方便任意区间 O(1) 求差。
  const cumRaw: number[] = []
  const cumCache: number[] = []
  let cursor = 0
  let runningRaw = 0
  let runningCache = 0
  for (const point of points) {
    while (cursor < scoped.length && scoped[cursor].ts <= point.at) {
      runningRaw += recordTokens(scoped[cursor])
      runningCache += scoped[cursor].cacheReadTokens
      cursor += 1
    }
    cumRaw.push(runningRaw)
    cumCache.push(runningCache)
  }

  // 外部消耗提示仍按相邻区间判断：额度明显上涨但本机一条记录都没有。
  let externalUsageDetected = false
  for (let index = 1; index < points.length; index += 1) {
    const deltaPct = points[index].pct - points[index - 1].pct
    const deltaTokens = cumRaw[index] - cumRaw[index - 1]
    if (deltaPct >= MIN_DELTA_PCT && deltaTokens === 0) externalUsageDetected = true
  }

  const lastIndex = points.length - 1
  const lastAt = points[lastIndex].at
  const buildCandidate = (anchorIndex: number) => {
    const rawTokens = cumRaw[lastIndex] - cumRaw[anchorIndex]
    const cache = cumCache[lastIndex] - cumCache[anchorIndex]
    const pct = Math.round((points[lastIndex].pct - points[anchorIndex].pct) * 10_000) / 10_000
    if (rawTokens <= 0 || pct <= 0) return undefined
    return {
      from: points[anchorIndex].at,
      to: lastAt,
      rawTokens,
      pct,
      total: (rawTokens * 100) / pct,
      share: Math.min(100, Math.max(0, (cache / rawTokens) * 100)),
    }
  }

  // 候选池取最近最多 8 个真实观测区间切出来的「锚点 → 当前」跨度：平滑单段抖动，也避开很久之前的外部消耗段。
  const hasZeroAnchor = !sliding && points[0].at === cycleStart
  const realFirstIndex = hasZeroAnchor ? 1 : 0
  const recentFirstAnchor = Math.max(realFirstIndex, lastIndex - RECENT_SPAN_COUNT)
  const pool: NonNullable<ReturnType<typeof buildCandidate>>[] = []
  for (let anchor = lastIndex - 1; anchor >= recentFirstAnchor; anchor -= 1) {
    const candidate = buildCandidate(anchor)
    if (candidate && candidate.pct >= FALLBACK_DELTA_PCT) pool.push(candidate)
  }

  let candidates = pool.filter((candidate) => candidate.pct >= MIN_DELTA_PCT)
  if (candidates.length === 0) candidates = pool
  if (candidates.length === 0 && hasZeroAnchor) {
    // 本周期只有当前一个真实观测值时才退回 0% 锚点，避免把周期前的外部消耗算进分母。
    const zeroCandidate = buildCandidate(0)
    if (zeroCandidate) candidates = [zeroCandidate]
  }
  if (candidates.length === 0) return undefined

  // 按估算总量取中位数；多个候选估计值相同（或一样接近中位数）时取时间最新的一段，保证展示区间具体可信。
  const sortedTotals = candidates.map((candidate) => candidate.total).sort((a, b) => a - b)
  const medianTotal = sortedTotals[Math.floor(sortedTotals.length / 2)]
  let best = candidates[0]
  for (const candidate of candidates) {
    const diff = Math.abs(candidate.total - medianTotal)
    const bestDiff = Math.abs(best.total - medianTotal)
    if (diff < bestDiff - 1e-6 || (Math.abs(diff - bestDiff) <= 1e-6 && candidate.from > best.from)) best = candidate
  }

  const estimatedTotalTokens = Math.round(best.total)
  const localTokenSharePct = Math.min(100, Math.max(0, (runningRaw / estimatedTotalTokens) * 100))
  const localCoveragePct = usedPct > 0 ? Math.min(100, (localTokenSharePct / usedPct) * 100) : undefined

  const quotaLabel = periodHours <= 8 * 24 ? '周额度' : periodHours >= 27 * 24 ? '月额度' : '周期额度'
  return {
    windowKey: window.key,
    modelHint: hint,
    quotaLabel,
    usedPct,
    usedTokens: runningRaw,
    estimatedTotalTokens,
    observedFrom: best.from,
    observedTo: best.to,
    observedTokens: best.rawTokens,
    observedPct: best.pct,
    localTokenSharePct,
    localCoveragePct,
    observedCacheShare: best.share,
    externalUsageDetected,
    cycleStart,
    resetsAt,
  }
}
