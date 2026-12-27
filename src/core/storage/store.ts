import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  Account,
  AccountInput,
  AccountOptions,
  AccountPublic,
  Currency,
  Diagnostics,
  ExportBundle,
  LedgerEntry,
  LogSourceBinding,
  LogSourceSetting,
  LogStagingRecord,
  QuotaSnapshot,
  RawLogSourceSetting,
  RecordsPage,
  RecordsQuery,
  Settings,
  SyncState,
  UsageRecord,
} from '../types'
import type { ProviderPreset } from '../types'
import { getProvider } from '../providers/registry'
import { bindingKey } from '../logs/attribution'
import { ValidationError, NotFoundError } from '../errors'
import { maskSecret } from '../util/redact'
import { quotaColorThresholds, validQuotaColors } from '../util/quota'
import { decryptJson, decryptText, encryptJson, encryptText, loadOrCreateKey } from './crypto'
import {
  appendNdjson,
  appendNdjsonUnlocked,
  readJson,
  readNdjson,
  serializeFile,
  writeJsonAtomic,
  writeJsonAtomicUnlocked,
  writeNdjson,
  writeNdjsonUnlocked,
} from './files'
import { DEFAULT_SETTINGS, SCHEMA_VERSION, defaultConfig, defaultState } from './defaults'
import type { RefreshLogEntry, StoredConfig, StoredState } from './defaults'
import type { PriceOverridesFile } from '../pricing/types'
import { VERSION } from './defaults'

const FILES = {
  config: 'config.json',
  state: 'state.json',
  usage: 'usage.ndjson',
  staging: 'log-staging.ndjson',
  snapshots: 'snapshots.ndjson',
  ledger: 'ledger.ndjson',
  refreshLog: 'refresh-log.ndjson',
  prices: 'prices-overrides.json',
  archive: 'archive',
} as const

const ALLOWED_CURRENCIES: Currency[] = ['CNY', 'USD']
const WEBHOOK_TYPES = new Set(['feishu', 'wecom', 'generic', 'ntfy', 'bark', 'telegram'])
const MAX_BINDINGS_PER_SOURCE = 16

function trimmed(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined
}

function usageKeyOf(record: UsageRecord): string {
  return record.source === 'local-log'
    ? `local-log|${record.clientId ?? ''}|${record.externalId}`
    : `${record.source}|${record.accountId}|${record.externalId}`
}

function stagingKeyOf(record: LogStagingRecord): string {
  return `${record.clientId}|${record.externalId}`
}

