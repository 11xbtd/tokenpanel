import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AppError } from '../errors'
import { VERSION } from '../storage/defaults'
import type { QuotaWindow } from '../types'
import { toIsoTimestamp, toNumber } from '../util/json'
import { jsonRequest } from './http'
import { readDesktopKimiAccessTokens, readLocalKimiCliToken } from './kimi-local'
import { readLocalClaudeToken, readLocalCodexAuth, readLocalCopilotToken, readLocalOpenCodeGoToken } from './local-auth'
import { baseUrlOf, requireAuth, type AdapterContext, type SnapshotDraft } from './types'

function toWindow(input: {
  key: string
  label: string
  used?: number | null
  total?: number | null
  usedPct?: number | null
  unit?: string
  resetsAt?: number
}): QuotaWindow | null {
  let usedPct = input.usedPct ?? null
  if (usedPct === null && input.used !== undefined && input.used !== null && input.total && input.total > 0) {
    usedPct = (input.used / input.total) * 100
  }
  if (usedPct === null || !Number.isFinite(usedPct)) return null
  const clamped = Math.min(100, Math.max(0, usedPct))
  return {
    key: input.key,
    label: input.label,
    used: input.used ?? undefined,
    total: input.total ?? undefined,
    unit: input.unit,
    usedPct: clamped,
    remainingPct: 100 - clamped,
    resetsAt: input.resetsAt,
  }
}

function fromRemaining(
  key: string,
  label: string,
  remainingRaw: unknown,
  resetsAt?: number,
  unit?: string,
): QuotaWindow | null {
  const remaining = toNumber(remainingRaw)
  if (remaining === null) return null
  const clamped = Math.min(100, Math.max(0, remaining))
  return {
    key,
    label,
    unit,
    usedPct: 100 - clamped,
    remainingPct: clamped,
    resetsAt,
  }
}

function planDone(windows: QuotaWindow[], extras?: Record<string, string | number>, planLabel?: string): SnapshotDraft {
  return {
    status: 'ok',
    kind: 'plan',
    source: 'unofficial',
    windows,
    planLabel,
    extras: { interface: '非官方接口', ...(extras ?? {}) },
  }
}

async function zaiLike(ctx: AdapterContext, fallbackBase: string): Promise<SnapshotDraft> {
  const key = requireAuth(ctx, 'apiKey', 'API Key')
  const base = baseUrlOf(ctx, fallbackBase)
  const { data } = await jsonRequest<Record<string, any>>(ctx.fetch, {
    url: `${base}/api/monitor/usage/quota/limit`,
    headers: {
      Authorization: key,
      Accept: 'application/json',
      'Accept-Language': 'en-US,en',
    },
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  })
  const code = toNumber(data.code)
  if (code === 401 || code === 403) throw new AppError('auth', 'Key 被拒绝，请检查权限')
  if (data.success === false) throw new AppError('upstream', '接口返回失败状态')
  const payload = (data.data && typeof data.data === 'object' ? data.data : data) as Record<string, any>
  const limits = Array.isArray(payload.limits) ? payload.limits : []
  const windows: QuotaWindow[] = []
  for (const limit of limits) {
    if (!limit || typeof limit !== 'object') continue
    if (limit.type !== 'CREDIT_LIMIT' && limit.type !== 'TOKENS_LIMIT') continue
    const unit = toNumber(limit.unit)
    const count = toNumber(limit.number)
    let key = ''
    let label = ''
    if (unit === 3 && count === 5) {
      key = '5h'
      label = '5 小时'
    } else if (unit === 6 && count === 1) {
      key = 'week'
      label = '每周'
    } else {
      continue
    }
    const percentage = toNumber(limit.percentage)
    const used = toNumber(limit.currentValue) ?? toNumber(limit.used)
    const total = toNumber(limit.usage) ?? toNumber(limit.total)
    const window = toWindow({
      key,
      label,
      used,
      total,
      usedPct: percentage,
      resetsAt: toIsoTimestamp(limit.nextResetTime),
    })
    if (window) windows.push(window)
  }
  if (windows.length === 0) throw new AppError('upstream', '未返回可识别的额度窗口，接口可能已变更')
  windows.sort((a, b) => (a.key === '5h' ? -1 : 1) - (b.key === '5h' ? -1 : 1))
  const level =
    typeof payload.level === 'string'
      ? payload.level
          .replace(/_/g, ' ')
          .toLowerCase()
          .replace(/(^|\s)\w/g, (match) => match.toUpperCase())
      : undefined
  return planDone(windows, undefined, level)
}

export function glmPlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  return zaiLike(ctx, 'https://open.bigmodel.cn')
}

export function zaiPlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  return zaiLike(ctx, 'https://api.z.ai')
}

