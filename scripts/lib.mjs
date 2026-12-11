import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

export const APP_CANDIDATES = [
  '/Applications/wechatwebdevtools.app',
  '/Applications/微信开发者工具.app',
]

export const EXIT_CODES = {
  success: 0,
  usage: 2,
  unavailable: 3,
  loginRequired: 4,
  conflict: 5,
  runtime: 6,
}

const INSTANCE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const DEVICE_SIZE_PATTERN = /^(\d{3,4})x(\d{3,4})@(\d(?:\.\d+)?)$/i

export function getDefaultPaths(env = process.env) {
  const home = env.HOME || os.homedir()
  const defaultRoot = path.join(home, '.wechatide-multi-instance')
  const layoutRoot = path.resolve(env.WECHATIDE_MULTI_HOME || defaultRoot)
  const stateRoot = path.resolve(
    env.WECHATIDE_MULTI_STATE_ROOT || layoutRoot,
  )
  const profilesRoot = path.resolve(
    env.WECHATIDE_MULTI_PROFILES_ROOT
      || path.join(layoutRoot, 'instances'),
  )
  const nativeProfileDir = path.join(
    home,
    'Library',
    'Application Support',
    '微信开发者工具',
  )
  return {
    layoutRoot,
    stateRoot,
    profilesRoot,
    nativeProfileDir,
    registryFile: path.join(stateRoot, 'instances.json'),
    locksDir: path.join(stateRoot, 'locks'),
    cliHomesDir: path.join(stateRoot, 'cli-homes'),
  }
}

export function normalizeInstanceName(name) {
  const value = String(name || '').trim()
  if (!INSTANCE_NAME_PATTERN.test(value)) {
    throw new Error(
      '实例名必须以小写字母开头，只能包含小写字母、数字和连字符，最长 32 个字符',
    )
  }
  return value
}

export function parseDeviceSpec(value) {
  const text = String(value || '').trim()
  if (!text) return null

  const match = text.match(DEVICE_SIZE_PATTERN)
  if (!match) return text

  const width = Number(match[1])
  const height = Number(match[2])
  const dpr = Number(match[3])
  if (width < 200 || width > 2000) {
    throw new Error('设备宽度必须在 200 到 2000 之间')
  }
  if (height < 200 || height > 3000) {
    throw new Error('设备高度必须在 200 到 3000 之间')
  }
  if (!Number.isFinite(dpr) || dpr < 1 || dpr > 4) {
    throw new Error('设备 DPR 必须在 1 到 4 之间')
  }

  return {
    name: `Codex ${width}x${height}@${dpr}`,
    width,
    height,
    dpr,
  }
}

export function describeDevice(device) {
  if (!device) return 'project default'
  if (typeof device === 'string') return device
  return `${device.name || 'custom'} (${device.width}x${device.height}@${device.dpr})`
}

export function parseCommandLine(argv) {
  const [command = 'help', ...rest] = argv
  const positionals = []
  const flags = {}

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }

    const equalsIndex = token.indexOf('=')
    if (equalsIndex > -1) {
      flags[token.slice(2, equalsIndex)] = token.slice(equalsIndex + 1)
      continue
    }

    const key = token.slice(2)
    const next = rest[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      index += 1
    } else {
      flags[key] = true
    }
  }

  return { command, positionals, flags }
}

export function requireAbsolutePath(value, label) {
  if (!value || value === true) {
    throw new Error(`${label} 不能为空`)
  }
  const resolved = path.resolve(String(value))
  if (!path.isAbsolute(resolved)) {
    throw new Error(`${label} 必须是绝对路径`)
  }
  return resolved
}

export function assertPort(value, label) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`${label} 必须是 1024 到 65535 之间的整数`)
  }
  return port
}

export async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export async function ensureDirectory(target) {
  await fs.mkdir(target, { recursive: true })
}

export async function readJson(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return structuredClone(fallback)
    throw new Error(`读取 JSON 失败：${filePath}\n${error.message}`)
  }
}

export function emptyRegistry() {
  return {
    version: 1,
    instances: {},
  }
}

