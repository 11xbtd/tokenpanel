export type Stability = 'official' | 'experimental' | 'manual'
export type Capability = 'balance' | 'usage' | 'plan' | 'relay' | 'manual'
export type Currency = 'CNY' | 'USD'

export interface AuthField {
  key: string
  label: string
  required: boolean
  placeholder?: string
  help?: string
}

export interface ProviderPreset {
  id: string
  name: string
  group: string
  category: 'balance' | 'plan' | 'usage' | 'relay' | 'manual' | 'custom'
  capabilities: Capability[]
  stability: Stability
  auth: AuthField[]
  authOneOf?: string[]
  defaultCurrency?: Currency
  baseUrl?: string
  baseUrlRequired?: boolean
  docsUrl?: string
  /** 厂商控制台里创建 / 复制 Key 的页面，配置账户时一键跳转。 */
  keyUrl?: string
  notes?: string
  quotaPerUnit?: number
  /** 没有公开额度接口、只能靠本机日志统计的订阅预设：token 归套餐侧，不按按量金额估算。 */
  defaultBillingMode?: BillingMode
}

export interface ManualWindow {
  label: string
  total: number
  used: number
  unit?: string
  resetsAt?: number
}

export interface ManualPlanConfig {
  planLabel?: string
  windows: ManualWindow[]
}

export interface CustomHttpConfig {
  method: 'GET' | 'POST'
  headers?: string
  body?: string
  balancePath?: string
  currencyPath?: string
  windowsPath?: string
  windowLabelPath?: string
  windowUsedPath?: string
  windowTotalPath?: string
  windowResetPath?: string
  planLabelPath?: string
}

export interface LimitHitOverride {
  at: number
  resetsAt?: number
  reason?: string
  /** 由 429 等限流响应自动识别产生；下一次刷新成功会自动清除。 */
  auto?: boolean
}

export interface AccountOptions {
  baseUrl?: string
  quotaPerUnit?: number
  balanceSource?: 'api' | 'ledger'
  manualBalance?: { amount: number; currency: Currency }
  manualPlan?: ManualPlanConfig
  custom?: CustomHttpConfig
  /** 套餐到期/续费日（可选，手动登记或接口返回）。 */
  planExpiresAt?: number
  /** 手动标记已撞墙限流：覆盖展示为不可用，到重置时间自动失效。 */
  limitHit?: LimitHitOverride
  /** 用于区分同一预设下的多账户（邮箱/工作区别名，仅展示与辅助归属）。 */
  accountTag?: string
  thresholds?: {
    balanceBelow?: number
    remainingBelowPct?: number
  }
}

export interface Account {
  id: string
  providerId: string
  label: string
  enabled: boolean
  createdAt: number
  auth: Record<string, string>
  options: AccountOptions
}

export interface AccountInput {
  id?: string
  providerId: string
  label?: string
  enabled?: boolean
  auth?: Record<string, string>
  /** 为 true 时不沿用已保存的旧密钥（用于清空凭证切回自动模式）。 */
  clearAuth?: boolean
  options?: AccountOptions
}

export interface AccountPublic extends Omit<Account, 'auth'> {
  authMasked: Record<string, string>
  hasAuth: boolean
}

export interface QuotaWindow {
  key: string
  label: string
  used?: number
  total?: number
  unit?: string
  usedPct?: number
  remainingPct?: number
  resetsAt?: number
  /** 本次接口漏给重置时间，沿用了上一有效快照的值。 */
  carriedReset?: boolean
  /** 滑动窗口（周期随当前时间前移），不按固定重置时间归档快照。 */
  rolling?: boolean
}

export type QuotaProvenance = 'official-api' | 'unofficial-api' | 'manual'

export interface QuotaSnapshot {
  id: string
  accountId: string
  providerId: string
  at: number
  status: 'ok' | 'error'
  kind: Capability
  currency?: string
  balance?: number
  windows?: QuotaWindow[]
  planLabel?: string
  usage?: { costUsd?: number; tokens?: number; requests?: number }
  error?: { code: string; message: string }
  latencyMs: number
  source: 'official' | 'unofficial' | 'manual'
  provenance?: QuotaProvenance
  extras?: Record<string, string | number>
}

