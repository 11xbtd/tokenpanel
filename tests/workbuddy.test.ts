import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWorkBuddyAdapter, readLatestWorkBuddyLocalQuotaByUser } from '../src/core/logs/adapters/workbuddy'
import { logBillingModeForAccount, reconcileWorkBuddyBindings, resolveAccountForRecord } from '../src/core/logs/attribution'
import type { AccountPublic, LogSourceSetting } from '../src/core/types'

let home = ''

const UID_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const UID_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SESS_A = 'aaaaaaaa-1111-4111-8111-111111111111'
const SESS_B = 'bbbbbbbb-2222-4222-8222-222222222222'

const account = (id: string, providerId: string, label: string): AccountPublic => ({
  id,
  providerId,
  label,
  enabled: true,
  createdAt: 0,
  authMasked: {},
  hasAuth: false,
  options: {},
})

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-wb-'))
})

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('WorkBuddy 本地额度窗口快照', () => {
  it('按账号与模型限额池取最新快照、秒级 reset_at 转毫秒，并剔除过期窗口', async () => {
    const projectDir = path.join(home, 'projects', 'd-quota')
    const userDir = path.join(home, UID_A)
    await fs.mkdir(projectDir, { recursive: true })
    await fs.mkdir(userDir, { recursive: true })
    await fs.writeFile(path.join(userDir, 'sidebar-list-snapshot.json'), JSON.stringify({ items: [{ id: SESS_A }] }), 'utf8')
    const now = Date.now()
    const secFuture = Math.floor((now + 22 * 3_600_000) / 1000)
    const lines = [
      { type: 'message', timestamp: now - 60_000, providerData: { model: 'hy4.1-flash-free', rawUsage: { prompt_tokens: 100, completion_tokens: 10, quota: { model: 'hy4.1-flash', percent: 16, reset_at: String(secFuture) } } } },
      { type: 'message', timestamp: now - 10_000, providerData: { model: 'hy4.1-flash-free', rawUsage: { prompt_tokens: 100, completion_tokens: 10, quota: { model: 'hy4.1-flash', percent: 37, reset_at: String(secFuture) } } } },
      { type: 'message', timestamp: now - 5_000, providerData: { model: 'hy4-flash-free', rawUsage: { prompt_tokens: 100, completion_tokens: 10, quota: { model: 'hy4-flash', percent: 90, reset_at: String(Math.floor((now - 86_400_000) / 1000)) } } } },
      { type: 'context-usage', timestamp: now, usageByCategory: { systemPrompt: 100 } },
    ]
    await fs.writeFile(path.join(projectDir, `${SESS_A}.jsonl`), lines.map((item) => JSON.stringify(item)).join('\n'), 'utf8')
    const groups = await readLatestWorkBuddyLocalQuotaByUser(home, now)
    expect(groups).toHaveLength(1)
    expect(groups[0].wbUserId).toBe(UID_A)
    expect(groups[0].windows).toEqual([
      { key: 'wb-quota:hy4.1-flash', label: 'hy4.1-flash 额度', usedPct: 37, remainingPct: 63, resetsAt: secFuture * 1000 },
    ])
  })

  it('每个账号各自取样，不会被另一账号的大量新文件挤出限额数据', async () => {
    const projectDir = path.join(home, 'projects', 'd-crowd')
    await fs.mkdir(projectDir, { recursive: true })
    for (const uid of [UID_A, UID_B]) await fs.mkdir(path.join(home, uid), { recursive: true })
    await fs.writeFile(path.join(home, UID_A, 'sidebar-list-snapshot.json'), JSON.stringify({ items: [{ id: SESS_A }] }), 'utf8')
    const now = Date.now()
    const secFuture = Math.floor((now + 10 * 3_600_000) / 1000)
    const aFile = path.join(projectDir, `${SESS_A}.jsonl`)
    await fs.writeFile(aFile, JSON.stringify({ type: 'message', timestamp: now - 3_000_000, providerData: { rawUsage: { prompt_tokens: 10, completion_tokens: 1, quota: { model: 'pool-a', percent: 22, reset_at: String(secFuture) } } } }), 'utf8')
    const oldSec = new Date(now - 3_600_000)
    await fs.utimes(aFile, oldSec, oldSec)

    // 另一个账号 15 个更新的文件把全局前 16 名几乎占满
    for (let i = 0; i < 15; i += 1) {
      const bSess = `cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`
      await fs.writeFile(path.join(home, UID_B, 'sidebar-list-snapshot.json'), JSON.stringify({ items: [{ id: SESS_B }] }), 'utf8')
      await fs.writeFile(path.join(projectDir, `${bSess}.jsonl`), JSON.stringify({ type: 'message', timestamp: now - i, providerData: { messageId: `m-${i}`, rawUsage: { prompt_tokens: 10, completion_tokens: 1 } } }), 'utf8')
    }
    const groups = await readLatestWorkBuddyLocalQuotaByUser(home, now)
    expect(groups.find((g) => g.wbUserId === UID_A)?.windows[0]).toMatchObject({ key: 'wb-quota:pool-a', usedPct: 22 })
  })
})

