import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readLocalClaudeToken, readLocalCodexAuth } from '../src/core/adapters/local-auth'
import { codexPlan, claudePlan } from '../src/core/adapters/plans'
import { detectLocalSubscriptions } from '../src/core/services/local-subscriptions'
import { TokenPanelApp } from '../src/core/services/app'
import { Pricing } from '../src/core/pricing/pricing'
import type { AdapterContext } from '../src/core/adapters/types'

const ENV_KEYS = [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'KIMI_DESKTOP_LEVELDB',
  'KIMI_CODE_HOME',
  'GH_CONFIG_DIR',
  'OPENCODE_DB',
  'OPENCODE_DATA_DIR',
  'XDG_DATA_HOME',
  'PATH',
] as const
let savedEnv: Record<string, string | undefined> = {}
let dir = ''

function makeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.${Buffer.from('sig').toString('base64url')}`
}

function ctx(providerId: string, auth: Record<string, string>, fetchImpl: typeof fetch): AdapterContext {
  return {
    account: { id: 'acc-local', providerId, label: 'Test', enabled: true, createdAt: 0, auth, options: {} },
    fetch: fetchImpl,
    now: Date.now(),
    timeoutMs: 2000,
    quotaPerUnit: 500_000,
    pricing: new Pricing({ updatedAt: 0, models: {} }, 7.2),
  }
}

beforeEach(async () => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tokenpanel-local-auth-'))
  process.env.CODEX_HOME = path.join(dir, 'codex')
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  process.env.KIMI_DESKTOP_LEVELDB = path.join(dir, 'kimi-leveldb')
  process.env.KIMI_CODE_HOME = path.join(dir, 'kimi-code')
  process.env.GH_CONFIG_DIR = path.join(dir, 'gh')
  process.env.XDG_DATA_HOME = path.join(dir, 'xdg')
  process.env.PATH = path.join(dir, 'empty-bin')
})

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('本机订阅 Token 只读识别与一键接入', () => {
  it('Codex 读取 auth.json 未过期 token 与 account_id，过期则拒绝', async () => {
    await fs.mkdir(process.env.CODEX_HOME!, { recursive: true })
    const token = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 })
    await fs.writeFile(
      path.join(process.env.CODEX_HOME!, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token, account_id: 'acct-123' } }),
    )
    expect(readLocalCodexAuth()?.oauthToken).toBe(token)
    expect(readLocalCodexAuth()?.accountId).toBe('acct-123')

    const expired = makeJwt({ exp: Math.floor(Date.now() / 1000) - 10 })
    await fs.writeFile(path.join(process.env.CODEX_HOME!, 'auth.json'), JSON.stringify({ tokens: { access_token: expired } }))
    expect(readLocalCodexAuth()).toBeUndefined()
  })

  it('Claude 读取 .credentials.json（支持秒/毫秒 expiresAt），过期拒绝', async () => {
    await fs.mkdir(process.env.CLAUDE_CONFIG_DIR!, { recursive: true })
    const file = path.join(process.env.CLAUDE_CONFIG_DIR!, '.credentials.json')
    await fs.writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-test', expiresAt: Date.now() + 600_000 } }))
    expect(readLocalClaudeToken()?.oauthToken).toBe('sk-ant-oat-test')
    await fs.writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'old', expiresAt: Math.floor((Date.now() - 10_000) / 1000) } }))
    expect(readLocalClaudeToken()).toBeUndefined()
  })

  it('detectLocalSubscriptions 只返回可用状态与来源，绝不泄漏 token', async () => {
    await fs.mkdir(process.env.GH_CONFIG_DIR!, { recursive: true })
    const secret = 'sk-super-secret-codex-token-value'
    await fs.mkdir(process.env.CODEX_HOME!, { recursive: true })
    const jwt = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 })
    await fs.writeFile(path.join(process.env.CODEX_HOME!, 'auth.json'), JSON.stringify({ tokens: { access_token: jwt, account_id: 'acc-1' } }))
    expect(secret).not.toBe(jwt)
    await fs.mkdir(process.env.CLAUDE_CONFIG_DIR!, { recursive: true })
    await fs.writeFile(
      path.join(process.env.CLAUDE_CONFIG_DIR!, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat-secret-xyz', expiresAt: Date.now() + 600_000, subscriptionType: 'max' } }),
    )
    const list = await detectLocalSubscriptions()
    const codex = list.find((item) => item.providerId === 'codex-plan')!
    const claude = list.find((item) => item.providerId === 'claude-plan')!
    const kimi = list.find((item) => item.providerId === 'kimi-code-plan')!
    expect(codex.available).toBe(true)
    expect(claude.available).toBe(true)
    expect(claude.detail).toContain('max')
    expect(kimi.available).toBe(false)
    expect(JSON.stringify(list)).not.toContain(jwt)
    expect(JSON.stringify(list)).not.toContain('sk-ant-oat-secret-xyz')
  })

  it('codexPlan 全空 auth 自动读取本地 token 并带请求头', async () => {
    await fs.mkdir(process.env.CODEX_HOME!, { recursive: true })
    const jwt = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 })
    await fs.writeFile(path.join(process.env.CODEX_HOME!, 'auth.json'), JSON.stringify({ tokens: { access_token: jwt, account_id: 'ws-42' } }))
    let seenAuth = ''
    let seenAccount = ''
    const result = await codexPlan(
      ctx('codex-plan', {}, (async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        seenAuth = headers.Authorization
        seenAccount = headers['ChatGPT-Account-Id']
        return new Response(
          JSON.stringify({
            plan_type: 'plus',
            rate_limit: {
              primary_window: { used_percent: 5, limit_window_seconds: 18000 },
              secondary_window: { used_percent: 30, limit_window_seconds: 604800 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof fetch),
    )
    expect(seenAuth).toBe(`Bearer ${jwt}`)
    expect(seenAccount).toBe('ws-42')
    expect(result.planLabel).toBe('plus')
    expect(result.windows?.map((w) => w.remainingPct)).toEqual([95, 70])
  })

  it('claudePlan 全空 auth 自动读取本地 token；缺失时给出登录指引', async () => {
    await fs.mkdir(process.env.CLAUDE_CONFIG_DIR!, { recursive: true })
    await fs.writeFile(
      path.join(process.env.CLAUDE_CONFIG_DIR!, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'claude-local-tok', expiresAt: Date.now() + 600_000 } }),
    )
    let seenAuth = ''
    const result = await claudePlan(
      ctx('claude-plan', {}, (async (_url, init) => {
        seenAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization
        return new Response(JSON.stringify({ five_hour: { utilization: 12 }, seven_day: { utilization: 34 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch),
    )
    expect(seenAuth).toBe('Bearer claude-local-tok')
    expect(result.windows?.map((w) => w.remainingPct)).toEqual([88, 66])

    await fs.rm(path.join(process.env.CLAUDE_CONFIG_DIR!, '.credentials.json'))
    await expect(claudePlan(ctx('claude-plan', {}, (async () => new Response('{}')) as typeof fetch))).rejects.toThrow(/claude/)
  })

  it('codex-plan 与 claude-plan 允许全空 auth 保存账户', async () => {
    const app = await TokenPanelApp.create({ dataDir: path.join(dir, 'panel-data'), mode: 'browser', version: '1.2.0' })
    const codex = await app.saveAccount({ providerId: 'codex-plan', auth: {} })
    const claude = await app.saveAccount({ providerId: 'claude-plan', auth: {} })
    expect(codex.hasAuth).toBe(false)
    expect(claude.hasAuth).toBe(false)
  })
})
