import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createKimiWorkAdapter } from '../src/core/logs/adapters/kimiWork'
import { createCodexAdapter, readLatestCodexLocalRateLimits } from '../src/core/logs/adapters/codex'
import { defaultBindingsFor, resolveAccountForRecord } from '../src/core/logs/attribution'
import { TokenPanelApp } from '../src/core/services/app'
import type { AccountPublic, LogSourceSetting } from '../src/core/types'

let dir = ''
let savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-kw-codex-'))
  savedEnv = { CODEX_HOME: process.env.CODEX_HOME, KIMI_WORK_HOME: process.env.KIMI_WORK_HOME }
  process.env.CODEX_HOME = path.join(dir, 'codex-home')
  process.env.KIMI_WORK_HOME = path.join(dir, 'kw-home')
})

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function fakeAccount(id: string, providerId: string): AccountPublic {
  return { id, providerId, label: providerId, enabled: true, createdAt: 0, authMasked: {}, hasAuth: false, options: {} } as AccountPublic
}

describe('Kimi Work 桌面版日志适配器', () => {
  it('优先用 step.end（直接读 event.model 与耗时），绝不与 usage.record 重复计数', async () => {
    const wireDir = path.join(process.env.KIMI_WORK_HOME!, 'sessions', 'wd_tokenpanel_abcd', 'conv-123', 'agents', 'main')
    await fs.mkdir(wireDir, { recursive: true })
    const now = Date.now()
    const lines = [
      JSON.stringify({
        type: 'context.append_loop_event',
        time: now - 10_000,
        event: {
          type: 'step.end', turnId: '0', step: 1, messageId: 'chatcmpl-1',
          model: 'k3d2-flash', provider: 'openai',
          usage: { inputOther: 1000, output: 200, inputCacheRead: 500, inputCacheCreation: 0 },
          llmStreamDurationMs: 4000, llmFirstTokenLatencyMs: 350,
        },
      }),
      JSON.stringify({ type: 'usage.record', time: now - 9_900, model: 'k3d2-flash', usage: { inputOther: 1000, output: 200, inputCacheRead: 500, inputCacheCreation: 0 } }),
      JSON.stringify({
        type: 'context.append_loop_event',
        time: now - 5_000,
        event: {
          type: 'step.end', turnId: '0', step: 2, messageId: 'chatcmpl-2',
          model: 'k3d2-flash', provider: 'openai',
          usage: { inputOther: 800, output: 100, inputCacheRead: 1200, inputCacheCreation: 10 },
          llmStreamDurationMs: 2000, llmFirstTokenLatencyMs: 280,
        },
      }),
    ]
    const file = path.join(wireDir, 'wire.jsonl')
    await fs.writeFile(file, lines.join('\n') + '\n')

    const adapter = createKimiWorkAdapter()
    expect((await adapter.detect()).available).toBe(true)
    const files = await adapter.listFiles()
    expect(files).toHaveLength(1)
    expect(files[0].sessionId).toBe('conv-123')
    expect(files[0].project).toBe('wd_tokenpanel_abcd')

    const records = await adapter.parseFile(files[0])
    expect(records).toHaveLength(2)
    const totalOutput = records.reduce((sum, r) => sum + r.outputTokens, 0)
    expect(totalOutput).toBe(300) // 200 + 100，而不是翻倍
    expect(records[0].model).toBe('k3d2-flash')
    expect(records[0].ttftMs).toBe(350)
    expect(records[0].tokensPerSecond).toBeCloseTo(50, 1)
    expect(records[0].meta?.provider).toBe('kimi') // 绝不能是协议字段 openai
    expect(records[0].externalId).toBe('kimi-work:chatcmpl-1')
  })

  it('无 step.end 时回退 usage.record，且默认归属到 Kimi 套餐账户', async () => {
    const wireDir = path.join(process.env.KIMI_WORK_HOME!, 'sessions', 'wd_x', 'conv-f', 'agents', 'main')
    await fs.mkdir(wireDir, { recursive: true })
    await fs.writeFile(
      path.join(wireDir, 'wire.jsonl'),
      JSON.stringify({ type: 'usage.record', time: Date.now(), model: 'k2d8-preview', usage: { inputOther: 50, output: 10, inputCacheRead: 0, inputCacheCreation: 0 } }) + '\n',
    )
    const adapter = createKimiWorkAdapter()
    const records = await adapter.parseFile((await adapter.listFiles())[0])
    expect(records).toHaveLength(1)
    expect(records[0].model).toBe('k2d8-preview')

    const kimiAcc = fakeAccount('acc-kimi', 'kimi-code-plan')
    const binding = defaultBindingsFor('kimi-work', [kimiAcc])
    expect(binding).toEqual([{ accountId: 'acc-kimi' }])
    const setting: LogSourceSetting = { id: 'kimi-work', enabled: true, paths: [], bindings: binding }
    const resolved = resolveAccountForRecord('k3d2-flash', setting, [kimiAcc], 'kimi')
    expect(resolved.account?.id).toBe('acc-kimi')
  })
})