export function validateRegistry(registry) {
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    throw new Error('实例注册表必须是 JSON 对象')
  }
  if (registry.version !== 1) {
    throw new Error(`不支持的注册表版本：${registry.version}`)
  }
  if (!registry.instances || typeof registry.instances !== 'object' || Array.isArray(registry.instances)) {
    throw new Error('注册表缺少 instances 对象')
  }

  const poolAccountKeys = new Set()
  for (const [name, instance] of Object.entries(registry.instances)) {
    normalizeInstanceName(name)
    if (!instance || typeof instance !== 'object' || Array.isArray(instance)) {
      throw new Error(`实例 ${name} 的配置无效`)
    }
    if (instance.ideHttpPort !== null && instance.ideHttpPort !== undefined) {
      assertPort(instance.ideHttpPort, `${name}.ideHttpPort`)
    } else if (instance.managed === false) {
      throw new Error(`${name}.ideHttpPort 不能为空`)
    }
    assertPort(instance.automationPort, `${name}.automationPort`)
    if (instance.callbackPort !== undefined) {
      assertPort(instance.callbackPort, `${name}.callbackPort`)
    }
    if (instance.cdpPort !== undefined) {
      assertPort(instance.cdpPort, `${name}.cdpPort`)
    }
    if (instance.minicodeMainPort !== undefined) {
      assertPort(instance.minicodeMainPort, `${name}.minicodeMainPort`)
    }
    if (instance.minicodeFallbackPort !== undefined) {
      assertPort(instance.minicodeFallbackPort, `${name}.minicodeFallbackPort`)
    }
    if (instance.pool === true) {
      if (!['pending', 'verified', 'expired', 'conflict'].includes(instance.authStatus)) {
        throw new Error(`${name}.authStatus 无效`)
      }
      if (instance.lease !== null && typeof instance.lease !== 'object') {
        throw new Error(`${name}.lease 必须是对象或 null`)
      }
      if (instance.lease) {
        if (!instance.lease.owner || !instance.lease.project) {
          throw new Error(`${name}.lease 缺少 owner 或 project`)
        }
        if (!['reserved', 'login_required', 'active'].includes(instance.lease.state)) {
          throw new Error(`${name}.lease.state 无效`)
        }
        if (Number.isNaN(Date.parse(instance.lease.acquiredAt))) {
          throw new Error(`${name}.lease.acquiredAt 无效`)
        }
      }
      if (instance.account !== undefined && typeof instance.account !== 'string') {
        throw new Error(`${name}.account 必须是字符串`)
      }
      if (instance.accountKey !== undefined && typeof instance.accountKey !== 'string') {
        throw new Error(`${name}.accountKey 必须是字符串`)
      }
      if (Boolean(instance.account) !== Boolean(instance.accountKey)) {
        throw new Error(`${name} 的 account 和 accountKey 必须同时存在`)
      }
      if (instance.accountKey) {
        if (poolAccountKeys.has(instance.accountKey)) {
          throw new Error(`profile 池中存在重复账号：${instance.account}`)
        }
        poolAccountKeys.add(instance.accountKey)
      }
      if (
        instance.identityStatus !== undefined
        && !['unverified', 'missing', 'verified', 'conflict'].includes(instance.identityStatus)
      ) {
        throw new Error(`${name}.identityStatus 无效`)
      }
      if (
        instance.accountFingerprint !== undefined
        && instance.accountFingerprint !== null
        && !/^[a-f0-9]{32}$/u.test(instance.accountFingerprint)
      ) {
        throw new Error(`${name}.accountFingerprint 格式无效`)
      }
    }
  }
  return registry
}

export async function loadRegistry(paths) {
  return validateRegistry(await readJson(paths.registryFile, emptyRegistry()))
}

export async function saveRegistry(paths, registry) {
  validateRegistry(registry)
  await ensureDirectory(paths.stateRoot)
  await writeFileAtomic(paths.registryFile, `${JSON.stringify(registry, null, 2)}\n`)
}

export async function writeFileAtomic(filePath, contents, mode) {
  const directory = path.dirname(filePath)
  await ensureDirectory(directory)
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  )
  await fs.writeFile(temporary, contents, mode ? { mode } : undefined)
  await fs.rename(temporary, filePath)
}

export async function resolveAppPath(explicitPath) {
  const candidates = explicitPath
    ? [path.resolve(explicitPath)]
    : APP_CANDIDATES
  for (const candidate of candidates) {
    if (await pathExists(path.join(candidate, 'Contents', 'Resources', 'app.asar'))) {
      return candidate
    }
  }
  throw new Error('找不到微信开发者工具，请用 --app 指定 .app 目录')
}

