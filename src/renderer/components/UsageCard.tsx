import { useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, ArrowRight, ChevronDown, MoreHorizontal, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import type { AccountPublic, AccountSummary, QuotaColorThresholds, QuotaWindow, WeeklyQuotaEstimate, WindowPaceInfo } from '../../core/types'
import { services } from '../lib/api'
import { useToast } from './Toast'
import type { CardDragBinding } from '../lib/card-order'
import { gatingWindowForWindow, quotaColorThresholds, sortQuotaWindows, windowUsedPct, type GatingWindowInfo } from '../../core/util/quota'
import { formatCountdown, formatDateTime, formatDuration, formatMoney, formatSpeed, formatTokens, remainingTone } from '../lib/format'
import { providerColor, providerInkColor } from '../lib/provider-brand'
import { useDark } from '../lib/theme'
import { useApp } from '../lib/app-context'
import { rangeLabelOf } from './ConsumeBlocks'
import { Badge, Spinner, StatusDot } from './Common'
import { BrandIcon } from './BrandIcon'
import { Sparkline } from './Sparkline'
import { Modal } from './Modal'

const WINDOW_ROW_LIMIT = 3
const STATUS_LABELS = { ok: '已同步', error: '刷新失败', never: '待刷新', disabled: '已停用' }

function localDateLabel(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function Metric({ label, value, title, detail }: { label: string; value: string; title?: string; detail?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <div className="text-[11px] muted">{label}</div>
      <div className="mt-0.5 truncate text-[13px] font-medium num">{value}</div>
      <div className="mt-0.5 min-h-[15px] truncate text-[10.5px] faint">{detail ?? ''}</div>
    </div>
  )
}

/** 条长和数字表示剩余比例；下方保留重置倒计时、节奏、本机记录与周额度反推预估。 */
function WindowMeter({ window, thresholds, estimate, pace, forecast, gate }: {
  window: QuotaWindow
  thresholds: QuotaColorThresholds
  estimate?: WeeklyQuotaEstimate
  pace?: WindowPaceInfo
  forecast?: { depletesAt: number }
  gate?: GatingWindowInfo
}) {
  const usedPct = Math.min(100, Math.max(0, windowUsedPct(window) ?? 0))
  const remaining = 100 - usedPct
  const tone = remainingTone(remaining, thresholds)
  const detail = `${window.label}：已用 ${usedPct.toFixed(1)}%，剩余 ${remaining.toFixed(1)}%${
    window.total && window.unit ? `，总量 ${window.total} ${window.unit}` : ''
  }，颜色提示：≤${thresholds.warningPct}% 偏低，≤${thresholds.dangerPct}% 将耗尽${window.resetsAt ? `，${formatDateTime(window.resetsAt)} 重置` : ''}${
    pace?.projectedLeftoverPct !== undefined ? `；按当前节奏预计重置时还剩余 ${pace.projectedLeftoverPct}%` : ''
  }${window.carriedReset ? '；重置时间沿用了上一次接口返回值' : ''}${
    gate ? `；注意：本窗口重置后仍受 ${gate.label} 窗口耗尽限制，预计 ${gate.resumesAt ? formatDateTime(gate.resumesAt) : '限制解除后'} 才真正恢复可用` : ''
  }`

  const lowCoverage = estimate?.localCoveragePct !== undefined && estimate.localCoveragePct < 50
  const estimateTitle = estimate
    ? `按最近多段上涨区间取中位数折算（优先涨幅 ≥2% 的区间，不足时 ≥0.5%）：代表区间 ${formatDateTime(estimate.observedFrom)}–${formatDateTime(estimate.observedTo)} 本机记录 ${formatTokens(estimate.observedTokens)} token（缓存读取占 ${estimate.observedCacheShare.toFixed(1)}%），额度上涨 ${estimate.observedPct.toFixed(2)} 个百分点，按 token 口径推算 100% 月/周额度约为 ${formatTokens(estimate.estimatedTotalTokens)} token。
本周期已接入日志（含同步）累计记录 ${formatTokens(estimate.usedTokens)} token，约占推算总额度的 ${estimate.localTokenSharePct?.toFixed(1) ?? '—'}%（当前已用 ${estimate.usedPct.toFixed(1)}% 中，已接入日志能解释约 ${estimate.localCoveragePct !== undefined ? Math.round(estimate.localCoveragePct) : '—'}%）。注意：若厂商对缓存或不同模型按不同权重扣额度，或额度统计与本地日志有时间差，估算会有偏差。${estimate.externalUsageDetected || lowCoverage ? '本机解释不了的消耗来自其他机子或网页端等共用该共享池的来源：它们的消耗也算进了额度涨幅里，却没有计入分子，因此上面的估值偏保守（真实月额度通常更高），剩余额度能用多久也取决于它们。' : ''}`
    : undefined
  const depletesEarly = forecast && window.resetsAt && forecast.depletesAt < window.resetsAt && forecast.depletesAt > Date.now()

  return (
    <div className="quota-window" title={detail}>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <span className="truncate text-[12px] font-medium">{window.label}</span>
        <span className="shrink-0 text-[13px] font-semibold num" style={{ color: tone === 'ok' ? 'var(--brand-ink)' : `var(--${tone})` }}>
          {remaining.toFixed(0)}%
        </span>
      </div>
      <div className="meter" role="progressbar" aria-label={`${window.label}剩余额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(remaining)} aria-valuetext={detail}>
        <div className="meter-track" />
        <div className="meter-fill" data-tone={tone} style={{ width: `${remaining}%` }} />
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] faint">
        <span className="min-w-0 truncate">
          {window.resetsAt ? `${formatCountdown(window.resetsAt)}${window.carriedReset ? '~' : ''}后重置` : '未提供重置时间'}
          {depletesEarly ? (
            <span style={{ color: 'var(--warn)' }} title="按近期消耗速率预估将在重置前提前用完"> · 预估提前耗尽</span>
          ) : null}
        </span>
        {pace?.pacePct !== undefined ? (
          <span
            className="shrink-0"
            style={{ color: pace.pacePct >= 25 ? 'var(--warn)' : undefined }}
            title={`节奏偏差 = 已用比例 ÷ 已流逝时间比例 − 1；按当前节奏预计重置时剩余 ${pace.projectedLeftoverPct ?? '—'}%`}
          >
            {pace.early ? '~' : ''}节奏 {pace.pacePct > 0 ? '+' : ''}{Math.round(pace.pacePct)}%
          </span>
        ) : null}
      </div>
      {estimate ? (
        <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] faint" title={estimateTitle}>
          <span className="min-w-0 truncate" style={lowCoverage ? { color: 'var(--warn)' } : undefined}>
            {lowCoverage
              ? `日志仅解释约 ${Math.round(estimate.localCoveragePct!)}% 消耗`
              : `已记录 ${formatTokens(estimate.usedTokens)}`}
            {!lowCoverage && estimate.externalUsageDetected ? <span style={{ color: 'var(--warn)' }}> · 含外部消耗</span> : null}
          </span>
          <span className="shrink-0 num">{estimate.quotaLabel ?? '周额度'} ≈ {formatTokens(estimate.estimatedTotalTokens)}</span>
        </div>
      ) : null}
      {gate ? (
        <div className="mt-0.5 text-[11px]" style={{ color: 'var(--warn)' }} title={detail}>重置后仍受 {gate.label} 限制</div>
      ) : null}
    </div>
  )
}

export function UsageCard({ summary, account, statsSource, onRefresh, onEdit, refreshing, drag }: {
  summary: AccountSummary
  account?: AccountPublic
  statsSource: 'api' | 'plan'
  onRefresh: (id: string) => void
  onEdit: (account: AccountPublic) => void
  refreshing: boolean
  drag?: CardDragBinding
}) {
  const { bootstrap, overview, days, navigate, reload } = useApp()
  const toast = useToast()
  const [expanded, setExpanded] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null)
  const menuBtnRef = useRef<HTMLButtonElement | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [purgeHistory, setPurgeHistory] = useState(false)
  const [deleteBusy, setDeleteBusy] = useState(false)

  const confirmDelete = async () => {
    if (deleteBusy) return
    setDeleteBusy(true)
    try {
      await services.deleteAccount(summary.accountId, purgeHistory)
      setDeleteOpen(false)
      await reload()
      toast.push(`已删除账户「${summary.label}」`, 'ok')
    } catch (caught) {
      toast.push(`删除失败：${caught instanceof Error ? caught.message : String(caught)}`, 'error')
    } finally {
      setDeleteBusy(false)
    }
  }

  const dark = useDark()
  const color = providerColor(summary.providerId, dark)
  const inkColor = providerInkColor(summary.providerId, dark)
  const displayCurrency = overview.totals.displayCurrency
  const fx = bootstrap.settings.fxUsdCny
  const money = (usd: number) => formatMoney(usd * (displayCurrency === 'CNY' ? fx : 1), displayCurrency)
  const rangeLabel = rangeLabelOf(days)
  const stats = statsSource === 'plan' ? summary.planStats : summary.apiStats
  const sparkline = statsSource === 'plan' ? summary.planTokenSparkline : summary.apiTokenSparkline
  const hasTrend = sparkline.some((value) => Number.isFinite(value) && value > 0)
  const credits = statsSource === 'plan' ? (summary.planStats?.credits ?? 0) : 0
  const windows = sortQuotaWindows(summary.windows ?? []).filter((window) => Number.isFinite(windowUsedPct(window)))
  const weeklyEstimates = new Map((summary.weeklyQuotaEstimates ?? []).map((estimate) => [estimate.windowKey, estimate]))
  const worstUsedPct = windows.length ? Math.max(...windows.map((window) => windowUsedPct(window) ?? 0)) : undefined
  const remaining = worstUsedPct !== undefined ? Math.min(100, Math.max(0, 100 - worstUsedPct)) : undefined
  const thresholds = quotaColorThresholds(bootstrap.settings.quotaColors)
  const balanceThreshold = account?.options.thresholds?.balanceBelow ?? bootstrap.settings.alerts.balanceBelowDefault
  const balanceTone = summary.balance !== undefined && summary.balance <= 0
    ? 'danger'
    : summary.balance !== undefined && balanceThreshold !== undefined && balanceThreshold > 0 && summary.balance < balanceThreshold
      ? 'warn'
      : 'ok'
  const showQuotaMeters = remaining !== undefined && (statsSource === 'plan' || summary.balance === undefined) && windows.length > 0
  const disabled = !summary.enabled
  const hasRangeData = stats !== undefined && stats.rangeCalls > 0
  const hasHistory = stats !== undefined && (stats.allTokens > 0 || stats.rangeCalls > 0 || credits > 0)
  const cachedInput = (stats?.rangeCacheRead ?? 0) + (stats?.rangeCacheWrite ?? 0)
  const totalInput = (stats?.rangeInput ?? 0) + cachedInput
  const codexSource = bootstrap.logSources?.find((source) => source.id === 'codex')
  const oldCodexBackend = summary.providerId === 'codex-plan' && codexSource?.enabled === true && (codexSource.parserVersion ?? 1) < 2
  const timingRestart = bootstrap.mode === 'utools' ? '完全退出并重启 uTools，然后刷新面板；仅重新打开插件不能更新后台解析器' : '重启本地 TokenPanel 服务，然后刷新页面'
  const speedTitle = oldCodexBackend && stats?.speedP50 === undefined
    ? `后台仍使用旧版 Codex 日志解析器，无法补齐计时。请${timingRestart}`
    : stats?.speedEstimated
      ? `所选区间 ${stats.speedSamples ?? 0} 条记录的回合/消息间隔估速中位数；包含思考和工具等待，不是纯解码速度`
      : stats?.speedP50 !== undefined ? '所选区间输出速度中位数（tok/s）' : '所选区间没有可用的耗时；Codex 在回合完成后读取计时字段，扫描日志可补齐历史记录'
  const speedDetail = !hasRangeData ? undefined
    : stats.speedP50 !== undefined ? stats.speedEstimated ? '含思考/等待' : undefined
      : oldCodexBackend ? bootstrap.mode === 'utools' ? '需重启 uTools' : '需重启服务'
        : '缺少耗时'
  const hero = summary.balance !== undefined
    ? { value: formatMoney(summary.balance, summary.currency ?? 'USD'), caption: `${summary.currency ?? 'USD'} 可用余额` }
    : hasRangeData
      ? { value: formatTokens(stats.rangeTokens), caption: `${rangeLabel} token` }
      : { value: '—', caption: hasHistory ? '当前区间无调用' : '等待接入用量' }

  const subParts = [
    stats ? `今日 ${formatTokens(stats.todayTokens)}` : undefined,
    stats ? `本月 ${formatTokens(stats.monthTokens)}` : undefined,
    summary.daysLeft !== undefined ? `约可用 ${Math.floor(summary.daysLeft)} 天` : undefined,
    summary.monthActualUsd > 0 ? `实际计费 ${money(summary.monthActualUsd)}` : undefined,
  ].filter((part): part is string => part !== undefined)

  const rawAdvice = overview.decisions?.suggestions.find((item) => item.accountId === summary.accountId)
  const poolAdvice = rawAdvice && rawAdvice.action !== 'blocked' ? rawAdvice : undefined
  const poolAdviceLabel = poolAdvice ? (poolAdvice.action === 'use' ? '优先用' : '省着用') : null

  // 大窗口没恢复前小窗口重置无意义：默认隐藏受限小窗口，保留点击展开查看。
  const gatedWindowKeys = new Set(
    windows.filter((window) => gatingWindowForWindow(window, summary.windows ?? windows)).map((window) => window.key),
  )
  const primaryWindows = windows.filter((window) => !gatedWindowKeys.has(window.key))
  const visibleWindowRows = expanded ? windows : primaryWindows.slice(0, WINDOW_ROW_LIMIT)
  const hiddenGatedCount = expanded ? 0 : gatedWindowKeys.size

  const activeLimitHit = summary.decision?.limitHit ?? account?.options.limitHit
  const expiringSoon = summary.planExpiresAt !== undefined && summary.planExpiresAt - Date.now() <= 7 * 86_400_000
  const showStatusRow = Boolean(
    activeLimitHit ||
    (summary.decision && !summary.decision.usableNow) ||
    expiringSoon ||
    (!showQuotaMeters && balanceTone !== 'ok'),
  )

  const openMenu = () => {
    if (!menuPos && menuBtnRef.current) {
      const rect = menuBtnRef.current.getBoundingClientRect()
      setMenuPos({ top: rect.bottom + 4, left: Math.max(8, rect.right - 140) })
    } else {
      setMenuPos(null)
    }
  }

  return (
    <>
      <article
        className="card account-card group flex flex-col"
        aria-label={`${summary.label}额度与用量`}
        aria-busy={refreshing}
        data-disabled={disabled || undefined}
        data-card-id={drag?.id}
        data-dragging={drag?.dragging || undefined}
        style={{ '--brand': color, '--brand-ink': inkColor } as CSSProperties}
        onPointerDown={drag?.onPointerDown}
      >
        <div className="card-heading flex items-center gap-2.5 px-3.5 pb-1.5 pt-3">
          <BrandIcon providerId={summary.providerId} label={summary.label} size={30} radius={8} />
          <div className="min-w-0 flex-1">
            <button
              type="button"
              className="account-name block max-w-full truncate text-left text-[13px] font-semibold"
              title={account ? `${summary.label} · 点击编辑账户` : summary.label}
              disabled={!account}
              onClick={() => account && onEdit(account)}
            >
              {summary.label}
            </button>
            <div className="mt-0.5 flex items-center gap-1 truncate text-[11px] muted" title={summary.providerName}>
              <span className="truncate">
                {(() => {
                  const raw = summary.planLabel ?? (statsSource === 'plan' ? '订阅套餐' : '按量 API')
                  return (/^[a-z]/.test(raw) ? raw[0].toUpperCase() + raw.slice(1) : raw) + (summary.billingMode === 'mixed' ? ' · 混合' : '')
                })()}
              </span>
              {summary.planExpiresAt && !expiringSoon ? <span className="shrink-0 faint">· {localDateLabel(summary.planExpiresAt)} 到期</span> : null}
              {poolAdvice && poolAdviceLabel ? (
                <span
                  className="shrink-0 font-medium"
                  style={{ color: poolAdvice.action === 'use' ? 'var(--ok)' : 'var(--warn)' }}
                  title={`${poolAdviceLabel}：${poolAdvice.reason}`}
                >
                  · {poolAdviceLabel}
                </span>
              ) : null}
            </div>
          </div>
          {disabled ? <Badge>停用</Badge> : null}
          <div className="card-actions flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className="btn btn-ghost h-7 w-7 p-0"
              title={`刷新 ${summary.label}`}
              aria-label={`刷新 ${summary.label}`}
              disabled={refreshing || disabled}
              onClick={() => onRefresh(summary.accountId)}
            >
              {refreshing ? <Spinner size={13} /> : <RefreshCw size={13} />}
            </button>
            <button
              ref={menuBtnRef}
              type="button"
              className="btn btn-ghost h-7 w-7 p-0 opacity-65 transition-opacity hover:opacity-100 focus:opacity-100 group-hover:opacity-100"
              title={`${summary.label} 更多操作`}
              aria-label={`${summary.label} 更多操作`}
              aria-expanded={Boolean(menuPos)}
              onClick={openMenu}
            >
              <MoreHorizontal size={14} />
            </button>
          </div>
        </div>

        {summary.status === 'error' && summary.error ? (
          <button type="button" className="card-error mx-3.5 mb-2 mt-1 flex items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[11px]" title={`${summary.error}；点击检查账户配置`} disabled={!account} onClick={() => account && onEdit(account)}>
            <AlertCircle size={12} className="shrink-0" /><span className="truncate">{summary.error}</span><ArrowRight size={11} className="ml-auto shrink-0" />
          </button>
        ) : null}

        {showStatusRow ? (
          <div className="mx-3.5 mb-2 flex flex-wrap items-center gap-1.5 text-[11px]">
            {activeLimitHit ? (
              <span title={`${activeLimitHit.reason ?? '限流中'}${activeLimitHit.auto ? '（自动识别，下一次刷新成功自动解除）' : ''}`}>
                <Badge tone="danger">限流中{activeLimitHit.resetsAt && activeLimitHit.resetsAt > Date.now() ? ` · ${formatCountdown(activeLimitHit.resetsAt)}恢复` : ''}</Badge>
              </span>
            ) : summary.decision && !summary.decision.usableNow ? (
              <Badge tone="warn">{`窗口耗尽${summary.decision.availableAt ? ` · ${formatCountdown(summary.decision.availableAt)}恢复` : ''}`}</Badge>
            ) : null}
            {expiringSoon ? (
              <Badge tone={summary.planExpiresAt! <= Date.now() ? 'danger' : 'warn'}>
                {summary.planExpiresAt! <= Date.now() ? '套餐已到期' : `${Math.ceil((summary.planExpiresAt! - Date.now()) / 86_400_000)} 天后到期`}
              </Badge>
            ) : null}
            {!showQuotaMeters && balanceTone !== 'ok' ? (
              <span title={`预警线 ${formatMoney(balanceThreshold ?? 0, summary.currency ?? 'USD')}`}>
                <Badge tone={balanceTone === 'danger' ? 'danger' : 'warn'}>{balanceTone === 'danger' ? '余额用尽' : '余额偏低'}</Badge>
              </span>
            ) : null}
          </div>
        ) : null}

        {!showQuotaMeters ? (
          <div className="flex items-center justify-between gap-2 px-3.5 pb-2 pt-1.5">
            <div className="min-w-0">
              <span
                className="truncate font-semibold leading-none num"
                style={{ fontSize: 'var(--fs-hero)', color: balanceTone !== 'ok' ? `var(--${balanceTone})` : 'var(--text)' }}
              >
                {hero.value}
              </span>
              <span className="ml-1.5 text-[11px] muted">{hero.caption}</span>
            </div>
            {hasTrend ? (
              <div className="shrink-0 text-right" title="近 7 天 token 用量走势">
                <Sparkline values={sparkline} color={inkColor} width={56} height={20} />
              </div>
            ) : null}
          </div>
        ) : null}

        {hasHistory && subParts.length > 0 ? (
          <div className="mx-3.5 mb-2 min-w-0 truncate text-[11px] muted" title={subParts.join(' · ')}>{subParts.join(' · ')}</div>
        ) : null}

        {windows.length > 0 ? (
          <div className={`card-windows space-y-3 px-3.5 pb-2.5 ${showQuotaMeters ? 'pt-2' : 'pt-1'}`}>
            {visibleWindowRows.map((window) => (
              <WindowMeter
                key={window.key}
                window={window}
                thresholds={thresholds}
                estimate={weeklyEstimates.get(window.key)}
                pace={summary.decision?.windows.find((item) => item.key === window.key)}
                forecast={summary.quotaForecasts?.find((item) => item.windowKey === window.key)}
                gate={gatingWindowForWindow(window, summary.windows ?? windows)}
              />
            ))}
            {primaryWindows.length > WINDOW_ROW_LIMIT || hiddenGatedCount > 0 || (expanded && gatedWindowKeys.size > 0) ? (
              <button type="button" className="inline-link text-[11px]" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded
                  ? gatedWindowKeys.size > 0 ? '收起受限小窗口' : '收起额外窗口'
                  : hiddenGatedCount > 0
                    ? `显示 ${hiddenGatedCount} 个暂不可用的小窗口`
                    : `展开另外 ${primaryWindows.length - WINDOW_ROW_LIMIT} 个窗口`}
                <ChevronDown size={11} className={`transition-transform ${expanded ? 'rotate-180' : ''}`} />
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="card-metrics mt-auto border-t px-3.5 py-2.5">
          <div className="mb-2 flex items-center justify-between text-[11px] faint">
            <span title="此处总输入、输出和缓存按同一时间区间统计">{rangeLabel}{hasRangeData ? ` · 总量 ${formatTokens(stats!.rangeTokens)}` : ''}</span>
            <button type="button" className="inline-link" onClick={() => navigate('records')} title="查看调用明细，可按账户筛选">
              {hasRangeData ? `${stats!.rangeCalls} 次调用` : hasHistory ? '该区间无调用' : '暂无调用记录'}
              <ArrowRight size={10} />
            </button>
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            <Metric
              label="总输入"
              value={hasRangeData ? formatTokens(totalInput) : '—'}
              detail={hasRangeData && cachedInput > 0 ? `缓存 ${cachedInput >= 1e8 ? `${Math.round(cachedInput / 1e6)}M` : formatTokens(cachedInput)}` : undefined}
              title={`总输入含缓存：普通输入 ${formatTokens(stats?.rangeInput ?? 0)} + 缓存读取 ${formatTokens(stats?.rangeCacheRead ?? 0)} + 缓存写入 ${formatTokens(stats?.rangeCacheWrite ?? 0)}；总输入 + 输出 = 此区间总 token`}
            />
            <Metric label="输出" value={hasRangeData ? formatTokens(stats!.rangeOutput) : '—'} title="输出 token" />
            <Metric label="缓存命中" value={hasRangeData && stats!.rangeCacheHitRate !== undefined ? `${stats!.rangeCacheHitRate.toFixed(0)}%` : '—'} title="缓存命中率 = 缓存读取 ÷ (非缓存输入 + 缓存读取)，缓存写入不算命中" />
            <Metric
              label={stats?.speedEstimated ? '估速 tok/s' : '速度 tok/s'}
              value={hasRangeData ? formatSpeed(stats!.speedP50) : '—'}
              detail={speedDetail}
              title={speedTitle}
            />
          </div>
        </div>

        <div className="card-footer flex items-center justify-between gap-2 border-t px-3.5 py-2 text-[11px] faint">
          <span
            className="flex min-w-0 items-center gap-1.5"
            title={summary.error ?? `${STATUS_LABELS[summary.status]}${stats?.lastModel ? ` · ${stats.lastModel} · ${formatDateTime(stats.lastAt)}${stats.lastDurationMs !== undefined ? ` · ${formatDuration(stats.lastDurationMs)}` : ''}` : ''}`}
          >
            <StatusDot status={summary.status} />
            <span className="truncate">{refreshing ? '正在同步…' : stats?.lastModel ? `上轮 ${stats.lastModel}` : STATUS_LABELS[summary.status]}</span>
          </span>
          <span className="shrink-0" title="首字延迟中位数（有计时样本时显示）与最近同步时间">
            {hasRangeData && stats!.ttftP50 !== undefined ? `首字 ${formatDuration(stats!.ttftP50)} · ` : ''}
            {summary.lastAt ? formatDateTime(summary.lastAt).replace(/^今天 /, '') : '点击刷新'}
          </span>
        </div>
      </article>

      {menuPos
        ? createPortal(
            <>
              <div className="fixed inset-0 z-[60]" onClick={() => setMenuPos(null)} />
              <div
                className="fixed z-[70] w-[140px] rounded-lg border p-1"
                style={{ top: menuPos.top, left: menuPos.left, background: 'var(--surface)', borderColor: 'var(--border)', boxShadow: '0 12px 30px rgb(15 23 42 / 16%)' }}
                role="menu"
              >
                <button
                  type="button"
                  className="btn btn-ghost flex w-full items-center justify-start gap-2 px-2.5 py-1.5 text-[12px]"
                  disabled={!account}
                  onClick={() => { setMenuPos(null); if (account) onEdit(account) }}
                >
                  <Pencil size={13} />
                  编辑账户
                </button>
                <button
                  type="button"
                  className="btn btn-ghost flex w-full items-center justify-start gap-2 px-2.5 py-1.5 text-[12px]"
                  style={{ color: 'var(--danger)' }}
                  onClick={() => { setMenuPos(null); setPurgeHistory(false); setDeleteOpen(true) }}
                >
                  <Trash2 size={13} />
                  删除账户
                </button>
              </div>
            </>,
            document.body,
          )
        : null}

      <Modal
        open={deleteOpen}
        onClose={() => { if (!deleteBusy) setDeleteOpen(false) }}
        title="删除账户"
        subtitle={summary.label}
        footer={
          <>
            <button type="button" className="btn" disabled={deleteBusy} onClick={() => setDeleteOpen(false)}>取消</button>
            <button type="button" className="btn btn-danger" disabled={deleteBusy} onClick={() => void confirmDelete()}>
              {deleteBusy ? <Spinner size={13} /> : null}
              删除
            </button>
          </>
        }
      >
        <div className="space-y-3 text-[12px]">
          <p className="muted">删除后该账户将从看板移除，密钥也会从本地加密配置中清除。</p>
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-0.5" checked={purgeHistory} onChange={(event) => setPurgeHistory(event.target.checked)} />
            <span>
              同时删除历史数据
              <span className="block text-[11px] faint">勾选后会一并清除用量明细、额度快照和手动记账，不可恢复；不勾选则保留历史记录。</span>
            </span>
          </label>
        </div>
      </Modal>
    </>
  )
}