export type UsageSource = 'admin-api' | 'relay-log' | 'csv' | 'manual' | 'balance-delta' | 'local-log'
export type BillingMode = 'api' | 'plan'
export type UsageProvenance = 'official-bill' | 'relay-bill' | 'imported-bill' | 'local-exact' | 'manual'

export interface UsageRecord {
  id: string
  accountId: string
  providerId: string
  ts: number
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** 缓存写入里属于 1h TTL 的部分（cacheWriteTokens 的子集，不额外相加）。 */
  cacheWrite1hTokens?: number
  reasoningTokens: number
  costUsdMicros: number
  costEstimated: boolean
  nativeCost?: number
  nativeCurrency?: string
  source: UsageSource
  provenance?: UsageProvenance
  externalId: string
  billingMode?: BillingMode
  clientId?: string
  sessionId?: string
  /** 只存项目目录 basename（不含完整磁盘路径）。 */
  project?: string
  requestId?: string
  /** 官方按日桶的 UTC 日期标签（YYYY-MM-DD），避免按本地小时错位。 */
  dayKey?: string
  ttftMs?: number
  durationMs?: number
  tokensPerSecond?: number
  meta?: Record<string, string | number>
}

/** 本机日志的规范化暂存事实（不含归属账户、不含对话正文），用于无损重建与重归属。 */
export interface LogStagingRecord {
  clientId: string
  externalId: string
  ts: number
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheWrite1hTokens?: number
  reasoningTokens: number
  ttftMs?: number
  durationMs?: number
  tokensPerSecond?: number
  sessionId?: string
  project?: string
  meta?: Record<string, string | number>
}

export interface LogSourceBinding {
  accountId?: string
  modelPattern?: string
  /** 匹配日志厂商线索或 baseUrl（子串或正则），用于同预设多账户分流。 */
  providerPattern?: string
}

export interface LogSourceSetting {
  id: string
  enabled: boolean
  /** 一个客户端可以同时归属到多个套餐：逐条命中带模型的绑定，其次模型规则，最后是无模型的兜底绑定。 */
  bindings: LogSourceBinding[]
  /** 额外扫描目录（如第二套 CLAUDE_CONFIG_DIR 或 WSL 挂载路径）。 */
  paths?: string[]
}

/** 磁盘上可能还是单绑定旧写法，读取时归一成 bindings。 */
export interface RawLogSourceSetting {
  id: string
  enabled?: boolean
  accountId?: string
  modelPattern?: string
  providerPattern?: string
  paths?: string[]
  bindings?: LogSourceBinding[]
}

export interface LogSourceStatus {
  id: string
  name: string
  description: string
  paths: string[]
  available: boolean
  supported: boolean
  enabled: boolean
  bindings: LogSourceBinding[]
  capabilities: { tokens: boolean; cache: boolean; speed: boolean; ttft: boolean }
  /** 运行中的日志解析器版本，缺省表示旧后台。 */
  parserVersion?: number
  imported: number
  importedTokens: number
  /** 上次扫描里"匹配不上归属、未入库"的条数。 */
  unattributed: number
  lastScanAt?: number
  note?: string
  error?: string
}

export interface LogScanSourceResult {
  id: string
  name: string
  available: boolean
  imported: number
  updated?: number
  skipped: number
  unattributed: number
  files: number
  errors: string[]
}

export interface LogScanResult {
  at: number
  sources: LogScanSourceResult[]
  imported: number
  updated?: number
  unattributed: number
}

export interface LedgerEntry {
  id: string
  accountId: string
  ts: number
  kind: 'recharge' | 'adjust' | 'expense'
  amount: number
  currency: Currency
  note?: string
}

export type AlertType = 'balance_low' | 'plan_low' | 'spend_high' | 'auth_error' | 'fetch_error' | 'plan_expiring' | 'recovery'

export interface AlertEvent {
  id: string
  at: number
  accountId?: string
  type: AlertType
  severity: 'warn' | 'danger'
  message: string
  dedupeKey: string
  resolved?: boolean
}

export type WebhookType = 'feishu' | 'wecom' | 'generic' | 'ntfy' | 'bark' | 'telegram'

export interface WebhookConfig {
  id: string
  type: WebhookType
  url: string
  enabled: boolean
}

export interface QuotaColorThresholds {
  warningPct: number
  dangerPct: number
}

