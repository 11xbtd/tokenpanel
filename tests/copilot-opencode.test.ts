import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { readLocalCopilotToken, readLocalOpenCodeGoToken } from '../src/core/adapters/local-auth'
import { copilotPlan, openCodeGoPlan } from '../src/core/adapters/plans'
import { detectLocalSubscriptions } from '../src/core/services/local-subscriptions'
import { Pricing } from '../src/core/pricing/pricing'
import type { AdapterContext } from '../src/core/adapters/types'

const ENV_KEYS = ['GH_CONFIG_DIR', 'GH_TOKEN', 'OPENCODE_DB', 'OPENCODE_DATA_DIR', 'XDG_DATA_HOME', 'PATH'] as const
let savedEnv: Record<string, string | undefined> = {}
let dir = ''
let dataDir = ''
let dbPath = ''

function ctx(providerId: string, auth: Record<string, string>, fetchImpl: typeof fetch): AdapterContext {
  return {
    account: { id: 'acc-1', providerId, label: 'Test', enabled: true, createdAt: 0, auth, options: {} },
    fetch: fetchImpl,
    now: Date.now(),
    timeoutMs: 2000,
    quotaPerUnit: 500_000,
    pricing: new Pricing({ updatedAt: 0, models: {} }, 7.2),
  }
}

function createCredentialDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE credential (
    id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT,
    connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER
  )`)
  return db
}

let rowSeq = 0
function insertCred(db: DatabaseSync, integration: string, active: boolean, value: unknown) {
  db.prepare('INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, 0, 0)').run(
    `row-${++rowSeq}`,
    integration,
    'test',
    typeof value === 'string' ? value : JSON.stringify(value),
    active ? 1 : 0,
  )
}

beforeEach(async () => {
  savedEnv = {}
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-copilot-oc-'))
  process.env.GH_CONFIG_DIR = path.join(dir, 'gh')
  delete process.env.GH_TOKEN
  process.env.XDG_DATA_HOME = path.join(dir, 'xdg')
  delete process.env.OPENCODE_DB
  delete process.env.OPENCODE_DATA_DIR
  dataDir = path.join(dir, 'xdg', 'opencode')
  dbPath = path.join(dataDir, 'opencode.db')
  await fs.mkdir(dataDir, { recursive: true })
  process.env.PATH = path.join(dir, 'no-bin')
})

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('OpenCode 本地凭证只读复用', () => {
  it('新版 credential 表优先 opencode-go，其次 opencode，支持 key 与未过期 oauth', async () => {
    const db = createCredentialDb(dbPath)
    insertCred(db, 'opencode', true, { type: 'key', key: 'generic-key' })
    insertCred(db, 'opencode-go', false, { type: 'key', key: 'inactive-go' })
    expect(await readLocalOpenCodeGoToken()).toBe('generic-key')

    db.exec('DELETE FROM credential')
    insertCred(db, 'opencode', true, { type: 'oauth', access: 'generic-oauth', refresh: 'r', expires: Date.now() + 3_600_000 })
    expect(await readLocalOpenCodeGoToken()).toBe('generic-oauth')
    db.close()

    // 过期的 OAuth 即使存在也不返回
    const db2 = new DatabaseSync(dbPath)
    db2.exec('DELETE FROM credential')
    insertCred(db2, 'opencode', true, { type: 'oauth', access: 'expired-oauth', expires: Date.now() - 1000 })
    db2.close()
    await expect(readLocalOpenCodeGoToken()).rejects.toThrow(/已过期/)
  })

  it('opencode-go 专属凭证优先于多个通用凭证；专属凭证损坏时不切换账号', async () => {
    const db = createCredentialDb(dbPath)
    for (let i = 0; i < 3; i++) insertCred(db, 'opencode', true, { type: 'key', key: `generic-${i}` })
    insertCred(db, 'opencode-go', true, { type: 'key', key: 'specific-go' })
    expect(await readLocalOpenCodeGoToken()).toBe('specific-go')

    db.exec('DELETE FROM credential WHERE integration_id = \'opencode-go\'')
    insertCred(db, 'opencode-go', true, { type: 'key', key: '' })
    await expect(readLocalOpenCodeGoToken()).rejects.toThrow()
    db.close()
  })

  it('credential 表存在但无激活记录时不回退旧 auth.json；无 credential 表时才用旧版 type=api Key', async () => {
    await fs.writeFile(path.join(dataDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'legacy-go-key' } }))
    // 无 DB 时读 legacy auth.json
    expect(await readLocalOpenCodeGoToken()).toBe('legacy-go-key')

    const db = createCredentialDb(dbPath)
    insertCred(db, 'opencode-go', false, { type: 'key', key: 'inactive-go' })
    expect(await readLocalOpenCodeGoToken()).toBeUndefined()
    db.close()

    // 删掉 DB，建一个无 credential 表的 DB 再测 legacy 回退
    await fs.rm(dbPath)
    const db2 = new DatabaseSync(dbPath)
    db2.exec('CREATE TABLE other (id TEXT)')
    db2.close()
    expect(await readLocalOpenCodeGoToken()).toBe('legacy-go-key')

    // 旧版 type=key 不被当成 OpenCode Go API Key
    await fs.rm(dbPath)
    await fs.writeFile(path.join(dataDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'key', key: 'wrong-type' } }))
    expect(await readLocalOpenCodeGoToken()).toBeUndefined()
  })

  it('openCodeGoPlan 全空 auth 自动使用本地凭证并带 Bearer', async () => {
    await fs.writeFile(path.join(dataDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'local-go-secret' } }))
    let authHeader = ''
    const result = await openCodeGoPlan(
      ctx('opencode-go', {}, (async (_url, init) => {
        authHeader = ((init?.headers ?? {}) as Record<string, string>).Authorization
        return new Response(JSON.stringify({ usage: { rolling: { percent: 20 }, weekly: { percent: 50 } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch),
    )
    expect(authHeader).toBe('Bearer local-go-secret')
    expect(result.windows?.length).toBeGreaterThanOrEqual(2)
  })
})

describe('GitHub Copilot 本地 gh token 与额度解析', () => {
  it('从 gh hosts.yml 读取 token 并正确请求 copilot_internal/user', async () => {
    await fs.mkdir(process.env.GH_CONFIG_DIR!, { recursive: true })
    await fs.writeFile(path.join(process.env.GH_CONFIG_DIR!, 'hosts.yml'), 'github.com:\n    user: tester\n    oauth_token: ghp_local_1234567890\n')
    expect(await readLocalCopilotToken()).toBe('ghp_local_1234567890')

    let seenHeaders: Record<string, string> = {}
    const result = await copilotPlan(
      ctx('copilot-plan', {}, (async (_url, init) => {
        seenHeaders = (init?.headers ?? {}) as Record<string, string>
        return new Response(
          JSON.stringify({
            copilot_plan: 'individual_pro',
            access_type_sku: 'paid',
            quota_reset_date: '2027-01-01',
            quota_snapshots: {
              premium_interactions: { percent_remaining: 72.5 },
              chat: { percent_remaining: 90 },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof fetch),
    )
    expect(seenHeaders.Authorization).toBe('token ghp_local_1234567890')
    expect(seenHeaders['User-Agent']).toContain('GitHubCopilotChat')
    expect(result.planLabel).toBe('Individual Pro')
    expect(result.windows?.map((w) => [w.label, w.remainingPct])).toEqual([
      ['高级请求（月）', 72.5],
      ['Chat（月）', 90],
    ])
    expect(result.windows?.[0].resetsAt).toBeTypeOf('number')
  })

  it('账号无 Copilot 席位（no_access）时给出明确说明', async () => {
    await fs.mkdir(process.env.GH_CONFIG_DIR!, { recursive: true })
    await fs.writeFile(path.join(process.env.GH_CONFIG_DIR!, 'hosts.yml'), 'github.com:\n  oauth_token: ghp_local_1234567890\n')
    await expect(
      copilotPlan(
        ctx('copilot-plan', {}, (async () => new Response(JSON.stringify({ copilot_plan: 'individual', access_type_sku: 'no_access', quota_snapshots: {} }), { status: 200 })) as typeof fetch),
      ),
    ).rejects.toThrow(/no_access/)
  })

  it('detectLocalSubscriptions 覆盖 Copilot 与 OpenCode Go 且不泄漏 token', async () => {
    await fs.mkdir(process.env.GH_CONFIG_DIR!, { recursive: true })
    await fs.writeFile(path.join(process.env.GH_CONFIG_DIR!, 'hosts.yml'), 'github.com:\n  oauth_token: ghp_local_1234567890\n')
    await fs.writeFile(path.join(dataDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'local-go-secret' } }))
    const list = await detectLocalSubscriptions()
    expect(list.find((i) => i.providerId === 'copilot-plan')?.available).toBe(true)
    expect(list.find((i) => i.providerId === 'opencode-go')?.available).toBe(true)
    const serialized = JSON.stringify(list)
    expect(serialized).not.toContain('ghp_local_1234567890')
    expect(serialized).not.toContain('local-go-secret')
  })
})
