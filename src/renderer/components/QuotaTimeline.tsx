import { useEffect, useState, type CSSProperties } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import type { AccountSummary, QuotaDepletionForecast, QuotaWindow, WeeklyQuotaEstimate } from '../../core/types'
import { gatingWindowForWindow, quotaColorThresholds, quotaWindowRemainingPct, windowUsedPct } from '../../core/util/quota'
import { DAY_MS, dateKey } from '../../core/util/time'
import { useApp } from '../lib/app-context'
import { formatDateTime, formatTokens, remainingTone } from '../lib/format'
import { providerInkColor } from '../lib/provider-brand'
import { useDark } from '../lib/theme'
import { BrandIcon } from './BrandIcon'
import { Segmented, Spinner } from './Common'

type Range = 'day' | 'week' | 'all'
interface Entry {
  id: string
  account: AccountSummary
  window: QuotaWindow
  reset?: number
  remaining?: number
  forecast?: QuotaDepletionForecast
  estimate?: WeeklyQuotaEstimate
  stale: boolean
  gate?: { key: string; label: string; resumesAt?: number }
}

const VISIBLE_ROWS = 5
const TICKS = [0, 0.25, 0.5, 0.75, 1]
const RANGE_OPTIONS: Array<{ value: Range; label: string }> = [
  { value: 'day', label: '24 小时' },
  { value: 'week', label: '7 天' },
  { value: 'all', label: '全部' },
]

const pad = (value: number) => String(value).padStart(2, '0')

