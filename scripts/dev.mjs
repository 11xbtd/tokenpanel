import { spawn } from 'node:child_process'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 解析 CLI 里的 --port / --host（兼容 --port=1234 与 -p 1234），其余参数原样透传给 Vite。
const argv = process.argv.slice(2)
let portArg
let hostArg
const passthrough = []
for (let i = 0; i < argv.length; i++) {
  const item = argv[i]
  if (item === '--port' || item === '-p') {
    portArg = argv[++i]
  } else if (item.startsWith('--port=')) {
    portArg = item.slice('--port='.length)
  } else if (item.startsWith('-p') && item.length > 2) {
    portArg = item.slice(2)
  } else if (item === '--host') {
    hostArg = argv[++i]
  } else if (item.startsWith('--host=')) {
    hostArg = item.slice('--host='.length)
  } else {
    passthrough.push(item)
  }
}

const webPort = Number(portArg ?? process.env.PORT ?? 5173)
const host = hostArg ?? process.env.TOKENPANEL_DEV_HOST ?? '127.0.0.1'

function canListen(port, bindHost = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(port, bindHost, () => {
      server.close(() => resolve(true))
    })
  })
}

async function pickApiPort() {
  if (process.env.TOKENPANEL_API_PORT) return Number(process.env.TOKENPANEL_API_PORT)
  if (await canListen(5188)) return 5188
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const picked = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(picked))
    })
  })
}

const apiPort = await pickApiPort()
const children = []
let shuttingDown = false

function stopAll(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  for (const child of children) {
    if (!child.killed) child.kill('SIGTERM')
  }
  const timer = setTimeout(() => process.exit(code), 1500)
  timer.unref?.()
  if (children.every((child) => child.exitCode !== null)) process.exit(code)
}

const apiChild = spawn(process.execPath, [path.join(root, 'scripts', 'dev-server.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    TOKENPANEL_PORT: String(apiPort),
    TOKENPANEL_OPEN: '0',
  },
})
children.push(apiChild)

const viteArgs = [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(webPort), '--strictPort']
if (host) viteArgs.push('--host', host)
viteArgs.push(...passthrough)

const webChild = spawn(process.execPath, viteArgs, {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    TOKENPANEL_API_PORT: String(apiPort),
  },
})
children.push(webChild)

console.log(`[dev] API 代理目标端口：${apiPort}，Web 预览端口：${webPort}`)

apiChild.on('exit', (code) => {
  if (!shuttingDown) {
    console.error(`[dev] API 服务退出（code=${code}）`)
    stopAll(code ?? 1)
  }
})
webChild.on('exit', (code) => {
  if (!shuttingDown) stopAll(code ?? 0)
})
process.on('SIGINT', () => stopAll(0))
process.on('SIGTERM', () => stopAll(0))
