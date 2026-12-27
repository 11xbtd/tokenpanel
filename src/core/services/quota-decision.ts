import type {
  AccountPublic,
  AccountQuotaDecision,
  PoolSuggestion,
  QuotaDecisionBoard,
  QuotaSnapshot,
  QuotaWindow,
  WindowPaceInfo,
} from '../types'
import { windowPeriodHours, windowUsedPct } from '../util/quota'

const HOUR_MS = 3_600_000

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function remainingOf(window: QuotaWindow): number | undefined {
  if (window.remainingPct !== undefined && Number.isFinite(window.remainingPct)) return clamp(window.remainingPct, 0, 100)
  const used = windowUsedPct(window)
  return used !== undefined && Number.isFinite(used) ? clamp(100 - used, 0, 100) : undefined
}

/** 单个窗口的匀速节奏与预计剩余。 */
export function paceOfWindow(window: QuotaWindow, now: number): WindowPaceInfo | undefined {
  const remainingPct = remainingOf(window)
  if (remainingPct === undefined) return undefined
  const hours = windowPeriodHours(window)
  const info: WindowPaceInfo = {
    key: window.key,
    label: window.label,
    remainingPct,
    resetsAt: window.resetsAt,
    ...(window.carriedReset ? { carriedReset: true } : {}),
  }
  if (!hours || !Number.isFinite(hours) || hours <= 0 || !window.resetsAt || window.resetsAt <= now) return info

  const totalMs = hours * HOUR_MS
  const leftMs = window.resetsAt - now
  if (leftMs > totalMs * 1.5) return info
  info.hoursToReset = leftMs / HOUR_MS

  const elapsed = clamp(1 - leftMs / totalMs, 0.02, 1)
  // 未开始的滚动窗口（0 已用）不按 0% 算成负无穷节奏，标记窗口未启动即可。
  if (remainingPct >= 100 && leftMs >= totalMs * 0.99) return info
  const paceRatio = (100 - remainingPct) / 100 / elapsed
  info.pacePct = Math.round((paceRatio - 1) * 100)
  info.early = elapsed < 0.1 || undefined
  info.projectedLeftoverPct = paceRatio < 1 ? clamp(Math.round((1 - paceRatio) * 100), 0, 100) : 0
  return info
}

function activeLimitHit(account: AccountPublic, now: number) {
  const hit = account.options.limitHit
  if (!hit) return undefined
  if (hit.resetsAt && now >= hit.resetsAt) return undefined
  if (!hit.resetsAt && now - hit.at > 24 * HOUR_MS) return undefined
  return hit
}

export function buildAccountDecision(account: AccountPublic, windows: QuotaWindow[], now: number): AccountQuotaDecision {
  const limitHit = activeLimitHit(account, now)
  const paceWindows = windows
    .map((window) => paceOfWindow(window, now))
    .filter((item): item is WindowPaceInfo => item !== undefined)

  let binding: WindowPaceInfo | undefined
  for (const item of paceWindows) {
    if (!binding || item.remainingPct < binding.remainingPct) binding = item
  }

  const blockedByWindow = paceWindows.filter((item) => item.remainingPct <= 0)
  const usableNow = !limitHit && blockedByWindow.length === 0
  const constrained = !usableNow || (binding !== undefined && binding.remainingPct <= 5)

  let availableAt: number | undefined
  if (!usableNow) {
    const resets: number[] = []
    for (const item of blockedByWindow) {
      if (item.resetsAt && item.resetsAt > now) resets.push(item.resetsAt)
    }
    if (limitHit?.resetsAt && limitHit.resetsAt > now) resets.push(limitHit.resetsAt)
    else if (limitHit && !limitHit.resetsAt) resets.push(limitHit.at + 24 * HOUR_MS)
    if (resets.length > 0) availableAt = Math.max(...resets)
  }

  const activePaces = paceWindows.filter((item) => item.pacePct !== undefined && item.remainingPct > 0)
  const fastest = activePaces.sort((a, b) => (b.pacePct ?? 0) - (a.pacePct ?? 0))[0]

  return {
    accountId: account.id,
    usableNow,
    constrained,
    effectiveRemainingPct: binding?.remainingPct,
    bindingWindowKey: binding?.key,
    bindingWindowLabel: binding?.label,
    availableAt,
    pacePct: fastest?.pacePct,
    early: fastest?.early,
    limitHit,
    windows: paceWindows,
  }
}

