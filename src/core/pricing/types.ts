import type { Currency } from '../types'

export interface PriceOverride {
  inputPerM: number
  outputPerM: number
  cacheReadPerM?: number
  cacheWritePerM?: number
  cacheWrite1hPerM?: number
  currency: Currency
}

export interface PriceOverridesFile {
  updatedAt: number
  models: Record<string, PriceOverride>
}

export interface PriceTier {
  aboveTokens: number
  inputPerM?: number
  outputPerM?: number
  cacheReadPerM?: number
  cacheWritePerM?: number
  cacheWrite1hPerM?: number
}

export interface ModelPrice {
  model: string
  provider?: string
  inputPerM: number
  outputPerM: number
  cacheReadPerM?: number
  cacheWritePerM?: number
  /** 1 小时缓存写入单价；缺省按 5m 写价的 1.6 倍（即输入价 2x / 1.25x）折算。 */
  cacheWrite1hPerM?: number
  maxInputTokens?: number
  mode?: string
  tiers?: PriceTier[]
}

export interface SnapshotFile {
  generatedAt: number
  source: string
  models: Record<string, ModelPrice>
}
