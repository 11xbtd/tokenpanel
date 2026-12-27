import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  AccountInput,
  AccountPublic,
  AlertEvent,
  Bootstrap,
  Capability,
  CsvImportSummary,
  DeviceSharedLog,
  DeviceSyncOverview,
  Diagnostics,
  ExportBundle,
  LedgerEntry,
  LocalSubscriptionCandidate,
  LogScanResult,
  LogSourceStatus,
  LogSourceSetting,
  Overview,
  PeriodComparison,
  ProviderIncidentStatus,
  ProviderPreset,
  QuotaSnapshot,
  RecordsPage,
  RecordsQuery,
  RefreshAccountResult,
  RefreshAllResult,
  SessionInsights,
  SessionTurnsResult,
  Settings,
  UsageRecord,
  WebhookConfig,
  WebhookTestResult,
} from '../types'
import { Store } from '../storage/store'
import { detectLocalSubscriptions } from './local-subscriptions'
import { readJson, serializeFile, writeJsonAtomicUnlocked } from '../storage/files'
import { Pricing } from '../pricing/pricing'
import type { PriceOverridesFile } from '../pricing/types'
import { createLogAdapters } from '../logs/registry'
import { detectUnadaptedSources } from '../logs/generic'
import { defaultBindingsFor, logBillingModeForAccount, reboundSources, reconcileWorkBuddyBindings } from '../logs/attribution'
import { readLogCache, resetLogSourceCache, scanLocalLogs } from '../logs/scanner'
import { readLatestCodexLocalRateLimits } from '../logs/adapters/codex'
import { listWorkBuddyUserIds, readLatestWorkBuddyLocalQuotaByUser } from '../logs/adapters/workbuddy'
import type { LogSourceAdapter, LogFileStat } from '../logs/types'
import { fetchUsdCny } from '../pricing/fx'
import { PROVIDERS, getProvider } from '../providers/registry'
import { getAdapter } from '../adapters'
import type { AdapterContext, RawUsage, SnapshotDraft } from '../adapters/types'
import { AppError, NotFoundError, errorCodeOf } from '../errors'
import { buildOverview } from './analytics'
import { buildQuotaDecisionBoard } from './quota-decision'
import { buildSessionInsights, compareUsagePeriods } from './session-insights'
import { filterOverlappingUsage } from './overlap'
import { currentCandidateAlerts, emptyAlertState, reduceAlertState } from './alert-state'
import type { PersistedAlertState } from './alert-state'
import { getProviderStatuses } from './provider-status'
import { publishAndReadDeviceSync, SYNC_CLIENT_PREFIX } from './device-sync'
import { manualBalanceOf, manualWindowsOf } from './manual'
import { LEDGER_TEMPLATE, USAGE_TEMPLATE, parseLedgerCsv, parseUsageCsv } from './imports'
import { DAY_MS, startOfDay, startOfMonth } from '../util/time'
import { carryForwardResets, windowUsedPct } from '../util/quota'
import { redact } from '../util/redact'
import { toCsv } from '../util/csv'
import { NewsService } from '../news/service'
import { suggestedNewsTopics } from '../news/catalog'
import type { NewsPreferencesInput, NewsStream } from '../news/types'
import type { NewsArticleFetch, NewsFetch } from '../news/transport'
import { RankingsService, type RankingsFetch } from '../rankings/service'
import { defaultRankingsApiKey } from '../rankings/config'
import type { RankingsSettingsInput } from '../rankings/types'

export interface AppOptions {
  dataDir: string
  mode: 'utools' | 'browser'
  version: string
  fetchImpl?: typeof fetch
  notify?: (title: string) => void
  enableLocalLogs?: boolean
  startupTrace?: (stage: string, detail?: unknown) => void
  newsFetchImpl?: NewsFetch
  newsArticleFetchImpl?: NewsArticleFetch
  rankingsFetchImpl?: RankingsFetch
  rankingsSharedApiKey?: string
}

const PROVIDER_MAP = new Map(PROVIDERS.map((provider) => [provider.id, provider]))
const KIND_LABEL: Record<string, string> = { balance: '余额', plan: '套餐', usage: '用量', relay: '中转站', manual: '手动' }

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

export class TokenPanelApp {
  private news?: NewsService
  private rankings?: RankingsService
  private refreshing?: Promise<RefreshAllResult>
  private scanChain: Promise<unknown> = Promise.resolve()
  private schedulerTimer?: ReturnType<typeof setInterval>
  private fetchImpl: typeof fetch
  private logAdapters: LogSourceAdapter[] = createLogAdapters()

  private constructor(
    private readonly store: Store,
    private settings: Settings,
    private readonly pricing: Pricing,
    private readonly options: AppOptions,
  ) {
    // 包一层箭头函数，避免把 window.fetch 脱离 window 存起来后在 uTools 里调用报 Illegal invocation。
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  }

  static async create(options: AppOptions): Promise<TokenPanelApp> {
    const store = await Store.open(options.dataDir)
    const settings = store.getSettings()
    const pricing = new Pricing(store.getPricesOverrides(), settings.fxUsdCny)
    pricing.setModelAliases(settings.modelAliases)
    const app = new TokenPanelApp(store, settings, pricing, options)
    if (settings.fxAuto && Date.now() - (settings.fxUpdatedAt ?? 0) > 12 * 3_600_000) {
      void app.refreshFx(false).catch(() => undefined)
    }
    return app
  }

