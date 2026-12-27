import { useEffect, useState } from 'react'
import { GitCompareArrows, Layers, RefreshCw } from 'lucide-react'
import type { PeriodComparison, SessionInsights, SessionTurnsResult, SessionUsageRow } from '../../core/types'
import { services } from '../lib/api'
import { useApp } from '../lib/app-context'
import { Badge, Section, Segmented, Spinner } from './Common'
import { Modal } from './Modal'
import { useToast } from './Toast'
import { formatDateTime, formatDuration, formatMoney, formatPct, formatTokens } from '../lib/format'

const DAY = 86_400_000

function pctDelta(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—'
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}%`
}

/** 方向 5：项目/会话拆解、区间对比与按需逐回复下钻（只读元数据，不读对话正文）。 */
export function InsightsBlocks({ days }: { days: number }) {
  const { overview, bootstrap, reload } = useApp()
  const toast = useToast()
  const [rangeDays, setRangeDays] = useState(365)
  const [reloadTick, setReloadTick] = useState(0)
  const [backfilling, setBackfilling] = useState(false)
  const [insights, setInsights] = useState<SessionInsights | null>(null)
  const [comparison, setComparison] = useState<PeriodComparison | null>(null)
  const [compareDays, setCompareDays] = useState(7)
  const [loading, setLoading] = useState(false)
  const [activeSession, setActiveSession] = useState<SessionUsageRow | null>(null)
  const [turns, setTurns] = useState<SessionTurnsResult | null>(null)
  const [turnsLoading, setTurnsLoading] = useState(false)
  const currency = overview.totals.displayCurrency
  const fx = bootstrap.settings.fxUsdCny
  const money = (usd: number) => (usd > 0 ? formatMoney(usd * (currency === 'CNY' ? fx : 1), currency) : '—')
  const clientName = (clientId?: string) =>
    bootstrap.logSources.find((item) => item.id === clientId)?.name ?? clientId ?? '—'

  useEffect(() => {
    let alive = true
    const to = Date.now()
    const from = new Date(to - (rangeDays - 1) * DAY)
    from.setHours(0, 0, 0, 0)
    setLoading(true)
    services
      .getSessionInsights({ from: from.getTime(), to })
      .then((next) => {
        if (alive) setInsights(next)
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [rangeDays, reloadTick, overview.generatedAt])

  const backfillLogs = async () => {
    if (backfilling) return
    setBackfilling(true)
    try {
      const result = await services.scanLogs()
      setReloadTick((tick) => tick + 1)
      await reload()
      toast.push(`重扫完成：新导入 ${result.imported} 条、补齐 ${result.updated ?? 0} 条；会话与项目分组已刷新`, 'ok')
    } catch (caught) {
      toast.push(`重扫失败：${caught instanceof Error ? caught.message : String(caught)}`, 'error')
    } finally {
      setBackfilling(false)
    }
  }

  useEffect(() => {
    let alive = true
    const now = Date.now()
    const to = new Date(now)
    to.setHours(24, 0, 0, 0) // 明日 0 点，按完整自然日对齐对比区间
    const end = to.getTime()
    const aFrom = end - compareDays * DAY
    const bFrom = end - 2 * compareDays * DAY
    services
      .comparePeriods({ aFrom, aTo: end, bFrom, bTo: aFrom })
      .then((next) => {
        if (alive) setComparison(next)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [compareDays, overview.generatedAt])

  useEffect(() => {
    if (!activeSession) {
      setTurns(null)
      return
    }
    let alive = true
    setTurnsLoading(true)
    services
      .getSessionTurns({ sessionId: activeSession.sessionId, clientId: activeSession.clientId })
      .then((next) => {
        if (alive) setTurns(next)
      })
      .catch((caught) => {
        if (alive) setTurns({ sessionId: activeSession.sessionId, available: false, turns: [], note: caught instanceof Error ? caught.message : String(caught) })
      })
      .finally(() => {
        if (alive) setTurnsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [activeSession])

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" style={{ borderColor: 'var(--border)' }}>
        <div className="text-[11.5px] font-medium">
          会话与项目洞察
          <span className="ml-2 font-normal text-[10.5px] faint">独立时间筛选（默认近一年，避免 30 天外的历史日志被上方筛选挡住）</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            value={rangeDays}
            onChange={setRangeDays}
            ariaLabel="会话统计时间范围"
            options={[
              { label: '近 7 天', value: 7 },
              { label: '近 30 天', value: 30 },
              { label: '近 90 天', value: 90 },
              { label: '近一年', value: 365 },
            ]}
          />
          <button type="button" className="btn btn-sm" disabled={backfilling} onClick={() => void backfillLogs()} title="重扫源日志以补齐老记录缺失的会话 ID 与项目字段">
            {backfilling ? <Spinner size={12} /> : <RefreshCw size={12} />}
            重扫补全字段
          </button>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Section
          title="按项目拆解（本机日志）"
          bodyClassName="p-0"
          extra={<Layers size={13} className="faint" />}
        >
          {loading && !insights ? (
            <div className="flex items-center justify-center py-8"><Spinner size={16} /></div>
          ) : !insights || insights.projects.length === 0 ? (
            <div className="px-4 py-6 text-[11px] faint space-y-2">
              <div>当前所选区间暂无带项目目录信息的记录（旧版已入库记录默认缺该字段）。可切换右上角「近一年」，或点「重扫补全字段」从源日志补齐。</div>
              <div>项目名取工作目录名（如 DSH 工作区目录、Claude Code cwd 的 basename），不保存完整路径或对话内容。</div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>项目</th>
                    <th className="text-right">Token</th>
                    <th className="text-right">调用</th>
                    <th className="text-right">缓存命中</th>
                    <th>主力模型</th>
                  </tr>
                </thead>
                <tbody>
                  {insights.projects.slice(0, 12).map((row) => (
                    <tr key={row.project}>
                      <td className="max-w-[180px] truncate font-medium" title={row.project}>{row.project}</td>
                      <td className="text-right num">{formatTokens(row.tokens)}</td>
                      <td className="text-right num">{row.calls}</td>
                      <td className="text-right num">{row.cacheHitRate !== undefined ? formatPct(row.cacheHitRate, 0) : '—'}</td>
                      <td className="max-w-[180px] truncate text-[11px] muted" title={row.topModels.join(', ')}>{row.topModels.slice(0, 2).join(', ') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        <Section
          title="区间对比（实际计费口径）"
          bodyClassName="p-3"
          extra={<Segmented value={compareDays} onChange={setCompareDays} options={[{ label: '近 7 天 vs 前 7 天', value: 7 }, { label: '近 30 天 vs 前 30 天', value: 30 }]} />}
        >
          {!comparison ? (
            <div className="py-6 text-center text-[11px] faint">计算中…</div>
          ) : (
            <div className="space-y-2.5 text-[12px]">
              <div className="flex items-center gap-2 text-[11px] muted">
                <GitCompareArrows size={12} />
                <span>A：{new Date(comparison.a.from).toLocaleDateString()} – {new Date(comparison.a.to - 1).toLocaleDateString()}</span>
                <span className="faint">对比 B：{new Date(comparison.b.from).toLocaleDateString()} – {new Date(comparison.b.to - 1).toLocaleDateString()}</span>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>指标</th>
                      <th className="text-right">区间 A</th>
                      <th className="text-right">区间 B</th>
                      <th className="text-right">变化</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Token</td>
                      <td className="text-right num">{formatTokens(comparison.a.stats.tokens)}</td>
                      <td className="text-right num">{formatTokens(comparison.b.stats.tokens)}</td>
                      <td className="text-right num">{pctDelta(comparison.deltaPct.tokens)}</td>
                    </tr>
                    <tr>
                      <td>调用次数</td>
                      <td className="text-right num">{comparison.a.stats.calls}</td>
                      <td className="text-right num">{comparison.b.stats.calls}</td>
                      <td className="text-right num">{pctDelta(comparison.deltaPct.calls)}</td>
                    </tr>
                    <tr>
                      <td>缓存命中率</td>
                      <td className="text-right num">{formatPct(comparison.a.stats.cacheHitRate, 1)}</td>
                      <td className="text-right num">{formatPct(comparison.b.stats.cacheHitRate, 1)}</td>
                      <td className="text-right num">{comparison.deltaPct.cacheHitRatePoint > 0 ? '+' : ''}{comparison.deltaPct.cacheHitRatePoint.toFixed(1)} pp</td>
                    </tr>
                    <tr>
                      <td title="仅厂商实际账单/中转/导入费用，不含价目表估算">实际计费</td>
                      <td className="text-right num">{money(comparison.a.stats.actualUsd)}</td>
                      <td className="text-right num">{money(comparison.b.stats.actualUsd)}</td>
                      <td className="text-right num">{pctDelta(comparison.deltaPct.actualUsd)}</td>
                    </tr>
                    <tr>
                      <td>活跃项目 / 会话</td>
                      <td className="text-right num">{comparison.a.stats.activeProjects} / {comparison.a.stats.activeSessions}</td>
                      <td className="text-right num">{comparison.b.stats.activeProjects} / {comparison.b.stats.activeSessions}</td>
                      <td className="text-right num faint">—</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Section>
      </div>

      <Section
        title="按会话拆解（本机日志）"
        bodyClassName="p-0"
        extra={<span className="text-[11px] faint">{loading ? '加载中…' : `${insights?.sessions.length ?? 0} 个会话 · 点击行查看逐回复 token`}</span>}
      >
        {!insights || insights.sessions.length === 0 ? (
          <div className="px-4 py-6 text-[11px] faint">当前区间暂无可归组的会话记录（需客户端日志携带 sessionId）。</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>会话</th>
                  <th>来源 / 项目</th>
                  <th>模型</th>
                  <th className="text-right">Token</th>
                  <th className="text-right">峰值上下文</th>
                  <th className="text-right">调用</th>
                  <th className="text-right">时间跨度</th>
                </tr>
              </thead>
              <tbody>
                {insights.sessions.slice(0, 30).map((row) => (
                  <tr key={`${row.clientId ?? ''}:${row.sessionId}`} className="cursor-pointer" onClick={() => setActiveSession(row)} title="点击查看逐回复 token 拆分">
                    <td className="font-mono text-[11px]">{row.sessionId.slice(0, 10)}…</td>
                    <td className="max-w-[160px] truncate text-[11px]">{clientName(row.clientId)}{row.project ? ` · ${row.project}` : ''}</td>
                    <td className="max-w-[180px] truncate text-[11px] muted" title={row.models.join(', ')}>{row.models.slice(0, 2).join(', ')}</td>
                    <td className="text-right num">{formatTokens(row.tokens)}</td>
                    <td className="text-right num">{row.peakContextTokens !== undefined ? formatTokens(row.peakContextTokens) : '—'}</td>
                    <td className="text-right num">{row.calls}</td>
                    <td className="whitespace-nowrap text-right text-[11px] muted">{formatDuration(row.spanMs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <div className="text-[10.5px] faint">项目/会话统计仅基于已入库的本机日志元数据；点击会话后才按需读取源日志的 token 数字，绝不读取或保存对话正文。</div>

      <Modal
        open={Boolean(activeSession)}
        onClose={() => setActiveSession(null)}
        title={`会话 ${activeSession?.sessionId.slice(0, 12) ?? ''}…`}
        subtitle={activeSession ? `${clientName(activeSession.clientId)}${activeSession.project ? ` · ${activeSession.project}` : ''} · ${formatDateTime(activeSession.firstTs)} 起 · 共 ${activeSession.calls} 次` : undefined}
        wide
      >
        {activeSession ? (
          <div className="mb-3 flex flex-wrap gap-2 text-[11px]">
            <Badge tone="accent">总 token {formatTokens(activeSession.tokens)}</Badge>
            <Badge>输入 {formatTokens(activeSession.input)}</Badge>
            <Badge>输出 {formatTokens(activeSession.output)}</Badge>
            <Badge>缓存读 {formatTokens(activeSession.cacheRead)}</Badge>
            {activeSession.peakContextTokens !== undefined ? <Badge tone="warn">峰值上下文 {formatTokens(activeSession.peakContextTokens)}</Badge> : null}
          </div>
        ) : null}
        {turnsLoading ? (
          <div className="flex items-center justify-center py-8"><Spinner size={18} /></div>
        ) : !turns || !turns.available ? (
          <div className="rounded-lg border px-3 py-3 text-[12px] muted" style={{ borderColor: 'var(--border)' }}>
            {turns?.note ?? '暂无可下钻的源日志记录。'}
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>时间</th>
                  <th>模型</th>
                  <th className="text-right">输入</th>
                  <th className="text-right">缓存读</th>
                  <th className="text-right">缓存写</th>
                  <th className="text-right">输出</th>
                  <th className="text-right">耗时</th>
                </tr>
              </thead>
              <tbody>
                {turns.turns.map((turn, index) => (
                  <tr key={`${turn.ts}-${index}`}>
                    <td className="faint">{index + 1}</td>
                    <td className="whitespace-nowrap text-[11px] muted">{formatDateTime(turn.ts)}</td>
                    <td className="max-w-[180px] truncate text-[11px]">{turn.model}</td>
                    <td className="text-right num">{formatTokens(turn.inputTokens)}</td>
                    <td className="text-right num">{formatTokens(turn.cacheReadTokens)}</td>
                    <td className="text-right num">{formatTokens(turn.cacheWriteTokens)}</td>
                    <td className="text-right num">{formatTokens(turn.outputTokens)}</td>
                    <td className="text-right text-[11px] num">{turn.durationMs !== undefined ? formatDuration(turn.durationMs) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </>
  )
}
