import type { LocalSubscriptionCandidate } from '../types'
import { readLocalClaudeToken, readLocalCodexAuth, readLocalCopilotToken, readLocalOpenCodeGoToken } from '../adapters/local-auth'
import { readDesktopKimiAccessTokens, readLocalKimiCliToken } from '../adapters/kimi-local'

/**
 * 探测本机已登录、可直接读取本地 Token 添加的订阅套餐。
 * 安全约束：返回值绝不包含 token / 密钥本身，只给可用状态与来源说明。
 */
export async function detectLocalSubscriptions(now = Date.now()): Promise<LocalSubscriptionCandidate[]> {
  const codex = readLocalCodexAuth(now)
  const codexSource = process.env.CODEX_HOME ? '$CODEX_HOME/auth.json' : '~/.codex/auth.json'

  const kimiDesktopCount = readDesktopKimiAccessTokens(now).length
  const kimiCliToken = kimiDesktopCount === 0 ? readLocalKimiCliToken(now) : undefined
  const kimiAvailable = kimiDesktopCount > 0 || Boolean(kimiCliToken)
  const kimiSource = kimiDesktopCount > 0 ? 'Kimi 桌面版登录态' : 'Kimi CLI 登录态'

  const claude = readLocalClaudeToken(now)
  const claudeSource = process.env.CLAUDE_CONFIG_DIR ? '$CLAUDE_CONFIG_DIR 凭证' : '~/.claude/.credentials.json'

  let copilotToken: string | undefined
  try {
    copilotToken = await readLocalCopilotToken()
  } catch {
    copilotToken = undefined
  }

  let openCodeToken: string | undefined
  try {
    openCodeToken = await readLocalOpenCodeGoToken(now)
  } catch {
    openCodeToken = undefined
  }

  return [
    {
      providerId: 'codex-plan',
      name: 'ChatGPT / Codex',
      available: Boolean(codex),
      source: codexSource,
      detail: codex ? '已检测到本机 Codex 登录态，自动读取 5 小时 / 7 天额度窗口' : '本机未检测到有效的 Codex 登录态',
    },
    {
      providerId: 'kimi-code-plan',
      name: 'Kimi Code Plan',
      available: kimiAvailable,
      source: kimiAvailable ? kimiSource : 'Kimi 桌面版 / CLI',
      detail: kimiAvailable ? '自动读取有效登录 Token，查月度共享额度并同步到期日（Go 档可用）' : '未检测到 Kimi 桌面版或 Kimi CLI 登录态',
    },
    {
      providerId: 'copilot-plan',
      name: 'GitHub Copilot',
      available: Boolean(copilotToken),
      source: 'GitHub CLI（gh）登录态',
      detail: copilotToken
        ? '已检测到本机 gh 登录 token，自动查询高级请求 / Chat 额度（需账号有有效 Copilot 订阅）'
        : '本机未检测到 gh CLI 登录 token（可运行 gh auth login 登录）',
    },
    {
      providerId: 'claude-plan',
      name: 'Claude Pro / Max',
      available: Boolean(claude),
      source: claudeSource,
      detail: claude
        ? `已检测到本机 Claude Code 登录态${claude.subscriptionType ? `（${claude.subscriptionType}）` : ''}`
        : '本机未检测到有效的 Claude Code 登录态',
    },
    {
      providerId: 'opencode-go',
      name: 'OpenCode Go（订阅）',
      available: Boolean(openCodeToken),
      source: 'OpenCode CLI 本地凭证',
      detail: openCodeToken
        ? '已检测到 OpenCode 本地登录凭证，自动查询 5 小时 / 每周 / 每月额度'
        : '本机未检测到 OpenCode CLI 登录凭证',
    },
  ]
}