/** MiniMax 与千问 Token Plan共用 /v1/token_plan/remains 形状，仅鉴权字段与默认 Base URL 不同。 */
async function tokenPlanRemains(
  ctx: AdapterContext,
  opts: { authKey: string; authLabel: string; fallbackBase: string; planLabel: string },
): Promise<SnapshotDraft> {
  const key = requireAuth(ctx, opts.authKey, opts.authLabel)
  const base = baseUrlOf(ctx, opts.fallbackBase)
  const { data } = await jsonRequest<Record<string, any>>(ctx.fetch, {
    url: `${base}/v1/token_plan/remains`,
    headers: { Authorization: `Bearer ${key}` },
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  })
  const statusCode = toNumber(data.base_resp?.status_code)
  if (statusCode !== null && statusCode !== 0) {
    throw new AppError('upstream', String(data.base_resp?.status_msg ?? 'Token Plan 接口返回失败'))
  }
  const rows = (Array.isArray(data.model_remains) ? data.model_remains : Array.isArray(data.data?.model_remains) ? data.data.model_remains : []) as any[]
  const windows: QuotaWindow[] = []
  for (const row of rows) {
    const model = typeof row.model_name === 'string' && row.model_name && row.model_name !== 'general' ? row.model_name : undefined
    let intervalReset = toIsoTimestamp(row.end_time)
    if (!intervalReset) {
      const remains = toNumber(row.remains_time)
      if (remains !== null && remains > 0 && remains < 7 * 86_400_000) intervalReset = ctx.now + remains
    }
    let weeklyReset = toIsoTimestamp(row.weekly_end_time)
    if (!weeklyReset) {
      const remains = toNumber(row.weekly_remains_time)
      if (remains !== null && remains > 0 && remains < 30 * 86_400_000) weeklyReset = ctx.now + remains
    }

    // Coding Plan 返回的是剩余百分比，计数字段可能全为 0；百分比优先。
    const intervalByPercent = fromRemaining(
      `${model ?? 'general'}:5h`,
      model ? `${model} · 5 小时` : '5 小时',
      row.current_interval_remaining_percent,
      intervalReset,
    )
    const weeklyByPercent = fromRemaining(
      `${model ?? 'general'}:week`,
      model ? `${model} · 每周` : '每周',
      row.current_weekly_remaining_percent,
      weeklyReset,
    )

    if (intervalByPercent) windows.push(intervalByPercent)
    else {
      const total = toNumber(row.current_interval_total_count)
      const used = toNumber(row.current_interval_usage_count)
      const window = toWindow({
        key: `${model ?? 'general'}:5h`,
        label: model ? `${model} · 5 小时` : '5 小时',
        used,
        total,
        unit: '次',
        resetsAt: intervalReset,
      })
      if (window) windows.push(window)
    }

    if (weeklyByPercent) windows.push(weeklyByPercent)
    else {
      const weeklyTotal = toNumber(row.current_weekly_total_count)
      const weeklyUsed = toNumber(row.current_weekly_usage_count)
      const window = toWindow({
        key: `${model ?? 'general'}:week`,
        label: model ? `${model} · 每周` : '每周',
        used: weeklyUsed,
        total: weeklyTotal,
        unit: '次',
        resetsAt: weeklyReset,
      })
      if (window) windows.push(window)
    }
  }
  if (windows.length === 0) throw new AppError('upstream', '未返回 Token Plan 额度，字段可能已变更')
  return planDone(windows, undefined, opts.planLabel)
}

export function minimaxPlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  return tokenPlanRemains(ctx, { authKey: 'planKey', authLabel: '订阅 Key', fallbackBase: 'https://api.minimaxi.com', planLabel: 'Token Plan' })
}

export async function claudePlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  const manualToken = ctx.account.auth.oauthToken?.trim()
  const local = manualToken ? undefined : readLocalClaudeToken()
  const token = manualToken || local?.oauthToken
  if (!token) {
    throw new AppError(
      'auth',
      '未找到 Claude OAuth Token：请在本机运行 claude 登录 Claude Code（会自动读取 ~/.claude/.credentials.json）后刷新；注意 claude setup-token 令牌缺少 user:profile 权限，不能查询订阅额度。',
    )
  }
  const base = baseUrlOf(ctx, 'https://api.anthropic.com')
  let data: Record<string, any>
  try {
    ;({ data } = await jsonRequest<Record<string, any>>(ctx.fetch, {
      url: `${base}/api/oauth/usage`,
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
      },
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    }))
  } catch (error) {
    if (!manualToken && error instanceof AppError && (error.code === 'auth' || /401|403/.test(error.message))) {
      throw new AppError('auth', '本机 Claude Code 登录态已过期或被拒绝：请在终端运行 claude 重新登录后再刷新（TokenPanel 不会代刷或改写 Claude 凭证）。')
    }
    throw error
  }
  const make = (key: string, label: string, row: any): QuotaWindow | null => {
    if (!row || typeof row !== 'object') return null
    return toWindow({
      key,
      label,
      usedPct: toNumber(row.utilization),
      resetsAt: toIsoTimestamp(row.resets_at),
    })
  }
  const windows = [
    make('5h', '5 小时', data.five_hour),
    make('week', '7 天', data.seven_day),
    make('week-opus', '7 天 · Opus', data.seven_day_opus),
    make('week-sonnet', '7 天 · Sonnet', data.seven_day_sonnet),
  ].filter((window): window is QuotaWindow => window !== null)
  if (windows.length === 0) throw new AppError('upstream', '未返回 5h/7d 窗口，Token 可能已失效')
  return planDone(windows)
}