/** bindings 新写法优先；磁盘上的旧单绑定（accountId / modelPattern）折叠成一条。 */
function normalizeBindings(item: RawLogSourceSetting): LogSourceBinding[] {
  const raw: LogSourceBinding[] = Array.isArray(item.bindings) ? item.bindings : []
  const merged = raw
    .map((binding) => ({
      accountId: trimmed(binding?.accountId, 80),
      modelPattern: trimmed(binding?.modelPattern, 120),
      providerPattern: trimmed(binding?.providerPattern, 200),
    }))
  const legacyAccountId = trimmed(item.accountId, 80)
  const legacyProviderPattern = trimmed(item.providerPattern, 200)
  if (legacyAccountId && !merged.some((binding) => binding.accountId === legacyAccountId)) {
    merged.push({
      accountId: legacyAccountId,
      modelPattern: trimmed(item.modelPattern, 120),
      providerPattern: legacyProviderPattern,
    })
  }
  const seen = new Set<string>()
  return merged
    .filter((binding) => binding.accountId)
    .filter((binding) => {
      const key = bindingKey(binding)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, MAX_BINDINGS_PER_SOURCE)
    .map((binding) => ({
      ...(binding.accountId ? { accountId: binding.accountId } : {}),
      ...(binding.modelPattern ? { modelPattern: binding.modelPattern } : {}),
      ...(binding.providerPattern ? { providerPattern: binding.providerPattern } : {}),
    }))
}

export class Store {
  private config: StoredConfig
  private state: StoredState
  private snapshots: QuotaSnapshot[]
  private usage: UsageRecord[]
  private staging: LogStagingRecord[]
  private ledger: LedgerEntry[]
  private refreshLog: RefreshLogEntry[]
  private prices: PriceOverridesFile
  private usageKeys = new Set<string>()
  private latest = new Map<string, QuotaSnapshot>()
  private authMap = new Map<string, { enc: string; auth: Record<string, string> }>()
  private decryptErrors = new Set<string>()
  private key: Buffer
  private archivedUsage = 0
  private archivedSnapshots = 0

  private constructor(
    public readonly dataDir: string,
    key: Buffer,
    config: StoredConfig,
    state: StoredState,
    snapshots: QuotaSnapshot[],
    usage: UsageRecord[],
    staging: LogStagingRecord[],
    ledger: LedgerEntry[],
    refreshLog: RefreshLogEntry[],
    prices: PriceOverridesFile,
  ) {
    this.key = key
    this.config = config
    this.state = state
    this.snapshots = snapshots
    this.usage = usage
    this.staging = staging
    this.ledger = ledger
    this.refreshLog = refreshLog
    this.prices = prices
    this.reindex()
  }

  static async open(dataDir: string): Promise<Store> {
    await fs.mkdir(dataDir, { recursive: true })
    const key = await loadOrCreateKey(dataDir)
    const config = await readJson<StoredConfig>(path.join(dataDir, FILES.config), defaultConfig())
    const state = await readJson<StoredState>(path.join(dataDir, FILES.state), defaultState())
    const snapshotsFile = await readNdjson<QuotaSnapshot>(path.join(dataDir, FILES.snapshots))
    const usageFile = await readNdjson<UsageRecord>(path.join(dataDir, FILES.usage))
    const stagingFile = await readNdjson<LogStagingRecord>(path.join(dataDir, FILES.staging))
    const ledgerFile = await readNdjson<LedgerEntry>(path.join(dataDir, FILES.ledger))
    const refreshFile = await readNdjson<RefreshLogEntry>(path.join(dataDir, FILES.refreshLog))
    const prices = await readJson<PriceOverridesFile>(path.join(dataDir, FILES.prices), {
      updatedAt: 0,
      models: {},
    })

    if (!config.settings) config.settings = structuredClone(DEFAULT_SETTINGS)
    if (!config.accounts) config.accounts = []
    if (!state.sync) state.sync = {}
    const store = new Store(
      dataDir,
      key,
      config,
      state,
      snapshotsFile.items,
      usageFile.items,
      storeDedupeStaging(stagingFile.items),
      ledgerFile.items,
      refreshFile.items,
      prices,
    )
    store.decryptWebhooksInPlace(config)
    if (config.schemaVersion !== SCHEMA_VERSION) {
      const backup = path.join(dataDir, `config.v${config.schemaVersion || 0}.${Date.now()}.bak.json`)
      await fs.writeFile(backup, JSON.stringify(config, null, 2), 'utf8')
      config.schemaVersion = SCHEMA_VERSION
    }
    await store.normalizeSettings()
    await store.compact()
    return store
  }

  private decryptWebhooksInPlace(config: StoredConfig): void {
    if (!Array.isArray(config.settings?.webhooks)) return
    for (const webhook of config.settings.webhooks) {
      if (typeof webhook.url === 'string' && webhook.url.startsWith('v1.')) {
        try {
          webhook.url = decryptText(this.key, webhook.url)
        } catch {
          webhook.url = ''
          webhook.enabled = false
        }
      }
    }
  }

  /** 另一个进程（uTools 或浏览器服务）可能改过磁盘文件；在只读入口前重新对齐。 */
  async refreshFromDisk(): Promise<void> {
    const config = await readJson<StoredConfig>(this.file('config'), defaultConfig())
    if (!config.settings) config.settings = structuredClone(DEFAULT_SETTINGS)
    if (!Array.isArray(config.accounts)) config.accounts = []
    this.decryptWebhooksInPlace(config)
    this.config = config

    const state = await readJson<StoredState>(this.file('state'), defaultState())
    if (!state.sync) state.sync = {}
    this.state = state

    const [snapshots, usage, staging, ledger, refresh] = await Promise.all([
      readNdjson<QuotaSnapshot>(this.file('snapshots')),
      readNdjson<UsageRecord>(this.file('usage')),
      readNdjson<LogStagingRecord>(this.file('staging')),
      readNdjson<LedgerEntry>(this.file('ledger')),
      readNdjson<RefreshLogEntry>(this.file('refreshLog')),
    ])
    this.snapshots = snapshots.items
    this.usage = usage.items
    this.staging = storeDedupeStaging(staging.items)
    this.ledger = ledger.items
    this.refreshLog = refresh.items
    this.reindex()
  }

  private file(name: keyof typeof FILES): string {
    return path.join(this.dataDir, FILES[name])
  }

  private reindex(): void {
    this.usageKeys.clear()
    for (const record of this.usage) {
      this.usageKeys.add(usageKeyOf(record))
    }
    this.latest.clear()
    for (const snapshot of this.snapshots) {
      if (snapshot.status !== 'ok') continue
      const key = `${snapshot.accountId}:${snapshot.kind}`
      const current = this.latest.get(key)
      if (!current || current.at < snapshot.at) this.latest.set(key, snapshot)
    }
  }

  private normalizeSettingsFrom(raw: StoredConfig): { next: Settings; changed: boolean } {
    const base = raw.settings ?? ({} as Settings)
    let changed = false
    const quotaColors = quotaColorThresholds(base.quotaColors)
    if (JSON.stringify(base.quotaColors) !== JSON.stringify(quotaColors)) changed = true
    const alerts = { ...DEFAULT_SETTINGS.alerts, ...(base.alerts ?? {}) }
    const webhooks = Array.isArray(base.webhooks) ? base.webhooks : []
    if (!Array.isArray(base.webhooks)) changed = true
    const rawSources = Array.isArray(base.logSources) ? base.logSources : []
    const logSources = this.sanitizeLogSources(rawSources)
    if (JSON.stringify(logSources) !== JSON.stringify(rawSources)) changed = true
    const displayCurrency = ALLOWED_CURRENCIES.includes(base.displayCurrency) ? base.displayCurrency : 'CNY'
    if (base.displayCurrency !== displayCurrency) changed = true
    const fxUsdCny = Number.isFinite(base.fxUsdCny) && base.fxUsdCny > 0 ? base.fxUsdCny : DEFAULT_SETTINGS.fxUsdCny
    if (fxUsdCny !== base.fxUsdCny) changed = true
    const overlapPolicy = base.overlapPolicy === 'combine' ? 'combine' : 'prefer-authoritative'
    if (base.overlapPolicy !== overlapPolicy) changed = true
    const next: Settings = {
      ...DEFAULT_SETTINGS,
      ...base,
      displayCurrency,
      fxUsdCny,
      quotaColors,
      alerts,
      overlapPolicy,
      webhooks,
      logSources,
    }
    return { next, changed }
  }

  private async normalizeSettings(): Promise<void> {
    await this.transactConfig((cfg) => {
      const { next, changed } = this.normalizeSettingsFrom(cfg)
      cfg.settings = next
      return changed
    }, { snapshot: false })
  }

  private async transactConfig<T>(
    mutate: (cfg: StoredConfig) => T,
    opts: { snapshot?: boolean } = {},
  ): Promise<T> {
    const file = this.file('config')
    return serializeFile(file, async () => {
      const fresh = await readJson<StoredConfig>(file, defaultConfig())
      if (!fresh.settings) fresh.settings = structuredClone(DEFAULT_SETTINGS)
      if (!Array.isArray(fresh.accounts)) fresh.accounts = []
      this.decryptWebhooksInPlace(fresh)
      const result = mutate(fresh)
      fresh.updatedAt = Date.now()
      const stored = structuredClone(fresh)
      stored.settings.webhooks = stored.settings.webhooks.map((webhook) => ({
        ...webhook,
        url: webhook.url.startsWith('v1.') ? webhook.url : encryptText(this.key, webhook.url),
      }))
      await writeJsonAtomicUnlocked(file, stored)
      if (opts.snapshot !== false) await this.writeConfigSnapshot(stored)
      this.config = fresh
      return result
    })
  }

  private async transactState<T>(mutate: (state: StoredState) => T): Promise<T> {
    const file = this.file('state')
    return serializeFile(file, async () => {
      const fresh = await readJson<StoredState>(file, defaultState())
      if (!fresh.sync) fresh.sync = {}
      const result = mutate(fresh)
      await writeJsonAtomicUnlocked(file, fresh)
      this.state = fresh
      return result
    })
  }

  private async transactUsage<T>(
    mutate: (disk: UsageRecord[]) => { next?: UsageRecord[]; append?: UsageRecord[]; value: T },
  ): Promise<T> {
    const file = this.file('usage')
    return serializeFile(file, async () => {
      const disk = (await readNdjson<UsageRecord>(file)).items
      const out = mutate(disk)
      if (out.next) {
        await writeNdjsonUnlocked(file, out.next)
        this.usage = out.next
      } else if (out.append && out.append.length > 0) {
        await appendNdjsonUnlocked(file, out.append)
        this.usage = [...disk, ...out.append]
      } else {
        this.usage = disk
      }
      this.reindex()
      return out.value
    })
  }

  private async transactSnapshots<T>(
    mutate: (disk: QuotaSnapshot[]) => { next?: QuotaSnapshot[]; append?: QuotaSnapshot[]; value: T },
  ): Promise<T> {
    const file = this.file('snapshots')
    return serializeFile(file, async () => {
      const disk = (await readNdjson<QuotaSnapshot>(file)).items
      const out = mutate(disk)
      if (out.append && out.append.length > 0) {
        await appendNdjsonUnlocked(file, out.append)
        this.snapshots = [...disk, ...out.append]
      } else if (out.next) {
        await writeNdjsonUnlocked(file, out.next)
        this.snapshots = out.next
      } else {
        this.snapshots = disk
      }
      this.reindex()
      return out.value
    })
  }

  private async transactStaging<T>(mutate: (disk: LogStagingRecord[]) => LogStagingRecord[] | { next: LogStagingRecord[]; value: T }): Promise<T | number> {
    const file = this.file('staging')
    return serializeFile(file, async () => {
      const disk = (await readNdjson<LogStagingRecord>(file)).items
      const out = mutate(disk)
      const next = Array.isArray(out) ? out : out.next
      const value: unknown = Array.isArray(out) ? next.length : out.value
      if (JSON.stringify(next) !== JSON.stringify(disk)) {
        await writeNdjsonUnlocked(file, next)
      }
      this.staging = next
      return value as T
    })
  }

  private async transactLedger<T>(mutate: (disk: LedgerEntry[]) => { next?: LedgerEntry[]; append?: LedgerEntry[]; value: T }): Promise<T> {
    const file = this.file('ledger')
    return serializeFile(file, async () => {
      const disk = (await readNdjson<LedgerEntry>(file)).items
      const out = mutate(disk)
      if (out.append && out.append.length > 0) {
        await appendNdjsonUnlocked(file, out.append)
        this.ledger = [...disk, ...out.append]
      } else if (out.next) {
        await writeNdjsonUnlocked(file, out.next)
        this.ledger = out.next
      } else {
        this.ledger = disk
      }
      return out.value
    })
  }

  private async compact(): Promise<void> {
    const now = Date.now()
    const usageCutoff = now - 400 * 86_400_000
    const snapshotCutoff = now - 365 * 86_400_000
    if (this.usage.length > 50_000) {
      await this.transactUsage<UsageRecord[]>((disk) => {
        const old = disk.filter((r) => r.ts < usageCutoff)
        if (disk.length <= 50_000 || old.length === 0) return { value: [] }
        const next = disk.filter((r) => r.ts >= usageCutoff)
        this.archivedUsage = old.length
        return { next, value: old }
      }).then(async (old) => {
        if (old.length > 0) await this.archive('usage', old)
      })
    }
    if (this.snapshots.length > 20_000) {
      await this.transactSnapshots((disk) => {
        const old = disk.filter((s) => s.at < snapshotCutoff)
        if (disk.length <= 20_000 || old.length === 0) return { value: [] as QuotaSnapshot[] }
        this.archivedSnapshots = old.length
        return { next: disk.filter((s) => s.at >= snapshotCutoff), value: old }
      }).then(async (old) => {
        await this.archive('snapshots', old)
      })
    }
    if (this.refreshLog.length > 5_000) {
      await this.transactRefreshLog((disk) => (disk.length > 5_000 ? disk.slice(-2_000) : disk))
    }
  }

  private async transactRefreshLog(mutate: (disk: RefreshLogEntry[]) => RefreshLogEntry[]): Promise<void> {
    const file = this.file('refreshLog')
    await serializeFile(file, async () => {
      const disk = (await readNdjson<RefreshLogEntry>(file)).items
      const next = mutate(disk)
      if (next !== disk) await writeNdjsonUnlocked(file, next)
      this.refreshLog = next
    })
  }

  private async archive(kind: 'usage' | 'snapshots', items: unknown[]): Promise<void> {
    const dir = path.join(this.dataDir, FILES.archive)
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, `${kind}-${new Date().getFullYear()}.ndjson`)
    await appendNdjson(file, items)
  }

  /** 每次保存都留一份配置快照，防止误删后无法回滚；只保留最近 10 份。 */
  private async writeConfigSnapshot(stored: StoredConfig): Promise<void> {
    const dir = path.join(this.dataDir, 'backups')
    try {
      await fs.mkdir(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      await fs.writeFile(path.join(dir, `config-${stamp}-${randomUUID().slice(0, 6)}.json`), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
      const files = (await fs.readdir(dir)).filter((file) => file.startsWith('config-')).sort()
      for (const file of files.slice(0, Math.max(0, files.length - 10))) {
        await fs.rm(path.join(dir, file), { force: true })
      }
    } catch {
      // 快照失败不影响主流程
    }
  }

  private decryptAccount(stored: StoredConfig['accounts'][number]): Record<string, string> {
    const cached = this.authMap.get(stored.id)
    if (cached && cached.enc === stored.authEnc) return cached.auth
    try {
      const auth = decryptJson<Record<string, string>>(this.key, stored.authEnc)
      this.authMap.set(stored.id, { enc: stored.authEnc, auth })
      this.decryptErrors.delete(stored.id)
      return auth
    } catch {
      this.decryptErrors.add(stored.id)
      return {}
    }
  }

  listAccounts(): AccountPublic[] {
    return this.config.accounts.map((stored) => {
      const preset = getProvider(stored.providerId)
      const auth = this.decryptAccount(stored)
      const authMasked: Record<string, string> = {}
      for (const field of preset?.auth ?? []) {
        if (auth[field.key]) authMasked[field.key] = maskSecret(auth[field.key])
      }
      const { authEnc: _authEnc, ...rest } = stored
      return {
        ...rest,
        authMasked,
        hasAuth: Object.values(auth).some((v) => Boolean(v)),
      }
    })
  }

  getAccount(id: string): Account {
    const stored = this.config.accounts.find((item) => item.id === id)
    if (!stored) throw new NotFoundError('账户不存在')
    return {
      id: stored.id,
      providerId: stored.providerId,
      label: stored.label,
      enabled: stored.enabled,
      createdAt: stored.createdAt,
      auth: this.decryptAccount(stored),
      options: structuredClone(stored.options ?? {}),
    }
  }

  hasDecryptError(id: string): boolean {
    return this.decryptErrors.has(id)
  }

  private validateAuth(preset: ProviderPreset, input: Record<string, string>, previous?: Record<string, string>): Record<string, string> {
    const allowed = new Set(preset.auth.map((field) => field.key))
    const merged: Record<string, string> = {}
    for (const field of preset.auth) {
      const incoming = input[field.key]
      const old = previous?.[field.key] ?? ''
      const value = typeof incoming === 'string' && incoming.trim() !== '' ? incoming.trim() : old
      if (value) merged[field.key] = value
    }
    for (const key of Object.keys(input)) {
      if (!allowed.has(key) && input[key]) throw new ValidationError(`未知的鉴权字段：${key}`)
    }
    for (const field of preset.auth) {
      if (field.required && !merged[field.key]) throw new ValidationError(`请填写 ${field.label}`)
    }
    // 支持自动读取本地登录态的预设允许留空，本机无有效登录态时会在刷新时给出明确指引。
    if (preset.authOneOf && !preset.auth.every((field) => !field.required) && !preset.authOneOf.some((key) => merged[key])) {
      const labels = preset.authOneOf
        .map((key) => preset.auth.find((field) => field.key === key)?.label ?? key)
        .join(' 或 ')
      throw new ValidationError(`请至少填写 ${labels}`)
    }
    return merged
  }

  private sanitizeOptions(preset: ProviderPreset, options: AccountOptions | undefined, isNew: boolean): AccountOptions {
    const out: AccountOptions = {}
    const baseUrl = (options?.baseUrl ?? (isNew ? preset.baseUrl : undefined))?.trim()
    if (baseUrl) {
      if (!/^https?:\/\//i.test(baseUrl)) throw new ValidationError('Base URL 必须以 http:// 或 https:// 开头')
      out.baseUrl = baseUrl.replace(/\/+$/, '')
    }
    if (preset.baseUrlRequired && !out.baseUrl) throw new ValidationError('请填写 Base URL')
    if (options?.quotaPerUnit !== undefined) {
      const value = Number(options.quotaPerUnit)
      if (!Number.isFinite(value) || value <= 0) throw new ValidationError('quotaPerUnit 必须是正数')
      out.quotaPerUnit = value
    } else if (preset.quotaPerUnit) {
      out.quotaPerUnit = preset.quotaPerUnit
    }
    if (options?.balanceSource) out.balanceSource = options.balanceSource
    if (options?.accountTag) out.accountTag = options.accountTag.trim().slice(0, 80) || undefined
    if (options?.planExpiresAt !== undefined && options.planExpiresAt !== null) {
      const value = Number(options.planExpiresAt)
      if (!Number.isFinite(value) || value <= 0) throw new ValidationError('套餐到期日无效')
      out.planExpiresAt = value
    }
    if (options?.limitHit) {
      const at = Number(options.limitHit.at)
      if (Number.isFinite(at) && at > 0) {
        out.limitHit = {
          at,
          ...(options.limitHit.resetsAt && Number.isFinite(Number(options.limitHit.resetsAt)) ? { resetsAt: Number(options.limitHit.resetsAt) } : {}),
          ...(options.limitHit.reason ? { reason: String(options.limitHit.reason).slice(0, 120) } : {}),
          ...(options.limitHit.auto ? { auto: true } : {}),
        }
      }
    }
    if (options?.manualBalance) {
      const amount = Number(options.manualBalance.amount)
      if (!Number.isFinite(amount) || amount < 0) throw new ValidationError('手动余额必须是非负数')
      if (!ALLOWED_CURRENCIES.includes(options.manualBalance.currency)) throw new ValidationError('币种只支持 CNY / USD')
      out.manualBalance = { amount, currency: options.manualBalance.currency }
    }
    if (options?.manualPlan) {
      const windows = (options.manualPlan.windows ?? [])
        .map((window) => ({
          label: String(window.label ?? '').trim().slice(0, 40) || '额度',
          total: Number(window.total),
          used: Number(window.used),
          unit: window.unit ? String(window.unit).slice(0, 12) : undefined,
          resetsAt: window.resetsAt && Number.isFinite(window.resetsAt) ? window.resetsAt : undefined,
        }))
        .filter((window) => Number.isFinite(window.total) && window.total > 0 && Number.isFinite(window.used))
      out.manualPlan = {
        planLabel: options.manualPlan.planLabel?.trim().slice(0, 40) || undefined,
        windows,
      }
    }
    if (options?.planExpiresAt !== undefined) {
      const value = Number(options.planExpiresAt)
      if (!Number.isFinite(value) || value <= 0) throw new ValidationError('套餐到期日无效')
      out.planExpiresAt = value
    }
    if (options?.thresholds) {
      const thresholds: NonNullable<AccountOptions['thresholds']> = {}
      if (options.thresholds.balanceBelow !== undefined) {
        const value = Number(options.thresholds.balanceBelow)
        if (!Number.isFinite(value) || value < 0) throw new ValidationError('余额阈值必须是非负数')
        thresholds.balanceBelow = value
      }
      if (options.thresholds.remainingBelowPct !== undefined) {
        const value = Number(options.thresholds.remainingBelowPct)
        if (!Number.isFinite(value) || value < 0 || value > 100) throw new ValidationError('套餐阈值必须在 0-100 之间')
        thresholds.remainingBelowPct = value
      }
      out.thresholds = thresholds
    }
    if (preset.category === 'custom') {
      const custom = options?.custom
      if (!custom) throw new ValidationError('请填写自定义接口配置')
      if (!custom.balancePath && !custom.windowsPath) throw new ValidationError('至少填写余额路径或套餐窗口路径')
      if (custom.headers) {
        try {
          const parsed = JSON.parse(custom.headers)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object')
        } catch {
          throw new ValidationError('请求头必须是合法的 JSON 对象')
        }
      }
      out.custom = {
        method: custom.method === 'POST' ? 'POST' : 'GET',
        headers: custom.headers?.slice(0, 4000),
        body: custom.body?.slice(0, 4000),
        balancePath: custom.balancePath?.slice(0, 200),
        currencyPath: custom.currencyPath?.slice(0, 200),
        windowsPath: custom.windowsPath?.slice(0, 200),
        windowLabelPath: custom.windowLabelPath?.slice(0, 200),
        windowUsedPath: custom.windowUsedPath?.slice(0, 200),
        windowTotalPath: custom.windowTotalPath?.slice(0, 200),
        windowResetPath: custom.windowResetPath?.slice(0, 200),
        planLabelPath: custom.planLabelPath?.slice(0, 200),
      }
    }
    return out
  }

  async saveAccount(input: AccountInput): Promise<AccountPublic> {
    if (!input || typeof input !== 'object') throw new ValidationError('账户参数无效')
    const preset = getProvider(input.providerId)
    if (!preset) throw new ValidationError('未知的厂商')
    const savedId = await this.transactConfig((cfg) => {
      const existing = input.id ? cfg.accounts.find((item) => item.id === input.id) : undefined
      if (input.id && !existing) throw new NotFoundError('账户不存在')
      const previousAuth = existing && !input.clearAuth ? this.decryptAccount(existing) : undefined
      const auth =
        preset.category === 'manual'
          ? {}
          : this.validateAuth(preset, input.auth ?? {}, previousAuth)
      const label = (input.label ?? existing?.label ?? preset.name).trim().slice(0, 60) || preset.name
      const options = this.sanitizeOptions(preset, input.options ?? existing?.options, !existing)
      if (!input.options?.limitHit && existing?.options.limitHit) options.limitHit = existing.options.limitHit
      const authEnc = encryptJson(this.key, auth)
      const createdAt = existing?.createdAt ?? Date.now()
      const id = existing?.id ?? randomUUID()
      const stored = {
        id,
        providerId: input.providerId,
        label,
        enabled: input.enabled ?? existing?.enabled ?? true,
        createdAt,
        authEnc,
        options,
      }
      if (existing) {
        cfg.accounts = cfg.accounts.map((item) => (item.id === id ? stored : item))
      } else {
        cfg.accounts.push(stored)
      }
      this.authMap.set(id, { enc: authEnc, auth })
      this.decryptErrors.delete(id)
      return id
    })
    return this.listAccounts().find((item) => item.id === savedId)!
  }

  /** 由限流标记接口直接修改 options.limitHit，避免整份表单覆盖其他字段。 */
  async setLimitHit(accountId: string, limitHit: AccountOptions['limitHit']): Promise<void> {
    await this.transactConfig((cfg) => {
      const stored = cfg.accounts.find((item) => item.id === accountId)
      if (!stored) throw new NotFoundError('账户不存在')
      const options: AccountOptions = { ...stored.options }
      if (limitHit) {
        options.limitHit = {
          at: Number.isFinite(limitHit.at) ? limitHit.at : Date.now(),
          ...(limitHit.resetsAt && Number.isFinite(limitHit.resetsAt) ? { resetsAt: limitHit.resetsAt } : {}),
          ...(limitHit.reason ? { reason: limitHit.reason.slice(0, 120) } : {}),
          ...(limitHit.auto ? { auto: true } : {}),
        }
      } else {
        delete options.limitHit
      }
      cfg.accounts = cfg.accounts.map((item) => (item.id === accountId ? { ...stored, options } : item))
    })
  }

  async deleteAccount(id: string, purge: boolean): Promise<void> {
    await this.transactConfig((cfg) => {
      if (!cfg.accounts.some((item) => item.id === id)) throw new NotFoundError('账户不存在')
      cfg.accounts = cfg.accounts.filter((item) => item.id !== id)
    })
    this.authMap.delete(id)
    await this.transactState((state) => {
      delete state.sync[id]
    })
    if (purge) {
      await Promise.all([
        this.transactUsage((disk) => ({ next: disk.filter((record) => record.accountId !== id), value: 0 })),
        this.transactSnapshots((disk) => ({ next: disk.filter((snapshot) => snapshot.accountId !== id), value: 0 })),
        this.transactLedger((disk) => ({ next: disk.filter((entry) => entry.accountId !== id), value: 0 })),
      ])
    }
  }

  getSettings(): Settings {
    return structuredClone(this.config.settings)
  }

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    if (!patch || typeof patch !== 'object') throw new ValidationError('设置参数无效')
    const next = await this.transactConfig((cfg) => {
      const current = cfg.settings
      const nextSettings: Settings = {
        ...current,
        ...patch,
        quotaColors: { ...current.quotaColors, ...(patch.quotaColors ?? {}) },
        alerts: { ...current.alerts, ...(patch.alerts ?? {}) },
        webhooks: patch.webhooks ? this.sanitizeWebhooks(patch.webhooks) : current.webhooks,
        logSources: patch.logSources ? this.sanitizeLogSources(patch.logSources) : current.logSources,
      }
      if (!ALLOWED_CURRENCIES.includes(nextSettings.displayCurrency)) throw new ValidationError('展示币种只支持 CNY / USD')
      if (!validQuotaColors(nextSettings.quotaColors)) {
        throw new ValidationError('额度颜色阈值必须满足 0 ≤ 红色 < 橙色 ≤ 100（%）')
      }
      if (!Number.isFinite(nextSettings.fxUsdCny) || nextSettings.fxUsdCny <= 0) throw new ValidationError('汇率必须是正数')
      if (!Number.isFinite(nextSettings.refreshTtlMin) || nextSettings.refreshTtlMin < 1 || nextSettings.refreshTtlMin > 1440) {
        throw new ValidationError('刷新间隔必须在 1-1440 分钟之间')
      }
      if (!Number.isFinite(nextSettings.alerts.remainingBelowPct) || nextSettings.alerts.remainingBelowPct < 0 || nextSettings.alerts.remainingBelowPct > 100) {
        throw new ValidationError('套餐告警阈值必须在 0-100 之间')
      }
      if (!Number.isFinite(nextSettings.alerts.cooldownHours) || nextSettings.alerts.cooldownHours < 1 || nextSettings.alerts.cooldownHours > 168) {
        throw new ValidationError('告警冷却必须在 1-168 小时之间')
      }
      if (nextSettings.alerts.hysteresisPct !== undefined && (!Number.isFinite(nextSettings.alerts.hysteresisPct) || nextSettings.alerts.hysteresisPct < 0 || nextSettings.alerts.hysteresisPct > 50)) {
        throw new ValidationError('告警迟滞必须在 0-50 个百分点之间')
      }
      if (nextSettings.alerts.planExpiresDays !== undefined && (!Number.isFinite(nextSettings.alerts.planExpiresDays) || nextSettings.alerts.planExpiresDays < 0 || nextSettings.alerts.planExpiresDays > 90)) {
        throw new ValidationError('套餐到期提醒天数必须在 0-90 之间')
      }
      if (nextSettings.alerts.failureThreshold !== undefined && (!Number.isFinite(nextSettings.alerts.failureThreshold) || nextSettings.alerts.failureThreshold < 1 || nextSettings.alerts.failureThreshold > 20)) {
        throw new ValidationError('连续失败告警次数必须在 1-20 之间')
      }
      if (nextSettings.overlapPolicy !== undefined && !['combine', 'prefer-authoritative'].includes(nextSettings.overlapPolicy)) {
        throw new ValidationError('重叠计量策略无效')
      }
      if (patch.modelAliases !== undefined) {
        if (!patch.modelAliases || typeof patch.modelAliases !== 'object' || Array.isArray(patch.modelAliases)) {
          throw new ValidationError('模型别名必须是对象')
        }
        const clean: Record<string, string> = {}
        for (const [key, value] of Object.entries(patch.modelAliases).slice(0, 500)) {
          if (key.trim() && typeof value === 'string' && value.trim()) clean[key.trim().slice(0, 120)] = value.trim().slice(0, 120)
        }
        nextSettings.modelAliases = Object.keys(clean).length ? clean : undefined
      }
      if (patch.deviceSync !== undefined) {
        const folder = patch.deviceSync?.folder?.trim()
        if (folder && !path.isAbsolute(folder)) throw new ValidationError('同步文件夹必须填写绝对路径')
        const deviceId = patch.deviceSync?.deviceId?.trim() || current.deviceSync?.deviceId || randomUUID().slice(0, 12)
        nextSettings.deviceSync = {
          enabled: Boolean(patch.deviceSync?.enabled),
          ...(folder ? { folder: folder.slice(0, 500) } : {}),
          deviceId: deviceId.slice(0, 64),
          ...(patch.deviceSync?.deviceLabel?.trim() ? { deviceLabel: patch.deviceSync.deviceLabel.trim().slice(0, 60) } : {}),
        }
      }
      cfg.settings = nextSettings
      return nextSettings
    })
    return structuredClone(next)
  }

  private sanitizeLogSources(list: RawLogSourceSetting[]): Settings['logSources'] {
    if (!Array.isArray(list)) return []
    const seen = new Set<string>()
    return list
      .filter((item) => item && typeof item.id === 'string' && item.id.trim())
      .map((item) => {
        const rawPaths = Array.isArray(item.paths) ? item.paths : []
        const paths = [...new Set(rawPaths.map((value) => trimmed(value, 500)).filter((value): value is string => Boolean(value)))].slice(0, 10)
        return {
          id: item.id.trim().slice(0, 80),
          enabled: item.enabled !== false,
          bindings: normalizeBindings(item),
          ...(paths.length ? { paths } : {}),
        }
      })
      .filter((item) => {
        if (seen.has(item.id)) return false
        seen.add(item.id)
        return true
      })
  }

  private sanitizeWebhooks(webhooks: Settings['webhooks']): Settings['webhooks'] {
    if (!Array.isArray(webhooks)) throw new ValidationError('Webhook 列表格式不正确')
    return webhooks
      .filter((hook) => hook && WEBHOOK_TYPES.has(hook.type))
      .map((hook) => {
        const url = String(hook.url ?? '').trim()
        if (!/^https?:\/\//i.test(url) || url.length > 2000) throw new ValidationError('Webhook 地址必须是合法的 http(s) URL')
        return {
          id: String(hook.id || randomUUID()).slice(0, 80),
          type: hook.type,
          url,
          enabled: hook.enabled !== false,
        }
      })
  }

  /** 自动同步厂商接口返回的套餐到期时间（不改变其它账户字段）。 */
  async setPlanExpiresAt(accountId: string, planExpiresAt: number): Promise<void> {
    if (!Number.isFinite(planExpiresAt) || planExpiresAt <= 0) return
    await this.transactConfig((cfg) => {
      const stored = cfg.accounts.find((item) => item.id === accountId)
      if (!stored || stored.options.planExpiresAt === planExpiresAt) return
      const options: AccountOptions = { ...stored.options, planExpiresAt }
      cfg.accounts = cfg.accounts.map((item) => (item.id === accountId ? { ...stored, options } : item))
    })
  }

  getSync(): Record<string, SyncState> {
    return structuredClone(this.state.sync)
  }

  async setSync(accountId: string, patch: Partial<SyncState>): Promise<void> {
    await this.transactState((state) => {
      const current = state.sync[accountId] ?? { accountId, at: 0, status: 'ok' as const }
      state.sync[accountId] = { ...current, ...patch, accountId, at: patch.at ?? Date.now() }
    })
  }

  getLastRefresh(): StoredState['lastRefresh'] {
    return this.state.lastRefresh
  }

  async setLastRefresh(value: NonNullable<StoredState['lastRefresh']>): Promise<void> {
    await this.transactState((state) => {
      state.lastRefresh = value
    })
  }

  latestSnapshots(): Map<string, QuotaSnapshot> {
    return new Map(this.latest)
  }

  latestSnapshot(accountId: string, kind: QuotaSnapshot['kind']): QuotaSnapshot | undefined {
    return this.latest.get(`${accountId}:${kind}`)
  }

  listSnapshots(accountId?: string, since?: number): QuotaSnapshot[] {
    return this.snapshots.filter(
      (snapshot) => (!accountId || snapshot.accountId === accountId) && (!since || snapshot.at >= since),
    )
  }

  async appendSnapshots(snapshots: QuotaSnapshot[]): Promise<void> {
    if (snapshots.length === 0) return
    const valid = snapshots.filter((snapshot) => snapshot.status === 'ok' || snapshot.error)
    if (valid.length === 0) return
    await this.transactSnapshots((disk) => ({ append: valid, value: disk.length }))
  }

  getUsageSince(since: number, to = Date.now()): UsageRecord[] {
    return this.usage.filter((record) => record.ts >= since && record.ts <= to)
  }

  async appendUsage(records: UsageRecord[]): Promise<number> {
    if (records.length === 0) return 0
    return this.transactUsage((disk) => {
      const seen = new Set(disk.map(usageKeyOf))
      const added: UsageRecord[] = []
      for (const record of records) {
        const key = usageKeyOf(record)
        if (seen.has(key)) continue
        seen.add(key)
        added.push(record)
      }
      return { append: added, value: added.length }
    })
  }

  /** 官方账单/中转日志可迟到修正：同来源同账户同 externalId 更新数值与费用，返回新增与更新条数。 */
  async upsertUsage(records: UsageRecord[]): Promise<{ added: number; updated: number }> {
    if (records.length === 0) return { added: 0, updated: 0 }
    return this.transactUsage((disk) => {
      const indexByKey = new Map<string, number>()
      disk.forEach((record, index) => {
        const key = usageKeyOf(record)
        if (!indexByKey.has(key)) indexByKey.set(key, index)
      })
      const next = [...disk]
      const append: UsageRecord[] = []
      let added = 0
      let updated = 0
      for (const incoming of records) {
        const key = usageKeyOf(incoming)
        const idx = indexByKey.get(key)
        if (idx === undefined) {
          indexByKey.set(key, next.length)
          next.push(incoming)
          append.push(incoming)
          added += 1
          continue
        }
        const current = next[idx]
        const merged: UsageRecord = {
          ...incoming,
          id: current.id,
          meta: { ...(current.meta ?? {}), ...(incoming.meta ?? {}) },
        }
        if (merged.meta && Object.keys(merged.meta).length === 0) merged.meta = undefined
        if (
          current.accountId !== merged.accountId ||
          current.ts !== merged.ts ||
          current.model !== merged.model ||
          current.inputTokens !== merged.inputTokens ||
          current.outputTokens !== merged.outputTokens ||
          current.cacheReadTokens !== merged.cacheReadTokens ||
          current.cacheWriteTokens !== merged.cacheWriteTokens ||
          current.cacheWrite1hTokens !== merged.cacheWrite1hTokens ||
          current.reasoningTokens !== merged.reasoningTokens ||
          current.costUsdMicros !== merged.costUsdMicros ||
          current.costEstimated !== merged.costEstimated
        ) {
          next[idx] = merged
          updated += 1
        }
      }
      if (updated > 0) return { next, value: { added, updated } }
      if (append.length > 0) return { append, value: { added, updated } }
      return { value: { added, updated } }
    })
  }

  /** 原日志补写了完成事件时，只补齐计时，不重记 token、费用或修改账户归属。 */
  async enrichUsageTiming(records: UsageRecord[]): Promise<number> {
    const candidates = new Map(records
      .filter((record) => record.source === 'local-log')
      .map((record) => [`${record.source}|${record.accountId}|${record.externalId}`, record]))
    if (candidates.size === 0) return 0
    const rankOf = (record: UsageRecord): number => {
      const scope = record.meta?.durationScope
      if (scope === 'request') return 3
      if (scope === 'turn-gap') return 2
      if (scope === 'task' || scope === 'turn' || record.meta?.durationSource === 'message-gap') return 1
      return 0
    }
    return this.transactUsage((disk) => {
      let updated = 0
      const next = disk.map((current) => {
        if (current.source !== 'local-log') return current
        const incoming = candidates.get(`${current.source}|${current.accountId}|${current.externalId}`)
        if (!incoming || incoming.clientId !== current.clientId) return current
        const upgrade = rankOf(incoming) > rankOf(current)
        const patch: Partial<UsageRecord> = {}
        const keepDuration = current.durationMs === undefined || upgrade
        const keepSpeed = current.tokensPerSecond === undefined || upgrade
        if (keepDuration && incoming.durationMs !== undefined && Number.isFinite(incoming.durationMs) && incoming.durationMs > 0) patch.durationMs = incoming.durationMs
        if (keepSpeed && incoming.tokensPerSecond !== undefined && Number.isFinite(incoming.tokensPerSecond) && incoming.tokensPerSecond > 0) patch.tokensPerSecond = incoming.tokensPerSecond
        if (upgrade && incoming.ttftMs !== undefined && Number.isFinite(incoming.ttftMs) && incoming.ttftMs >= 0) patch.ttftMs = incoming.ttftMs
        else if (current.ttftMs === undefined && incoming.ttftMs !== undefined && Number.isFinite(incoming.ttftMs) && incoming.ttftMs >= 0) patch.ttftMs = incoming.ttftMs
        if (Object.keys(patch).length === 0) return current
        const meta = { ...current.meta }
        const metaKeys = [
          ...(patch.durationMs !== undefined || patch.tokensPerSecond !== undefined ? ['durationScope', 'durationSource'] : []),
          ...(patch.ttftMs !== undefined ? ['ttftScope'] : []),
        ]
        for (const key of metaKeys) {
          const value = incoming.meta?.[key]
          if (value === undefined) continue
          if (meta[key] === undefined || upgrade) meta[key] = value
        }
        updated++
        return { ...current, ...patch, meta }
      })
      return updated > 0 ? { next, value: updated } : { value: 0 }
    })
  }

  /**
   * 用暂存事实重算某个客户端的已入库记录：按 externalId 稳定对齐（即使换了账户也更新原行，不重复插入），
   * 当前未匹配归属的记录从用量表移除但仍留在暂存层，源文件被客户端清理后历史也不会丢。
   */
  async reconcileLocalUsage(
    clientId: string,
    desired: UsageRecord[],
  ): Promise<{ added: number; updated: number; removed: number }> {
    return this.transactUsage((disk) => {
      const desiredByExt = new Map<string, UsageRecord>()
      for (const item of desired) desiredByExt.set(item.externalId, item)
      const emitted = new Set<string>()
      const next: UsageRecord[] = []
      let updated = 0
      let removed = 0

      for (const current of disk) {
        if (current.source !== 'local-log' || current.clientId !== clientId) {
          next.push(current)
          continue
        }
        const incoming = desiredByExt.get(current.externalId)
        if (!incoming || emitted.has(current.externalId)) {
          removed += 1
          continue
        }
        emitted.add(current.externalId)
        const merged: UsageRecord = {
          ...incoming,
          id: current.id,
          meta: { ...(current.meta ?? {}), ...(incoming.meta ?? {}) },
        }
        if (
          current.accountId !== merged.accountId ||
          current.providerId !== merged.providerId ||
          current.model !== merged.model ||
          current.billingMode !== merged.billingMode ||
          current.sessionId !== merged.sessionId ||
          current.project !== merged.project ||
          current.inputTokens !== merged.inputTokens ||
          current.outputTokens !== merged.outputTokens ||
          current.cacheReadTokens !== merged.cacheReadTokens ||
          current.cacheWriteTokens !== merged.cacheWriteTokens ||
          current.cacheWrite1hTokens !== merged.cacheWrite1hTokens ||
          current.reasoningTokens !== merged.reasoningTokens ||
          current.costUsdMicros !== merged.costUsdMicros ||
          current.costEstimated !== merged.costEstimated ||
          current.durationMs !== merged.durationMs ||
          current.tokensPerSecond !== merged.tokensPerSecond ||
          current.ttftMs !== merged.ttftMs
        ) {
          updated += 1
        }
        next.push(merged)
      }

      let added = 0
      for (const incoming of desiredByExt.values()) {
        if (emitted.has(incoming.externalId)) continue
        emitted.add(incoming.externalId)
        next.push(incoming)
        added += 1
      }

      if (added === 0 && removed === 0 && updated === 0) return { value: { added, updated, removed } }
      return { next, value: { added, updated, removed } }
    })
  }

  listLogStaging(clientId?: string): LogStagingRecord[] {
    return this.staging.filter((item) => !clientId || item.clientId === clientId)
  }

  async upsertLogStaging(records: LogStagingRecord[], options?: { keepExisting?: boolean }): Promise<number> {
    if (records.length === 0) return 0
    const count = await this.transactStaging((disk) => {
      const map = new Map<string, LogStagingRecord>()
      for (const item of disk) if (!map.has(stagingKeyOf(item))) map.set(stagingKeyOf(item), item)
      const rankOf = (item: LogStagingRecord): number => {
        const scope = item.meta?.durationScope
        if (scope === 'request') return 3
        if (scope === 'turn-gap') return 2
        if (scope === 'task' || scope === 'turn' || item.meta?.durationSource === 'message-gap') return 1
        return 0
      }
      for (const item of records) {
        const key = stagingKeyOf(item)
        const previous = map.get(key)
        if (!previous || (options?.keepExisting)) {
          if (!previous) map.set(key, item)
          continue
        }
        const upgrade = rankOf(item) >= rankOf(previous)
        map.set(key, {
          ...previous,
          ...item,
          ts: Math.min(previous.ts, item.ts) || item.ts,
          outputTokens: Math.max(previous.outputTokens, item.outputTokens),
          durationMs: item.durationMs !== undefined && (upgrade || previous.durationMs === undefined) ? item.durationMs : previous.durationMs,
          tokensPerSecond: item.tokensPerSecond !== undefined && (upgrade || previous.tokensPerSecond === undefined) ? item.tokensPerSecond : previous.tokensPerSecond,
          ttftMs: item.ttftMs !== undefined && (upgrade || previous.ttftMs === undefined) ? item.ttftMs : previous.ttftMs,
          sessionId: item.sessionId ?? previous.sessionId,
          project: item.project ?? previous.project,
          meta: { ...(previous.meta ?? {}), ...(item.meta ?? {}) },
        })
      }
      return [...map.values()]
    })
    return Number(count)
  }

  queryUsage(query: RecordsQuery, sourceRecords?: UsageRecord[]): RecordsPage {
    const page = Math.max(1, Math.floor(query.page ?? 1))
    const pageSize = Math.min(500, Math.max(1, Math.floor(query.pageSize ?? 50)))
    const modelFilter = query.model?.trim().toLowerCase()
    const filtered = (sourceRecords ?? this.usage)
      .filter((record) => {
        if (query.from && record.ts < query.from) return false
        if (query.to && record.ts > query.to) return false
        if (query.accountId && record.accountId !== query.accountId) return false
        if (query.source && record.source !== query.source) return false
        if (query.billingMode && query.billingMode !== 'all' && (record.billingMode ?? 'api') !== query.billingMode) return false
        if (modelFilter && !record.model.toLowerCase().includes(modelFilter)) return false
        return true
      })
      .sort((a, b) => b.ts - a.ts)
    const sumCost = filtered.reduce((total, record) => total + record.costUsdMicros, 0)
    const sumActual = filtered.reduce(
      (total, record) => (record.costEstimated ? total : total + record.costUsdMicros),
      0,
    )
    const sumTokens = filtered.reduce(
      (total, record) => total + record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens,
      0,
    )
    const start = (page - 1) * pageSize
    return {
      total: filtered.length,
      page,
      pageSize,
      items: filtered.slice(start, start + pageSize),
      sum: { costUsd: sumCost / 1_000_000, actualUsd: sumActual / 1_000_000, tokens: sumTokens },
    }
  }

  sourceStats(clientId: string): { records: number; tokens: number } {
    const stats = { records: 0, tokens: 0 }
    for (const record of this.usage) {
      if (record.clientId !== clientId) continue
      stats.records += 1
      stats.tokens += record.inputTokens + record.outputTokens + record.cacheReadTokens + record.cacheWriteTokens
    }
    return stats
  }

  async removeUnattributedByClient(clientId: string): Promise<number> {
    return this.transactUsage((disk) => {
      const next = disk.filter((record) => !(record.clientId === clientId && !record.accountId))
      const removed = disk.length - next.length
      return removed > 0 ? { next, value: removed } : { value: 0 }
    })
  }

  async removeUsageByClient(clientId: string): Promise<number> {
    return this.transactUsage((disk) => {
      const next = disk.filter((record) => !(record.clientId === clientId && record.source === 'local-log'))
      const removed = disk.length - next.length
      return removed > 0 ? { next, value: removed } : { value: 0 }
    })
  }

  listLedger(accountId?: string): LedgerEntry[] {
    return this.ledger.filter((entry) => !accountId || entry.accountId === accountId).sort((a, b) => b.ts - a.ts)
  }

  async addLedger(entry: Omit<LedgerEntry, 'id'>): Promise<LedgerEntry> {
    if (!this.config.accounts.some((account) => account.id === entry.accountId)) throw new NotFoundError('账户不存在')
    if (!['recharge', 'adjust', 'expense'].includes(entry.kind)) throw new ValidationError('未知的记账类型')
    if (!Number.isFinite(entry.amount) || entry.amount === 0) throw new ValidationError('金额不能为 0')
    if (entry.kind !== 'adjust' && entry.amount < 0) throw new ValidationError('充值/消费金额必须为正数')
    if (!ALLOWED_CURRENCIES.includes(entry.currency)) throw new ValidationError('币种只支持 CNY / USD')
    const record: LedgerEntry = {
      id: randomUUID(),
      accountId: entry.accountId,
      ts: entry.ts || Date.now(),
      kind: entry.kind,
      amount: entry.kind === 'adjust' ? entry.amount : Math.abs(entry.amount),
      currency: entry.currency,
      note: entry.note?.slice(0, 200),
    }
    await this.transactLedger(() => ({ append: [record], value: record.id }))
    return record
  }

  getPricesOverrides(): PriceOverridesFile {
    return structuredClone(this.prices)
  }

  async savePricesOverrides(file: PriceOverridesFile): Promise<void> {
    for (const [model, price] of Object.entries(file.models)) {
      if (!model.trim()) throw new ValidationError('模型名不能为空')
      for (const field of ['inputPerM', 'outputPerM', 'cacheReadPerM', 'cacheWritePerM', 'cacheWrite1hPerM'] as const) {
        const value = price[field]
        if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
          throw new ValidationError(`${model} 的 ${field} 必须是非负数`)
        }
      }
      if (!ALLOWED_CURRENCIES.includes(price.currency)) throw new ValidationError('币种只支持 CNY / USD')
    }
    this.prices = { updatedAt: Date.now(), models: file.models }
    await writeJsonAtomic(this.file('prices'), this.prices)
  }

  async recordRefresh(entry: RefreshLogEntry): Promise<void> {
    await serializeFile(this.file('refreshLog'), async () => {
      const disk = (await readNdjson<RefreshLogEntry>(this.file('refreshLog'))).items
      const next = [...disk, entry]
      const trimmedNext = next.length > 2_000 ? next.slice(-1_000) : next
      if (trimmedNext.length !== next.length || trimmedNext.length < disk.length) {
        await writeNdjsonUnlocked(this.file('refreshLog'), trimmedNext)
      } else {
        await appendNdjsonUnlocked(this.file('refreshLog'), [entry])
      }
      this.refreshLog = trimmedNext
    })
  }

  lastErrors(limit = 8): Array<{ at: number; accountId: string; message: string }> {
    return this.refreshLog
      .filter((entry) => entry.status === 'error')
      .slice(-limit)
      .reverse()
      .map((entry) => ({ at: entry.at, accountId: entry.accountId, message: entry.message ?? '' }))
  }

  diagnostics(mode: string, modelCount: number, pricingUpdatedAt: number, pricingSource: string): Diagnostics {
    return {
      version: VERSION,
      mode,
      dataDir: this.dataDir,
      accounts: this.config.accounts.length,
      usageRecords: this.usage.length,
      snapshots: this.snapshots.length,
      ledgerEntries: this.ledger.length,
      pricing: { modelCount, updatedAt: pricingUpdatedAt, source: pricingSource },
      lastErrors: this.lastErrors(),
    }
  }

  async exportBundle(includeSecrets: boolean): Promise<ExportBundle> {
    const accounts = includeSecrets
      ? undefined
      : this.listAccounts().map((account) => ({
          ...account,
          options: account.options.custom
            ? { ...account.options, custom: { ...account.options.custom, headers: undefined, body: undefined } }
            : account.options,
        }))
    const settings = this.getSettings()
    if (!includeSecrets) {
      settings.webhooks = settings.webhooks.map((webhook) => ({ ...webhook, url: '' }))
    }
    const plainAccounts = includeSecrets
      ? this.config.accounts.map((stored) => ({
          id: stored.id,
          providerId: stored.providerId,
          label: stored.label,
          enabled: stored.enabled,
          createdAt: stored.createdAt,
          auth: this.decryptAccount(stored),
          options: stored.options,
        }))
      : undefined
    return {
      schemaVersion: SCHEMA_VERSION,
      exportedAt: Date.now(),
      includeSecrets,
      accounts,
      plainAccounts,
      settings,
      usage: this.usage,
      logStaging: this.staging,
      snapshots: this.snapshots,
      ledger: this.ledger,
    }
  }

  async importBundle(bundle: ExportBundle): Promise<{ accounts: number; usage: number; snapshots: number; ledger: number }> {
    if (!bundle || typeof bundle !== 'object' || bundle.schemaVersion > SCHEMA_VERSION) throw new ValidationError('备份文件版本过新')
    const counts = { accounts: 0, usage: 0, snapshots: 0, ledger: 0 }

    await this.transactConfig((cfg) => {
      if (bundle.settings && typeof bundle.settings === 'object') {
        const current = cfg.settings
        const merged = {
          ...current,
          ...bundle.settings,
          quotaColors: quotaColorThresholds(bundle.settings.quotaColors ?? current.quotaColors),
          alerts: { ...current.alerts, ...(bundle.settings.alerts ?? {}) },
          webhooks: bundle.includeSecrets
            ? this.sanitizeWebhooks(bundle.settings.webhooks ?? [])
            : current.webhooks,
        }
        cfg.settings = this.normalizeSettingsFrom({ ...cfg, settings: merged }).next
      }
      for (const account of Array.isArray(bundle.accounts) ? bundle.accounts : []) {
        if (!account || typeof account.id !== 'string') continue
        if (cfg.accounts.some((item) => item.id === account.id)) continue
        if (!getProvider(account.providerId)) continue
        cfg.accounts.push({
          id: account.id,
          providerId: account.providerId,
          label: String(account.label ?? '').slice(0, 60),
          enabled: account.enabled !== false,
          createdAt: account.createdAt || Date.now(),
          authEnc: encryptJson(this.key, {}),
          options: account.options ?? {},
        })
        counts.accounts++
      }
      for (const account of Array.isArray(bundle.plainAccounts) ? bundle.plainAccounts : []) {
        if (!account || typeof account.id !== 'string') continue
        if (cfg.accounts.some((item) => item.id === account.id)) continue
        const preset = getProvider(account.providerId)
        if (!preset) continue
        const authEnc = encryptJson(this.key, account.auth ?? {})
        cfg.accounts.push({
          id: account.id,
          providerId: account.providerId,
          label: String(account.label ?? '').slice(0, 60),
          enabled: account.enabled !== false,
          createdAt: account.createdAt || Date.now(),
          authEnc,
          options: account.options ?? {},
        })
        this.authMap.set(account.id, { enc: authEnc, auth: account.auth ?? {} })
        counts.accounts++
      }
    })

    const importedUsage = await this.transactUsage((disk) => {
      const seen = new Set(disk.map(usageKeyOf))
      const added: UsageRecord[] = []
      for (const record of Array.isArray(bundle.usage) ? bundle.usage : []) {
        if (!record || typeof record.id !== 'string' || typeof record.ts !== 'number') continue
        const key = usageKeyOf(record)
        if (seen.has(key)) continue
        seen.add(key)
        added.push(record)
      }
      return { append: added, value: added.length }
    })
    counts.usage = importedUsage

    if (Array.isArray(bundle.logStaging) && bundle.logStaging.length > 0) {
      const valid = bundle.logStaging.filter((item) => item && typeof item.clientId === 'string' && typeof item.externalId === 'string')
      await this.upsertLogStaging(valid, { keepExisting: true })
    }

    const snapshotsAdded = await this.transactSnapshots((disk) => {
      const ids = new Set(disk.map((item) => item.id))
      const added: QuotaSnapshot[] = []
      for (const snapshot of Array.isArray(bundle.snapshots) ? bundle.snapshots : []) {
        if (!snapshot || typeof snapshot.id !== 'string' || ids.has(snapshot.id)) continue
        ids.add(snapshot.id)
        added.push(snapshot)
      }
      return { append: added, value: added.length }
    })
    counts.snapshots = snapshotsAdded

    const ledgerAdded = await this.transactLedger((disk) => {
      const ids = new Set(disk.map((item) => item.id))
      const added: LedgerEntry[] = []
      for (const entry of Array.isArray(bundle.ledger) ? bundle.ledger : []) {
        if (!entry || typeof entry.id !== 'string' || ids.has(entry.id)) continue
        ids.add(entry.id)
        added.push(entry)
      }
      return { append: added, value: added.length }
    })
    counts.ledger = ledgerAdded
    return counts
  }

  stats(): { usageRecords: number; snapshots: number; ledgerEntries: number; archivedUsage: number; archivedSnapshots: number } {
    return {
      usageRecords: this.usage.length,
      snapshots: this.snapshots.length,
      ledgerEntries: this.ledger.length,
      archivedUsage: this.archivedUsage,
      archivedSnapshots: this.archivedSnapshots,
    }
  }
}

function storeDedupeStaging(items: LogStagingRecord[]): LogStagingRecord[] {
  const map = new Map<string, LogStagingRecord>()
  for (const item of items) {
    if (!item || typeof item.clientId !== 'string' || typeof item.externalId !== 'string') continue
    map.set(stagingKeyOf(item), item)
  }
  return [...map.values()]
}
