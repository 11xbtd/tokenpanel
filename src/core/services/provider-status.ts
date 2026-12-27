import path from 'node:path'
import type { AccountPublic, ProviderIncidentStatus } from '../types'
import { readJson, writeJsonAtomic } from '../storage/files'

interface StatusTarget {
  key: string
  label: string
  statusPageUrl: string
  providerIds: string[]
}

const TARGETS: StatusTarget[] = [
  { key: 'openai', label: 'OpenAI / Codex', statusPageUrl: 'https://status.openai.com', providerIds: ['openai-usage', 'codex-plan'] },
  { key: 'anthropic', label: 'Anthropic / Claude', statusPageUrl: 'https://status.anthropic.com', providerIds: ['anthropic-usage', 'claude-plan'] },
]

const CACHE_FILE = 'provider-status-cache.json'
const TTL_MS = 5 * 60_000

interface CacheShape {
  updatedAt: Record<string, number>
  items: Record<string, ProviderIncidentStatus>
}

export function statusTargetsForAccounts(accounts: AccountPublic[]): StatusTarget[] {
  const enabledIds = new Set(accounts.filter((account) => account.enabled).map((account) => account.providerId))
  return TARGETS.filter((target) => target.providerIds.some((id) => enabledIds.has(id)))
}

export function parseStatuspageSummary(data: unknown, target: { key: string; label: string; statusPageUrl: string }, now = Date.now()): ProviderIncidentStatus {
  const root = (data ?? {}) as Record<string, any>
  const rawIndicator = String(root.status?.indicator ?? 'unknown').toLowerCase()
  const indicator: ProviderIncidentStatus['indicator'] =
    rawIndicator === 'none' || rawIndicator === 'minor' || rawIndicator === 'major' || rawIndicator === 'critical'
      ? rawIndicator
      : 'unknown'
  const incidents = Array.isArray(root.incidents)
    ? root.incidents
        .filter((item: any) => item && item.status !== 'resolved' && typeof item.name === 'string')
        .slice(0, 3)
        .map((item: any) => String(item.name).slice(0, 120))
    : []
  return {
    key: target.key,
    label: target.label,
    indicator,
    description: typeof root.status?.description === 'string' ? root.status.description.slice(0, 160) : undefined,
    incidents,
    updatedAt: now,
    statusPageUrl: target.statusPageUrl,
  }
}

export async function getProviderStatuses(
  accounts: AccountPublic[],
  dataDir: string,
  fetchImpl: typeof fetch,
  options: { force?: boolean; now?: number } = {},
): Promise<ProviderIncidentStatus[]> {
  const targets = statusTargetsForAccounts(accounts)
  if (targets.length === 0) return []
  const now = options.now ?? Date.now()
  const file = path.join(dataDir, CACHE_FILE)
  const cache = await readJson<CacheShape>(file, { updatedAt: {}, items: {} })
  let changed = false

  for (const target of targets) {
    if (!options.force && cache.items[target.key] && now - (cache.updatedAt[target.key] ?? 0) < TTL_MS) continue
    try {
      const response = await fetchImpl(`${target.statusPageUrl}/api/v2/summary.json`, {
        signal: AbortSignal.timeout(8_000),
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed = parseStatuspageSummary(await response.json(), target, now)
      cache.items[target.key] = parsed
      cache.updatedAt[target.key] = now
      changed = true
    } catch (error) {
      const previous = cache.items[target.key]
      cache.items[target.key] = {
        key: target.key,
        label: target.label,
        indicator: previous?.indicator ?? 'unknown',
        description: previous?.description,
        incidents: previous?.incidents,
        updatedAt: previous?.updatedAt ?? now,
        statusPageUrl: target.statusPageUrl,
        stale: true,
        error: error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120),
      }
      if (!previous) cache.updatedAt[target.key] = now
      changed = true
    }
  }
  if (changed) await writeJsonAtomic(file, cache).catch(() => undefined)
  return targets.map((target) => cache.items[target.key]).filter((item): item is ProviderIncidentStatus => Boolean(item))
}