export async function codexPlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  let token: string | undefined = ctx.account.auth.oauthToken?.trim()
  let accountId: string | undefined = ctx.account.auth.accountId?.trim()
  if (!token || !accountId) {
    const local = readLocalCodexAuth()
    if (local) {
      token = token || local.oauthToken
      accountId = accountId || local.accountId
    }
  }
  if (!token) {
    throw new AppError(
      'auth',
      '未找到 Codex 登录态：请先在终端运行 codex login（选择 ChatGPT 账号登录），完成后直接刷新即可自动读取 ~/.codex/auth.json；也可手动填写 OAuth Token。',
    )
  }
  const base = baseUrlOf(ctx, 'https://chatgpt.com')
  let data: Record<string, any>
  try {
    ;({ data } = await jsonRequest<Record<string, any>>(ctx.fetch, {
      url: `${base}/backend-api/wham/usage`,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {}),
        Accept: 'application/json',
      },
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    }))
  } catch (error) {
    if (!ctx.account.auth.oauthToken?.trim() && error instanceof AppError && (error.code === 'auth' || /401|403/.test(error.message))) {
      throw new AppError('auth', '本机 Codex 登录态已过期或被拒绝：请在终端运行 codex login 重新登录后再刷新（TokenPanel 不会代刷或改写 auth.json）。')
    }
    throw error
  }
  const labelFor = (seconds: number | null): string => {
    if (seconds === 18_000) return '5 小时'
    if (seconds === 604_800) return '7 天'
    if (seconds && seconds % 3600 === 0) return `${seconds / 3600} 小时`
    if (seconds) return `${Math.round(seconds / 60)} 分钟`
    return '窗口'
  }
  const make = (key: string, row: any): QuotaWindow | null => {
    if (!row || typeof row !== 'object') return null
    const seconds = toNumber(row.limit_window_seconds)
    const reset = toNumber(row.reset_at)
    return toWindow({
      key,
      label: labelFor(seconds),
      usedPct: toNumber(row.used_percent) ?? toNumber(row.usedPercent),
      resetsAt: reset !== null ? (reset < 1_000_000_000_000 ? reset * 1000 : reset) : undefined,
    })
  }
  const primary = make('primary', data.rate_limit?.primary_window)
  const secondary = make('secondary', data.rate_limit?.secondary_window)
  const windows = [primary, secondary].filter((window): window is QuotaWindow => window !== null)
  if (windows.length === 0) throw new AppError('upstream', '未返回额度窗口，登录态可能已失效')
  const credits = toNumber(data.credits?.remaining) ?? toNumber(data.credits)
  return planDone(
    windows,
    {
      ...(typeof data.plan_type === 'string' ? { plan: data.plan_type } : {}),
      ...(credits !== null ? { credits } : {}),
    },
    typeof data.plan_type === 'string' ? data.plan_type : undefined,
  )
}

function kimiIdentityHeaders(accountId: string): Record<string, string> {
  let deviceId = ''
  try {
    const home = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code')
    deviceId = readFileSync(path.join(home, 'device_id'), 'utf8').trim()
  } catch {
    deviceId = ''
  }
  if (!deviceId) {
    const hex = createHash('sha256').update(`tokenpanel:${accountId}`).digest('hex')
    deviceId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  }
  const ascii = (value: string) => value.replace(/[^\x20-\x7E]/g, '').trim() || 'unknown'
  return {
    'User-Agent': `TokenPanel/${VERSION}`,
    'X-Msh-Platform': 'kimi_code_cli',
    'X-Msh-Version': '0.1.0',
    'X-Msh-Device-Name': ascii(os.hostname()),
    'X-Msh-Device-Model': ascii(`${os.type()} ${os.release()} ${os.arch()}`),
    'X-Msh-Os-Version': ascii(os.release()),
    'X-Msh-Device-Id': deviceId,
  }
}