function clockOnly(at: number): string {
  const date = new Date(at)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function clockLabel(at: number, now: number): string {
  const date = new Date(at)
  return dateKey(at) === dateKey(now) ? clockOnly(at) : `${date.getMonth() + 1}/${date.getDate()} ${clockOnly(at)}`
}

/** 自然语言倒计时：只保留两个主要单位，读起来像人话。 */
function shortCountdown(at: number, now: number): string {
  const minutes = Math.ceil((at - now) / 60_000)
  if (minutes <= 0) return '即将重置'
  if (minutes < 60) return `${minutes} 分钟后`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 > 0 ? `${hours} 小时 ${minutes % 60} 分后` : `${hours} 小时后`
  const days = Math.floor(hours / 24)
  return hours % 24 > 0 ? `${days} 天 ${hours % 24} 小时后` : `${days} 天后`
}

/** 已过期时长的自然语言描述，不含「前/后」，如「19 小时 12 分」。 */
function shortElapsed(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return '不到 1 分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 > 0 ? `${hours} 小时 ${minutes % 60} 分` : `${hours} 小时`
  const days = Math.floor(hours / 24)
  return hours % 24 > 0 ? `${days} 天 ${hours % 24} 小时` : `${days} 天`
}

/** 刻度直接写真实时刻或日期，跨天时标出「次日」，避免首尾同钟点被误读成刻度重复。 */
function rulerLabels(range: Range, horizon: number, now: number): string[] {
  return TICKS.map((tick, index) => {
    const at = now + tick * horizon
    if (index === 0) return '现在'
    const date = new Date(at)
    if (range === 'day') return dateKey(at) === dateKey(now) ? clockOnly(at) : `次日 ${clockOnly(at)}`
    return `${date.getMonth() + 1}/${date.getDate()}`
  })
}

export function QuotaTimeline({ accounts, refreshingId, refreshing, onRefresh, onEdit }: {
  accounts: AccountSummary[]
  refreshingId: string | null
  refreshing: boolean
  onRefresh: (id: string) => Promise<void>
  onEdit: (id: string) => void
}) {
  const { bootstrap } = useApp()
  const dark = useDark()
  const thresholds = quotaColorThresholds(bootstrap.settings.quotaColors)
  const [range, setRange] = useState<Range>('day')
  const [expanded, setExpanded] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [showGated, setShowGated] = useState(false)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const tick = () => setNow(Date.now())
    const timer = window.setInterval(tick, 60_000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [])

  const staleAfter = Math.max(30 * 60_000, bootstrap.settings.refreshTtlMin * 2 * 60_000)
  const entries: Entry[] = accounts.filter(account => account.enabled).flatMap(account =>
    (account.windows ?? []).map(window => {
      const used = windowUsedPct(window)
      const reset = window.resetsAt && Number.isFinite(new Date(window.resetsAt).getTime()) && window.resetsAt > 0 ? window.resetsAt : undefined
      const stale = account.status === 'error' || (account.quotaUpdatedAt !== undefined && now - account.quotaUpdatedAt > staleAfter)
      const forecast = account.quotaForecasts?.find(item => item.windowKey === window.key)
      return {
        id: `${account.accountId}:${window.key}`, account, window, reset, stale,
        remaining: used !== undefined && Number.isFinite(used) ? Math.min(100, Math.max(0, 100 - used)) : undefined,
        forecast: !stale && forecast && now - forecast.observedTo <= staleAfter && reset && reset > now ? forecast : undefined,
        estimate: account.weeklyQuotaEstimates?.find(item => item.windowKey === window.key),
        gate: reset && reset > now ? gatingWindowForWindow(window, account.windows ?? [], now) : undefined,
      }
    }),
  )
  if (entries.length === 0) return null

  const knownAll = entries.filter((entry): entry is Entry & { reset: number } => entry.reset !== undefined).sort((a, b) => a.reset - b.reset || a.id.localeCompare(b.id))
  // 大窗口耗尽未恢复时，小窗口的重置不带来可用性：默认从时间轴隐藏这些窗口，只展示真正决定可用性的节点。
  const known = showGated ? knownAll : knownAll.filter((entry) => !entry.gate)
  const unknown = entries.filter(entry => entry.reset === undefined)
  const horizon = range === 'day' ? DAY_MS : range === 'week' ? 7 * DAY_MS : Math.max(DAY_MS, ...knownAll.map(entry => entry.reset - now))
  const allWithin = knownAll.filter(entry => entry.reset <= now + horizon)
  const within = known.filter(entry => entry.reset <= now + horizon)
  const hiddenInRange = allWithin.length - within.length
  const later = known.length - within.length
  const pending = within.filter(entry => entry.reset <= now)
  const pendingStale = pending.some(entry => entry.stale)
  const upcoming = within.filter(entry => entry.reset > now)
  const visible = expanded ? within : within.slice(0, VISIBLE_ROWS)
  const next = knownAll.find(entry => entry.reset > now)
  const hiddenGated = knownAll.filter(entry => entry.gate).length
  // 真正“恢复可用”的时刻：被大窗口耗尽阻塞的套餐，取最晚解除阻塞的时间，而不是小窗口的重置时间。
  const blockedAccounts = accounts
    .filter((account) => account.enabled && account.decision?.usableNow === false)
    .map((account) => {
      const zeroResets = (account.windows ?? [])
        .filter((w) => quotaWindowRemainingPct(w) === 0 && w.resetsAt && w.resetsAt > now)
        .map((w) => w.resetsAt!)
      const resumeAt = account.decision?.availableAt ?? (zeroResets.length ? Math.max(...zeroResets) : undefined)
      return { account, resumeAt, label: account.decision?.bindingWindowLabel }
    })
    .sort((a, b) => (a.resumeAt ?? Number.MAX_SAFE_INTEGER) - (b.resumeAt ?? Number.MAX_SAFE_INTEGER))
  const soonestResume = blockedAccounts[0]
  const risks = upcoming.filter(entry => entry.forecast && entry.forecast.depletesAt < entry.reset)
  const hasShortfallVisible = visible.some(entry => entry.forecast && entry.reset && entry.forecast.depletesAt < entry.reset && !entry.stale && entry.remaining !== 0)
  const labels = rulerLabels(range, horizon, now)
  const hasMore = within.length > VISIBLE_ROWS || later > 0 || unknown.length > 0 || hiddenGated > 0

  return (
    <section className="card quota-timeline overflow-hidden" aria-label="额度时间轴">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-baseline gap-2.5">
          <h3 className="text-[12.5px] font-semibold">额度时间轴</h3>
          <span className="text-[11px] faint">
            {soonestResume ? (
              <>
                <span className="font-medium text-[var(--text-muted)]">恢复可用：</span>
                {soonestResume.account.label}
                {soonestResume.resumeAt
                  ? soonestResume.resumeAt > now
                    ? ` · ${shortCountdown(soonestResume.resumeAt, now)}（${clockLabel(soonestResume.resumeAt, now)}）`
                    : ` · 已过期 ${shortElapsed(soonestResume.resumeAt, now)}（${clockLabel(soonestResume.resumeAt, now)}）`
                  : ' · 恢复时间待确认'}
                {soonestResume.label ? ` · 卡在 ${soonestResume.label}` : ''}
                {blockedAccounts.length > 1 ? ` · 共 ${blockedAccounts.length} 个套餐待恢复` : ''}
              </>
            ) : next ? (
              <>最近重置：{next.account.label} · {next.window.label} · {shortCountdown(next.reset!, now)}（{clockLabel(next.reset!, now)}）</>
            ) : (
              '当前没有待重置窗口'
            )}
            {risks.length > 0 ? <span className="ml-2 font-medium" style={{ color: 'var(--warn)' }}>{risks.length} 个窗口可能提前耗尽</span> : null}
          </span>
        </div>
        <Segmented ariaLabel="额度时间轴范围" value={range} onChange={value => { setRange(value); setExpanded(false) }} options={RANGE_OPTIONS} />
      </div>

      <div className="quota-timeline-body">
        {within.length > 0 ? (
          <>
            <div className="quota-timeline-ruler" aria-hidden="true">
              <span className="quota-ruler-name">账户 · 窗口</span>
              <span className="quota-ruler-scale">
                {labels.map((label, index) => (
                  <span key={TICKS[index]} style={{ left: `${TICKS[index] * 100}%` }}>{label}</span>
                ))}
              </span>
              <span className="quota-ruler-when">重置时刻</span>
              <span />
            </div>
            <ul className="quota-timeline-list">
              {visible.map(entry => {
                const { account, window, reset, remaining, forecast, estimate, stale } = entry
                const expired = reset <= now
                const tone = remainingTone(remaining, thresholds)
                const toneColor = remaining === undefined ? 'var(--text-faint)' : tone === 'ok' ? providerInkColor(account.providerId, dark) : `var(--${tone})`
                const open = selected === entry.id
                const resetPosition = Math.max(0, Math.min(100, ((reset - now) / horizon) * 100))
                const exhaustionPosition = forecast ? ((forecast.depletesAt - now) / horizon) * 100 : undefined
                const shortfall = Boolean(forecast && !stale && remaining !== 0 && forecast.depletesAt < reset)
                const gapStart = exhaustionPosition !== undefined ? Math.max(0, Math.min(100, exhaustionPosition)) : 0
                const showGap = shortfall && gapStart < resetPosition
                const gate = entry.gate
                const gateText = gate
                  ? `虽然本窗口在 ${clockLabel(reset, now)} 重置，但 ${gate.label} 窗口额度已耗尽，预计要到 ${gate.resumesAt ? formatDateTime(gate.resumesAt) : '该窗口重置后'} 才能真正恢复可用。`
                  : ''
                const busy = refreshing || refreshingId === account.accountId
                const forecastText = expired ? '重置时间已到，点右侧刷新可确认最新额度。'
                  : stale ? '当前显示上次同步的额度，刷新后可获得最新预估。'
                  : remaining === 0 ? '当前窗口额度已用尽，等待重置恢复。'
                  : forecast ? shortfall
                    ? forecast.depletesAt <= now ? '按近期消耗节奏，预估耗尽时间已到，建议刷新确认。' : `按近期消耗节奏，预计在 ${clockLabel(forecast.depletesAt, now)} 提前用完（比重置早），图中橙色段为空窗期。`
                    : '按近期消耗节奏，现有额度足够支撑到本次重置。'
                  : '近期有效快照较少或余量变化较小，暂不预估提前耗尽。'

                return (
                  <li key={entry.id} style={{ '--quota-brand': providerInkColor(account.providerId, dark) } as CSSProperties}>
                    <div className="quota-timeline-row">
                      <button
                        type="button"
                        className="quota-timeline-main"
                        aria-expanded={open}
                        aria-controls={`quota-detail-${entry.id}`}
                        onClick={() => setSelected(open ? null : entry.id)}
                        title={`${account.label} · ${window.label}；${forecastText}${expired ? '' : `；${formatDateTime(reset)} 重置`}`}
                      >
                        <span className="quota-timeline-identity">
                          <BrandIcon providerId={account.providerId} label={account.label} size={24} radius={6} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[12px] font-medium">{account.label}</span>
                            <span className="mt-0.5 flex items-center gap-1.5 text-[11px] faint">
                              <span className="truncate">{window.label}</span>
                              <span className="shrink-0 font-medium num" style={{ color: toneColor }}>剩 {remaining !== undefined ? `${remaining.toFixed(0)}%` : '—'}</span>
                            </span>
                          </span>
                          {stale ? <span className="quota-timeline-stale">旧数据</span> : null}
                        </span>
                        <span className="quota-time-lane" aria-hidden="true">
                          {TICKS.map(tick => <i key={tick} className="quota-time-grid" style={{ left: `${tick * 100}%` }} />)}
                          <i className="quota-time-track" />
                          <i className="quota-time-line" style={{ width: `${resetPosition}%` }} />
                          {showGap ? (
                            <i
                              className="quota-shortfall-band"
                              style={{ left: `${gapStart}%`, width: `${resetPosition - gapStart}%` }}
                            />
                          ) : null}
                          <i className="quota-reset-marker" data-expired={expired || undefined} data-gated={gate ? 'true' : undefined} style={{ left: `${resetPosition}%` }} />
                          {showGap && exhaustionPosition !== undefined && exhaustionPosition >= 0 && exhaustionPosition <= 100 ? (
                            <i className="quota-depletion-marker" style={{ left: `${exhaustionPosition}%` }} />
                          ) : null}
                        </span>
                        <span className="quota-timeline-when">
                          <span className="block text-[12.5px] font-semibold num" style={expired ? { color: 'var(--warn)' } : undefined}>
                            {expired ? '待刷新' : clockLabel(reset, now)}
                          </span>
                          {gate ? (
                            <span className="mt-0.5 block text-[11px]" style={{ color: 'var(--warn)' }} title={gateText}>重置后仍受限</span>
                          ) : (
                            <span className="mt-0.5 block text-[11px] faint">{expired ? `已过期 ${shortElapsed(reset, now)}` : shortCountdown(reset, now)}</span>
                          )}
                        </span>
                        <ChevronDown size={13} className={`quota-row-chevron ${open ? 'rotate-180' : ''}`} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost quota-row-refresh"
                        disabled={busy}
                        aria-label={`刷新 ${account.label}`}
                        title={`刷新 ${account.label} 的最新额度`}
                        onClick={() => void onRefresh(account.accountId)}
                      >
                        {busy ? <Spinner size={12} /> : <RefreshCw size={12} />}
                      </button>
                    </div>
                    {open ? (
                      <div id={`quota-detail-${entry.id}`} className="quota-window-detail">
                        {gate ? <p className="mb-1 text-[11.5px]" style={{ color: 'var(--warn)' }}>{gateText}</p> : null}
                        <p className="text-[11.5px]" style={{ color: shortfall || expired ? 'var(--warn)' : 'var(--text-muted)' }}>{forecastText}</p>
                        {forecast ? <p className="mt-1 text-[11px] faint">依据 {forecast.sampleCount} 次快照（{formatDateTime(forecast.observedFrom)}–{formatDateTime(forecast.observedTo)}），每小时约变化 {forecast.remainingPctPerHour.toFixed(1)} 个百分点。</p> : null}
                        {estimate ? <p className="mt-1 text-[11px] faint">按多段区间中位数反推（原始 token 口径），{estimate.quotaLabel ?? '总额度'}约 {formatTokens(estimate.estimatedTotalTokens)} token。本机周期内记录 {formatTokens(estimate.usedTokens)} 原始 token，本机日志约解释当前已用额度的 {estimate.localCoveragePct !== undefined ? `${Math.round(estimate.localCoveragePct)}%` : '—'}{estimate.externalUsageDetected || (estimate.localCoveragePct !== undefined && estimate.localCoveragePct < 50) ? '，其余消耗来自网页端或其他设备' : ''}。</p> : null}
                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] faint">
                          <span>
                            {formatDateTime(reset)} 重置
                            {account.quotaUpdatedAt ? ` · 额度同步于 ${formatDateTime(account.quotaUpdatedAt)}` : ''}
                          </span>
                          <button type="button" className="inline-link" onClick={() => onEdit(account.accountId)}>编辑账户设置</button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </>
        ) : (
          <div className="quota-timeline-empty">
            {next ? (
              <>
                <span>{range === 'day' ? '未来 24 小时内' : `${range === 'week' ? '7 天内' : '所选范围内'}`}没有会实际恢复可用额度的重置。最近的 {next.account.label}（{next.window.label}）将在 {clockLabel(next.reset!, now)} 重置（{shortCountdown(next.reset!, now)}）{next.gate ? '，但重置后仍受大窗口限制' : ''}。</span>
                {range !== 'all' ? <button type="button" className="inline-link ml-2" onClick={() => { setRange(range === 'day' ? 'week' : 'all'); setExpanded(false) }}>切换查看</button> : null}
                {hiddenGated > 0 && !showGated ? <button type="button" className="inline-link ml-2" onClick={() => { setShowGated(true); setExpanded(true) }}>显示这些窗口</button> : null}
              </>
            ) : (
              '当前没有已排期的窗口重置。'
            )}
          </div>
        )}

        <div className="quota-timeline-footer">
          <span className="quota-timeline-footer-left">
            {pending.length > 0 ? <span style={{ color: 'var(--warn)' }}>{pending.length} 个窗口重置时间已过，点刷新获取新周期{pendingStale ? '；若刷新后仍无新周期，请检查日志源归属绑定' : ''}</span> : null}
            {hasShortfallVisible ? (
              <span className="quota-timeline-legend">
                <span><i className="quota-legend-depletion" />提前耗尽</span>
                <span><i className="quota-legend-gap" />耗尽到重置的空窗</span>
              </span>
            ) : null}
            {hiddenInRange > 0 ? (
              <span>已隐藏 {hiddenInRange} 个受大窗口压制、重置后仍不可用的窗口</span>
            ) : null}
          </span>
          {hasMore ? (
            <div className="flex flex-wrap items-center gap-3">
              {hiddenGated > 0 ? (
                <button type="button" className="inline-link" onClick={() => { setShowGated(!showGated); setExpanded(true) }}>{showGated ? '收起受限小窗口' : '显示这些窗口'}</button>
              ) : null}
              {within.length > VISIBLE_ROWS ? <button type="button" className="inline-link" onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : `展开其余 ${within.length - VISIBLE_ROWS} 个`}</button> : null}
              {later > 0 ? <button type="button" className="inline-link" onClick={() => { setRange(range === 'day' ? 'week' : 'all'); setExpanded(false) }}>另有 {later} 个更晚窗口，切换查看 ›</button> : null}
              {unknown.length > 0 ? <span title={unknown.map(entry => `${entry.account.label} · ${entry.window.label}`).join('\n')}>{unknown.length} 个窗口无重置时间</span> : null}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  )
}
