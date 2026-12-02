import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const skillRoot = path.resolve(scriptDirectory, '..')

function loadAutomator() {
  const require = createRequire(path.join(skillRoot, 'package.json'))
  try {
    return require('miniprogram-automator')
  } catch (error) {
    throw new Error(
      `缺少 miniprogram-automator。请先执行：cd ${skillRoot} && npm install\n${error.message}`,
    )
  }
}

function loadInternals() {
  const require = createRequire(path.join(skillRoot, 'package.json'))
  return {
    Connection: require('miniprogram-automator/out/Connection').default,
    MiniProgram: require('miniprogram-automator/out/MiniProgram').default,
  }
}

export function withTimeout(promise, timeoutMs, label) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} 超时（${timeoutMs}ms）`)),
        timeoutMs,
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

async function probeToolInfo(wsEndpoint, timeoutMs) {
  const { Connection } = loadInternals()
  const connection = await withTimeout(
    Connection.create(wsEndpoint),
    timeoutMs,
    'Automator 探测连接',
  )
  try {
    return await withTimeout(
      connection.send('Tool.getInfo'),
      timeoutMs,
      'Tool.getInfo',
    )
  } finally {
    await connection.dispose()
  }
}

async function connectCompatible(wsEndpoint, timeoutMs) {
  const automator = loadAutomator()
  let info
  try {
    info = await probeToolInfo(wsEndpoint, timeoutMs)
  } catch {
    return withTimeout(
      automator.connect({ wsEndpoint }),
      timeoutMs,
      'Automator 连接',
    )
  }

  if (info?.SDKVersion || !info?.version) {
    return withTimeout(
      automator.connect({ wsEndpoint }),
      timeoutMs,
      'Automator 连接',
    )
  }

  const { Connection, MiniProgram } = loadInternals()
  const connection = await withTimeout(
    Connection.create(wsEndpoint),
    timeoutMs,
    'Automator 兼容连接',
  )
  return new MiniProgram(connection)
}

export async function connectReady(wsEndpoint, {
  timeoutMs = 20000,
  pollMs = 500,
} = {}) {
  const miniProgram = await connectCompatible(wsEndpoint, timeoutMs)
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    try {
      const remaining = Math.max(1, deadline - Date.now())
      const page = await withTimeout(
        miniProgram.currentPage(),
        remaining,
        'currentPage',
      )
      if (page?.path) return { miniProgram, page }
    } catch {
      // The simulator can briefly lose its page while compiling or navigating.
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }

  await miniProgram.disconnect().catch(() => {})
  throw new Error(`Automator 已连接，但 ${timeoutMs}ms 内没有可用页面`)
}