/** 支持粘贴整段 Cookie（含 kimi-auth=...）或裸 JWT / kimi-auth: xxx。 */
function extractKimiWebToken(raw: string): string {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '')
  const fromCookie = cleaned.match(/kimi-auth=([A-Za-z0-9._\-+=/]+)/i)?.[1] ?? cleaned.match(/kimi-auth:\s*([A-Za-z0-9._\-+=/]+)/i)?.[1]
  const candidate = fromCookie ?? cleaned.replace(/^Bearer\s+/i, '').trim()
  if (!candidate || candidate.length < 20) {
    throw new AppError('auth', 'Kimi 网页 Token 格式不正确：请复制 kimi.com 的 kimi-auth Cookie 值（JWT）')
  }
  return candidate
}

function decodeKimiJwtPayload(jwt: string): Record<string, unknown> {
  try {
    const part = jwt.split('.')[1]
    if (!part) return {}
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}

function kimiWindowFromDetail(key: string, label: string, detail: any): QuotaWindow | null {
  if (!detail || typeof detail !== 'object') return null
  const limit = toNumber(detail.limit)
  if (limit === null || limit <= 0) return null
  const remaining = toNumber(detail.remaining)
  const used = toNumber(detail.used) ?? Math.max(0, limit - (remaining ?? limit))
  const usedPct = Math.min(100, Math.max(0, (used / limit) * 100))
  return {
    key,
    label,
    usedPct,
    remainingPct: 100 - usedPct,
    resetsAt: toIsoTimestamp(detail.resetTime ?? detail.reset_at ?? detail.resetAt ?? detail.reset_time),
  }
}

function kimiWindowLabel(duration: unknown, timeUnit: unknown): string {
  let value = toNumber(duration)
  if (value === null || typeof timeUnit !== 'string') return '窗口'
  let unit = timeUnit.toLowerCase().replace(/^time_unit_/, '').replace(/s$/, '')
  if (unit === 'minute' && value >= 60 && value % 60 === 0) {
    value /= 60
    unit = 'hour'
  }
  if (unit === 'hour') return `${value} 小时`
  if (unit === 'day') return value === 7 ? '每周' : `${value} 天`
  if (unit === 'week') return '每周'
  if (unit === 'month') return '每月'
  return `${value} ${unit}`
}

/**
 * 用网页登录态 kimi-auth 查 Kimi 会员额度（不需要 Code API Key）：
 * - GetUsages(FEATURE_CODING)：Code 周额度与 5h 频限窗口（若套餐含 Code 权益）；
 * - GetSubscriptionStats：subscriptionBalance.amountUsedRatio 给出会员月度共享池（Go 最低档没有 Code 池也能拿到）；
 * - GetSubscription：当前生效套餐名。
 */
async function fetchKimiWebPlan(ctx: AdapterContext, rawToken: string): Promise<SnapshotDraft> {
  const token = extractKimiWebToken(rawToken)
  const apiBase = baseUrlOf(ctx, 'https://api.kimi.com')
  const isIntl = /\.kimi\.ai(?::|\/|$)/i.test(apiBase)
  const webBase = isIntl ? 'https://www.kimi.ai' : 'https://www.kimi.com'
  const payload = decodeKimiJwtPayload(token)
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    Cookie: `kimi-auth=${token}`,
    Origin: webBase,
    Referer: `${webBase}/code/console`,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    'connect-protocol-version': '1',
    'x-language': 'zh-CN',
    'x-msh-platform': 'web',
    'r-timezone': tz,
    ...(typeof payload.device_id === 'string' ? { 'x-msh-device-id': payload.device_id } : {}),
    ...(typeof payload.ssid === 'string' ? { 'x-msh-session-id': payload.ssid } : {}),
    ...(typeof payload.sub === 'string' ? { 'x-traffic-id': payload.sub } : {}),
  }
  const post = (endpoint: string, body: Record<string, unknown>) =>
    jsonRequest<Record<string, any>>(ctx.fetch, {
      url: `${webBase}/apiv2/${endpoint}`,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      timeoutMs: Math.min(ctx.timeoutMs || 12_000, 8_000),
      retry: 0,
      signal: ctx.signal,
    }).then((res) => res.data)

  const [codingRes, statsRes, planRes] = await Promise.allSettled([
    post('kimi.gateway.billing.v1.BillingService/GetUsages', { scope: ['FEATURE_CODING'] }),
    post('kimi.gateway.membership.v2.MembershipService/GetSubscriptionStats', {}),
    post('kimi.gateway.membership.v2.MembershipService/GetSubscription', {}),
  ])

  const windows: QuotaWindow[] = []
  const addWindow = (win: QuotaWindow | null) => {
    if (win && !windows.some((item) => item.key === win.key)) windows.push(win)
  }

  if (codingRes.status === 'fulfilled') {
    const usages = Array.isArray(codingRes.value?.usages) ? codingRes.value.usages : []
    const coding = usages.find((item: any) => item?.scope === 'FEATURE_CODING') ?? usages[0]
    if (coding) {
      addWindow(kimiWindowFromDetail('week', '每周', coding.detail))
      const limits = Array.isArray(coding.limits) ? coding.limits : []
      limits.forEach((limit: any, index: number) => {
        const label = kimiWindowLabel(limit?.window?.duration, limit?.window?.timeUnit)
        addWindow(kimiWindowFromDetail(`limit:${index}`, label, limit?.detail))
      })
    }
  }

  // 月度共享池多来源兜底：GetSubscriptionStats.subscriptionBalance → GetSubscription.balances → GetUsages.totalQuota。
  const planData = planRes.status === 'fulfilled' ? planRes.value ?? {} : {}
  const sub = planData.subscription
  const subExpire = toIsoTimestamp(sub?.currentEndTime) ?? toIsoTimestamp(sub?.nextBillingTime)
  let monthlyWindow: QuotaWindow | undefined

  const balanceFromStats = statsRes.status === 'fulfilled' ? statsRes.value?.subscriptionBalance : undefined
  const balanceFromPlan = Array.isArray(planData.balances)
    ? planData.balances.find((item: any) => (item?.feature == null || item.feature === 'FEATURE_OMNI') && (item?.type == null || item.type === 'SUBSCRIPTION'))
    : undefined
  for (const candidate of [balanceFromStats, balanceFromPlan]) {
    const ratio = toNumber(candidate?.amountUsedRatio)
    if (
      (candidate?.feature == null || candidate.feature === 'FEATURE_OMNI') &&
      (candidate?.type == null || candidate.type === 'SUBSCRIPTION') &&
      ratio !== null &&
      Number.isFinite(ratio)
    ) {
      const usedPct = Math.min(100, Math.max(0, ratio * 100))
      monthlyWindow = {
        key: 'monthly',
        label: '每月（共享）',
        usedPct,
        remainingPct: 100 - usedPct,
        resetsAt: toIsoTimestamp(candidate?.expireTime) ?? subExpire,
      }
      break
    }
  }
  if (!monthlyWindow && codingRes.status === 'fulfilled') {
    const totalQuota = codingRes.value?.totalQuota
    const limit = toNumber(totalQuota?.limit)
    const used = toNumber(totalQuota?.used)
    const remaining = toNumber(totalQuota?.remaining)
    if (limit !== null && limit > 0 && (used !== null || remaining !== null)) {
      const usedPct = Math.min(100, Math.max(0, used !== null ? (used / limit) * 100 : limit - (remaining ?? limit)))
      monthlyWindow = { key: 'monthly', label: '每月（共享）', usedPct, remainingPct: 100 - usedPct, resetsAt: subExpire }
    }
  }
  if (monthlyWindow) windows.push(monthlyWindow)

  if (statsRes.status === 'fulfilled') {
    const codeWeek = statsRes.value?.ratelimitCode7d
    const weekRatio = toNumber(codeWeek?.ratio)
    if (codeWeek?.enabled !== false && weekRatio !== null && Number.isFinite(weekRatio)) {
      const usedPct = Math.min(100, Math.max(0, weekRatio * 100))
      const resetsAt = toIsoTimestamp(codeWeek.resetTime)
      const dup = windows.find(
        (item) =>
          item.label === '每周' &&
          Math.abs((item.remainingPct ?? 0) - (100 - usedPct)) <= 1 &&
          item.resetsAt !== undefined &&
          resetsAt !== undefined &&
          Math.abs(item.resetsAt - resetsAt) <= 5 * 60_000,
      )
      if (!dup) windows.push({ key: 'code-7d', label: 'Code 7 天', usedPct, remainingPct: 100 - usedPct, resetsAt })
    }
  }

  let planTitle: string | undefined
  const title = typeof sub?.goods?.title === 'string' ? sub.goods.title.trim() : ''
  if (title && (sub?.active === true || sub?.status === 'SUBSCRIPTION_STATUS_ACTIVE')) planTitle = title

  if (windows.length === 0) {
    const authFailed = [codingRes, statsRes, planRes].some(
      (item) => item.status === 'rejected' && item.reason instanceof AppError && item.reason.code === 'auth',
    )
    if (authFailed) throw new AppError('auth', 'Kimi 网页登录态（kimi-auth / 桌面版 Token）无效或已过期，请保持 Kimi 桌面版在线或重新登录 kimi.com 后重试')
    const firstErr = [codingRes, statsRes].find((item) => item.status === 'rejected') as PromiseRejectedResult | undefined
    if (firstErr) throw firstErr.reason instanceof Error ? firstErr.reason : new AppError('upstream', String(firstErr.reason))
    throw new AppError('upstream', '未在网页接口中解析到 Kimi 会员或 Code 额度窗口')
  }

  return planDone(windows, { interface: '网页会员接口', ...(subExpire ? { planExpiresAt: subExpire } : {}) }, planTitle)
}

