import type { AccountPublic, BillingMode, LogSourceBinding, LogSourceSetting } from '../types'
import { getProvider } from '../providers/registry'

/**
 * 按模型名归属：只认模型名里自带厂商的（kimi、glm、minimax、deepseek…）。
 * 同一预设存在多个账户时，先按 baseUrl 精确匹配，再退回该预设第一个已存在账户；
 * 想完全确定归属时请写带 providerPattern（厂商线索或 baseUrl）或 modelPattern 的显式绑定。
 */
const MODEL_RULES: Array<{ pattern: RegExp; providerIds: string[] }> = [
  { pattern: /kimi-for-coding|kimi-code\/|k3-/i, providerIds: ['kimi-code-plan'] },
  { pattern: /codex/i, providerIds: ['codex-plan'] },
  { pattern: /kimi|moonshot/i, providerIds: ['kimi-code-plan', 'kimi-cn', 'kimi-global'] },
  { pattern: /glm|zhipu|bigmodel/i, providerIds: ['glm-plan', 'zai-plan', 'zhipu-balance'] },
  { pattern: /minimax/i, providerIds: ['minimax-plan', 'minimax-balance'] },
  { pattern: /claude|anthropic/i, providerIds: ['claude-plan'] },
  { pattern: /gpt-|^o[134]/i, providerIds: ['codex-plan'] },
  { pattern: /deepseek/i, providerIds: ['deepseek'] },
  { pattern: /qwen|qwq|dashscope/i, providerIds: ['aliyun-bailian'] },
  { pattern: /gemini/i, providerIds: ['gemini'] },
  { pattern: /grok/i, providerIds: ['xai'] },
  { pattern: /step-?fun/i, providerIds: ['stepfun'] },
  { pattern: /groq/i, providerIds: ['groq'] },
  { pattern: /mistral/i, providerIds: ['mistral'] },
  { pattern: /hunyuan/i, providerIds: ['tencent-hunyuan'] },
  { pattern: /ernie|qianfan/i, providerIds: ['baidu-qianfan'] },
  { pattern: /doubao|volcengine/i, providerIds: ['volcengine-ark'] },
  { pattern: /sensenova/i, providerIds: ['sensenova'] },
]

const PROVIDER_HINT_RULES: Array<{ pattern: RegExp; providerIds: string[] }> = [
  // WorkBuddy 平台内可跑 Kimi/DeepSeek 等模型，但消耗的是 WorkBuddy 自身额度，固定归 WorkBuddy 账户，不走模型名规则。
  { pattern: /^workbuddy$/i, providerIds: ['workbuddy'] },
  { pattern: /bigmodel-start-plan/i, providerIds: ['glm-plan', 'zai-plan'] },
  { pattern: /bigmodel/i, providerIds: ['zhipu-balance'] },
  { pattern: /zhipu/i, providerIds: ['zhipu-balance', 'glm-plan'] },
  { pattern: /minimax/i, providerIds: ['minimax-plan', 'minimax-balance'] },
  { pattern: /moonshot|kimi/i, providerIds: ['kimi-code-plan', 'kimi-cn', 'kimi-global'] },
  { pattern: /anthropic|claude/i, providerIds: ['claude-plan'] },
  { pattern: /openai|gpt|codex/i, providerIds: ['codex-plan'] },
  { pattern: /openrouter/i, providerIds: ['openrouter'] },
  { pattern: /deepseek/i, providerIds: ['deepseek'] },
  { pattern: /google|gemini/i, providerIds: ['gemini'] },
  { pattern: /groq/i, providerIds: ['groq'] },
  { pattern: /opencode/i, providerIds: ['opencode-go', 'opencode-balance'] },
  { pattern: /mistral/i, providerIds: ['mistral'] },
  { pattern: /xai|grok/i, providerIds: ['xai'] },
]

export function accountBillingMode(account: AccountPublic): BillingMode | 'mixed' {
  const preset = getProvider(account.providerId)
  if (preset?.category === 'plan' || preset?.defaultBillingMode === 'plan') return 'plan'
  if (preset?.category === 'manual') {
    const hasPlan = (account.options.manualPlan?.windows?.length ?? 0) > 0
    const hasBalance = Boolean(account.options.manualBalance)
    if (hasPlan && hasBalance) return 'mixed'
    if (hasPlan) return 'plan'
  }
  return 'api'
}

