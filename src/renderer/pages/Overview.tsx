import { useEffect, useMemo, useState } from 'react'
import type { ProviderIncidentStatus } from '../../core/types'
import { Plus, Wallet } from 'lucide-react'
import { services } from '../lib/api'
import { useApp } from '../lib/app-context'
import { RANGE_OPTIONS, TokenBlocks } from '../components/ConsumeBlocks'
import { AccountCards } from '../components/AccountCards'
import { QuotaTimeline } from '../components/QuotaTimeline'
import { SetupGuide } from '../components/SetupGuide'
import { EmptyState, Segmented, Stat, StatRow } from '../components/Common'
import { useToast } from '../components/Toast'
import { formatMoney, formatPct, formatTokens } from '../lib/format'

type Tab = 'api' | 'plan'

export function OverviewPage() {
  const { bootstrap, overview, openAccountModal, reload, refreshing, navigate, days, setDays } = useApp()
  const toast = useToast()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>(() =>
    overview.accounts.some((account) => account.billingMode !== 'plan') ? 'api' : 'plan',
  )
  const [providerStatus, setProviderStatus] = useState<ProviderIncidentStatus[]>([])

  useEffect(() => {
    let alive = true
    services.getProviderStatuses(false).then((list) => { if (alive) setProviderStatus(list) }).catch(() => undefined)
    return () => { alive = false }
  }, [overview.generatedAt])

  const accounts = useMemo(() => new Map(bootstrap.accounts.map((account) => [account.id, account])), [bootstrap.accounts])
  const displayCurrency = overview.totals.displayCurrency
  const apiAccounts = overview.accounts.filter((account) => account.billingMode !== 'plan')
  const planAccounts = overview.accounts.filter(
    (account) =>
      account.billingMode === 'plan' ||
      account.billingMode === 'mixed' ||
      (account.windows?.length ?? 0) > 0,
  )

  const guide = (
    <SetupGuide
      hasAccounts={bootstrap.accounts.length > 0}
      hasUsage={overview.totals.monthTokens > 0 || overview.planTotals.allTokens > 0}
      onAdd={() => openAccountModal()}
      onSources={() => navigate('settings')}
      onAnalysis={() => navigate('usage')}
    />
  )

  const refreshOne = async (id: string) => {
    setBusyId(id)
    try {
      const result = await services.refreshAccount(id)
      await reload()
      toast.push(
        result.status === 'ok' ? '账户已刷新' : `刷新失败：${result.message ?? '未知错误'}`,
        result.status === 'ok' ? 'ok' : 'error',
      )
    } catch (error) {
      toast.push(`刷新失败：${error instanceof Error ? error.message : String(error)}`, 'error')
    } finally {
      setBusyId(null)
    }
  }

  if (bootstrap.accounts.length === 0) {
    return (
      <div className="mx-auto max-w-[900px] space-y-4 p-3 md:p-5">
        <div className="card">
          <EmptyState
            icon={Wallet}
            title="把 AI 余额与用量，放在一个看板里"
            description="连接你的厂商账户，集中查看可用余额、套餐额度和 token 消耗。先添加一个账户，后续随时补齐用量明细。"
            action={
              <button type="button" className="btn btn-primary" onClick={() => openAccountModal()}>
                <Plus size={14} />
                添加第一个账户
              </button>
            }
          />
        </div>
        {guide}
      </div>
    )
  }

  const apiDates = overview.trend.map((item) => item.date)
  const planDates = overview.planTrend.map((item) => item.date)
  const apiBalanceSub =
    Object.keys(overview.totals.balanceByCurrency).length > 0
      ? Object.entries(overview.totals.balanceByCurrency)
          .map(([currency, amount]) => formatMoney(amount, currency))
          .join(' · ')
      : '暂无余额数据'

  const abnormalStatuses = providerStatus.filter((item) => item.indicator === 'minor' || item.indicator === 'major' || item.indicator === 'critical')
  const providerStatusTitle = providerStatus
    .map((item) => {
      const label = item.indicator === 'none' ? '正常' : item.indicator === 'minor' ? '轻微波动' : item.indicator === 'major' ? '部分中断' : item.indicator === 'critical' ? '严重中断' : '状态未知'
      return `${item.label}：${label}${item.stale ? '（缓存）' : ''}`
    })
    .join('\n')

  const timelineProps = {
    accounts: planAccounts,
    refreshingId: busyId,
    refreshing,
    onRefresh: refreshOne,
    onEdit: (id: string) => {
      const account = accounts.get(id)
      if (account) openAccountModal(account)
    },
  }

  return (
    <div>
      <div className="sticky-bar flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-2 md:gap-y-2 md:px-5 md:py-2.5">
        <Segmented
          className="overview-tabs"
          ariaLabel="账户计费类型"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'api', label: `按量 API ${apiAccounts.length}` },
            { value: 'plan', label: `订阅套餐 ${planAccounts.length}` },
          ]}
        />
        <div className="flex flex-wrap items-center gap-3">
          {providerStatus.length > 0 ? (
            <span className="hidden items-center gap-1.5 text-[11px] muted md:inline-flex" title={providerStatusTitle}>
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ background: abnormalStatuses.length ? (abnormalStatuses.some((i) => i.indicator === 'major' || i.indicator === 'critical') ? 'var(--danger)' : 'var(--warn)') : 'var(--ok)' }}
              />
              {abnormalStatuses.length > 0 ? `${abnormalStatuses.length} 家厂商状态异常` : '服务正常'}
            </span>
          ) : null}
          <div className="flex items-center gap-2" title="切换后，本页的卡片和走势一起按这个范围统计">
            <span className="hidden text-[11px] muted sm:inline">统计范围</span>
            <Segmented value={days} onChange={setDays} options={RANGE_OPTIONS} />
          </div>
        </div>
      </div>

      <div key={tab} className="fade-in space-y-5 p-3 md:p-5">
        {tab === 'api' ? (
          <>
            <StatRow>
              <Stat
                primary
                label="总余额"
                value={formatMoney(overview.totals.balanceDisplay, displayCurrency)}
                sub={apiBalanceSub}
              />
              <Stat
                label="今日 token"
                value={formatTokens(overview.totals.todayTokens)}
                sub={`总输入 ${formatTokens(overview.totals.todayInput + overview.totals.todayCacheRead + overview.totals.todayCacheWrite)} · 输出 ${formatTokens(overview.totals.todayOutput)}`}
              />
              <Stat
                label="本月 token"
                value={formatTokens(overview.totals.monthTokens)}
                sub={overview.totals.monthActualUsd > 0 ? `其中实际计费 ${formatMoney(overview.totals.monthActualDisplay, displayCurrency)}` : '厂商未出账，金额不展示'}
              />
              <Stat
                label="今日缓存命中"
                value={formatPct(overview.totals.cacheHitRate, 1)}
                sub={`缓存读 ${formatTokens(overview.totals.todayCacheRead)} · 写 ${formatTokens(overview.totals.todayCacheWrite)}`}
              />
            </StatRow>

            <div>
              <div className="mb-2.5 flex items-center justify-between px-0.5">
                <span className="text-[12.5px] font-semibold">按量账户 <span className="ml-1 font-normal faint">{apiAccounts.length}</span></span>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openAccountModal()}>
                  <Plus size={13} />
                  添加账户
                </button>
              </div>
              {apiAccounts.length === 0 ? (
                <div className="py-10 text-center text-xs muted">没有按量 API 账户，切换到「订阅套餐」查看套餐额度。</div>
              ) : (
                <AccountCards
                  accounts={apiAccounts}
                  accountMap={accounts}
                  statsSource="api"
                  onRefresh={(id) => void refreshOne(id)}
                  onEdit={(account) => openAccountModal(account)}
                  refreshingId={busyId}
                  refreshing={refreshing}
                />
              )}
            </div>

            <TokenBlocks
              days={days}
              groups={overview.apiTrendByModel}
              dates={apiDates}
              hourly={overview.today.api}
              rows={overview.byModel}
              trendExtra="按量 API / 中转 / 导入"
              trendEmptyText="这段时间没有按量消耗记录"
              topEmptyText="暂时没有按量消耗记录"
            />
          </>
        ) : (
          <>
            <div>
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 px-0.5">
                <span className="text-[12.5px] font-semibold">套餐额度 <span className="ml-1 font-normal faint">{planAccounts.length} 个账户</span></span>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openAccountModal()}>
                  <Plus size={13} />
                  添加账户
                </button>
              </div>

              {planAccounts.length === 0 ? (
                <div className="card">
                  <EmptyState
                    icon={Wallet}
                    title="还没有套餐账户"
                    description="支持自动读取本机已登录的 Kimi、Codex、Claude、OpenCode、GitHub Copilot 登录态一键添加；额度百分比来自厂商接口。"
                    action={
                      <button type="button" className="btn btn-primary" onClick={() => openAccountModal()}>
                        <Plus size={14} />
                        添加套餐账户
                      </button>
                    }
                  />
                </div>
              ) : (
                <AccountCards
                  accounts={planAccounts}
                  accountMap={accounts}
                  statsSource="plan"
                  onRefresh={(id) => void refreshOne(id)}
                  onEdit={(account) => openAccountModal(account)}
                  refreshingId={busyId}
                  refreshing={refreshing}
                />
              )}
            </div>

            {planAccounts.length > 0 ? <QuotaTimeline {...timelineProps} /> : null}

            <TokenBlocks
              days={days}
              groups={overview.planTrendByModel}
              dates={planDates}
              hourly={overview.today.plan}
              rows={overview.planByModel}
              trendExtra="来自本机客户端日志"
              trendEmptyText="这段时间没有套餐日志，可在「设置 → 本机日志源」扫描导入"
              topEmptyText="导入本机日志后出现"
            />
          </>
        )}

        <div className="flex justify-end px-0.5 pt-1">
          <button type="button" className="inline-link text-[11px]" onClick={() => navigate('settings')}>
            管理本机日志源与手动扫描 ›
          </button>
        </div>
      </div>
    </div>
  )
}
