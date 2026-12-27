import type {
  PeriodComparison,
  PeriodStats,
  ProjectUsageRow,
  SessionInsights,
  SessionUsageRow,
  UsageRecord,
} from '../types'

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function isEstimatedSpeed(record: UsageRecord): boolean {
  const scope = record.meta?.durationScope
  return scope === 'task' || scope === 'turn' || scope === 'turn-gap' || record.meta?.durationSource === 'message-gap'
}

function totalTokensOf(record: UsageRecord): number {
  return record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens
}

function inRange(record: UsageRecord, from: number, to: number): boolean {
  return record.ts >= from && record.ts <= to
}

function aggregateStats(records: UsageRecord[]): PeriodStats & { projectsSet: Set<string>; sessionsSet: Set<string> } {
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let actualUsd = 0
  const ttft: number[] = []
  const speed: number[] = []
  const projectsSet = new Set<string>()
  const sessionsSet = new Set<string>()
  for (const record of records) {
    input += record.inputTokens
    output += record.outputTokens
    cacheRead += record.cacheReadTokens
    cacheWrite += record.cacheWriteTokens
    if (!record.costEstimated) actualUsd += record.costUsdMicros / 1_000_000
    if (record.ttftMs !== undefined && Number.isFinite(record.ttftMs)) ttft.push(record.ttftMs)
    if (record.tokensPerSecond !== undefined && Number.isFinite(record.tokensPerSecond)) speed.push(record.tokensPerSecond)
    if (record.project) projectsSet.add(record.project)
    if (record.sessionId) sessionsSet.add(`${record.clientId ?? ''}|${record.sessionId}`)
  }
  const cacheBase = input + cacheRead
  return {
    tokens: input + output + cacheRead + cacheWrite,
    calls: records.length,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheHitRate: cacheBase > 0 ? (cacheRead / cacheBase) * 100 : 0,
    activeProjects: projectsSet.size,
    activeSessions: sessionsSet.size,
    actualUsd,
    ttftP50: median(ttft),
    speedP50: median(speed),
    projectsSet,
    sessionsSet,
  }
}

export function buildPeriodStats(records: UsageRecord[]): PeriodStats {
  const { projectsSet: _p, sessionsSet: _s, ...stats } = aggregateStats(records)
  return stats
}

export function compareUsagePeriods(
  records: UsageRecord[],
  a: { from: number; to: number },
  b: { from: number; to: number },
): PeriodComparison {
  const rowsA = records.filter((record) => inRange(record, a.from, a.to))
  const rowsB = records.filter((record) => inRange(record, b.from, b.to))
  const statsA = buildPeriodStats(rowsA)
  const statsB = buildPeriodStats(rowsB)
  const pct = (current: number, base: number) => (base > 0 ? ((current - base) / base) * 100 : undefined)
  return {
    a: { ...a, stats: statsA },
    b: { ...b, stats: statsB },
    deltaPct: {
      tokens: pct(statsA.tokens, statsB.tokens),
      calls: pct(statsA.calls, statsB.calls),
      actualUsd: pct(statsA.actualUsd, statsB.actualUsd),
      cacheHitRatePoint: statsA.cacheHitRate - statsB.cacheHitRate,
    },
  }
}

export function buildSessionInsights(
  records: UsageRecord[],
  options: { from?: number; to?: number; maxProjects?: number; maxSessions?: number } = {},
): SessionInsights {
  const to = options.to ?? Date.now()
  const from = options.from ?? to - 30 * 86_400_000
  const scoped = records.filter((record) => inRange(record, from, to))

  const byProject = new Map<string, UsageRecord[]>()
  for (const record of scoped) {
    if (!record.project) continue
    const list = byProject.get(record.project) ?? []
    list.push(record)
    byProject.set(record.project, list)
  }
  const projects: ProjectUsageRow[] = [...byProject.entries()].map(([project, rows]) => {
    const stats = buildPeriodStats(rows)
    const models = new Map<string, number>()
    for (const row of rows) models.set(row.model, (models.get(row.model) ?? 0) + totalTokensOf(row))
    const topModels = [...models.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([model]) => model)
    const speedRows = rows.filter((row) => row.tokensPerSecond !== undefined)
    return {
      project,
      tokens: stats.tokens,
      calls: stats.calls,
      cacheRead: stats.cacheRead,
      cacheHitRate: stats.input + stats.cacheRead > 0 ? (stats.cacheRead / (stats.input + stats.cacheRead)) * 100 : undefined,
      ttftP50: stats.ttftP50,
      speedP50: stats.speedP50,
      speedEstimated: speedRows.some(isEstimatedSpeed) || undefined,
      actualUsd: stats.actualUsd,
      topModels,
    }
  }).sort((a, b) => b.tokens - a.tokens).slice(0, options.maxProjects ?? 30)

  const bySession = new Map<string, UsageRecord[]>()
  for (const record of scoped) {
    if (!record.sessionId) continue
    const key = `${record.clientId ?? record.providerId}|${record.sessionId}`
    const list = bySession.get(key) ?? []
    list.push(record)
    bySession.set(key, list)
  }
  const sessions: SessionUsageRow[] = [...bySession.values()].map((rows) => {
    const sorted = [...rows].sort((a, b) => a.ts - b.ts)
    const stats = buildPeriodStats(sorted)
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    const models = [...new Set(sorted.map((row) => row.model))]
    const speedRows = sorted.filter((row) => row.tokensPerSecond !== undefined)
    return {
      sessionId: first.sessionId!,
      clientId: first.clientId,
      project: first.project,
      models,
      firstTs: first.ts,
      lastTs: last.ts,
      spanMs: Math.max(0, last.ts - first.ts),
      tokens: stats.tokens,
      input: stats.input,
      output: stats.output,
      cacheRead: stats.cacheRead,
      cacheWrite: stats.cacheWrite,
      calls: stats.calls,
      cacheHitRate: stats.input + stats.cacheRead > 0 ? (stats.cacheRead / (stats.input + stats.cacheRead)) * 100 : undefined,
      peakContextTokens: Math.max(...sorted.map((row) => row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens)),
      ttftP50: stats.ttftP50,
      speedP50: stats.speedP50,
      speedEstimated: speedRows.some(isEstimatedSpeed) || undefined,
    }
  }).sort((a, b) => b.tokens - a.tokens).slice(0, options.maxSessions ?? 100)

  return { from, to, projects, sessions }
}