describe('失效账户绑定回退与清理', () => {
  it('resolveAccountForRecord 跳过已删账户的绑定并继续匹配后续规则', () => {
    const real = fakeAccount('acc-real', 'codex-plan')
    const setting: LogSourceSetting = {
      id: 'codex', enabled: true, paths: [],
      bindings: [{ accountId: 'acc-deleted' }],
    }
    // 模型名命中 codex 模型规则，应回退匹配到现有 codex-plan 账户而不是直接判未归属
    const resolved = resolveAccountForRecord('gpt-5.2', setting, [real])
    expect(resolved.account?.id).toBe('acc-real')
  })

  it('删除账户时清理 logSources 绑定，bootstrap 正常完成不死锁', async () => {
    const app = await TokenPanelApp.create({ dataDir: path.join(dir, 'data'), mode: 'browser', version: '1.2.0' })
    const acc = await app.saveAccount({ providerId: 'codex-plan', label: 'Codex', auth: {} })
    const boot0 = await app.getBootstrap()
    const codexSetting = boot0.settings.logSources.find((s) => s.id === 'codex') ?? { id: 'codex', enabled: true, paths: [], bindings: [] }
    await app.updateSettings({
      logSources: [
        ...boot0.settings.logSources.filter((s) => s.id !== 'codex'),
        { ...codexSetting, enabled: true, bindings: [{ accountId: acc.id }] },
      ],
    })
    await app.deleteAccount(acc.id, false)
    expect(app.getSettings().logSources.find((s) => s.id === 'codex')?.bindings).toEqual([])
    const boot1 = await Promise.race([
      app.getBootstrap(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('getBootstrap timed out')), 15_000)),
    ])
    expect(boot1.accounts.find((a) => a.id === acc.id)).toBeUndefined()
  })
})

describe('Codex .jsonl.zst 压缩会话与本地 rate_limits 快照', () => {
  it('listFiles 收录 .zst、parseFile 解压出 token 记录，readLatestCodexLocalRateLimits 提取余量', async () => {
    const home = process.env.CODEX_HOME!
    const dayDir = path.join(home, 'sessions', '2026', '12', '25')
    await fs.mkdir(dayDir, { recursive: true })
    const now = Date.now()
    const reset1 = Math.floor((now + 3_600_000) / 1000)
    const reset2 = Math.floor((now + 86_400_000) / 1000)
    const entries = [
      { timestamp: new Date(now - 20_000).toISOString(), type: 'turn_context', payload: { model: 'gpt-5.2' } },
      {
        timestamp: new Date(now - 10_000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 20 },
            total_token_usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 150, reasoning_output_tokens: 20 },
          },
          rate_limits: {
            limit_id: 'codex',
            plan_type: 'plus',
            primary: { used_percent: 35, window_minutes: 300, resets_at: reset1 },
            secondary: { used_percent: 42, window_minutes: 10080, resets_at: reset2 },
          },
        },
      },
    ]
    const raw = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    await fs.writeFile(path.join(dayDir, 'rollout-abc.jsonl.zst'), zstdCompressSync(Buffer.from(raw)))

    const adapter = createCodexAdapter(home)
    const files = await adapter.listFiles()
    expect(files.map((f) => f.sessionId)).toContain('rollout-abc')
    const zstFile = files.find((f) => f.path.endsWith('.jsonl.zst'))!
    const records = await adapter.parseFile(zstFile)
    expect(records).toHaveLength(1)
    expect(records[0].inputTokens).toBe(800) // 1200 - 400 缓存
    expect(records[0].cacheReadTokens).toBe(400)
    expect(records[0].outputTokens).toBe(150)

    const rl = await readLatestCodexLocalRateLimits(home)
    expect(rl?.planType).toBe('plus')
    expect(rl?.primary?.usedPct).toBe(35)
    expect(rl?.secondary?.usedPct).toBe(42)
    expect(rl?.primary?.resetsAt).toBe(reset1 * 1000)
  })
})