export interface SyncFolderSettings {
  enabled?: boolean
  /** 本地共享/同步文件夹路径（配合 Syncthing / OneDrive / 坚果云等目录），交换套餐本地日志计数与额度摘要，不写密钥或对话正文。 */
  folder?: string
  deviceId?: string
  deviceLabel?: string
}

export interface Settings {
  displayCurrency: Currency
  fxUsdCny: number
  fxUpdatedAt?: number
  fxAuto: boolean
  refreshTtlMin: number
  theme: 'system' | 'light' | 'dark'
  quotaColors: QuotaColorThresholds
  alerts: {
    enabled: boolean
    remainingBelowPct: number
    balanceBelowDefault?: number
    dailySpendAbove?: number
    cooldownHours: number
    /** 套餐到期前多少天开始提醒（0 关闭，默认 7）。 */
    planExpiresDays?: number
    /** 条件恢复后推送恢复通知（默认开）。 */
    recoveryNotify?: boolean
    /** 余量告警恢复的迟滞百分点，避免在阈值附近抖动（默认 5）。 */
    hysteresisPct?: number
    /** 非鉴权类刷新连续失败多少次才告警（默认 2，auth 错误 1 次即报）。 */
    failureThreshold?: number
  }
  /** 重叠计量策略：prefer-authoritative 时，同一天已有官方/中转账单的按量账户不再叠加本机按量日志。 */
  overlapPolicy?: 'combine' | 'prefer-authoritative'
  /** 模型名归一别名（原始名 -> 规范名，键支持结尾 `*` 前缀匹配）。 */
  modelAliases?: Record<string, string>
  /** 同步到外部设备时携带的附加信息。 */
  deviceSync?: SyncFolderSettings
  webhooks: WebhookConfig[]
  logSources: LogSourceSetting[]
  /** 看板卡片的展示顺序（账户 id）；未列出的账户按创建顺序排在后面。 */
  accountOrder?: string[]
}

export interface SyncState {
  accountId: string
  at: number
  status: 'ok' | 'error'
  kind?: Capability
  code?: string
  message?: string
  lastUsageSyncAt?: number
}

/** 本机可自动读取登录 Token 的订阅候选（绝不携带 token 值本身）。 */
export interface LocalSubscriptionCandidate {
  providerId: string
  name: string
  available: boolean
  source: string
  detail?: string
}

export interface Bootstrap {
  version: string
  mode: 'utools' | 'browser'
  dataDir: string
  providers: ProviderPreset[]
  accounts: AccountPublic[]
  settings: Settings
  sync: Record<string, SyncState>
  alerts: AlertEvent[]
  pricing: { modelCount: number; updatedAt: number; source: string }
  fx: { usdCny: number; updatedAt?: number; source: 'auto' | 'manual' }
  templates: { usage: string; ledger: string }
  lastRefresh?: { at: number; status: 'ok' | 'error'; message?: string }
  logSources: LogSourceStatus[]
}

/**
 * 单个账户的 token 统计。today/month/all 是日历窗口；带 range 前缀的跟着
 * 界面所选区间（近一周/一月/一年）——卡片上的输入/输出/缓存/速度/首字就是这个口径。
 * last* 是最近一轮，不受区间影响。
 */
export interface TokenStats {
  todayTokens: number
  monthTokens: number
  allTokens: number
  rangeTokens: number
  rangeCalls: number
  /** 非缓存输入；展示“总输入”时须再加 rangeCacheRead 与 rangeCacheWrite。 */
  rangeInput: number
  rangeOutput: number
  rangeCacheRead: number
  rangeCacheWrite: number
  /** 区间内没有调用时为 undefined，界面显示 —。 */
  rangeCacheHitRate?: number
  ttftP50?: number
  speedP50?: number
  /** 有回合级或消息间隔样本时，不能称作纯输出速度。 */
  speedEstimated?: boolean
  speedSamples?: number
  lastModel?: string
  lastAt?: number
  lastDurationMs?: number
}

export interface QuotaDepletionForecast {
  windowKey: string
  depletesAt: number
  resetsAt: number
  sampleCount: number
  observedFrom: number
  observedTo: number
  remainingPctPerHour: number
}

