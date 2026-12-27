import os from 'node:os'
import path from 'node:path'
import type { LogFileStat, LogRecord, LogSourceAdapter } from '../types'
import { displayPath, exists, hashId, listFiles, numberValue, readJsonLines, statFile, timestampMs } from '../util'

/**
 * Kimi Work 桌面端（kimi-desktop）的 Agent 会话实际由内置 kimi-code 运行时写入
 * `<userData>/daimon-share/daimon/runtime/kimi-code/home/sessions/...`，与独立 Kimi Code CLI 的 ~/.kimi-code 分开。
 */
function defaultKimiWorkHome(): string {
  if (process.env.KIMI_WORK_HOME) return process.env.KIMI_WORK_HOME
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'kimi-desktop', 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'kimi-desktop', 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home')
  }
  return path.join(os.homedir(), '.config', 'kimi-desktop', 'daimon-share', 'daimon', 'runtime', 'kimi-code', 'home')
}

/** 只把明确属于 Kimi 的模型标记 hint='kimi'；step.end.provider='openai' 只是协议兼容，绝不当厂商归属线索。 */
function isKimiModelName(model?: string): boolean {
  if (!model) return true
  const m = model.toLowerCase()
  return /kimi|moonshot|k\d/.test(m)
}

export function createKimiWorkAdapter(homeOverride?: string): LogSourceAdapter {
  const root = homeOverride ?? defaultKimiWorkHome()
  const sessionsDir = path.join(root, 'sessions')

  const listInRoots = async (extraRoots?: string[]): Promise<string[]> => {
    const found = new Set(await listFiles(sessionsDir, (name) => name === 'wire.jsonl', 6))
    for (const extra of extraRoots ?? []) {
      const trimmed = extra.trim()
      if (!trimmed) continue
      const targets = path.basename(trimmed) === 'sessions' ? [trimmed] : [trimmed, path.join(trimmed, 'sessions')]
      for (const target of targets) {
        for (const file of await listFiles(target, (name) => name === 'wire.jsonl', 6)) found.add(file)
      }
    }
    return [...found]
  }

  return {
    id: 'kimi-work',
    version: 1,
    name: 'Kimi Work（桌面版）',
    description: '读取 Kimi Work 桌面端 Agent 会话日志，含 token、缓存命中率、精确流式速度与首字耗时。',
    capabilities: { tokens: true, cache: true, speed: true, ttft: true },
    async detect() {
      return {
        available: await exists(sessionsDir),
        paths: [displayPath(sessionsDir)],
        note: '只读取 usage 与耗时字段，不保存对话内容；与 Kimi Code CLI 日志目录分开。',
      }
    },
    async listFiles(extraRoots?: string[]): Promise<LogFileStat[]> {
      const files = await listInRoots(extraRoots)
      const stats: LogFileStat[] = []
      for (const file of files) {
        const stat = await statFile(file)
        if (!stat) continue
        // 结构通常为 sessions/<wd_工作区>/<conv_会话>/agents/<agentId>/wire.jsonl
        const agentDir = path.dirname(file)
        const agentId = path.basename(agentDir)
        const convDir = path.dirname(path.dirname(agentDir))
        const sessionId = path.basename(convDir)
        const workspaceDir = path.dirname(convDir)
        const project = path.basename(workspaceDir).startsWith('wd_') ? path.basename(workspaceDir) : undefined
        stats.push({ path: file, sessionId, agentId, ...(project ? { project } : {}), size: stat.size, mtimeMs: stat.mtimeMs })
      }
      return stats
    },
    async parseFile(file: LogFileStat): Promise<LogRecord[]> {
      const lines = await readJsonLines(file.path)
      const stepEnds: LogRecord[] = []
      const fallback: LogRecord[] = []
      let lastModel: string | undefined
      let usageOrdinal = 0

      for (const raw of lines) {
        const record = raw as Record<string, any>
        if (!record || typeof record !== 'object') continue

        if (record.type === 'context.append_loop_event') {
          const event = record.event as Record<string, any> | undefined
          if (!event || event.type !== 'step.end' || !event.usage) continue
          const usage = event.usage as Record<string, unknown>
          const output = numberValue(usage.output)
          const input = numberValue(usage.inputOther)
          const cacheRead = numberValue(usage.inputCacheRead)
          const cacheWrite = numberValue(usage.inputCacheCreation)
          if (input + output + cacheRead + cacheWrite === 0) continue

          // Kimi Work 直接在 step.end 上带 model；Kimi Code CLI 旧版则依赖 llm.request，这里做兼容回退。
          const eventModel = typeof event.model === 'string' ? event.model : undefined
          const model = eventModel ?? lastModel ?? 'unknown'
          const ts = timestampMs(record.time) ?? Date.now()
          const durationMs = numberValue(event.llmStreamDurationMs, 0) || undefined
          const ttftMs = numberValue(event.llmFirstTokenLatencyMs, 0) || undefined
          const messageId = typeof event.messageId === 'string' && event.messageId ? event.messageId : undefined
          const externalId = messageId
            ? `kimi-work:${messageId}`
            : `kimi-work:${hashId(file.path, file.sessionId, file.agentId, event.turnId, event.step, ts)}`

          stepEnds.push({
            externalId,
            ts,
            model,
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            reasoningTokens: 0,
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            tokensPerSecond: durationMs && output > 0 ? output / (durationMs / 1000) : undefined,
            meta: {
              agent: file.agentId ?? 'main',
              ...(isKimiModelName(model) ? { provider: 'kimi' } : {}),
              ...(event.finishReason ? { finishReason: String(event.finishReason) } : {}),
              ...(numberValue(event.llmServerFirstTokenMs, 0) ? { serverTtftMs: numberValue(event.llmServerFirstTokenMs) } : {}),
            },
          })
          continue
        }

        if (record.type === 'usage.record' && record.usage) {
          const usage = record.usage as Record<string, unknown>
          const model = typeof record.model === 'string' ? record.model : undefined
          if (model) lastModel = model
          const output = numberValue(usage.output)
          const input = numberValue(usage.inputOther)
          const cacheRead = numberValue(usage.inputCacheRead)
          const cacheWrite = numberValue(usage.inputCacheCreation)
          if (input + output + cacheRead + cacheWrite === 0) continue
          const ts = timestampMs(record.time) ?? Date.now()
          usageOrdinal++
          fallback.push({
            externalId: `kimi-work:${hashId(file.path, file.sessionId, file.agentId, ts, usageOrdinal)}`,
            ts,
            model: model ?? lastModel ?? 'unknown',
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            reasoningTokens: 0,
            meta: { agent: file.agentId ?? 'main', ...(isKimiModelName(model ?? lastModel) ? { provider: 'kimi' } : {}) },
          })
        }
      }

      // 关键去重约束：Kimi Work 同时写 step.end 和 usage.record，二者描述同一次调用；有 step.end 就绝不叠加 usage.record。
      return stepEnds.length > 0 ? stepEnds : fallback
    },
  }
}