describe('WorkBuddy 日志适配器', () => {
  it('按 messageId 去重读取 rawUsage、真实首字与纯输出速度，忽略外层计数与上下文快照', async () => {
    const projectDir = path.join(home, 'projects', 'd-demo')
    await fs.mkdir(projectDir, { recursive: true })
    const lines = [
      {
        id: 'line-1',
        type: 'function_call',
        timestamp: 1798186397603,
        sessionId: 'sess-1',
        cwd: 'D:\\项目\\demo',
        providerData: {
          conversationRequestId: 'crid-1',
          messageId: 'msg-1',
          stepSeq: 1,
          model: 'kimi-k3.2-flash',
          requestModelName: 'Kimi K3.2 Flash',
          usage: { requests: 1 },
          rawUsage: {
            prompt_tokens: 10_000,
            completion_tokens: 500,
            prompt_cache_hit_tokens: 8_000,
            cache_read_input_tokens: 0,
            cached_tokens: 0,
            cache_creation_input_tokens: 0,
            completion_thinking_tokens: 120,
            credit: 0,
            model_calls: [{ duration_ms: 2_000, time_to_first_token_ms: 500, output_tokens: 500 }],
          },
        },
      },
      {
        id: 'line-dup',
        type: 'function_call',
        timestamp: 1798186397650,
        sessionId: 'sess-1',
        providerData: {
          messageId: 'msg-1',
          stepSeq: 1,
          model: 'kimi-k3.2-flash',
          rawUsage: { prompt_tokens: 99_999, completion_tokens: 9_999 },
        },
      },
      { id: 'line-req', type: 'function_call_result', timestamp: 1798186397700, providerData: { usage: { requests: 1 } } },
      {
        id: 'line-2',
        type: 'message',
        timestamp: 1798186399000,
        sessionId: 'sess-1',
        providerData: {
          conversationRequestId: 'crid-1',
          messageId: 'msg-2',
          stepSeq: 2,
          model: 'hy4.1-flash-free',
          rawUsage: {
            prompt_tokens: 5_000,
            completion_tokens: 200,
            prompt_cache_hit_tokens: 0,
            model_calls: [{ duration_ms: 1_000, time_to_first_token_ms: 400, output_tokens: 200 }],
          },
        },
      },
      { id: 'line-ctx', type: 'context-usage', timestamp: 1798186399100, usageByCategory: { systemPrompt: 500 } },
    ]
    await fs.writeFile(path.join(projectDir, 'sess-1.jsonl'), lines.map((item) => JSON.stringify(item)).join('\n'), 'utf8')

    const adapter = createWorkBuddyAdapter(home)
    adapter.reset?.()
    expect((await adapter.detect()).available).toBe(true)
    const files = await adapter.listFiles()
    expect(files).toHaveLength(1)
    expect(files[0].sessionId).toBe('sess-1')

    const records = await adapter.parseFile(files[0])
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({
      model: 'kimi-k3.2-flash',
      inputTokens: 2_000,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningTokens: 120,
      ttftMs: 500,
      durationMs: 2_000,
      sessionId: 'sess-1',
      project: 'demo',
      meta: { provider: 'workbuddy:unknown' },
    })
    expect(records[0].tokensPerSecond).toBeCloseTo(500 / 1.5, 5)
    expect(records[1]).toMatchObject({ model: 'hy4.1-flash-free', inputTokens: 5_000, outputTokens: 200 })
  })

  it('子代理文件归属父会话与父会话所属账号', async () => {
    const subDir = path.join(home, 'projects', 'd-p', SESS_A, 'subagents')
    await fs.mkdir(subDir, { recursive: true })
    await fs.mkdir(path.join(home, UID_A), { recursive: true })
    await fs.writeFile(path.join(home, UID_A, 'sidebar-list-snapshot.json'), JSON.stringify({ items: [{ id: SESS_A }] }), 'utf8')
    await fs.writeFile(
      path.join(subDir, 'agent-xyz.jsonl'),
      JSON.stringify({ type: 'function_call', timestamp: 1798186400000, sessionId: 'agent-inner-id', providerData: { messageId: 'm-sub', model: 'hy4-flash', rawUsage: { prompt_tokens: 1000, completion_tokens: 100 } } }),
      'utf8',
    )
    const adapter = createWorkBuddyAdapter(home)
    adapter.reset?.()
    const files = await adapter.listFiles()
    expect(files[0].sessionId).toBe(SESS_A)
    const records = await adapter.parseFile(files[0])
    expect(records[0].meta?.provider).toBe(`workbuddy:${UID_A}`)
  })

  it('两个 WorkBuddy 账号通过 providerPattern 绑定分别归到各自账户，不绑到 Kimi 套餐', async () => {
    const wbA = account('acc-wb-a', 'workbuddy', 'WorkBuddy A')
    const wbB = account('acc-wb-b', 'workbuddy', 'WorkBuddy B')
    const kimiPlan = account('acc-kimi', 'kimi-code-plan', 'Kimi Code Plan')
    const accounts = [kimiPlan, wbA, wbB]

    const bindings = reconcileWorkBuddyBindings([], [UID_A, UID_B], accounts)
    expect(bindings).toHaveLength(2)
    const setting: LogSourceSetting = { id: 'workbuddy', enabled: true, bindings }

    expect(resolveAccountForRecord('kimi-k3.2-flash', setting, accounts, `workbuddy:${UID_A}`).account?.id).toBe(wbA.id)
    expect(resolveAccountForRecord('kimi-k3.2-flash', setting, accounts, `workbuddy:${UID_B}`).account?.id).toBe(wbB.id)
    // 未绑定的新 WorkBuddy 用户：不归属，也不落到模型名命中的 kimi-code-plan
    expect(resolveAccountForRecord('kimi-k3.2-flash', setting, accounts, 'workbuddy:33333333-cccc-4ccc-8ccc-cccccccccccc').account).toBeUndefined()

    // 重复调和保持稳定
    const again = reconcileWorkBuddyBindings(bindings, [UID_A, UID_B], accounts)
    expect(again).toEqual(bindings)
    expect(logBillingModeForAccount(wbA)).toBe('plan')
  })

  it('用户只想合成一张卡时，通配 providerPattern 绑定不会被自动拆成多账号', () => {
    const wb = account('acc-wb-one', 'workbuddy', 'WorkBuddy')
    const mergedBindings = [{ accountId: wb.id, providerPattern: '^workbuddy(:|$)' }]
    const result = reconcileWorkBuddyBindings(mergedBindings, [UID_A, UID_B], [wb])
    expect(result).toEqual(mergedBindings)
    const setting: LogSourceSetting = { id: 'workbuddy', enabled: true, bindings: result }
    expect(resolveAccountForRecord('kimi-k3.2-flash', setting, [wb], `workbuddy:${UID_A}`).account?.id).toBe(wb.id)
    expect(resolveAccountForRecord('kimi-k3.2-flash', setting, [wb], `workbuddy:${UID_B}`).account?.id).toBe(wb.id)
  })
})

