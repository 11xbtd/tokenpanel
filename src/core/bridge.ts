import type {
  AccountInput,
  AccountPublic,
  Bootstrap,
  CsvImportSummary,
  DeviceSyncOverview,
  Diagnostics,
  LedgerEntry,
  LocalSubscriptionCandidate,
  LogScanResult,
  Overview,
  PeriodComparison,
  ProviderIncidentStatus,
  RecordsPage,
  RecordsQuery,
  RefreshAccountResult,
  RefreshAllResult,
  SessionInsights,
  SessionTurnsResult,
  Settings,
  WebhookTestResult,
} from './types'
import type { PriceOverridesFile } from './pricing/types'
import type { NewsArticle, NewsOverview, NewsPreferencesInput, NewsStream } from './news/types'
import type { RankingsOverview, RankingsSettingsInput } from './rankings/types'

export interface SaveFileResult {
  saved: boolean
  path?: string
  error?: string
}

export interface PanelServices {
  getBootstrap(): Promise<Bootstrap>
  getLocalSubscriptions(): Promise<LocalSubscriptionCandidate[]>
  saveAccount(input: AccountInput): Promise<AccountPublic>
  deleteAccount(id: string, purge: boolean): Promise<void>
  updateSettings(patch: Partial<Settings>): Promise<Settings>
  refreshAll(force: boolean): Promise<RefreshAllResult>
  refreshAccount(id: string): Promise<RefreshAccountResult>
  scanLogs(): Promise<LogScanResult>
  rebuildLogStats(): Promise<LogScanResult & { rebuilt: number }>
  getOverview(days: number): Promise<Overview>
  getNews(force?: boolean, stream?: NewsStream, cachedOnly?: boolean): Promise<NewsOverview>
  getNewsArticle(url: string): Promise<NewsArticle>
  updateNewsPreferences(input: NewsPreferencesInput): Promise<NewsOverview>
  getRankings(force?: boolean, cachedOnly?: boolean): Promise<RankingsOverview>
  configureRankings(input: RankingsSettingsInput): Promise<RankingsOverview>
  getRecords(query: RecordsQuery): Promise<RecordsPage>
  getSessionInsights(query?: { from?: number; to?: number }): Promise<SessionInsights>
  comparePeriods(query: { aFrom: number; aTo: number; bFrom: number; bTo: number }): Promise<PeriodComparison>
  getSessionTurns(query: { sessionId: string; clientId?: string }): Promise<SessionTurnsResult>
  setLimitHit(accountId: string, input?: { resetsAt?: number; reason?: string } | null): Promise<void>
  getProviderStatuses(force?: boolean): Promise<ProviderIncidentStatus[]>
  getDeviceSync(publish?: boolean): Promise<DeviceSyncOverview>
  addLedger(entry: Omit<LedgerEntry, 'id'>): Promise<LedgerEntry>
  listLedger(accountId?: string): Promise<LedgerEntry[]>
  importUsageCsv(text: string, defaultAccountId?: string): Promise<CsvImportSummary>
  importLedgerCsv(text: string): Promise<CsvImportSummary>
  importBackup(text: string): Promise<{ accounts: number; usage: number; snapshots: number; ledger: number }>
  exportUsageCsv(): Promise<string>
  exportBackup(includeSecrets: boolean): Promise<string>
  getDiagnostics(): Promise<Diagnostics>
  getPriceOverrides(): Promise<PriceOverridesFile>
  savePriceOverrides(file: PriceOverridesFile): Promise<PriceOverridesFile>
  refreshFx(force: boolean): Promise<{ rate: number; updatedAt?: number; source: 'auto' | 'manual' }>
  testWebhook(id?: string): Promise<WebhookTestResult[]>
  saveFile(filename: string, content: string): Promise<SaveFileResult>
  openExternal(url: string): void
}

declare global {
  interface Window {
    services?: PanelServices
    tokenPanelMeta?: { mode: 'utools' | 'browser'; version: string }
  }
}