/** 用「最近一段额度上涨的区间：Δ本机 token ÷ Δ百分比」反推出来的周/月额度估算。 */
export interface WeeklyQuotaEstimate {
  windowKey: string
  /** 窗口只覆盖某个模型时记录模型限定词，估算只计入匹配的调用。 */
  modelHint?: string
  /** 展示用的额度名称（周额度 / 月额度 / 周期额度）。 */
  quotaLabel?: string
  /** 当前额度已用百分比（含其他设备）。 */
  usedPct: number
  /** 当前重置周期内、本机日志记录到的 token。 */
  usedTokens: number
  /** 按选中区间折算的额度总量估算。 */
  estimatedTotalTokens: number
  /** 代表区间（估计值接近中位数的那段）：用于折算的具体起止时间。 */
  observedFrom: number
  observedTo: number
  /** 代表区间内的本机原始 token 总量。 */
  observedTokens: number
  observedPct: number
  /** 本机周期内 token 占估算总额度的百分比（本机记录解释掉的额度比例）。 */
  localTokenSharePct?: number
  /** 本机日志能解释掉的已用百分比占比（0–100）；低于 50 说明消耗主要来自网页端/其他设备或权重差异。 */
  localCoveragePct?: number
  /** 选中区间的缓存读取占比（0-100），仅用于展示。 */
  observedCacheShare: number
  /** 观测到百分比上涨、本机却没有记录的区间，可能还有其他设备在用。 */
  externalUsageDetected: boolean
  cycleStart: number
  resetsAt: number
}

export interface WindowPaceInfo {
  key: string
  label: string
  remainingPct: number
  /** 相对匀速节奏的偏差百分比：正数=消耗超前（过快），负数=慢于匀速。 */
  pacePct?: number
  /** 窗口早期（<10% 时间流逝）噪声较大。 */
  early?: boolean
  /** 按当前速率线性外推到重置时预计仍未用完的额度占比（0-100）。 */
  projectedLeftoverPct?: number
  hoursToReset?: number
  resetsAt?: number
  carriedReset?: boolean
}

export interface AccountQuotaDecision {
  accountId: string
  /** 当前是否可放心使用：未耗尽所有约束窗口，且未被手动标记限流。 */
  usableNow: boolean
  constrained: boolean
  effectiveRemainingPct?: number
  bindingWindowKey?: string
  bindingWindowLabel?: string
  /** 因限流/耗尽不可用时，预计恢复时间（取所有阻塞窗口重置时间的最晚者）。 */
  availableAt?: number
  pacePct?: number
  early?: boolean
  limitHit?: LimitHitOverride
  windows: WindowPaceInfo[]
}

export interface PoolSuggestion {
  accountId: string
  label: string
  action: 'use' | 'conserve' | 'blocked'
  score: number
  reason: string
  windowKey?: string
}

export interface QuotaDecisionBoard {
  generatedAt: number
  accounts: Record<string, AccountQuotaDecision>
  suggestions: PoolSuggestion[]
  headline?: string
}

export interface AccountSummary {
  accountId: string
  providerId: string
  providerName: string
  label: string
  enabled: boolean
  category: ProviderPreset['category']
  stability: Stability
  status: 'ok' | 'error' | 'never' | 'disabled'
  lastAt?: number
  error?: string
  kind?: Capability
  billingMode: BillingMode | 'mixed'
  balance?: number
  currency?: string
  balanceDisplay?: number
  windows?: QuotaWindow[]
  /** 额度窗口所用的成功快照时间，与 token 统计区间无关。 */
  quotaUpdatedAt?: number
  quotaForecasts?: QuotaDepletionForecast[]
  /** 周窗口的额度总量估算；缺少百分比、重置时间或本机日志时缺省。 */
  weeklyQuotaEstimates?: WeeklyQuotaEstimate[]
  /** 套餐配额快照的数据来源与新鲜度。 */
  quotaProvenance?: QuotaProvenance
  quotaStale?: boolean
  decision?: AccountQuotaDecision
  planLabel?: string
  /** 套餐到期日：优先取接口返回的订阅结束时间，回退手动登记。 */
  planExpiresAt?: number
  todayUsd: number
  monthUsd: number
  /** 本月里厂商实际计费的部分；估算出来的金额不在界面上展示，只入库。 */
  monthActualUsd: number
  todayTokens: number
  monthTokens: number
  /** 余额 ÷ 近 7 天实际计费日均；只有真账单，全估算时不推算。 */
  daysLeft?: number
  planStats?: TokenStats & { credits: number }
  /** 按量账户归到本机日志的那部分 token 指标。 */
  apiStats?: TokenStats
  planTokenSparkline: number[]
  apiTokenSparkline: number[]
}