export async function readAppMetadata(appPath) {
  const infoPlist = path.join(appPath, 'Contents', 'Info.plist')
  const resources = path.join(appPath, 'Contents', 'Resources')
  const appAsarPath = path.join(resources, 'app.asar')
  const appAsarUnpackedPath = path.join(resources, 'app.asar.unpacked')
  const cliPath = path.join(appPath, 'Contents', 'MacOS', 'cli')
  const executable = path.join(appPath, 'Contents', 'MacOS', 'Electron')

  if (!(await pathExists(appAsarPath))) {
    throw new Error(`当前安装不是 Electron 版微信开发者工具：${appPath}`)
  }
  if (!(await pathExists(appAsarUnpackedPath))) {
    throw new Error(`微信开发者工具缺少 app.asar.unpacked：${appAsarUnpackedPath}`)
  }
  if (!(await pathExists(cliPath))) {
    throw new Error(`微信开发者工具缺少 CLI：${cliPath}`)
  }
  if (!(await pathExists(executable))) {
    throw new Error(`微信开发者工具缺少 Electron 入口：${executable}`)
  }

  const readPlistValue = (key) => execFileSync(
    '/usr/bin/plutil',
    ['-extract', key, 'raw', '-o', '-', infoPlist],
    { encoding: 'utf8' },
  ).trim()

  return {
    appPath,
    appAsarPath,
    appAsarUnpackedPath,
    cliPath,
    executable,
    bundleVersion: readPlistValue('CFBundleShortVersionString'),
  }
}

export function md5Hex(value) {
  return crypto.createHash('md5').update(value).digest('hex')
}

export function isTcpPortOpen(port, host = '127.0.0.1', timeoutMs = 600) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host })
    let settled = false
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function waitForTcp(port, {
  timeoutMs = 30000,
  intervalMs = 250,
  host = '127.0.0.1',
} = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isTcpPortOpen(port, host)) return true
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())))
  }
  return false
}

export function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export async function findFreePorts({
  existingInstances = {},
  cdpBase = 9330,
  automationBase = 9430,
} = {}) {
  const used = new Set()
  for (const instance of Object.values(existingInstances)) {
    for (const value of [
      instance.ideHttpPort,
      instance.cdpPort,
      instance.automationPort,
    ]) {
      if (value !== undefined && value !== null) used.add(Number(value))
    }
  }

  for (let offset = 0; offset < 500; offset += 1) {
    const candidate = {
      cdpPort: cdpBase + offset,
      automationPort: automationBase + offset,
    }
    const values = Object.values(candidate)
    if (values.some((port) => used.has(port))) continue
    if (values.some((port) => port > 65535)) break

    const availability = await Promise.all(values.map((port) => isTcpPortOpen(port)))
    if (availability.every((open) => !open)) return candidate
  }

  throw new Error('找不到可用的实例端口组')
}

export function listProcessRows() {
  const output = execFileSync(
    '/bin/ps',
    ['-axo', 'pid=,ppid=,rss=,command='],
    { encoding: 'utf8' },
  )
  return output
    .split('\n')
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((match) => ({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      command: match[4],
    }))
}

export function findProfileProcesses(rows, profileDir) {
  if (!profileDir) return []
  const expected = `--user-data-dir=${path.resolve(profileDir)}`
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const argumentPattern = new RegExp(`(?:^|\\s)${escaped}(?=\\s|$)`)
  return rows.filter((row) => argumentPattern.test(row.command))
}

export function findNativeProfileProcesses(rows) {
  return findElectronRootProcesses(rows)
    .filter((row) => !row.command.includes('--user-data-dir='))
}

export function findRootProcess(processes) {
  return processes.find(
    (row) => !row.command.includes(' --type=')
      && !row.command.includes('skill-index.js')
      && !row.command.includes('/js/common/cli/index.js')
      && !row.command.includes(' -e '),
  ) || null
}

export function findElectronRootProcesses(rows) {
  return rows.filter(
    (row) => row.command.includes('/Contents/MacOS/Electron')
      && !row.command.includes(' --type=')
      && !row.command.includes('skill-index.js')
      && !row.command.includes('/js/common/cli/index.js')
      && !row.command.includes(' -e '),
  )
}