describe('WorkBuddy 深层尾部限额读取', () => {
  it('限额行之后有大量 null quota 行导致超出 256KB 时自动加深到 2MB 读取', async () => {
    const projectDir = path.join(home, 'projects', 'd-deep')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.mkdir(path.join(home, UID_A), { recursive: true })
    await fs.writeFile(path.join(home, UID_A, 'sidebar-list-snapshot.json'), JSON.stringify({ items: [{ id: SESS_A }] }), 'utf8')
    const now = Date.now()
    const secFuture = Math.floor((now + 5 * 3_600_000) / 1000)
    const lines = [JSON.stringify({ type: 'function_call', timestamp: now - 10_000, providerData: { messageId: 'm1', rawUsage: { prompt_tokens: 10, completion_tokens: 1, quota: { model: 'deep-pool', percent: 85, reset_at: String(secFuture) } } } })]
    // 追加约 600KB 的非 quota 行，把上面那行推到 256KB 窗口之外
    const filler = JSON.stringify({ type: 'function_call_result', padding: 'x'.repeat(2_000), providerData: { rawUsage: { prompt_tokens: 10, quota: null } } })
    for (let i = 0; i < 300; i += 1) lines.push(filler)
    await fs.writeFile(path.join(projectDir, `${SESS_A}.jsonl`), lines.join('\n') + '\n', 'utf8')
    const groups = await readLatestWorkBuddyLocalQuotaByUser(home, now)
    expect(groups[0]?.windows[0]).toMatchObject({ key: 'wb-quota:deep-pool', usedPct: 85 })
  })
})
