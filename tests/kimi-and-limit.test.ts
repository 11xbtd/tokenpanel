import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { kimiCodePlan } from '../src/core/adapters/plans'
import { readDesktopKimiAccessTokens } from '../src/core/adapters/kimi-local'
import type { AdapterContext } from '../src/core/adapters/types'
import { Pricing } from '../src/core/pricing/pricing'
import { TokenPanelApp } from '../src/core/services/app'
import type { Account, QuotaWindow } from '../src/core/types'

function ctx(providerId: string, auth: Record<string, string>, fetchImpl: typeof fetch): AdapterContext {
  const account = {
    id: 'acc-kimi',
    providerId,
    label: 'Kimi',
    enabled: true,
    createdAt: 0,
    auth,
    authMasked: {},
    options: {},
  } as unknown as Account
  return {
    account,
    fetch: fetchImpl,
    now: Date.now(),
    timeoutMs: 5000,
    quotaPerUnit: 500_000,
    pricing: new Pricing({ updatedAt: 0, models: {} }, 7.2),
  }
}

function makeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const sig = Buffer.from('s'.repeat(32)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.${sig}`
}

let dir = ''

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenpanel-kimi-'))
})

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('Kimi 无 API Key 额度获取', () => {
  it('最低档 Go（无 Code 池）：用网页 kimi-auth Cookie 查到每月共享池与套餐名', async () => {
    const token = makeJwt({ sub: 'u1', device_id: 'dev-1', ssid: 'sess-1' })
    const seenUrls: string[] = []
    let cookieHeader = ''
    let connectVersion = ''
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      seenUrls.push(url)
      const headers = (init?.headers ?? {}) as Record<string, string>
      cookieHeader = headers.Cookie ?? ''
      connectVersion = headers['connect-protocol-version'] ?? ''
      if (url.includes('GetUsages')) {
        return new Response(JSON.stringify({ usages: [] }), { status: 200 })
      }
      if (url.includes('GetSubscriptionStats')) {
        return new Response(
          JSON.stringify({
            subscriptionBalance: { feature: 'FEATURE_OMNI', type: 'SUBSCRIPTION', amountUsedRatio: 0.35, kimiCodeUsedRatio: 0, expireTime: '2027-01-20T00:00:00.000Z' },
          }),
          { status: 200 },
        )
      }
      if (url.includes('GetSubscription')) {
        return new Response(JSON.stringify({ subscription: { active: true, status: 'SUBSCRIPTION_STATUS_ACTIVE', goods: { title: 'Kimi Go' } } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const result = await kimiCodePlan(ctx('kimi-code-plan', { webToken: `kimi-auth=${token}; other=x` }, fakeFetch))
    expect(result.planLabel).toBe('Kimi Go')
    expect(result.windows).toHaveLength(1)
    expect(result.windows?.[0]).toMatchObject({ label: '每月（共享）', remainingPct: 65, usedPct: 35 })
    expect(seenUrls.some((url) => url.includes('BillingService/GetUsages'))).toBe(true)
    expect(cookieHeader).toContain(`kimi-auth=${token}`)
    expect(connectVersion).toBe('1')
  })

  it('Plus 及以上网页 Token：同时解析 Code 周额度与 5h 窗口并补月度共享池', async () => {
    const token = makeJwt({ sub: 'u1' })
    const fakeFetch = (async (url: string) => {
      if (url.includes('GetUsages')) {
        return new Response(
          JSON.stringify({
            usages: [
              {
                scope: 'FEATURE_CODING',
                detail: { limit: '1000', used: '200', remaining: '800', resetTime: '2027-01-01T00:00:00Z' },
                limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '200', used: '50', remaining: '150' } }],
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (url.includes('GetSubscriptionStats')) {
        return new Response(JSON.stringify({ subscriptionBalance: { amountUsedRatio: 0.4, expireTime: '2027-01-15T00:00:00Z' } }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const result = await kimiCodePlan(ctx('kimi-code-plan', { webToken: token }, fakeFetch))
    expect(result.windows?.map((w: QuotaWindow) => w.label)).toEqual(['每周', '5 小时', '每月（共享）'])
    expect(result.windows?.[2].remainingPct).toBe(60)
  })

  it('网页 Token 全部 401 时抛出明确的 auth 错误', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ message: 'unauthorized' }), { status: 401 })) as typeof fetch
    await expect(kimiCodePlan(ctx('kimi-code-plan', { webToken: makeJwt({}) }, fakeFetch))).rejects.toMatchObject({ code: 'auth' })
  })

  it('三种凭证留空时自动只读复用本机未过期的 Kimi CLI access_token；过期时给出可操作指引', async () => {
    const home = path.join(dir, 'kimi-home')
    const emptyLevelDb = path.join(dir, 'empty-leveldb')
    await fs.mkdir(path.join(home, 'credentials'), { recursive: true })
    await fs.mkdir(emptyLevelDb, { recursive: true })
    await fs.writeFile(path.join(home, 'device_id'), 'device-local-1', 'utf8')
    const prevHome = process.env.KIMI_CODE_HOME
    const prevDb = process.env.KIMI_DESKTOP_LEVELDB
    process.env.KIMI_CODE_HOME = home
    process.env.KIMI_DESKTOP_LEVELDB = emptyLevelDb
    try {
      await fs.writeFile(
        path.join(home, 'credentials', 'kimi-code.json'),
        JSON.stringify({ access_token: 'local-at-fresh', expires_at: Math.floor(Date.now() / 1000) + 600 }),
        'utf8',
      )
      let seenAuth = ''
      let seenMsh = ''
      const okFetch = (async (url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenAuth = headers.Authorization ?? ''
        seenMsh = headers['X-Msh-Platform'] ?? ''
        return new Response(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.2 } } }), { status: 200 })
      }) as typeof fetch
      const result = await kimiCodePlan(ctx('kimi-code-plan', {}, okFetch))
      expect(result.windows?.[0]?.remainingPct).toBe(80)
      expect(seenAuth).toBe('Bearer local-at-fresh')
      expect(seenMsh).toBe('kimi_code_cli')

      // 过期 token 不复用
      await fs.writeFile(
        path.join(home, 'credentials', 'kimi-code.json'),
        JSON.stringify({ access_token: 'expired-token', expires_at: Math.floor(Date.now() / 1000) - 10 }),
        'utf8',
      )
      await expect(kimiCodePlan(ctx('kimi-code-plan', {}, okFetch))).rejects.toThrow(/kimi-auth|本机 Kimi CLI/)
    } finally {
      if (prevHome === undefined) delete process.env.KIMI_CODE_HOME
      else process.env.KIMI_CODE_HOME = prevHome
      if (prevDb === undefined) delete process.env.KIMI_DESKTOP_LEVELDB
      else process.env.KIMI_DESKTOP_LEVELDB = prevDb
    }
  })

  it('桌面版 Local Storage 扫描严格挑未过期 access token，自动模式可直接跑通 Go 档 totalQuota 兜底与到期同步', async () => {
    const dbDir = path.join(dir, 'leveldb')
    await fs.mkdir(dbDir, { recursive: true })
    const nowSec = Math.floor(Date.now() / 1000)
    const refreshJwt = makeJwt({ typ: 'refresh', exp: nowSec + 90 * 86400, app_id: 'kimi' })
    const expiredJwt = makeJwt({ typ: 'access', exp: nowSec - 3600, app_id: 'kimi' })
    const accessJwt = makeJwt({ typ: 'access', exp: nowSec + 600, app_id: 'kimi' })
    await fs.writeFile(path.join(dbDir, '000001.log'), `prefix\x00${refreshJwt}\x01${expiredJwt}\x00${accessJwt}\x00`, 'latin1')

    const prevDb = process.env.KIMI_DESKTOP_LEVELDB
    const prevHome = process.env.KIMI_CODE_HOME
    process.env.KIMI_DESKTOP_LEVELDB = dbDir
    process.env.KIMI_CODE_HOME = path.join(dir, 'no-cli')
    try {
      expect(readDesktopKimiAccessTokens()).toEqual([accessJwt])

      // 先测 totalQuota 兜底（stats 接口 500 失败也能出月度池）
      const quotaFallbackFetch = (async (url: string) => {
        if (url.includes('GetUsages')) return new Response(JSON.stringify({ totalQuota: { limit: '100', used: '22', remaining: '78' } }), { status: 200 })
        if (url.includes('GetSubscriptionStats')) return new Response('server error', { status: 500 })
        if (url.includes('GetSubscription')) {
          return new Response(
            JSON.stringify({ subscription: { active: true, status: 'SUBSCRIPTION_STATUS_ACTIVE', goods: { title: 'Go' }, currentEndTime: '2027-01-22T00:00:00.000Z' } }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      }) as typeof fetch
      const viaFallback = await kimiCodePlan(ctx('kimi-code-plan', {}, quotaFallbackFetch))
      expect(viaFallback.planLabel).toBe('Go')
      expect(viaFallback.windows?.[0]).toMatchObject({ label: '每月（共享）', remainingPct: 78 })
      expect(typeof viaFallback.extras?.planExpiresAt).toBe('number')

      // 自动模式从桌面存储拿到 access token 直接拉通 stats 月度池
      const statsFetch = (async (url: string) => {
        if (url.includes('GetUsages')) return new Response(JSON.stringify({ totalQuota: { limit: '100', used: '22', remaining: '78' } }), { status: 200 })
        if (url.includes('GetSubscriptionStats')) {
          return new Response(JSON.stringify({ subscriptionBalance: { feature: 'FEATURE_OMNI', type: 'SUBSCRIPTION', amountUsedRatio: 0.2261, expireTime: '2027-01-22T00:00:00Z' } }), { status: 200 })
        }
        return new Response(JSON.stringify({ subscription: { active: true, goods: { title: 'Go' } } }), { status: 200 })
      }) as typeof fetch
      const autoResult = await kimiCodePlan(ctx('kimi-code-plan', {}, statsFetch))
      expect(autoResult.planLabel).toBe('Go')
      expect(autoResult.windows?.[0]?.remainingPct).toBeCloseTo(77.39, 1)
    } finally {
      if (prevDb === undefined) delete process.env.KIMI_DESKTOP_LEVELDB
      else process.env.KIMI_DESKTOP_LEVELDB = prevDb
      if (prevHome === undefined) delete process.env.KIMI_CODE_HOME
      else process.env.KIMI_CODE_HOME = prevHome
    }
  })
})

describe('自动识别 429 限流与恢复', () => {
  it('接口返回 429 自动写入 auto limitHit，恢复成功刷新后自动清除', async () => {
    let limited = true
    const glmOk = {
      code: 200,
      success: true,
      data: { level: 'coding_pro', limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 20 }] },
    }
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('open.bigmodel.cn/api/monitor/usage/quota/limit')) {
        if (limited) return new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }), { status: 429 })
        return new Response(JSON.stringify(glmOk), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }) as typeof fetch

    const app = await TokenPanelApp.create({ dataDir: dir, mode: 'browser', version: 'test', fetchImpl: fakeFetch, enableLocalLogs: false })
    const account = await app.saveAccount({ providerId: 'glm-plan', label: 'GLM', auth: { apiKey: 'k' } })
    await app.refreshAll(true)
    const marked = (await app.getOverview(30)).accounts.find((item) => item.accountId === account.id)
    expect(marked?.decision?.limitHit?.auto).toBe(true)
    expect(marked?.decision?.usableNow).toBe(false)

    limited = false
    await app.refreshAccount(account.id)
    const recovered = await TokenPanelApp.create({ dataDir: dir, mode: 'browser', version: 'test', fetchImpl: fakeFetch, enableLocalLogs: false })
    const overview = await recovered.getOverview(30)
    expect(overview.accounts.find((item) => item.accountId === account.id)?.decision?.limitHit).toBeUndefined()
  })
})