export async function kimiCodePlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  const apiKey = ctx.account.auth.apiKey?.trim()
  const cliToken = ctx.account.auth.accessToken?.trim()
  const webToken = ctx.account.auth.webToken?.trim()

  if (apiKey || cliToken) {
    const draft = await fetchKimiCodeApiUsage(ctx, apiKey || cliToken!, Boolean(apiKey))
    // 可选：用户同时填了网页 Token 时，补齐 API 未返回的会员月度共享池与到期时间。
    if (webToken) {
      try {
        const webDraft = await fetchKimiWebPlan(ctx, webToken)
        const monthly = webDraft.windows?.find((item) => item.label === '每月（共享）' || item.label === '每月')
        const windows = [...(draft.windows ?? [])]
        if (monthly && !windows.some((item) => item.label === '每月（共享）' || item.label === '每月')) windows.push(monthly)
        return { ...draft, windows, extras: { ...(draft.extras ?? {}), ...(webDraft.extras?.planExpiresAt ? { planExpiresAt: webDraft.extras.planExpiresAt } : {}) } }
      } catch {
        // 网页增强失败不影响 Code API 结果
      }
    }
    return draft
  }

  if (webToken) return fetchKimiWebPlan(ctx, webToken)

  // 三种都未填：优先自动只读读取本机 Kimi 桌面版最新 access token（走网页会员接口，Go 最低档也能用），其次 Kimi CLI 登录态。
  const desktopTokens = readDesktopKimiAccessTokens()
  for (const candidate of desktopTokens.slice(0, 3)) {
    try {
      return await fetchKimiWebPlan(ctx, candidate)
    } catch {
      // 过期竞争时尝试下一份候选 token
    }
  }
  const localToken = readLocalKimiCliToken()
  if (localToken) return fetchKimiCodeApiUsage(ctx, localToken, false)
  throw new AppError(
    'auth',
    '自动模式未找到有效的 Kimi 桌面版 / Kimi CLI 登录态：请打开并登录 Kimi 桌面版后点刷新（会自动读取桌面版最新登录 token，无需 API Key）；或在网页登录 kimi.com 后填「Kimi 网页 kimi-auth Token」。',
  )
}

