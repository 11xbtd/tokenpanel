import type { UsageRecord } from '../types'
import { recordDayKey } from '../util/model'

/**
 * 非破坏性重叠计量过滤：当同一个账户在同一天同时有官方/中转权威账单与本机按量日志时，
 * prefer-authoritative 模式只把权威账单计入聚合，本机日志仍完整保存在库里。
 */
export function filterOverlappingUsage(
  records: UsageRecord[],
  policy: 'combine' | 'prefer-authoritative' = 'prefer-authoritative',
): { filtered: UsageRecord[]; overlapHidden?: { records: number; accountDays: number; tokens: number } } {
  if (policy !== 'prefer-authoritative' || records.length === 0) return { filtered: records }
  const authoritativeDays = new Set<string>()
  for (const record of records) {
    if (record.source === 'admin-api' || record.source === 'relay-log') {
      authoritativeDays.add(`${record.accountId}|${recordDayKey(record)}`)
    }
  }
  if (authoritativeDays.size === 0) return { filtered: records }

  const hiddenDays = new Set<string>()
  let hiddenRecords = 0
  let hiddenTokens = 0
  const filtered = records.filter((record) => {
    if (record.source !== 'local-log' || record.billingMode === 'plan') return true
    const key = `${record.accountId}|${recordDayKey(record)}`
    if (!authoritativeDays.has(key)) return true
    hiddenDays.add(key)
    hiddenRecords += 1
    hiddenTokens += record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens
    return false
  })
  return {
    filtered,
    overlapHidden: hiddenRecords > 0 ? { records: hiddenRecords, accountDays: hiddenDays.size, tokens: hiddenTokens } : undefined,
  }
}