/** 模型维度的一行，按量与套餐共用同一形状，两个 Tab 才能用同一个组件渲染。 */
export interface ModelUsageRow {
  model: string
  tokens: number
  calls: number
  cacheRead: number
  cacheWrite: number
  ttftP50?: number
  speedP50?: number
  speedEstimated?: boolean
  /** 日志里带的厂商线索（如 ZCode 的 provider_id），用于归属提示。 */
  providers?: string[]
  costUsd: number
  actualUsd: number
  estimatedShare: number
}

export interface Overview {
  generatedAt: number
  totals: {
    balanceDisplay: number
    displayCurrency: Currency
    balanceByCurrency: Record<string, number>
    todayUsd: number
    todayDisplay: number
    /** 下面四个 *Actual* 只算厂商真给的钱（官方账单/中转/CSV/手动），不含价目表估算。 */
    todayActualUsd: number
    todayActualDisplay: number
    monthUsd: number
    monthDisplay: number
    monthActualUsd: number
    monthActualDisplay: number
    todayTokens: number
    monthTokens: number
    todayInput: number
    todayOutput: number
    todayCacheRead: number
    todayCacheWrite: number
    cacheHitRate: number
  }
  accounts: AccountSummary[]
  trend: Array<{
    date: string
    costUsd: number
    actualUsd: number
    tokens: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }>
  byModel: ModelUsageRow[]
  byAccount: Array<{ accountId: string; label: string; costUsd: number; actualUsd: number; tokens: number }>
  trendByAccount: Array<{ date: string; accountId: string; label: string; costUsd: number; tokens: number }>
  planTotals: {
    todayTokens: number
    monthTokens: number
    rangeTokens: number
    allTokens: number
    allCalls: number
    firstTs?: number
    lastTs?: number
    /** 以下都是所选区间口径（calls/input/output/缓存/首字/速度）。 */
    calls: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cacheHitRate: number
    credits: number
    ttftP50?: number
    speedP50?: number
    speedEstimated?: boolean
  }
  /** 今日 0-23 点按模型拆分的 token 分布，选「今日」区间时用来画堆叠柱状图。 */
  today: {
    api: Array<{ model: string; points: number[] }>
    plan: Array<{ model: string; points: number[] }>
  }
  planByModel: ModelUsageRow[]
  planTrend: Array<{ date: string; tokens: number; input: number; output: number; cacheRead: number; cacheWrite: number }>
  /** 按模型拆分的走势（Top N + 「其他」聚合），日期轴是所选区间；套餐与按量各一套。 */
  planTrendByModel: Array<{ model: string; points: Array<{ date: string; tokens: number }> }>
  apiTrendByModel: Array<{ model: string; points: Array<{ date: string; tokens: number }> }>
  decisions?: QuotaDecisionBoard
  /** prefer-authoritative 重叠策略下被隐藏的本机按量日志条数与对应账户日桶数。 */
  overlapHidden?: { records: number; accountDays: number; tokens: number }
}

export interface RecordsQuery {
  from?: number
  to?: number
  accountId?: string
  model?: string
  source?: string
  billingMode?: BillingMode | 'all'
  page?: number
  pageSize?: number
}

export interface RecordsPage {
  total: number
  page: number
  pageSize: number
  items: UsageRecord[]
  /** actualUsd 只含厂商实际计费（官方账单/中转/CSV/手动），价目表估算不计入。 */
  sum: { costUsd: number; actualUsd: number; tokens: number }
}

export interface RefreshAccountResult {
  accountId: string
  label: string
  status: 'ok' | 'error'
  kind?: Capability
  message?: string
  snapshots: QuotaSnapshot[]
  usageAdded: number
  /** 已有官方/中转记录被迟到账单修正更新的条数。 */
  usageUpdated?: number
  durationMs: number
}

export interface ProjectUsageRow {
  project: string
  tokens: number
  calls: number
  cacheRead: number
  cacheHitRate?: number
  ttftP50?: number
  speedP50?: number
  speedEstimated?: boolean
  actualUsd: number
  topModels: string[]
}

