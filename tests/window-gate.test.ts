import { describe, expect, it } from 'vitest'
import { gatingWindowForWindow } from '../src/core/util/quota'
import type { QuotaWindow } from '../src/core/types'

const NOW = Date.UTC(2026, 11, 25, 8, 0, 0)
const HOUR = 3_600_000
const w = (key: string, label: string, remainingPct: number, hoursToReset: number): QuotaWindow => ({
  key,
  label,
  usedPct: 100 - remainingPct,
  remainingPct,
  resetsAt: NOW + hoursToReset * HOUR,
})

describe('大小窗口耗尽制约关系', () => {
  it('7 天窗口耗尽且比 5 小时更晚重置时，5 小时标记为重置后仍受限并给出真正恢复时间', () => {
    const fiveH = w('5h', '5 小时', 100, 5)
    const week = w('week', '7 天', 0, 48)
    const gate = gatingWindowForWindow(fiveH, [fiveH, week], NOW)
    expect(gate?.key).toBe('week')
    expect(gate?.label).toBe('7 天')
    expect(gate?.resumesAt).toBe(week.resetsAt)
  })

  it('大窗口在本窗口重置之前就会恢复时，不构成阻塞', () => {
    const fiveH = w('5h', '5 小时', 100, 5)
    const week = w('week', '7 天', 0, 2)
    expect(gatingWindowForWindow(fiveH, [fiveH, week], NOW)).toBeUndefined()
  })

  it('大窗口还有余量时不构成硬阻塞，短窗口也不会反向限制长窗口', () => {
    const fiveH = w('5h', '5 小时', 100, 5)
    const week = w('week', '7 天', 12, 48)
    expect(gatingWindowForWindow(fiveH, [fiveH, week], NOW)).toBeUndefined()
    const weekEmpty = w('week', '7 天', 0, 48)
    expect(gatingWindowForWindow(weekEmpty, [fiveH, weekEmpty], NOW)).toBeUndefined()
  })

  it('月窗口耗尽时同时约束周窗口与 5 小时窗口，多个限制窗口取最晚恢复时间', () => {
    const month = w('month', '每月（共享）', 0, 300)
    const week = w('week', '7 天', 0, 120)
    const fiveH = w('5h', '5 小时', 100, 4)
    expect(gatingWindowForWindow(week, [month, week, fiveH], NOW)?.key).toBe('month')
    expect(gatingWindowForWindow(fiveH, [month, week, fiveH], NOW)?.key).toBe('month')
  })
})
