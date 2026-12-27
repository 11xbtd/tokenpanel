import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TokenPanelApp } from '../src/core/services/app'
import { Store } from '../src/core/storage/store'
import type { UsageRecord } from '../src/core/types'

let root = ''

function fakeFetch(): typeof fetch {
  return (async () => new Response('{}', { status: 200 })) as typeof fetch
}

function planLog(id: string, accountId: string, ts: number, tokens: number): UsageRecord {
  return {
    id,
    accountId,
    providerId: 'kimi-code-plan',
    ts,
    model: 'k3d2-flash',
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsdMicros: 0,
    costEstimated: false,
    source: 'local-log',
    externalId: id,
    billingMode: 'plan',
    clientId: 'kimi-code',
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-devsync-'))
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('多设备套餐日志共享', () => {
  it('按同厂商套餐归并到本机账户、幂等去重、不回声转发且不泄露 meta', async () => {
    const dirA = path.join(root, 'A')
    const dirB = path.join(root, 'B')
    const shared = path.join(root, 'shared')
    const appA = await TokenPanelApp.create({ dataDir: dirA, mode: 'browser', version: 'test', fetchImpl: fakeFetch(), enableLocalLogs: false })
    const appB = await TokenPanelApp.create({ dataDir: dirB, mode: 'browser', version: 'test', fetchImpl: fakeFetch(), enableLocalLogs: false })
    const accA = await appA.saveAccount({ providerId: 'kimi-code-plan', label: 'Kimi Go', auth: { apiKey: 'sk-local-a' } })
    const accB = await appB.saveAccount({ providerId: 'kimi-code-plan', label: '另一台电脑上的名字', auth: { apiKey: 'sk-local-b' } })
    expect(accA.id).not.toBe(accB.id)

    const now = Date.now()
    const storeA = await Store.open(dirA)
    await storeA.appendUsage([{ ...planLog('a-e1', accA.id, now - 3_600_000, 10_000_000), meta: { prompt: 'SECRET_A_PROMPT' } }])
    const storeB = await Store.open(dirB)
    await storeB.appendUsage([planLog('b-e1', accB.id, now - 1_800_000, 5_000_000)])

    await appA.updateSettings({ deviceSync: { enabled: true, folder: shared, deviceLabel: '电脑A' } })
    await appB.updateSettings({ deviceSync: { enabled: true, folder: shared, deviceLabel: '电脑B' } })

    await appB.getDeviceSync(true)
    const viewA = await appA.getDeviceSync(true)
    expect(viewA.mergedPlanAdded).toBe(1)
    const peerB = viewA.peers.find((peer) => peer.label === '电脑B')
    expect(peerB?.sharedPlanCount).toBe(1)
    expect(peerB?.mergedPlanCount).toBe(1)
    // 不把原始远端日志明细塞进前端概览对象
    expect('planLogs' in (peerB ?? {})).toBe(false)

    // A 的套餐统计把两台机子的用量算在一起（本机 10M + 远端 5M）
    const overviewA = await appA.getOverview(365)
    const summaryA = overviewA.accounts.find((item) => item.accountId === accA.id)
    expect(summaryA?.planStats?.rangeTokens).toBe(15_000_000)

    // 重复同步不重复入库
    const viewA2 = await appA.getDeviceSync(true)
    expect(viewA2.mergedPlanAdded).toBe(0)
    expect((await appA.getOverview(365)).accounts[0].planStats?.rangeTokens).toBe(15_000_000)

    // A 发布的同步文件只包含 A 本机日志（不含并入的 B 记录、不含 meta.prompt、不含 API Key）
    const aFile = JSON.parse(await fs.readFile(path.join(shared, `tokenpanel-sync-${viewA.deviceId}.json`), 'utf8'))
    expect(aFile.planLogs).toHaveLength(1)
    expect(aFile.planLogs[0].eid).toBe('a-e1')
    expect(aFile.dailyTokens.reduce((sum: number, row: { tokens: number }) => sum + row.tokens, 0)).toBe(10_000_000)
    const rawText = await fs.readFile(path.join(shared, `tokenpanel-sync-${viewA.deviceId}.json`), 'utf8')
    expect(rawText).not.toContain('SECRET_A_PROMPT')
    expect(rawText).not.toContain('sk-local-a')
  })

  it('本机没有对应厂商套餐账户时跳过远端日志并给出提示', async () => {
    const dirA = path.join(root, 'A')
    const dirB = path.join(root, 'B')
    const shared = path.join(root, 'shared')
    const appA = await TokenPanelApp.create({ dataDir: dirA, mode: 'browser', version: 'test', fetchImpl: fakeFetch(), enableLocalLogs: false })
    const appB = await TokenPanelApp.create({ dataDir: dirB, mode: 'browser', version: 'test', fetchImpl: fakeFetch(), enableLocalLogs: false })
    await appA.saveAccount({ providerId: 'deepseek', label: 'DeepSeek API', auth: { apiKey: 'sk-a' } })
    const accB = await appB.saveAccount({ providerId: 'kimi-code-plan', label: 'Kimi B', auth: { apiKey: 'sk-b' } })

    const storeB = await Store.open(dirB)
    await storeB.appendUsage([planLog('b-only', accB.id, Date.now() - 60_000, 2_000_000)])
    await appA.updateSettings({ deviceSync: { enabled: true, folder: shared, deviceLabel: 'A' } })
    await appB.updateSettings({ deviceSync: { enabled: true, folder: shared, deviceLabel: 'B' } })

    await appB.getDeviceSync(true)
    const viewA = await appA.getDeviceSync(true)
    expect(viewA.mergedPlanAdded).toBe(0)
    expect(viewA.skippedHints?.join('')).toContain('kimi-code-plan')
  })
})
