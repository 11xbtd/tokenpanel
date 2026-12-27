import type { UsageProvenance, UsageRecord } from '../types'

/** 模型别名映射：键为原始模型名（不区分大小写），值归并后的规范名。支持结尾 `*` 前缀匹配。 */
export function applyModelAlias(model: string, aliases?: Record<string, string>): string {
  if (!aliases || !model) return model
  const trimmed = model.trim()
  const lower = trimmed.toLowerCase()
  let best: { length: number; value: string } | undefined
  for (const [rawKey, rawTarget] of Object.entries(aliases)) {
    const key = rawKey.trim().toLowerCase()
    const target = rawTarget.trim()
    if (!key || !target) continue
    const matches = key.endsWith('*') ? lower.startsWith(key.slice(0, -1)) : lower === key
    if (!matches) continue
    const length = key.endsWith('*') ? key.length - 0.5 : key.length
    if (!best || length > best.length) best = { length, value: target }
  }
  return best?.value ?? trimmed
}

export function usageProvenance(record: UsageRecord): UsageProvenance {
  if (record.provenance) return record.provenance
  switch (record.source) {
    case 'admin-api':
      return 'official-bill'
    case 'relay-log':
      return 'relay-bill'
    case 'local-log':
      return 'local-exact'
    case 'manual':
      return 'manual'
    default:
      return record.costEstimated ? 'imported-bill' : 'imported-bill'
  }
}

export const USAGE_PROVENANCE_LABEL: Record<UsageProvenance, string> = {
  'official-bill': '官方账单',
  'relay-bill': '中转计费',
  'imported-bill': '导入账单',
  'local-exact': '日志实测',
  manual: '手动录入',
}

/** 官方按日桶优先使用其 UTC 日期标签；普通逐笔记录按本地日历日归组。 */
export function recordDayKey(record: UsageRecord): string {
  if (record.dayKey) return record.dayKey
  const d = new Date(record.ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