export interface SessionUsageRow {
  sessionId: string
  clientId?: string
  project?: string
  models: string[]
  firstTs: number
  lastTs: number
  spanMs: number
  tokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  calls: number
  cacheHitRate?: number
  /** 单次调用总输入（非缓存输入+缓存读写）的峰值，近似上下文峰值。 */
  peakContextTokens?: number
  ttftP50?: number
  speedP50?: number
  speedEstimated?: boolean
}

export interface PeriodStats {
  tokens: number
  calls: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheHitRate: number
  activeProjects: number
  activeSessions: number
  actualUsd: number
  ttftP50?: number
  speedP50?: number
}

export interface PeriodComparison {
  a: { from: number; to: number; stats: PeriodStats }
  b: { from: number; to: number; stats: PeriodStats }
  deltaPct: { tokens?: number; calls?: number; actualUsd?: number; cacheHitRatePoint: number }
}

export interface SessionInsights {
  from: number
  to: number
  projects: ProjectUsageRow[]
  sessions: SessionUsageRow[]
}

export interface SessionTurnsResult {
  sessionId: string
  available: boolean
  note?: string
  turns: Array<{
    ts: number
    model: string
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    ttftMs?: number
    durationMs?: number
  }>
}

export interface ProviderIncidentStatus {
  key: string
  label: string
  indicator: 'none' | 'minor' | 'major' | 'critical' | 'unknown'
  description?: string
  incidents?: string[]
  updatedAt: number
  statusPageUrl: string
  stale?: boolean
  error?: string
}

export interface DeviceQuotaBrief {
  label: string
  providerId: string
  balance?: number
  currency?: string
  remainingPct?: number
  resetsAt?: number
  at: number
}

/** 多设备共享的套餐本地日志条目：只含计数与计时字段，绝不包含对话正文、项目路径或密钥。 */
export interface DeviceSharedLog {
  /** 原记录的 externalId，用于跨同步幂等去重。 */
  eid: string
  /** 厂商/套餐 providerId（如 kimi-code-plan）。 */
  pid: string
  /** 对端套餐账户名，用于本机同厂商多账户时辅助匹配。 */
  alabel: string
  ts: number
  m: string
  i: number
  o: number
  cr: number
  cw: number
  r?: number
  d?: number
  t?: number
  s?: number
}

export interface DeviceSyncPeerSummary {
  deviceId: string
  label: string
  updatedAt: number
  stale: boolean
  source: 'local' | 'peer'
  quotas: DeviceQuotaBrief[]
  dailyTokens: Array<{ date: string; tokens: number }>
  totalTokens30d: number
  /** 该设备共享的套餐本地日志条数与 token 总量。 */
  sharedPlanCount?: number
  sharedPlanTokens?: number
  /** 远端设备共享的日志中，按厂商归并到本机套餐账户的总条数。 */
  mergedPlanCount?: number
}

export interface DeviceSyncOverview {
  enabled: boolean
  folder?: string
  deviceId: string
  deviceLabel: string
  peers: DeviceSyncPeerSummary[]
  errors: string[]
  /** 本次同步新并入本机存储的远端套餐日志条数。 */
  mergedPlanAdded?: number
  /** 远端日志因本机缺少对应套餐账户而未并入的提示。 */
  skippedHints?: string[]
}

export interface RefreshAllResult {
  at: number
  results: RefreshAccountResult[]
  alerts: AlertEvent[]
  skipped?: boolean
  logImport?: LogScanResult
}

export interface WebhookTestResult {
  id: string
  type: string
  ok: boolean
  error?: string
}

export interface CsvImportSummary {
  imported: number
  added: number
  duplicates: number
  errors: string[]
}

export interface Diagnostics {
  version: string
  mode: string
  dataDir: string
  accounts: number
  usageRecords: number
  snapshots: number
  ledgerEntries: number
  pricing: { modelCount: number; updatedAt: number; source: string }
  lastErrors: Array<{ at: number; accountId: string; message: string }>
}

export interface ExportAccount extends Omit<Account, 'auth'> {
  auth: Record<string, string>
}

export interface ExportBundle {
  schemaVersion: number
  exportedAt: number
  includeSecrets: boolean
  accounts?: AccountPublic[]
  plainAccounts?: ExportAccount[]
  settings: Settings
  usage?: UsageRecord[]
  logStaging?: LogStagingRecord[]
  snapshots?: QuotaSnapshot[]
  ledger?: LedgerEntry[]
}