async function fetchKimiCodeApiUsage(ctx: AdapterContext, token: string, isApiKey: boolean): Promise<SnapshotDraft> {
  const apiKey = isApiKey ? token : undefined
  const base = baseUrlOf(ctx, 'https://api.kimi.com')
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  }
  // 订阅 API Key 只需 Bearer；CLI 登录态还要补 X-Msh-* 设备头。
  if (!apiKey) Object.assign(headers, kimiIdentityHeaders(ctx.account.id))
  const { data } = await jsonRequest<Record<string, any>>(ctx.fetch, {
    url: `${base}/coding/v1/usages`,
    headers,
    timeoutMs: ctx.timeoutMs,
    signal: ctx.signal,
  })
  const windowFrom = (key: string, label: string, detail: any): QuotaWindow | null => {
    // 只保留原有接口注释说明：Kimi 未公开 limit/remaining 单位，只展示百分比。
    return kimiWindowFromDetail(key, label, detail)
  }
  const labelFor = kimiWindowLabel
  const windows: QuotaWindow[] = []
  const weekly = windowFrom('week', '每周', data.usage)
  if (weekly) windows.push(weekly)
  for (const limit of Array.isArray(data.limits) ? data.limits : []) {
    const label = labelFor(limit?.window?.duration, limit?.window?.timeUnit)
    const window = windowFrom(`limit:${windows.length}`, label, limit?.detail)
    if (window) windows.push(window)
  }

  // 新版响应把 5h/7d/月额度放在 usages 池里，只有 used_ratio。
  const pools = data.usages && typeof data.usages === 'object' ? data.usages : undefined
  if (pools) {
    const defs = [
      ['limit_5h', '5 小时'],
      ['limit_7d', '每周'],
      ['limit_month_total', '每月（共享）'],
    ] as const
    for (const [key, label] of defs) {
      if (windows.some((window) => window.label === label)) continue
      const pool = (pools as Record<string, any>)[key]
      if (!pool || typeof pool !== 'object') continue
      const ratio = toNumber(pool.used_ratio)
      if (ratio === null) continue
      const usedPct = Math.min(100, Math.max(0, ratio <= 1 ? ratio * 100 : ratio))
      windows.push({
        key: `pool:${key}`,
        label,
        usedPct,
        remainingPct: 100 - usedPct,
        resetsAt: toIsoTimestamp(pool.reset_time ?? pool.resetTime),
      })
    }
  }

  if (windows.length === 0) throw new AppError('upstream', '未返回额度窗口，请检查 Key 或登录态')
  const rawLevel: string = typeof data.user?.membership?.level === 'string' ? data.user.membership.level : ''
  const level =
    rawLevel && !/UNSPECIFIED/i.test(rawLevel)
      ? rawLevel
          .replace(/^LEVEL_/i, '')
          .toLowerCase()
          .replace(/(^|\s)\w/g, (match: string) => match.toUpperCase())
      : undefined
  return planDone(windows, undefined, level)
}