export function getInstanceCapacity(rootInstances) {
  if (!Number.isInteger(rootInstances) || rootInstances < 0) {
    throw new Error(`根实例数量无效：${rootInstances}`)
  }
  const defaultDirectInstanceLimit = 2
  const remainingDefaultDirectSlots = Math.max(
    0,
    defaultDirectInstanceLimit - rootInstances,
  )
  return {
    defaultDirectInstanceLimit,
    remainingDefaultDirectSlots,
    extendedInstanceLimit: null,
    extendedInstancesSupported: true,
    totalInstanceHardLimit: null,
    nextInstanceRequiresExtend: remainingDefaultDirectSlots === 0,
  }
}

export function processTreeRssKb(rows, rootPid) {
  if (!rootPid) return 0
  const children = new Map()
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, [])
    children.get(row.ppid).push(row.pid)
  }

  let total = 0
  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop()
    const row = byPid.get(pid)
    if (row) total += row.rssKb
    for (const child of children.get(pid) || []) stack.push(child)
  }
  return total
}

export function processTreeCount(rows, rootPid) {
  if (!rootPid) return 0
  const children = new Map()
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, [])
    children.get(row.ppid).push(row.pid)
  }
  let count = 0
  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop()
    count += 1
    for (const child of children.get(pid) || []) stack.push(child)
  }
  return count
}

export async function runCommand(command, args, {
  cwd,
  env,
  timeoutMs = 30000,
  allowFailure = false,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 1000).unref()
      settle(new Error(`命令超时：${command} ${args.join(' ')}`))
    }, timeoutMs)
    timer.unref()

    const settle = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(result)
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', (error) => settle(error))
    child.once('close', (code, signal) => {
      const result = { code, signal, stdout, stderr }
      if (code === 0 || allowFailure) settle(null, result)
      else {
        const detail = (stderr || stdout).trim()
        settle(new Error(
          `命令失败（退出码 ${code}）：${command} ${args.join(' ')}${detail ? `\n${detail}` : ''}`,
        ))
      }
    })
  })
}

// 构造 open -n 的启动参数。background 时加 -j 并传 WDT_HIDE_LITE=1：LaunchServices
// 以隐藏状态启动，且 lite 窗口不显示也不激活（补丁见 package-hide.mjs）；
// 普通启动显式传空值覆盖外部环境，避免误隐藏窗口。
export function buildOpenArgs(appPath, appArgs, { background = false } = {}) {
  return [
    '-n',
    ...(background ? ['-j', '--env', 'WDT_HIDE_LITE=1'] : ['--env', 'WDT_HIDE_LITE=']),
    appPath,
    '--args',
    ...appArgs,
  ]
}

// 读取当前前台应用名。取不到（无辅助功能权限等）返回 null，调用方按未记录处理，
// 不让记录焦点失败拖垮启动。
export async function getFrontmostApplicationName() {
  if (process.platform !== 'darwin') return null
  try {
    const result = await runCommand('/usr/bin/osascript', [
      '-e',
      'tell application "System Events" to get name of first application process whose frontmost is true',
    ], { timeoutMs: 2000, allowFailure: true })
    const name = result.stdout.trim()
    return result.code === 0 && name ? name : null
  } catch {
    return null
  }
}

