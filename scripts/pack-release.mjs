import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import JSZip from 'jszip'

const root = process.cwd()
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const releaseDir = path.join(root, 'release')

const serverFile = path.join(root, 'dist/server/server.mjs')
const webDir = path.join(root, 'dist/web')
for (const required of [serverFile, path.join(webDir, 'index.html')]) {
  try {
    await fs.access(required)
  } catch {
    console.error(`缺少构建产物：${path.relative(root, required)}，请先运行 npm run build`)
    process.exit(1)
  }
}

async function readNodeLicense() {
  const localCandidate = path.join(root, '.dev/portable/TokenPanel-1.1.2-win-x64/NODE-LICENSE.txt')
  try {
    return await fs.readFile(localCandidate, 'utf8')
  } catch {
    // 本地无缓存时从 Node 官方仓库拉取对应版本 LICENSE
  }
  const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`)
  if (!response.ok) throw new Error(`获取 Node LICENSE 失败：HTTP ${response.status}`)
  return response.text()
}

async function findNodeExe() {
  if (process.platform === 'win32') return process.execPath
  const candidate = path.join(root, '.dev/portable/TokenPanel-1.1.2-win-x64/node.exe')
  await fs.access(candidate)
  return candidate
}

async function addDir(zip, dir, prefix) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      await addDir(zip, full, rel)
    } else {
      zip.file(rel, await fs.readFile(full))
    }
  }
}

async function buildPackage({ rootName, includeNode }) {
  const zip = new JSZip()
  const prefix = rootName
  await addDir(zip, path.join(root, 'dist/server'), `${prefix}/app/server`)
  await addDir(zip, webDir, `${prefix}/app/web`)
  zip.file(`${prefix}/LICENSE`, await fs.readFile(path.join(root, 'LICENSE'), 'utf8'))
  zip.file(`${prefix}/NOTICE.md`, await fs.readFile(path.join(root, 'NOTICE.md'), 'utf8'))
  zip.file(`${prefix}/README.md`, await fs.readFile(path.join(root, 'README.md'), 'utf8'))

  const banner = includeNode ? '自带 Node.js 24 运行时，无需安装 Node' : '需要 Node.js 22 或更高版本'
  zip.file(
    `${prefix}/START-HERE.txt`,
    includeNode
      ? `TokenPanel ${version} Windows 便携版\n\n1. 解压到任意目录（不要直接在压缩包里运行）\n2. 双击 TokenPanel.cmd\n3. 浏览器会自动打开 http://127.0.0.1:5188\n4. 关闭命令行窗口即停止服务\n5. 数据保存在 %APPDATA%\\TokenPanel\n\n说明：\n- ${banner}\n- 仅支持 Windows x64\n- 模型排行默认使用共享 AA Key，也可在页面配置个人 Key\n- 端口被占用时，可先 set TOKENPANEL_PORT=5190 再运行 TokenPanel.cmd\n`
      : `TokenPanel ${version} 轻量版（需要 Node.js 22+）\n\nWindows:\n1. 安装 Node.js 22 或更高版本：https://nodejs.org/\n2. 解压后双击 TokenPanel.cmd\n3. 浏览器打开 http://127.0.0.1:5188\n\nmacOS / Linux:\n1. 安装 Node.js 22 或更高版本\n2. 解压后运行 sh start.sh\n3. 浏览器打开 http://127.0.0.1:5188\n\n数据目录：\n- Windows: %APPDATA%\\TokenPanel\n- macOS / Linux: ~/.tokenpanel\n\n关闭命令行窗口即停止服务。\n`,
  )
  const cmdBody = includeNode
    ? `@echo off\r\nchcp 65001 >/dev/null\r\nsetlocal\r\ncd /d "%~dp0"\r\nset "TOKENPANEL_OPEN=1"\r\necho TokenPanel ${version}\r\necho 数据目录：%APPDATA%\\TokenPanel\r\necho 关闭此窗口即停止服务。\r\n"%~dp0node.exe" "%~dp0app\\server\\server.mjs"\r\nif errorlevel 1 pause\r\n`
    : `@echo off\r\nchcp 65001 >/dev/null\r\nsetlocal\r\ncd /d "%~dp0"\r\nwhere node >/dev/null 2>/dev/null\r\nif errorlevel 1 (\r\n  echo 未找到 Node.js。请先安装 Node.js 22 或更高版本：https://nodejs.org/\r\n  pause\r\n  exit /b 1\r\n)\r\nset "TOKENPANEL_OPEN=1"\r\necho TokenPanel ${version}\r\necho 数据目录：%APPDATA%\\TokenPanel\r\necho 关闭此窗口即停止服务。\r\nnode "%~dp0app\\server\\server.mjs"\r\nif errorlevel 1 pause\r\n`
  zip.file(`${prefix}/TokenPanel.cmd`, cmdBody)
  if (includeNode) {
    zip.file(`${prefix}/node.exe`, await fs.readFile(await findNodeExe()))
    zip.file(`${prefix}/NODE-LICENSE.txt`, await readNodeLicense())
  } else {
    zip.file(`${prefix}/start.sh`, `#!/usr/bin/env sh\nset -eu\ncd "$(dirname "$0")"\ncommand -v node >/dev/null 2>&1 || { echo "需要 Node.js 22 或更高版本：https://nodejs.org/"; exit 1; }\nTOKENPANEL_OPEN=1 exec node "app/server/server.mjs"\n`, { unixPermissions: 0o755 })
  }

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 }, platform: 'UNIX' })
  const fileName = includeNode ? `tokenpanel-portable-win-x64-${version}.zip` : `tokenpanel-web-${version}.zip`
  await fs.mkdir(releaseDir, { recursive: true })
  const outPath = path.join(releaseDir, fileName)
  await fs.writeFile(outPath, buffer)
  return { fileName, outPath, bytes: buffer.length }
}

const portable = await buildPackage({ rootName: `TokenPanel-${version}-win-x64`, includeNode: true })
const web = await buildPackage({ rootName: `TokenPanel-${version}`, includeNode: false })

const sumLines = []
for (const item of [portable, web]) {
  const hash = createHash('sha256').update(await fs.readFile(item.outPath)).digest('hex')
  sumLines.push(`${hash} *${item.fileName}`)
}
const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt')
await fs.writeFile(sumsPath, `${sumLines.join('\n')}\n`, 'utf8')

for (const item of [portable, web]) {
  console.log(`[pack-release] release/${item.fileName} (${(item.bytes / 1024 / 1024).toFixed(2)} MB)`)
}
console.log(`[pack-release] release/SHA256SUMS.txt`)