export function logBillingModeForAccount(account: AccountPublic): BillingMode {
  const preset = getProvider(account.providerId)
  if (preset?.category === 'plan' || preset?.defaultBillingMode === 'plan') return 'plan'
  if ((account.options.manualPlan?.windows?.length ?? 0) > 0) return 'plan'
  return 'api'
}

function patternMatches(model: string, pattern?: string): boolean {
  if (!pattern) return false
  const text = pattern.trim()
  if (!text) return false
  try {
    return new RegExp(text, 'i').test(model)
  } catch {
    return model.toLowerCase().includes(text.toLowerCase())
  }
}

function normalizeBase(value?: string): string {
  return (value ?? '').trim().toLowerCase().replace(/\/+$/, '')
}

/** 同一预设多账户时，用日志/config 里的 baseUrl 缩小到具体账户。 */
function pickAmongCandidates(
  providerIds: string[],
  accounts: AccountPublic[],
  baseUrl?: string,
): AccountPublic | undefined {
  const candidates = providerIds.flatMap((providerId) =>
    accounts.filter((account) => account.providerId === providerId),
  )
  if (candidates.length === 0) return undefined
  const wanted = normalizeBase(baseUrl)
  if (wanted) {
    const exact = candidates.find((account) => normalizeBase(account.options.baseUrl) === wanted)
    if (exact) return exact
    const byHost = candidates.filter((account) => {
      const candidate = normalizeBase(account.options.baseUrl)
      return candidate && (wanted.startsWith(`${candidate}/`) || candidate.startsWith(`${wanted}/`))
    })
    if (byHost.length === 1) return byHost[0]
  }
  // 默认绑定偏好无 modelPattern 的第一条
  return candidates[0]
}

export function autoAccountForSource(sourceId: string, accounts: AccountPublic[]): string | undefined {
  const preferred: Record<string, string[]> = {
    workbuddy: ['workbuddy'],
    'kimi-work': ['kimi-code-plan'],
    'kimi-code': ['kimi-code-plan'],
    'kimi-cli': ['kimi-code-plan'],
    'claude-code': ['claude-plan'],
    codex: ['codex-plan'],
    opencode: ['opencode-go', 'opencode-balance'],
  }
  for (const providerId of preferred[sourceId] ?? []) {
    const account = accounts.find((item) => item.providerId === providerId)
    if (account) return account.id
  }
  return undefined
}

export function defaultBindingsFor(sourceId: string, accounts: AccountPublic[]): LogSourceBinding[] {
  const accountId = autoAccountForSource(sourceId, accounts)
  return accountId ? [{ accountId }] : []
}

export function suggestedProviders(model: string, hint?: string): string[] {
  if (hint) {
    const byHint = PROVIDER_HINT_RULES.find((rule) => rule.pattern.test(hint))?.providerIds
    if (byHint) return byHint
  }
  return MODEL_RULES.find((rule) => rule.pattern.test(model))?.providerIds ?? []
}

export interface AttributionContext {
  /** 客户端配置或日志中观测到的 baseUrl（用于同预设多账户归属）。 */
  baseUrl?: string
}

export function resolveAccountForRecord(
  model: string,
  setting: LogSourceSetting | undefined,
  accounts: AccountPublic[],
  hint?: string,
  context?: AttributionContext,
): { account?: AccountPublic; via: 'manual' | 'auto' | 'provider' | 'none' } {
  const bindings = setting?.bindings ?? []
  const byAccount = (accountId?: string) => (accountId ? accounts.find((item) => item.id === accountId) : undefined)
  const providerText = `${hint ?? ''} ${context?.baseUrl ?? ''}`.trim()
  const providerMatches = (pattern?: string) => !pattern || patternMatches(providerText, pattern)

  // 1. 显式“绑定账户 + 模型匹配”（可同时限制 providerPattern），顺序即优先级。失效账户绑定跳过继续匹配。
  for (const binding of bindings) {
    if (!binding.modelPattern) continue
    if (!patternMatches(model, binding.modelPattern)) continue
    if (!providerMatches(binding.providerPattern)) continue
    const account = byAccount(binding.accountId)
    if (account) return { account, via: 'manual' }
  }

  // 2. 显式厂商/baseUrl 绑定（无模型正则）：优先于通用厂商/模型名规则，解决同预设多账户混归。
  for (const binding of bindings) {
    if (!binding.providerPattern || binding.modelPattern) continue
    if (!providerMatches(binding.providerPattern)) continue
    const account = byAccount(binding.accountId)
    if (account) return { account, via: 'manual' }
  }

  // WorkBuddy 多账号标签（workbuddy:<uid>）：仅允许上方规则 1/2 的显式绑定归并，未命中不归属，绝不落入模型名规则。
  if (hint && /^workbuddy:/i.test(hint)) return { via: 'none' }

  // 3. 日志自带的厂商线索（provider_id 等）。
  if (hint) {
    for (const rule of PROVIDER_HINT_RULES) {
      if (!rule.pattern.test(hint)) continue
      const account = pickAmongCandidates(rule.providerIds, accounts, context?.baseUrl)
      return account ? { account, via: 'provider' } : { via: 'none' }
    }
  }

  // 4. 模型规则。
  for (const rule of MODEL_RULES) {
    if (!rule.pattern.test(model)) continue
    const account = pickAmongCandidates(rule.providerIds, accounts, context?.baseUrl)
    return account ? { account, via: 'auto' } : { via: 'none' }
  }

  // 5. 默认兜底绑定（既没有模型匹配，也没有 providerPattern）。
  for (const binding of bindings) {
    if (binding.modelPattern || binding.providerPattern) continue
    const account = byAccount(binding.accountId)
    if (account) return { account, via: 'manual' }
  }
  return { via: 'none' }
}