export async function getFrontmostApplicationPid() {
  if (process.platform !== 'darwin') return null
  try {
    const result = await runCommand('/usr/bin/osascript', [
      '-e',
      'tell application "System Events" to get unix id of first application process whose frontmost is true',
    ], { timeoutMs: 2000, allowFailure: true })
    const pid = Number(result.stdout.trim())
    return result.code === 0 && Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export async function getFrontmostWindowTitle() {
  if (process.platform !== 'darwin') return null
  try {
    const result = await runCommand('/usr/bin/osascript', [
      '-e',
      'tell application "System Events" to get title of first window of first application process whose frontmost is true',
    ], { timeoutMs: 2000, allowFailure: true })
    const title = result.stdout.trim()
    return result.code === 0 && title ? title : null
  } catch {
    return null
  }
}

export async function activateApplicationByName(name) {
  if (process.platform !== 'darwin' || !name) return false
  // 应用名要进 AppleScript 字符串字面量，先去掉引号和控制字符，避免拼出额外语句。
  const safeName = String(name).replace(/["\r\n]/g, '').trim()
  if (!safeName) return false
  try {
    const result = await runCommand('/usr/bin/osascript', [
      '-e',
      'tell application "' + safeName + '" to activate',
    ], { timeoutMs: 2000, allowFailure: true })
    return result.code === 0
  } catch {
    return false
  }
}

export function parseLastJsonObject(output) {
  const lines = String(output || '').split('\n').map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (!line.startsWith('{') && !line.startsWith('[')) continue
    try {
      return JSON.parse(line)
    } catch {
      // CLI output includes spinner lines; continue looking for the JSON result.
    }
  }
  return null
}

export async function readCliLogin(metadata, {
  ideHttpPort,
  env,
} = {}) {
  const args = ['islogin']
  if (ideHttpPort !== undefined && ideHttpPort !== null) {
    args.push('--port', String(ideHttpPort))
  }
  args.push('--lang', 'zh')
  const result = await runCommand(
    metadata.cliPath,
    args,
    { timeoutMs: 15000, allowFailure: true, env },
  )
  const parsed = parseLastJsonObject(result.stdout) || parseLastJsonObject(result.stderr)
  if (parsed && typeof parsed.login === 'boolean') {
    return {
      login: parsed.login,
      code: result.code,
      output: `${result.stdout}\n${result.stderr}`.trim(),
    }
  }
  return {
    login: null,
    code: result.code,
    output: `${result.stdout}\n${result.stderr}`.trim(),
  }
}

export async function resolveManagedIdeState(profileDir) {
  if (!profileDir) return null
  const entries = await fs.readdir(profileDir, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  let latest = null
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const defaultDir = path.join(profileDir, entry.name, 'Default')
    const idePath = path.join(defaultDir, '.ide')
    const statusPath = path.join(defaultDir, '.ide-status')
    const ideRaw = await fs.readFile(idePath, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!ideRaw) continue
    const ideHttpPort = Number.parseInt(ideRaw.trim(), 10)
    if (!Number.isInteger(ideHttpPort)) continue
    const statusRaw = await fs.readFile(statusPath, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const ideStat = await fs.stat(idePath).catch(() => null)
    const candidate = {
      dataPath: path.join(profileDir, entry.name),
      defaultDir,
      idePath,
      statusPath,
      ideHttpPort,
      serviceEnabled: statusRaw.trim() === 'On',
      modifiedAt: ideStat?.mtimeMs || 0,
    }
    if (!latest || candidate.modifiedAt > latest.modifiedAt) latest = candidate
  }
  return latest
}

export async function ensureCliHome(paths, name, profileDir) {
  const cliHome = path.join(paths.cliHomesDir, name)
  const supportDir = path.join(cliHome, 'Library', 'Application Support')
  const linkPath = path.join(supportDir, '微信开发者工具')
  await ensureDirectory(supportDir)
  const expectedTarget = path.resolve(profileDir)
  let currentTarget = null
  try {
    currentTarget = await fs.readlink(linkPath)
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error
  }
  if (currentTarget) {
    const resolvedCurrent = path.resolve(path.dirname(linkPath), currentTarget)
    if (resolvedCurrent === expectedTarget) {
      return { cliHome, linkPath }
    }
    await fs.unlink(linkPath)
  }
  await fs.symlink(expectedTarget, linkPath, 'dir')
  return { cliHome, linkPath }
}

export function stableHash(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function hashPath(target) {
  return stableHash(path.resolve(target)).slice(0, 24)
}

export async function acquireProjectLock(paths, projectPath, {
  staleMs = 5 * 60 * 1000,
} = {}) {
  await ensureDirectory(paths.locksDir)
  const lockPath = path.join(paths.locksDir, `${hashPath(projectPath)}.lock`)
  try {
    await fs.mkdir(lockPath)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const stat = await fs.stat(lockPath)
    if (Date.now() - stat.mtimeMs <= staleMs) {
      throw new Error(`项目正在被另一个多实例命令处理：${projectPath}`)
    }
    await fs.rm(lockPath, { recursive: true, force: true })
    await fs.mkdir(lockPath)
  }
  await fs.writeFile(
    path.join(lockPath, 'owner.json'),
    `${JSON.stringify({ pid: process.pid, projectPath, createdAt: new Date().toISOString() })}\n`,
  )
  let released = false
  return async () => {
    if (released) return
    released = true
    await fs.rm(lockPath, { recursive: true, force: true })
  }
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

export function formatBytes(kilobytes) {
  return `${(kilobytes / 1024).toFixed(1)} MB`
}