/**
 * OpenCode Go 的额度接口：GET /zen/go/v1/usage，用 OpenCode Console 的 API Key 认证。
 * Go 是订阅制（Go / Go Plus / Go Teams），额度按模型的月度金额折算成三个窗口：
 * 5 小时 = 月额度的 20%、每周 = 50%、每月 = 100%。
 * 官方没有公开这个接口（文档只说"可以在控制台查看用量"），字段名按开源实现（CodexBar）
 * 做了多形状兼容：既认 usage.rolling.percent，也认 rollingUsage.usagePercent；
 * 有 used/limit 绝对值时优先用绝对值算百分比。
 */
const GO_WINDOW_SPECS = [
  { key: '5h', label: '5 小时', aliases: ['rolling', 'rollingUsage', 'fiveHour', 'five_hour'] },
  { key: 'week', label: '每周', aliases: ['weekly', 'weeklyUsage', 'sevenDay', 'seven_day'] },
  { key: 'month', label: '每月', aliases: ['monthly', 'monthlyUsage', 'month'] },
]
const GO_PERCENT_FIELDS = ['percent', 'usagePercent', 'usedPercent', 'used_percent', 'usedPct']
const GO_USED_FIELDS = ['used', 'usedMicroCents', 'currentValue', 'used_value']
const GO_LIMIT_FIELDS = ['limit', 'limitMicroCents', 'total', 'quota', 'totalMicroCents']
const GO_RESET_IN_SEC_FIELDS = ['resetInSec', 'resetsInSec', 'reset_in_sec']
const GO_RESET_AT_FIELDS = ['resetsAt', 'resetAt', 'resetTime', 'reset_time', 'resets_at']

/** 在 data、data.usage 两层里按别名找字段；别名顺序即优先级。 */
function goField(data: Record<string, any>, aliases: string[], fields: string[]): unknown {
  for (const alias of aliases) {
    const containers: any[] = []
    const usage = data?.usage
    if (usage && typeof usage === 'object' && usage[alias] && typeof usage[alias] === 'object') {
      containers.push(usage[alias])
    }
    if (data?.[alias] && typeof data[alias] === 'object') containers.push(data[alias])
    for (const container of containers) {
      for (const field of fields) {
        const value = container[field]
        if (value !== undefined && value !== null) return value
      }
    }
  }
  return undefined
}

export async function openCodeGoPlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  const manualKey = ctx.account.auth.apiKey?.trim()
  let key: string | undefined = manualKey
  if (!key) {
    try {
      key = await readLocalOpenCodeGoToken()
    } catch (error) {
      throw new AppError('auth', `${error instanceof Error ? error.message : String(error)}（也可在下方手动填写 OpenCode Console API Key）`)
    }
  }
  if (!key) {
    throw new AppError(
      'auth',
      '未找到 OpenCode Go 凭证：请在本机用 opencode 登录 OpenCode / Go 订阅（会自动读取本地登录态）后刷新，或手动填写 Console API Key。',
    )
  }
  const base = baseUrlOf(ctx, 'https://opencode.ai')
  let data: Record<string, any>
  try {
    const response = await jsonRequest<Record<string, any>>(ctx.fetch, {
      url: `${base}/zen/go/v1/usage`,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    })
    data = response.data
  } catch (error) {
    if (error instanceof AppError && error.code === 'auth') {
      const message = manualKey
        ? 'Key 被拒绝：请用 OpenCode Console 里 Go 订阅的 API Key'
        : '本机 OpenCode 登录凭证被拒绝：请在终端运行 opencode 重新登录后再刷新（不会自动改写 OpenCode 凭证）'
      throw new AppError('auth', message, 401, error.detail)
    }
    throw error
  }
  const windows: QuotaWindow[] = []
  for (const spec of GO_WINDOW_SPECS) {
    const percent = toNumber(goField(data, spec.aliases, GO_PERCENT_FIELDS))
    const used = toNumber(goField(data, spec.aliases, GO_USED_FIELDS))
    const limit = toNumber(goField(data, spec.aliases, GO_LIMIT_FIELDS))
    // 绝对值优先：百分比字段的单位在不同版本间变过，used/limit 不会。
    let usedPct: number | null = null
    if (used !== null && limit !== null && limit > 0) usedPct = (used / limit) * 100
    else if (percent !== null) usedPct = percent
    if (usedPct === null || !Number.isFinite(usedPct)) continue
    const clamped = Math.min(100, Math.max(0, usedPct))
    const resetInSec = toNumber(goField(data, spec.aliases, GO_RESET_IN_SEC_FIELDS))
    const resetAt = toIsoTimestamp(goField(data, spec.aliases, GO_RESET_AT_FIELDS))
    windows.push({
      key: spec.key,
      label: spec.label,
      usedPct: clamped,
      remainingPct: 100 - clamped,
      resetsAt: resetInSec !== null && resetInSec > 0 ? ctx.now + resetInSec * 1000 : resetAt,
    })
  }
  if (windows.length === 0) {
    throw new AppError('upstream', '未返回额度窗口，接口可能已变更，或这个 Key 不是 Go 订阅的 Key')
  }
  const planRaw = data.plan ?? data.planType ?? data.plan_type ?? data.tier ?? data.subscription?.plan
  const planLabel = typeof planRaw === 'string' && planRaw.trim() ? planRaw.trim() : undefined
  return planDone(windows, undefined, planLabel)
}