  async getBootstrap(): Promise<Bootstrap> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const logSources = await this.getLogSourcesStatus()
    this.settings = this.store.getSettings()
    return {
      version: this.options.version,
      mode: this.options.mode,
      dataDir: this.store.dataDir,
      providers: PROVIDERS,
      accounts: this.store.listAccounts(),
      settings: this.settings,
      sync: this.store.getSync(),
      alerts: await this.currentAlerts(),
      pricing: {
        modelCount: this.pricing.modelCount,
        updatedAt: this.pricing.updatedAt,
        source: this.pricing.source,
      },
      fx: {
        usdCny: this.settings.fxUsdCny,
        updatedAt: this.settings.fxUpdatedAt,
        source: this.settings.fxAuto ? 'auto' : 'manual',
      },
      templates: { usage: USAGE_TEMPLATE, ledger: LEDGER_TEMPLATE },
      lastRefresh: this.store.getLastRefresh(),
      logSources,
    }
  }

  getSettings(): Settings {
    return this.settings
  }

  private getNewsService(): NewsService {
    return this.news ??= new NewsService(this.store.dataDir, this.options.newsFetchImpl, Date.now, this.options.newsArticleFetchImpl)
  }

  getNews(force = false, stream: NewsStream = 'official', cachedOnly = false) {
    return this.getNewsService().get(suggestedNewsTopics(this.store.listAccounts(), this.settings.logSources), force, stream, cachedOnly)
  }

  getNewsArticle(url: string) {
    return this.getNewsService().article(url)
  }

  updateNewsPreferences(input: NewsPreferencesInput) {
    return this.getNewsService().update(input, suggestedNewsTopics(this.store.listAccounts(), this.settings.logSources))
  }

  private getRankingsService(): RankingsService {
    return this.rankings ??= new RankingsService(this.store.dataDir, this.options.rankingsFetchImpl, Date.now, this.options.rankingsSharedApiKey ?? defaultRankingsApiKey())
  }

  getRankings(force = false, cachedOnly = false) {
    return this.getRankingsService().get(force, cachedOnly)
  }

  configureRankings(input: RankingsSettingsInput) {
    return this.getRankingsService().configure(input)
  }

  async saveAccount(input: AccountInput): Promise<AccountPublic> {
    return this.store.saveAccount(input)
  }

  async getLocalSubscriptions(): Promise<LocalSubscriptionCandidate[]> {
    return detectLocalSubscriptions()
  }


  async deleteAccount(id: string, purge: boolean): Promise<void> {
    await this.store.deleteAccount(id, purge)
    // 同步清掉日志源里指向已删账户的绑定，避免旧 accountId 残留导致后续日志无法归属。
    if (this.settings.logSources.some((source) => source.bindings.some((binding) => binding.accountId === id))) {
      const logSources = this.settings.logSources.map((source) => ({
        ...source,
        bindings: source.bindings.filter((binding) => binding.accountId !== id),
      }))
      this.settings = await this.store.updateSettings({ logSources })
    }
  }

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    const previous = this.settings
    this.settings = await this.store.updateSettings(patch)
    this.pricing.setFx(this.settings.fxUsdCny)
    this.pricing.setModelAliases(this.settings.modelAliases)
    if (patch.logSources) {
      await this.purgeReboundSources(reboundSources(previous.logSources, this.settings.logSources))
    }
    if (patch.fxAuto === true) void this.refreshFx(true).catch(() => undefined)
    return this.settings
  }

  /** 归属/扫描目录变化：清文件游标重扫原始事实，但保留暂存层（不丢源文件已清理的历史）。 */
  private async purgeReboundSources(sources: LogSourceSetting[]): Promise<void> {
    const enabledIds: string[] = []
    for (const source of sources) {
      if (!source.enabled) {
        await this.store.removeUsageByClient(source.id)
        continue
      }
      await resetLogSourceCache(this.store.dataDir, source.id)
      enabledIds.push(source.id)
    }
    this.resetAdapterState(enabledIds)
    if (enabledIds.length > 0 && this.options.enableLocalLogs !== false) {
      await this.scanLogs().catch(() => undefined)
    }
  }

  /** 清掉适配器内部缓存（如 DSH 的增量解析位置），确保重建时从文件头完整重读。 */
  private resetAdapterState(ids: Iterable<string>): void {
    const wanted = new Set(ids)
    for (const adapter of this.logAdapters) {
      if (wanted.has(adapter.id)) adapter.reset?.()
    }
  }

  async refreshFx(force: boolean): Promise<{ rate: number; updatedAt?: number; source: 'auto' | 'manual' }> {
    const stale = Date.now() - (this.settings.fxUpdatedAt ?? 0) > 12 * 3_600_000
    if (!this.settings.fxAuto && !force) return this.fxInfo()
    if (!force && !stale) return this.fxInfo()
    const rate = await fetchUsdCny(this.fetchImpl)
    if (rate) {
      this.settings = await this.store.updateSettings({ fxUsdCny: rate, fxUpdatedAt: Date.now() })
      this.pricing.setFx(rate)
    }
    return this.fxInfo()
  }

  private fxInfo(): { rate: number; updatedAt?: number; source: 'auto' | 'manual' } {
    return {
      rate: this.settings.fxUsdCny,
      updatedAt: this.settings.fxUpdatedAt,
      source: this.settings.fxAuto ? 'auto' : 'manual',
    }
  }

  async refreshAll(force = false): Promise<RefreshAllResult> {
    if (this.refreshing) return this.refreshing
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const accounts = this.store.listAccounts().filter((account) => account.enabled)
    const last = this.store.getLastRefresh()
    const sync = this.store.getSync()
    const ttl = this.settings.refreshTtlMin * 60_000
    const fresh =
      !force &&
      Boolean(last) &&
      Date.now() - (last?.at ?? 0) < ttl &&
      accounts.every((account) => (sync[account.id]?.at ?? 0) >= (last?.at ?? 0))
    if (fresh) {
      const logImport = await this.scanLogs().catch(() => undefined)
      return {
        at: last!.at,
        results: [],
        alerts: await this.currentAlerts(),
        skipped: true,
        logImport,
      }
    }
    this.refreshing = this.runRefresh(accounts).finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  private async runRefresh(accounts: AccountPublic[]): Promise<RefreshAllResult> {
    const at = Date.now()
    const results = await mapLimit(accounts, 4, (account) => this.refreshOne(account))
    const logImport = await this.scanLogs().catch(() => undefined)
    // 多设备共享开启时，随后台刷新自动交换套餐日志明细（至少间隔 5 分钟一次），失败不影响主流程。
    const deviceSyncCfg = this.settings.deviceSync
    if (deviceSyncCfg?.enabled && deviceSyncCfg.folder && at - this.lastDeviceAutoSyncAt >= 5 * 60_000) {
      this.lastDeviceAutoSyncAt = at
      await this.getDeviceSync(true).catch(() => undefined)
    }
    const firstError = results.find((result) => result.status === 'error')
    await this.store.setLastRefresh({
      at,
      status: firstError ? 'error' : 'ok',
      message: firstError?.message,
    })
    let alerts: AlertEvent[] = []
    try {
      alerts = await this.reconcileAlerts(true)
    } catch {
      alerts = await this.currentAlerts()
    }
    return { at, results, alerts, logImport }
  }

  async refreshAccount(id: string): Promise<RefreshAccountResult> {
    const account = this.store.listAccounts().find((item) => item.id === id)
    if (!account) throw new NotFoundError('账户不存在')
    const result = await this.refreshOne(account)
    await this.scanLogs().catch(() => undefined)
    try {
      await this.reconcileAlerts(true)
    } catch {
      // 告警失败不影响刷新结果
    }
    return result
  }

  private enqueueScan<T>(task: () => Promise<T>): Promise<T> {
    const next = this.scanChain.then(task, task)
    this.scanChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async performScan(): Promise<LogScanResult> {
    if (this.options.enableLocalLogs === false) {
      return { at: Date.now(), sources: [], imported: 0, unattributed: 0 }
    }
    await this.ensureLogSources()
    return scanLocalLogs({
      store: this.store,
      pricing: this.pricing,
      settings: this.store.getSettings(),
      adapters: this.logAdapters,
    })
  }

  async scanLogs(): Promise<LogScanResult> {
    if (this.options.enableLocalLogs === false) {
      return { at: Date.now(), sources: [], imported: 0, unattributed: 0 }
    }
    return this.enqueueScan(() => this.performScan())
  }

  /**
   * 重建本机日志统计：重读当前仍在磁盘上的日志事实到暂存层，再基于暂存层全量重算归属。
   * 已被客户端按保留期清理的源文件，其先前入库的聚合事实仍保留在暂存层中，不会随重建消失。
   */
  async rebuildLogStats(): Promise<LogScanResult & { rebuilt: number }> {
    return this.enqueueScan(async () => {
      const enabled = this.settings.logSources.filter((source) => source.enabled).map((source) => source.id)
      const enabledSet = new Set(enabled)
      const beforeCount = this.store
        .getUsageSince(0, Number.MAX_SAFE_INTEGER)
        .filter((record) => record.source === 'local-log' && record.clientId && enabledSet.has(record.clientId)).length
      for (const id of enabled) {
        await resetLogSourceCache(this.store.dataDir, id)
      }
      this.resetAdapterState(enabled)
      const result = await this.performScan()
      const afterCount = this.store
        .getUsageSince(0, Number.MAX_SAFE_INTEGER)
        .filter((record) => record.source === 'local-log' && record.clientId && enabledSet.has(record.clientId)).length
      return { ...result, rebuilt: Math.max(beforeCount, afterCount) }
    })
  }

  /** 常驻进程定时刷新：服务在跑就会按 TTL 刷新额度、扫描本机日志并触发持久化告警/Webhook。 */
  startScheduler(intervalMs = 15_000): () => void {
    this.stopScheduler()
    const timer = setInterval(() => {
      void this.refreshAll(false).catch(() => undefined)
    }, intervalMs)
    timer.unref?.()
    this.schedulerTimer = timer
    return () => this.stopScheduler()
  }

  stopScheduler(): void {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer)
    this.schedulerTimer = undefined
  }

  private lastDeviceAutoSyncAt = 0

  private async ensureLogSources(): Promise<void> {
    if (this.options.enableLocalLogs === false) return
    const accounts = this.store.listAccounts()
    const detected = await Promise.all(this.logAdapters.map((adapter) => this.detectLogSource(adapter)))
    const previous = this.settings.logSources
    const validAccountIds = new Set(accounts.map((account) => account.id))
    const next: LogSourceSetting[] = previous.map((source) => ({
      ...source,
      bindings: source.bindings.filter((binding) => !binding.accountId || validAccountIds.has(binding.accountId)),
    }))
    let changed = next.some((source, index) => source.bindings.length !== previous[index]?.bindings.length)
    this.logAdapters.forEach((adapter, index) => {
      if (!detected[index].available) return
      const existing = next.find((source) => source.id === adapter.id)
      if (!existing) {
        next.push({
          id: adapter.id,
          // 首次发现只登记，不自动读取；用户在设置里开启后才增量扫描。
          enabled: false,
          bindings: defaultBindingsFor(adapter.id, accounts),
        })
        changed = true
        return
      }
      if (existing.bindings.length === 0) {
        const suggested = defaultBindingsFor(adapter.id, accounts)
        if (suggested.length > 0) {
          existing.bindings = suggested
          changed = true
        }
      }
    })
    // WorkBuddy 多账号自动配对按用户 ID 的 providerPattern 绑定，避免两个账号共用一个进度条/统计。
    const wbDetectedIndex = this.logAdapters.findIndex((adapter, idx) => adapter.id === 'workbuddy' && detected[idx]?.available)
    if (wbDetectedIndex >= 0) {
      const wbSetting = next.find((item) => item.id === 'workbuddy')
      if (wbSetting && accounts.some((item) => item.providerId === 'workbuddy' && item.enabled)) {
        const knownUsers = await listWorkBuddyUserIds().catch(() => [] as string[])
        if (knownUsers.length > 0) {
          const reconciled = reconcileWorkBuddyBindings(wbSetting.bindings, knownUsers, accounts)
          if (reconciled.length !== wbSetting.bindings.length || reconciled.some((b, idx) => b.accountId !== wbSetting.bindings[idx]?.accountId || b.providerPattern !== wbSetting.bindings[idx]?.providerPattern)) {
            wbSetting.bindings = reconciled
            changed = true
          }
        }
      }
    }
    if (changed) {
      const rebound = reboundSources(previous, next)
      this.settings = await this.store.updateSettings({ logSources: next })
      // 注意：ensureLogSources 可能在 performScan（scanChain 内）被调用，这里绝不能调 scanLogs 重扫（会自锁死等）。
      // 仅重置受影响来源的文件游标，随后的本轮扫描或下一次常规扫描会用新绑定重读并合并暂存层。
      for (const source of rebound) {
        if (source.enabled) await resetLogSourceCache(this.store.dataDir, source.id)
      }
    }
  }

  private async detectLogSource(adapter: LogSourceAdapter) {
    this.options.startupTrace?.(`logs:${adapter.id}:detect:start`)
    try {
      const result = await adapter.detect()
      this.options.startupTrace?.(`logs:${adapter.id}:detect:ready`)
      return result
    } catch (error) {
      this.options.startupTrace?.(`logs:${adapter.id}:detect:error`, error)
      throw error
    }
  }

  async getLogSourcesStatus(): Promise<LogSourceStatus[]> {
    if (this.options.enableLocalLogs === false) return []
    await this.ensureLogSources()
    const cache = await readLogCache(this.store.dataDir)
    const accounts = this.store.listAccounts()
    const supported: LogSourceStatus[] = []
    for (const adapter of this.logAdapters) {
      const setting = this.settings.logSources.find((item) => item.id === adapter.id)
      const detect = await this.detectLogSource(adapter)
      const stats = this.store.sourceStats(adapter.id)
      supported.push({
        id: adapter.id,
        name: adapter.name,
        description: adapter.description,
        paths: detect.paths,
        available: detect.available,
        supported: true,
        enabled: setting?.enabled ?? false,
        bindings: setting?.bindings ?? defaultBindingsFor(adapter.id, accounts),
        capabilities: { ...adapter.capabilities },
        parserVersion: adapter.version ?? 1,
        imported: stats.records,
        importedTokens: stats.tokens,
        unattributed: cache.lastUnattributed[adapter.id] ?? 0,
        lastScanAt: cache.lastScanAt[adapter.id],
        note: detect.note,
      })
    }
    const unadapted = await detectUnadaptedSources()
    const extra: LogSourceStatus[] = unadapted.map((source) => ({
      id: source.id,
      name: source.name,
      description: source.note,
      paths: source.paths,
      available: true,
      supported: false,
      enabled: false,
      bindings: [],
      capabilities: { tokens: false, cache: false, speed: false, ttft: false },
      imported: 0,
      importedTokens: 0,
      unattributed: 0,
      note: source.note,
    }))
    return [...supported.sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name)), ...extra]
  }

  private async refreshOne(publicAccount: AccountPublic): Promise<RefreshAccountResult> {
    const started = Date.now()
    const preset = getProvider(publicAccount.providerId)
    const adapter = getAdapter(publicAccount.providerId)
    const drafts: SnapshotDraft[] = []
    const errors: Array<{ kind: Capability; code: string; message: string }> = []
    let usageAdded = 0
    let usageUpdated = 0
    let lastUsageSyncAt: number | undefined
    const now = Date.now()
    const previousSync = this.store.getSync()[publicAccount.id]

    try {
      const account = this.store.getAccount(publicAccount.id)
      if (this.store.hasDecryptError(publicAccount.id)) {
        errors.push({ kind: 'balance', code: 'auth', message: '密钥无法解密，请在账户页重新填写密钥' })
      } else {
        const ctx: AdapterContext = {
          account,
          fetch: this.fetchImpl,
          now,
          timeoutMs: 12_000,
          quotaPerUnit: account.options.quotaPerUnit ?? preset?.quotaPerUnit ?? 500_000,
          pricing: this.pricing,
        }
        const capabilities = new Set(preset?.capabilities ?? [])

        if (preset?.category === 'manual') {
          const ledger = this.store.listLedger(account.id)
          const balance = manualBalanceOf(account, ledger)
          if (balance) {
            drafts.push({
              status: 'ok',
              kind: 'balance',
              source: 'manual',
              currency: balance.currency,
              balance: balance.amount,
              extras: { interface: '手动录入' },
            })
          }
          const windows = manualWindowsOf(account)
          if (windows.length) {
            drafts.push({
              status: 'ok',
              kind: 'plan',
              source: 'manual',
              windows,
              planLabel: account.options.manualPlan?.planLabel,
              extras: { interface: '手动录入' },
            })
          }
        } else if (preset?.category === 'custom') {
          if (!adapter?.custom) {
            errors.push({ kind: 'balance', code: 'unsupported', message: '该自定义数据源未实现' })
          } else {
            try {
              drafts.push(await adapter.custom(ctx))
            } catch (error) {
              errors.push({ kind: 'balance', ...this.errorMeta(error) })
            }
          }
        } else {
          if ((capabilities.has('balance') || capabilities.has('relay')) && adapter?.balance) {
            try {
              drafts.push(await adapter.balance(ctx))
            } catch (error) {
              errors.push({ kind: capabilities.has('relay') ? 'relay' : 'balance', ...this.errorMeta(error) })
            }
          }
          if (capabilities.has('plan')) {
            if (!adapter?.plan) {
              errors.push({ kind: 'plan', code: 'unsupported', message: '该套餐接口未实现' })
            } else {
              try {
                drafts.push(await adapter.plan(ctx))
              } catch (error) {
                errors.push({ kind: 'plan', ...this.errorMeta(error) })
              }
            }
          }
          if (capabilities.has('usage') || capabilities.has('relay')) {
            if (!adapter?.usage) {
              errors.push({ kind: 'usage', code: 'unsupported', message: '该用量接口未实现' })
            } else {
              // 回补最近 7 天并 upsert：让官方延迟到齐的账单与迟到修正能覆盖旧估算。
              const since = Math.max(now - 30 * DAY_MS, (previousSync?.lastUsageSyncAt ?? now - 14 * DAY_MS) - 7 * DAY_MS)
              try {
                const raw = await adapter.usage(ctx, since)
                const records = raw.map((item) => this.toRecord(item, account))
                const upserted = await this.store.upsertUsage(records)
                usageAdded = upserted.added
                usageUpdated = upserted.updated
                lastUsageSyncAt = now
              } catch (error) {
                errors.push({ kind: 'usage', ...this.errorMeta(error) })
              }
            }
          }
        }
      }
    } catch (error) {
      errors.push({ kind: 'balance', ...this.errorMeta(error) })
    }

    // Codex 本地日志兜底：当额度接口失败/超时时，用最近一次会话 token_count 携带的官方 rate_limits 快照补出 5h / 7d 窗口。
    const codexLocalEnabled =
      publicAccount.providerId === 'codex-plan' &&
      this.options.enableLocalLogs !== false &&
      Boolean(this.settings.logSources.find((item) => item.id === 'codex')?.enabled)
    const previousPlanSnapshot = publicAccount.providerId === 'codex-plan' ? this.store.latestSnapshot(publicAccount.id, 'plan') : undefined
    const codexLocalLimits = codexLocalEnabled ? await readLatestCodexLocalRateLimits().catch(() => undefined) : undefined
    if (codexLocalLimits && (!drafts.some((draft) => draft.kind === 'plan' && (draft.windows?.length ?? 0) > 0))) {
      const labelFor = (minutes: number | undefined, fallback: string) =>
        minutes === 300 ? '5 小时' : minutes === 10_080 ? '7 天' : minutes ? `${Math.round(minutes / 60)} 小时` : fallback
      const toWindow = (key: string, fallback: string, row: { usedPct: number; windowMinutes?: number; resetsAt?: number } | undefined) =>
        row
          ? {
              key,
              label: labelFor(row.windowMinutes, fallback),
              usedPct: row.usedPct,
              remainingPct: Math.max(0, 100 - row.usedPct),
              ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
            }
          : undefined
      const localWindows = [
        toWindow('primary', '5 小时', codexLocalLimits.primary),
        toWindow('secondary', '7 天', codexLocalLimits.secondary),
      ].filter((window): window is NonNullable<typeof window> => window !== undefined)
      if (localWindows.length > 0) {
        for (let i = errors.length - 1; i >= 0; i -= 1) if (errors[i].kind === 'plan') errors.splice(i, 1)
        drafts.push({
          status: 'ok',
          kind: 'plan',
          source: 'unofficial',
          windows: localWindows,
          planLabel: codexLocalLimits.planType,
          extras: { interface: 'Codex 本地会话日志快照', localSnapshotAt: codexLocalLimits.observedAt },
        })
      }
    }

    // WorkBuddy 本地额度窗口：会话日志 rawUsage.quota 自带各模型限额池的已用百分比与重置时间；用户手填窗口优先。
    if (
      publicAccount.providerId === 'workbuddy' &&
      this.options.enableLocalLogs !== false &&
      !drafts.some((draft) => draft.kind === 'plan' && (draft.windows?.length ?? 0) > 0)
    ) {
      const wbGroups = (await readLatestWorkBuddyLocalQuotaByUser().catch(() => [])) ?? []
      const wbSourceSetting = this.settings.logSources.find((item) => item.id === 'workbuddy')
      const ownBinding = wbSourceSetting?.bindings.find((item) => item.accountId === publicAccount.id && item.providerPattern)
      let group = ownBinding
        ? wbGroups.find((item) => {
            try {
              return new RegExp(ownBinding.providerPattern!, 'i').test(`workbuddy:${item.wbUserId}`)
            } catch {
              return false
            }
          })
        : undefined
      if (!group && !ownBinding) {
        const enabledWbAccounts = this.store.listAccounts().filter((item) => item.providerId === 'workbuddy' && item.enabled)
        if (enabledWbAccounts.length <= 1) group = wbGroups[0]
      }
      if (group && group.windows.length > 0) {
        for (let i = errors.length - 1; i >= 0; i -= 1) if (errors[i].kind === 'plan') errors.splice(i, 1)
        drafts.push({
          status: 'ok',
          kind: 'plan',
          source: 'unofficial',
          windows: group.windows,
          planLabel: publicAccount.options.manualPlan?.planLabel ?? '模型限额',
          extras: { interface: 'WorkBuddy 本地会话日志快照', localSnapshotAt: group.observedAt },
        })
      } else if (ownBinding && wbGroups.length > 0) {
        errors.push({ kind: 'plan', code: 'no-quota', message: '绑定的 WorkBuddy 账号暂无可用额度快照，请在「设置 → 日志源」检查归属绑定' })
      }
    }

    const latencyMs = Date.now() - started
    const snapshots: QuotaSnapshot[] = drafts.map((draft) => {
      const previous = this.store.latestSnapshot(publicAccount.id, draft.kind)
      return {
        ...draft,
        ...(draft.windows ? { windows: carryForwardResets(previous?.windows, draft.windows, now) } : {}),
        provenance: draft.source === 'official' ? 'official-api' : draft.source === 'manual' ? 'manual' : 'unofficial-api',
        id: randomUUID(),
        accountId: publicAccount.id,
        providerId: publicAccount.providerId,
        at: now,
        latencyMs,
      }
    })
    for (const error of errors) {
      snapshots.push({
        id: randomUUID(),
        accountId: publicAccount.id,
        providerId: publicAccount.providerId,
        at: now,
        status: 'error',
        kind: error.kind,
        error: { code: error.code, message: error.message },
        latencyMs,
        source: this.sourceOf(preset),
        extras: { interface: KIND_LABEL[error.kind] ?? error.kind },
      })
    }

    try {
      await this.store.appendSnapshots(snapshots)
    } catch (error) {
      errors.push({ kind: 'balance', ...this.errorMeta(error) })
    }

    const status = errors.length ? 'error' : 'ok'
    const message = errors.length
      ? errors.map((error) => `${KIND_LABEL[error.kind] ?? error.kind}：${error.message}`).join('；')
      : drafts.length === 0 && preset?.category === 'manual'
        ? '未录入额度'
        : undefined
    await this.store.setSync(publicAccount.id, {
      at: Date.now(),
      status,
      code: errors[0]?.code,
      message,
      lastUsageSyncAt: lastUsageSyncAt ?? previousSync?.lastUsageSyncAt,
    })
    await this.store.recordRefresh({
      at: Date.now(),
      accountId: publicAccount.id,
      label: publicAccount.label,
      status,
      kind: errors[0]?.kind ?? drafts[0]?.kind,
      message,
    })

    // 厂商接口若返回了订阅到期时间（如 Kimi 网页接口），自动同步到账户用于到期倒计时与提醒。
    try {
      const draftExpiry = drafts.map((draft) => draft.extras?.planExpiresAt).find((value) => typeof value === 'number' && Number.isFinite(value))
      if (typeof draftExpiry === 'number') await this.store.setPlanExpiresAt(publicAccount.id, draftExpiry)
    } catch {
      // 到期时间同步失败不影响刷新结果
    }

    // 自动识别 429 频率限流：无需手动点击标记；下一次刷新成功或窗口重置后自动恢复。
    try {
      const rateLimited = errors.some((error) => error.code === 'rate_limit')
      if (rateLimited) {
        const futureResets = drafts
          .flatMap((draft) => draft.windows ?? [])
          .map((window) => window.resetsAt)
          .filter((ts): ts is number => Boolean(ts && ts > Date.now()))
        await this.store.setLimitHit(publicAccount.id, {
          at: Date.now(),
          resetsAt: futureResets.length ? Math.min(...futureResets) : Date.now() + 5 * 3_600_000,
          reason: '自动识别 429 / 频率限流',
          auto: true,
        })
      } else if (status === 'ok' && this.store.getAccount(publicAccount.id)?.options.limitHit) {
        // 能正常拉通接口就不再处于限流状态（同时清理旧版本手动标记遗留的 limitHit）。
        await this.store.setLimitHit(publicAccount.id, undefined)
      }

      // Codex 本地撞限流识别：本地日志报告 rate_limit_reached_type，或窗口已 100% 且本地观测比接口快照新时，自动标 auto limitHit。
      if (!rateLimited && codexLocalLimits && !this.store.getAccount(publicAccount.id)?.options.limitHit) {
        const recentMs = Date.now() - codexLocalLimits.observedAt <= 30 * 60_000
        const windows = [codexLocalLimits.primary, codexLocalLimits.secondary].filter(
          (w): w is NonNullable<typeof w> => w !== undefined,
        )
        const exhausted = windows.filter((w) => w.usedPct >= 100 && (!w.resetsAt || w.resetsAt > Date.now()))
        const newerThanApi = !previousPlanSnapshot?.at || codexLocalLimits.observedAt > previousPlanSnapshot.at
        const shouldMark =
          Boolean(codexLocalLimits.limitReachedType) && recentMs
            ? true
            : exhausted.length > 0 && (newerThanApi || status !== 'ok')
        if (shouldMark) {
          const resets = exhausted
            .map((w) => w.resetsAt)
            .filter((ts): ts is number => Boolean(ts && ts > Date.now()))
          await this.store.setLimitHit(publicAccount.id, {
            at: codexLocalLimits.observedAt,
            resetsAt: resets.length ? Math.max(...resets) : Date.now() + 5 * 3_600_000,
            reason: '本地 Codex 日志识别到额度耗尽/限流（刷新成功自动解除）',
            auto: true,
          })
        }
      }
    } catch {
      // 限流标记持久化失败不影响刷新主结果
    }

    return {
      accountId: publicAccount.id,
      label: publicAccount.label,
      status,
      kind: (errors[0]?.kind ?? drafts[0]?.kind) as Capability | undefined,
      message,
      snapshots,
      usageAdded,
      ...(usageUpdated > 0 ? { usageUpdated } : {}),
      durationMs: latencyMs,
    }
  }

  private sourceOf(preset: ProviderPreset | undefined): QuotaSnapshot['source'] {
    if (preset?.stability === 'experimental') return 'unofficial'
    if (preset?.stability === 'manual') return 'manual'
    return 'official'
  }

  private errorMeta(error: unknown): { code: string; message: string } {
    return {
      code: errorCodeOf(error),
      message: redact(error instanceof Error ? error.message : String(error)),
    }
  }

  private toRecord(raw: RawUsage, account: { id: string; providerId: string }): UsageRecord {
    let costUsdMicros = raw.costUsdMicros
    let costEstimated = raw.costEstimated ?? true
    const meta = { ...(raw.meta ?? {}) }
    if (costUsdMicros === undefined) {
      const estimate = this.pricing.estimateCost({
        model: raw.model,
        providerId: account.providerId,
        inputTokens: raw.inputTokens,
        outputTokens: raw.outputTokens,
        cacheReadTokens: raw.cacheReadTokens,
        cacheWriteTokens: raw.cacheWriteTokens,
        cacheWrite1hTokens: raw.cacheWrite1hTokens,
      })
      costUsdMicros = estimate.usdMicros
      costEstimated = true
      if (estimate.missingPrice) meta.priceMissing = 1
    }
    return {
      ...raw,
      id: randomUUID(),
      accountId: account.id,
      providerId: account.providerId,
      inputTokens: Math.max(0, raw.inputTokens),
      outputTokens: Math.max(0, raw.outputTokens),
      cacheReadTokens: Math.max(0, raw.cacheReadTokens),
      cacheWriteTokens: Math.max(0, raw.cacheWriteTokens),
      reasoningTokens: Math.max(0, raw.reasoningTokens),
      costUsdMicros: Math.max(0, costUsdMicros ?? 0),
      costEstimated,
      provenance: raw.provenance ?? (raw.source === 'admin-api' ? 'official-bill' : raw.source === 'relay-log' ? 'relay-bill' : raw.source === 'manual' ? 'manual' : 'imported-bill'),
      meta: Object.keys(meta).length ? meta : undefined,
    }
  }

  async getOverview(days = 30): Promise<Overview> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    this.pricing.setModelAliases(this.settings.modelAliases)
    const safeDays = Math.min(365, Math.max(1, Math.round(days)))
    const now = Date.now()
    const accounts = this.store.listAccounts()
    const latest = this.store.latestSnapshots()
    const { filtered, overlapHidden } = filterOverlappingUsage(this.store.getUsageSince(0), this.settings.overlapPolicy ?? 'prefer-authoritative')
    const overview = buildOverview({
      accounts,
      providers: PROVIDER_MAP,
      latest,
      // 周额度反推要覆盖整个周窗口；耗尽预估自己会按 24 小时再截断。
      quotaHistory: this.store.listSnapshots(undefined, now - 7 * DAY_MS),
      // 套餐日志可能是几个月前的；API 汇总会在 analytics 内按时间过滤。
      usage: filtered,
      ledger: this.store.listLedger(),
      sync: this.store.getSync(),
      settings: this.settings,
      days: safeDays,
      now,
    })
    const decisions = buildQuotaDecisionBoard({ accounts, latest, now })
    const accountMap = new Map(accounts.map((account) => [account.id, account]))
    const staleAfterMs = Math.max(30 * 60_000, this.settings.refreshTtlMin * 2 * 60_000)
    for (const summary of overview.accounts) {
      const planSnap = latest.get(`${summary.accountId}:plan`) ?? latest.get(`${summary.accountId}:balance`) ?? latest.get(`${summary.accountId}:relay`)
      summary.decision = decisions.accounts[summary.accountId]
      summary.planExpiresAt = accountMap.get(summary.accountId)?.options.planExpiresAt
      summary.quotaProvenance = planSnap?.provenance
      summary.quotaStale = planSnap ? now - planSnap.at > staleAfterMs : false
    }
    overview.decisions = decisions
    overview.overlapHidden = overlapHidden
    return overview
  }

  async getRecords(query: RecordsQuery): Promise<RecordsPage> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const { filtered } = filterOverlappingUsage(this.store.getUsageSince(0), this.settings.overlapPolicy ?? 'prefer-authoritative')
    return this.store.queryUsage(query, filtered)
  }

  async getSessionInsights(query: { from?: number; to?: number } = {}): Promise<SessionInsights> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const to = query.to ?? Date.now()
    const from = query.from ?? to - 30 * DAY_MS
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 366 * DAY_MS) {
      throw new AppError('validation', '会话统计区间无效（需大于 0 且不超过 366 天）')
    }
    const { filtered } = filterOverlappingUsage(this.store.getUsageSince(from, to), this.settings.overlapPolicy ?? 'prefer-authoritative')
    return buildSessionInsights(filtered, { from, to })
  }

  async comparePeriods(query: { aFrom: number; aTo: number; bFrom: number; bTo: number }): Promise<PeriodComparison> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    for (const [label, from, to] of [
      ['A', query?.aFrom, query?.aTo],
      ['B', query?.bFrom, query?.bTo],
    ] as const) {
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 366 * DAY_MS) {
        throw new AppError('validation', `区间 ${label} 无效（需结束大于开始且跨度不超过 366 天）`)
      }
    }
    const minTs = Math.min(query.aFrom, query.bFrom)
    const maxTs = Math.max(query.aTo, query.bTo)
    const { filtered } = filterOverlappingUsage(this.store.getUsageSince(minTs, maxTs), this.settings.overlapPolicy ?? 'prefer-authoritative')
    return compareUsagePeriods(
      filtered,
      { from: query.aFrom, to: query.aTo },
      { from: query.bFrom, to: query.bTo },
    )
  }

  /** 按需从源日志下钻单次会话的逐回复 token 拆分；只读内存返回，绝不写入数据库或读取正文。 */
  async getSessionTurns(query: { sessionId: string; clientId?: string }): Promise<SessionTurnsResult> {
    const sessionId = String(query?.sessionId ?? '').trim()
    if (!sessionId || sessionId.length > 200) throw new AppError('validation', 'sessionId 无效')
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const adapters = this.logAdapters.filter((adapter) => !query.clientId || adapter.id === query.clientId)
    const turns: SessionTurnsResult['turns'] = []
    let scannedFiles = 0
    for (const adapter of adapters) {
      const setting = this.settings.logSources.find((item) => item.id === adapter.id)
      let files: LogFileStat[] = []
      try {
        files = await adapter.listFiles(setting?.paths)
      } catch {
        continue
      }
      const matched = files.filter((file) => file.sessionId === sessionId).slice(0, 20)
      for (const file of matched) {
        scannedFiles++
        try {
          const records = await adapter.parseFile(file)
          for (const record of records) {
            if (record.sessionId && record.sessionId !== sessionId) continue
            turns.push({
              ts: record.ts,
              model: record.model,
              inputTokens: record.inputTokens,
              outputTokens: record.outputTokens,
              cacheReadTokens: record.cacheReadTokens,
              cacheWriteTokens: record.cacheWriteTokens,
              ...(record.ttftMs !== undefined ? { ttftMs: record.ttftMs } : {}),
              ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
            })
          }
        } catch {
          // 单个文件读取失败不阻断其它会话片段。
        }
      }
    }
    turns.sort((a, b) => a.ts - b.ts)
    const sliced = turns.slice(-2000)
    return {
      sessionId,
      available: sliced.length > 0,
      turns: sliced,
      ...(sliced.length === 0
        ? {
            note:
              scannedFiles > 0
                ? '源文件内未匹配到该会话的回复记录（可能已被清理或归属其它 sessionId），请查看聚合指标。'
                : '本机源日志中未找到该会话文件（可能已被客户端按保留期清理），仅展示已入库的聚合指标。',
          }
        : {}),
    }
  }

  async addLedger(entry: Omit<LedgerEntry, 'id'>): Promise<LedgerEntry> {
    return this.store.addLedger(entry)
  }

  listLedger(accountId?: string): LedgerEntry[] {
    return this.store.listLedger(accountId)
  }

  async importUsageCsv(text: string, defaultAccountId?: string): Promise<CsvImportSummary> {
    const accounts = this.store.listAccounts()
    const accountMap = new Map(accounts.map((account) => [account.id, account]))
    const parsed = parseUsageCsv(text, accounts, this.pricing, this.settings.fxUsdCny, { defaultAccountId })
    const added = await this.store.appendUsage(
      parsed.items.map((item) => {
        const account = accountMap.get(item.accountId)
        return {
          ...item,
          id: randomUUID(),
          billingMode: account ? logBillingModeForAccount(account) : 'api',
        }
      }),
    )
    return {
      imported: parsed.items.length,
      added,
      duplicates: parsed.items.length - added,
      errors: parsed.errors,
    }
  }

  async importLedgerCsv(text: string): Promise<CsvImportSummary> {
    const parsed = parseLedgerCsv(text, this.store.listAccounts())
    let added = 0
    const errors = [...parsed.errors]
    for (const [index, item] of parsed.items.entries()) {
      try {
        await this.store.addLedger(item)
        added++
      } catch (error) {
        if (errors.length < 20) errors.push(`第 ${index + 2} 行：${redact(error, 120)}`)
      }
    }
    return { imported: parsed.items.length, added, duplicates: 0, errors: errors.slice(0, 20) }
  }

  exportUsageCsv(): string {
    const accounts = new Map(this.store.listAccounts().map((account) => [account.id, account.label]))
    const records = this.store.getUsageSince(0).sort((a, b) => a.ts - b.ts)
    const rows: Array<Array<string | number>> = [
      ['时间', '账户', '厂商', '模型', '输入', '输出', '缓存读', '缓存写', '推理', '费用USD', '原始费用', '原始币种', '来源', '估算'],
    ]
    for (const record of records) {
      rows.push([
        new Date(record.ts).toISOString(),
        accounts.get(record.accountId) ?? record.accountId,
        record.providerId,
        record.model,
        record.inputTokens,
        record.outputTokens,
        record.cacheReadTokens,
        record.cacheWriteTokens,
        record.reasoningTokens,
        (record.costUsdMicros / 1_000_000).toFixed(6),
        record.nativeCost !== undefined ? String(record.nativeCost) : '',
        record.nativeCurrency ?? '',
        record.source,
        record.costEstimated ? '是' : '否',
      ])
    }
    return toCsv(rows)
  }

  async exportBackup(includeSecrets: boolean): Promise<string> {
    const bundle = await this.store.exportBundle(includeSecrets)
    return JSON.stringify({ ...bundle, exportedAt: Date.now() }, null, 2)
  }

  async importBackup(text: string): Promise<{ accounts: number; usage: number; snapshots: number; ledger: number }> {
    let bundle: ExportBundle
    try {
      bundle = JSON.parse(text) as ExportBundle
    } catch {
      throw new AppError('validation', '备份文件不是合法 JSON')
    }
    if (!bundle || typeof bundle !== 'object' || typeof bundle.schemaVersion !== 'number') {
      throw new AppError('validation', '备份文件格式不正确')
    }
    const result = await this.store.importBundle(bundle)
    this.settings = this.store.getSettings()
    this.pricing.setFx(this.settings.fxUsdCny)
    this.pricing.setOverrides(this.store.getPricesOverrides())
    this.pricing.setModelAliases(this.settings.modelAliases)
    return result
  }

  /**
   * 当前状态下的候选告警（面板横幅展示）：每次按最新快照现算，不做失败次数门控，也不写盘。
   */
  async currentAlerts(): Promise<AlertEvent[]> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const overview = await this.getOverview(30)
    return currentCandidateAlerts({
      accounts: this.store.listAccounts(),
      latest: this.store.latestSnapshots(),
      sync: this.store.getSync(),
      settings: this.settings,
      todayActualDisplay: overview.totals.todayActualDisplay,
    })
  }

  /**
   * 刷新后的告警状态机归约：冷却、连续失败计数、迟滞与已推送记录持久化到 alerts-state.json，
   * 跨进程/重启后不会重复轰炸；恢复时按配置发送一次恢复通知。
   */
  private async reconcileAlerts(push: boolean): Promise<AlertEvent[]> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    const overview = await this.getOverview(30)
    const args = {
      accounts: this.store.listAccounts(),
      latest: this.store.latestSnapshots(),
      sync: this.store.getSync(),
      settings: this.settings,
      todayActualDisplay: overview.totals.todayActualDisplay,
      now: Date.now(),
    }
    const file = path.join(this.store.dataDir, 'alerts-state.json')
    const result = await serializeFile(file, async () => {
      const disk = await readJson<PersistedAlertState>(file, emptyAlertState())
      const prev: PersistedAlertState = {
        ...emptyAlertState(),
        ...disk,
        active: disk?.active ?? {},
        failureStreak: disk?.failureStreak ?? {},
        failureSeenAt: disk?.failureSeenAt ?? {},
      }
      const reduced = reduceAlertState(prev, args, { push })
      await writeJsonAtomicUnlocked(file, reduced.next)
      return reduced
    })

    if (push && result.toNotify.length > 0) {
      const hooks = this.settings.webhooks.filter((hook) => hook.enabled)
      if (hooks.length > 0) {
        const results = await this.sendHooks(hooks, result.toNotify)
        const failed = results.filter((item) => !item.ok)
        if (failed.length) {
          await this.store.recordRefresh({
            at: Date.now(),
            accountId: 'system',
            label: 'Webhook',
            status: 'error',
            message: failed.map((item) => `${item.type}: ${item.error}`).join('；'),
          })
        }
      }
      try {
        this.options.notify?.(`TokenPanel：${result.toNotify.length} 条额度提醒`)
      } catch {
        // 系统通知失败不影响刷新主流程。
      }
    }
    return result.active
  }

  async testWebhook(id?: string): Promise<WebhookTestResult[]> {
    const hooks = this.settings.webhooks.filter((hook) => hook.enabled && (!id || hook.id === id))
    if (hooks.length === 0) throw new AppError('validation', '没有启用的 Webhook')
    const sample: AlertEvent = {
      id: randomUUID(),
      at: Date.now(),
      type: 'balance_low',
      severity: 'warn',
      message: '这是一条 TokenPanel 测试告警，用于验证 Webhook 是否可达。',
      dedupeKey: 'test',
    }
    return this.sendHooks(hooks, [sample])
  }

  private async sendHooks(hooks: WebhookConfig[], events: AlertEvent[]): Promise<WebhookTestResult[]> {
    const hasDanger = events.some((event) => event.severity === 'danger' && !event.resolved)
    const title = events.some((event) => event.resolved) && events.every((event) => event.resolved) ? 'TokenPanel 恢复通知' : 'TokenPanel 额度告警'
    const text = [`[${title}]`, ...events.map((event) => `- ${event.message}`)].join('\n')
    return mapLimit(hooks, 3, async (hook) => {
      try {
        let url = hook.url
        let headers: Record<string, string> = { 'Content-Type': 'application/json' }
        let rawBody: string
        if (hook.type === 'ntfy') {
          headers = { 'Content-Type': 'text/plain; charset=utf-8', Title: 'TokenPanel Alert', Priority: hasDanger ? 'high' : 'default' }
          rawBody = text
        } else if (hook.type === 'bark') {
          rawBody = JSON.stringify({ title, body: text, group: 'TokenPanel' })
        } else if (hook.type === 'telegram') {
          const parsed = new URL(hook.url)
          const chatId = parsed.searchParams.get('chat_id')?.trim()
          if (!chatId) return { id: hook.id, type: hook.type, ok: false, error: 'Telegram URL 需携带 ?chat_id=...' }
          parsed.searchParams.delete('chat_id')
          url = parsed.toString()
          rawBody = JSON.stringify({ chat_id: chatId, text })
        } else {
          const payload =
            hook.type === 'feishu'
              ? { msg_type: 'text', content: { text } }
              : hook.type === 'wecom'
                ? { msgtype: 'text', text: { content: text } }
                : { title, text, events }
          rawBody = JSON.stringify(payload)
        }
        const response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: rawBody,
          signal: AbortSignal.timeout(8000),
        })
        const bodyText = await response.text()
        let body: any
        try {
          body = JSON.parse(bodyText)
        } catch {
          body = undefined
        }
        const ok =
          hook.type === 'ntfy'
            ? response.ok
            : hook.type === 'telegram'
              ? response.ok && body?.ok !== false
              : response.ok && (body?.code === undefined || body.code === 200) && (body?.errcode === undefined || body.errcode === 0)
        return {
          id: hook.id,
          type: hook.type,
          ok,
          error: ok ? undefined : redact(body?.msg ?? body?.errmsg ?? body?.description ?? `HTTP ${response.status}`),
        }
      } catch (error) {
        return { id: hook.id, type: hook.type, ok: false, error: redact(error) }
      }
    })
  }

  /** 标记 / 清除账户限流（limit-hit）：默认取当前窗口最近重置时间，兜底 5 小时。 */
  async setLimitHit(accountId: string, input?: { resetsAt?: number; reason?: string } | null): Promise<void> {
    const account = this.store.listAccounts().find((item) => item.id === accountId)
    if (!account) throw new AppError('validation', '账户不存在')
    if (input === null || input === undefined) {
      await this.store.setLimitHit(accountId, undefined)
      return
    }
    const windows = [
      ...(this.store.latestSnapshots().get(`${accountId}:plan`)?.windows ?? []),
      ...(this.store.latestSnapshots().get(`${accountId}:balance`)?.windows ?? []),
    ]
    const futureResets = windows.map((w) => w.resetsAt).filter((ts): ts is number => Boolean(ts && ts > Date.now()))
    const resetsAt = input.resetsAt ?? (futureResets.length ? Math.min(...futureResets) : Date.now() + 5 * 3_600_000)
    await this.store.setLimitHit(accountId, {
      at: Date.now(),
      resetsAt,
      ...(input.reason ? { reason: input.reason.slice(0, 120) } : {}),
    })
  }

  async getProviderStatuses(force = false): Promise<ProviderIncidentStatus[]> {
    await this.store.refreshFromDisk()
    return getProviderStatuses(this.store.listAccounts(), this.store.dataDir, this.fetchImpl, { force })
  }

  async getDeviceSync(publish = false): Promise<DeviceSyncOverview> {
    await this.store.refreshFromDisk()
    this.settings = this.store.getSettings()
    let deviceSync = this.settings.deviceSync
    if (!deviceSync?.deviceId) {
      this.settings = await this.store.updateSettings({
        deviceSync: {
          enabled: deviceSync?.enabled ?? false,
          ...(deviceSync?.folder ? { folder: deviceSync.folder } : {}),
          deviceId: randomUUID().replace(/-/g, '').slice(0, 12),
          deviceLabel: deviceSync?.deviceLabel ?? os.hostname(),
        },
      })
      deviceSync = this.settings.deviceSync
    }
    const accounts = this.store.listAccounts()
    const mergePeerLogs = async (deviceId: string, _label: string, logs: DeviceSharedLog[]) => {
      const batch: UsageRecord[] = []
      let matchedCount = 0
      const localSkipped = new Set<string>()
      for (const log of logs) {
        let candidates = accounts.filter((item) => item.enabled && item.providerId === log.pid && logBillingModeForAccount(item) === 'plan')
        if (candidates.length > 1 && log.alabel) {
          const byLabel = candidates.filter((item) => item.label === log.alabel)
          if (byLabel.length > 0) candidates = byLabel
        }
        // 只有唯一匹配时才归并，避免把另一台机子的日志算进同厂商另一个不同账号。
        if (candidates.length !== 1) {
          localSkipped.add(log.pid)
          continue
        }
        const target = candidates[0]
        matchedCount += 1
        batch.push({
          id: `${SYNC_CLIENT_PREFIX}${deviceId}:${log.eid}`,
          accountId: target.id,
          providerId: target.providerId,
          ts: log.ts,
          model: log.m,
          inputTokens: log.i,
          outputTokens: log.o,
          cacheReadTokens: log.cr,
          cacheWriteTokens: log.cw,
          reasoningTokens: log.r ?? 0,
          costUsdMicros: 0,
          costEstimated: false,
          source: 'local-log',
          externalId: log.eid,
          billingMode: 'plan',
          clientId: `${SYNC_CLIENT_PREFIX}${deviceId}`,
          ...(log.d !== undefined ? { durationMs: log.d } : {}),
          ...(log.t !== undefined ? { ttftMs: log.t } : {}),
          ...(log.s !== undefined ? { tokensPerSecond: log.s } : {}),
        })
      }
      const added = await this.store.appendUsage(batch)
      return { added, matchedCount, skippedCount: logs.length - matchedCount, skippedProviders: [...localSkipped] }
    }
    return publishAndReadDeviceSync({
      folder: deviceSync?.folder,
      enabled: deviceSync?.enabled ?? false,
      deviceId: deviceSync?.deviceId ?? 'local',
      label: deviceSync?.deviceLabel ?? os.hostname(),
      accounts,
      latest: this.store.latestSnapshots(),
      usage: this.store.getUsageSince(Date.now() - 30 * DAY_MS),
      publish,
      mergePeerLogs,
    })
  }

  getPriceOverrides(): PriceOverridesFile {
    return this.store.getPricesOverrides()
  }

  async savePriceOverrides(file: PriceOverridesFile): Promise<PriceOverridesFile> {
    await this.store.savePricesOverrides(file)
    const next = this.store.getPricesOverrides()
    this.pricing.setOverrides(next)
    return next
  }

  diagnostics(): Diagnostics {
    return this.store.diagnostics(this.options.mode, this.pricing.modelCount, this.pricing.updatedAt, this.pricing.source)
  }
}
