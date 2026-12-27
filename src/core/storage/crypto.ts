import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

const KEY_FILE = 'secret.key'
const VERSION = 'v1'

function decodeKey(raw: string): Buffer | undefined {
  const text = raw.trim()
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text) && !/^[A-Za-z0-9+/]{44}$/.test(text)) return undefined
  const key = Buffer.from(text, 'base64')
  return key.length === 32 ? key : undefined
}

/**
 * 只有文件明确不存在（ENOENT）时才生成新密钥。
 * 文件存在但读失败/内容损坏时绝不覆盖：否则旧密文会永久失去唯一解密密钥。
 * 恢复方式：从备份找回 secret.key，或由用户确认后手动移走损坏文件再启动（旧凭证需重填）。
 */
export async function loadOrCreateKey(dataDir: string): Promise<Buffer> {
  const file = path.join(dataDir, KEY_FILE)
  let raw: string
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`无法读取密钥文件 ${file}：${(error as Error).message}（已保留原文件，未重新生成密钥）`)
    }
    const key = randomBytes(32)
    await fs.mkdir(dataDir, { recursive: true })
    try {
      await fs.writeFile(file, key.toString('base64'), { mode: 0o600, flag: 'wx' })
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code === 'EEXIST') {
        return loadOrCreateKey(dataDir)
      }
      throw writeError
    }
    return key
  }

  const key = decodeKey(raw)
  if (key) return key
  const backup = `${file}.corrupt-${Date.now()}.bak`
  await fs.writeFile(backup, raw, { mode: 0o600 }).catch(() => undefined)
  throw new Error(
    `密钥文件 ${file} 内容无效，已停止启动并保留原文件${raw.trim() ? `（备份副本：${backup}）` : ''}。请勿直接删除，以免加密凭证永久无法恢复。`,
  )
}

export function encryptJson(key: Buffer, value: unknown): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plain = Buffer.from(JSON.stringify(value), 'utf8')
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return [VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join('.')
}

export function decryptJson<T>(key: Buffer, payload: string): T {
  const [version, ivB64, tagB64, dataB64] = payload.split('.')
  if (version !== VERSION || !ivB64 || !tagB64 || !dataB64) throw new Error('密文格式不正确')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  const plain = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()])
  return JSON.parse(plain.toString('utf8')) as T
}

export function encryptText(key: Buffer, text: string): string {
  return encryptJson(key, { value: text })
}

export function decryptText(key: Buffer, payload: string): string {
  return decryptJson<{ value: string }>(key, payload).value
}