function formatSpan(hours?: number): string {
  if (hours === undefined || !Number.isFinite(hours)) return '近期'
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`
  if (hours < 48) return `${Number(hours.toFixed(1))} 小时`
  return `${Math.round(hours / 24)} 天`
}

/**
 * 用池建议：优先推荐“临近重置且按当前节奏用不完”的可用额度池；其次列出当前偏紧、需要省着用的池。
 * 不默认把套餐折算成钱，只用百分比与时间表达机会成本。
 */
export function buildQuotaDecisionBoard(args: {
  accounts: AccountPublic[]
  latest: Map<string, QuotaSnapshot>
  now?: number
}): QuotaDecisionBoard {
  const now = args.now ?? Date.now()
  const decisions: Record<string, AccountQuotaDecision> = {}
  const suggestions: PoolSuggestion[] = []

  for (const account of args.accounts) {
    if (!account.enabled) continue
    const plan = args.latest.get(`${account.id}:plan`)
    const other = args.latest.get(`${account.id}:balance`) ?? args.latest.get(`${account.id}:relay`)
    const windows = plan?.windows?.length ? plan.windows : other?.windows ?? []
    if (windows.length === 0) {
      // 纯按量/余额账户没有额度窗口，也支持手动 limit-hit：仍生成 decision 与已受限建议。
      const decision = buildAccountDecision(account, [], now)
      decisions[account.id] = decision
      if (decision.limitHit) {
        suggestions.push({
          accountId: account.id,
          label: account.label,
          action: 'blocked',
          score: -1,
          reason: `已标记限流${decision.limitHit.reason ? `（${decision.limitHit.reason}）` : ''}${decision.availableAt ? `，预计 ${formatSpan((decision.availableAt - now) / HOUR_MS)}后恢复` : ''}`,
        })
      }
      continue
    }
    const decision = buildAccountDecision(account, windows, now)
    decisions[account.id] = decision

    if (!decision.usableNow) {
      suggestions.push({
        accountId: account.id,
        label: account.label,
        action: 'blocked',
        score: -1,
        windowKey: decision.bindingWindowKey,
        reason: decision.limitHit
          ? `已标记限流${decision.limitHit.reason ? `（${decision.limitHit.reason}）` : ''}${decision.availableAt ? `，预计 ${formatSpan((decision.availableAt - now) / HOUR_MS)}后恢复` : ''}`
          : `${decision.bindingWindowLabel ?? '窗口'} 已耗尽${decision.availableAt ? `，${formatSpan((decision.availableAt - now) / HOUR_MS)}后恢复` : ''}`,
      })
      continue
    }

    const candidates = decision.windows.filter((item) => item.hoursToReset !== undefined)
    const wasteCandidate = [...candidates]
      .filter((item) => (item.projectedLeftoverPct ?? 0) >= 10 && (item.hoursToReset ?? Infinity) <= 24)
      .sort((a, b) => {
        const sa = (a.projectedLeftoverPct ?? 0) * 2 + (24 - (a.hoursToReset ?? 24)) * 2
        const sb = (b.projectedLeftoverPct ?? 0) * 2 + (24 - (b.hoursToReset ?? 24)) * 2
        return sb - sa
      })[0]

    if (wasteCandidate) {
      const score = Math.round((wasteCandidate.projectedLeftoverPct ?? 0) * 2 + (24 - (wasteCandidate.hoursToReset ?? 24)) * 2)
      suggestions.push({
        accountId: account.id,
        label: account.label,
        action: 'use',
        score,
        windowKey: wasteCandidate.key,
        reason: `${wasteCandidate.label} 约 ${formatSpan(wasteCandidate.hoursToReset)}后重置，按当前节奏预计还剩 ${wasteCandidate.projectedLeftoverPct}% 用不完，适合优先用`,
      })
      continue
    }

    if (decision.effectiveRemainingPct !== undefined && (decision.effectiveRemainingPct <= 20 || (decision.pacePct ?? 0) >= 25)) {
      suggestions.push({
        accountId: account.id,
        label: account.label,
        action: 'conserve',
        score: Math.max(0, 50 - (decision.effectiveRemainingPct ?? 0)),
        windowKey: decision.bindingWindowKey,
        reason: `${decision.bindingWindowLabel ?? '窗口'} 剩余 ${Math.round(decision.effectiveRemainingPct)}%${decision.pacePct !== undefined && decision.pacePct > 0 ? `，消耗节奏快于匀速 ${decision.pacePct}%` : ''}，长任务前先留意`,
      })
    }
  }

  const order = { use: 0, conserve: 1, blocked: 2 }
  suggestions.sort((a, b) => order[a.action] - order[b.action] || b.score - a.score)
  const trimmed = suggestions.slice(0, 8)
  const topUse = trimmed.find((item) => item.action === 'use')
  const blockedCount = trimmed.filter((item) => item.action === 'blocked').length
  const headline = topUse
    ? `当前可优先用：${topUse.label}（${topUse.reason}）`
    : blockedCount > 0
      ? `${blockedCount} 个额度池当前受限，其余池子暂无临近浪费压力`
      : undefined

  return { generatedAt: now, accounts: decisions, suggestions: trimmed, headline }
}