/** GitHub Copilot 内部订阅额度接口（与 CodexBar 同一套请求头与 token 头格式）。 */
export async function copilotPlan(ctx: AdapterContext): Promise<SnapshotDraft> {
  const manualToken = ctx.account.auth.oauthToken?.trim()
  const token = manualToken || (await readLocalCopilotToken())
  if (!token) {
    throw new AppError(
      'auth',
      '未找到 GitHub Token：请先在终端运行 gh auth login 登录 GitHub CLI，完成后直接刷新即可自动读取本机登录 token；也可手动填入 GitHub Token。',
    )
  }
  const base = baseUrlOf(ctx, 'https://api.github.com')
  let data: Record<string, any>
  try {
    ;({ data } = await jsonRequest<Record<string, any>>(ctx.fetch, {
      url: `${base}/copilot_internal/user`,
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/json',
        'Editor-Version': 'vscode/1.96.2',
        'Editor-Plugin-Version': 'copilot-chat/0.26.7',
        'User-Agent': 'GitHubCopilotChat/0.26.7',
        'X-Github-Api-Version': '2025-04-01',
      },
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    }))
  } catch (error) {
    if (error instanceof AppError && error.code === 'auth') {
      throw new AppError('auth', 'GitHub Token 被 Copilot 接口拒绝：请确认 Token 有效且所属账号有 Copilot 订阅，或运行 gh auth login 重新登录。', 401, error.detail)
    }
    throw error
  }

  const accessType = typeof data.access_type_sku === 'string' ? data.access_type_sku : undefined
  if (accessType === 'subscription_ended') throw new AppError('upstream', '该账号的 Copilot 订阅已结束（subscription_ended）')

  const snapshots = data.quota_snapshots ?? data.quotaSnapshots ?? {}
  const resetRaw = data.quota_reset_date ?? data.quotaResetDate
  const resetMs = toIsoTimestamp(resetRaw)
  const fromSnapshot = (key: string, label: string, row: any): QuotaWindow | null => {
    if (!row || typeof row !== 'object' || row.unlimited === true) return null
    const remaining = toNumber(row.percent_remaining ?? row.percentRemaining)
    if (remaining === null) return null
    return fromRemaining(key, label, remaining, resetMs)
  }
  const windows = [
    fromSnapshot('premium', '高级请求（月）', snapshots.premium_interactions ?? snapshots.premiumInteractions),
    fromSnapshot('chat', 'Chat（月）', snapshots.chat),
  ].filter((window): window is QuotaWindow => window !== null)

  if (windows.length === 0) {
    if (accessType === 'no_access' || !accessType) {
      throw new AppError(
        'auth',
        `该 GitHub 账号当前没有可用的 Copilot 订阅额度（access_type_sku: ${accessType ?? '未返回'}）：请确认 gh auth login 登录的是开通了 Copilot Pro / Pro+ 的账号（订阅席位已激活）。`,
      )
    }
    throw new AppError('upstream', '未返回 Copilot 高级请求 / Chat 额度窗口，接口字段可能已变更或订阅未含月度额度')
  }

  const rawPlan = typeof data.copilot_plan === 'string' ? data.copilot_plan : typeof data.copilotPlan === 'string' ? data.copilotPlan : undefined
  const planLabel = rawPlan
    ? rawPlan
        .split(/[_\s]+/)
        .filter(Boolean)
        .map((word) => word[0].toUpperCase() + word.slice(1))
        .join(' ')
    : undefined
  return planDone(windows, { interface: 'copilot_internal/user' }, planLabel)
}