export function bindingsChanged(before: LogSourceBinding[], after: LogSourceBinding[]): boolean {
  if (before.length !== after.length) return true
  return before.some((binding, index) => {
    const other = after[index]
    return binding.accountId !== other?.accountId
      || binding.modelPattern !== other?.modelPattern
      || binding.providerPattern !== other?.providerPattern
  })
}

export function reboundSources(previous: LogSourceSetting[], next: LogSourceSetting[]): LogSourceSetting[] {
  return next.filter((source) => {
    const old = previous.find((item) => item.id === source.id)
    const pathsBefore = (old?.paths ?? []).join('|')
    const pathsAfter = (source.paths ?? []).join('|')
    return old !== undefined && (bindingsChanged(old.bindings, source.bindings) || pathsBefore !== pathsAfter)
  })
}

export function bindingKey(binding: LogSourceBinding): string {
  const pattern = binding.modelPattern?.trim() ?? ''
  const provider = binding.providerPattern?.trim() ?? ''
  return `pattern:${pattern}:provider:${provider}:account:${provider || pattern ? '' : binding.accountId ?? ''}`
}

/**
 * 为本地多个 WorkBuddy 套餐账户自动维护按用户 ID 的 providerPattern 绑定：
 * 已匹配的绑定保持稳定；新出现的 WorkBuddy 用户优先配给标签带其 UID 前缀的空闲账户，否则配给尚未绑定的账户。
 * 不会把两个不同 WorkBuddy 用户并进同一个账户。
 */
export function reconcileWorkBuddyBindings(
  bindings: LogSourceBinding[],
  knownUserIds: string[],
  accounts: AccountPublic[],
): LogSourceBinding[] {
  const validAccountIds = new Set(accounts.filter((item) => item.enabled).map((item) => item.id))
  const kept = bindings.filter((binding) => binding.accountId && validAccountIds.has(binding.accountId) && (binding.modelPattern || binding.providerPattern))
  const wbAccounts = accounts.filter((item) => item.providerId === 'workbuddy' && item.enabled)
  const usedAccounts = new Set(kept.map((binding) => binding.accountId as string))

  const coversUid = (uid: string) =>
    kept.some((binding) => binding.providerPattern && patternMatches(`workbuddy:${uid}`, binding.providerPattern))

  const added: LogSourceBinding[] = []
  for (const uid of knownUserIds) {
    if (coversUid(uid)) continue
    const shortUid = uid.slice(0, 8).toLowerCase()
    const byLabel = wbAccounts.find((item) => !usedAccounts.has(item.id) && item.label.toLowerCase().includes(shortUid))
    const target = byLabel ?? wbAccounts.find((item) => !usedAccounts.has(item.id))
    if (!target) continue
    const binding: LogSourceBinding = { accountId: target.id, providerPattern: `^workbuddy:${uid}$` }
    kept.push(binding)
    added.push(binding)
    usedAccounts.add(target.id)
  }

  // 没有任何按用户绑定时保留原裸绑定；一旦有按用户绑定就剔除裸默认绑定，避免兜到错误账户。
  if (added.length === 0 && kept.some((binding) => binding.providerPattern)) return kept
  if (added.length === 0) return bindings
  return kept.filter((binding) => binding.providerPattern || binding.modelPattern)
}
