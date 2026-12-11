#!/usr/bin/env node

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import {
  EXIT_CODES,
  acquireProjectLock,
  activateApplicationByName,
  assertPort,
  buildOpenArgs,
  describeDevice,
  ensureDirectory,
  ensureCliHome,
  findElectronRootProcesses,
  findFreePorts,
  findNativeProfileProcesses,
  findProfileProcesses,
  findRootProcess,
  formatBytes,
  getDefaultPaths,
  getFrontmostApplicationName,
  getFrontmostApplicationPid,
  getFrontmostWindowTitle,
  getInstanceCapacity,
  isTcpPortOpen,
  listProcessRows,
  loadRegistry,
  md5Hex,
  normalizeInstanceName,
  parseCommandLine,
  parseDeviceSpec,
  pathExists,
  processTreeCount,
  processTreeRssKb,
  readAppMetadata,
  readCliLogin,
  requireAbsolutePath,
  resolveManagedIdeState,
  resolveAppPath,
  runCommand,
  saveRegistry,
  shellQuote,
  sleep,
  waitForTcp,
} from './lib.mjs'
import { setDeviceViaCdp } from './cdp-device.mjs'
import {
  extractLoginQr,
  inspectLoginPage,
  switchToQrLogin,
} from './login-qr.mjs'
import { prepareExtendedRuntime } from './minicode-runtime.mjs'
import { detectPinMode, normalizePinMode, syncPackagePin } from './package-pin.mjs'
import { syncHidePatches } from './package-hide.mjs'
import { readAccountFingerprint } from './account-identity.mjs'
import {
  accountKeyFor,
  assignPoolLease,
  createPoolMetadata,
  isPoolLeaseStale,
  isPoolProfileName,
  markPoolProfileLoginRequired,
  markPoolProfileVerified,
  nextPoolProfileName,
  normalizeAccountLabel,
  parseLeaseTtl,
  releasePoolLease,
  selectPoolProfile,
  summarizePool,
} from './profile-pool.mjs'
import { cleanProfileCaches } from './profile-cache.mjs'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const skillRoot = path.resolve(scriptDirectory, '..')
const LOGIN_WAIT_TIMEOUT_MS = 120000

class CliError extends Error {
  constructor(message, exitCode = EXIT_CODES.runtime, details = {}) {
    super(message)
    this.exitCode = exitCode
    this.details = details
  }
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function withTimeoutPromise(promise, timeoutMs, label) {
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

function requireMacOS() {
  if (process.platform !== 'darwin') {
    throw new CliError('当前 skill 只支持 macOS', EXIT_CODES.unavailable)
  }
}

function requireInstance(registry, name) {
  const normalized = normalizeInstanceName(name)
  const instance = registry.instances[normalized]
  if (!instance) {
    throw new CliError(
      `未找到实例 ${normalized}，先执行 add 或 register`,
      EXIT_CODES.usage,
    )
  }
  return { name: normalized, instance }
}

function resolveOwner(flags) {
  const owner = String(
    flags.owner
    || process.env.CODEX_THREAD_ID
    || process.env.CODEX_SESSION_ID
    || `cwd:${process.cwd()}`,
  ).trim()
  if (!owner) {
    throw new CliError('profile 租约缺少 owner，请传入 --owner', EXIT_CODES.usage)
  }
  return owner
}

function requireAccountLabel(value) {
  try {
    return normalizeAccountLabel(value)
  } catch (error) {
    throw new CliError(error.message, EXIT_CODES.usage)
  }
}

function isNativeProfile(instance) {
  return instance?.profileMode === 'native'
}

function findInstanceProfileProcesses(rows, instance) {
  return isNativeProfile(instance)
    ? findNativeProfileProcesses(rows)
    : findProfileProcesses(rows, instance?.profileDir)
}

function nativeSessionId(name, instance) {
  return `codex-${name}-${instance.cdpPort}`
}

function isManagedNativeRoot(name, instance, root) {
  return isNativeProfile(instance)
    && Boolean(root?.command.includes(`--app-session-id=${nativeSessionId(name, instance)}`))
}

function cleanupDeadPoolLeases(registry, rows) {
  const released = []
  for (const [name, instance] of Object.entries(registry.instances)) {
    if (!instance.pool || !instance.lease) continue
    const root = findRootProcess(findInstanceProfileProcesses(rows, instance))
    if (root) continue
    const acquiredAt = Date.parse(instance.lease.acquiredAt)
    if (
      instance.lease.state === 'reserved'
      && Number.isFinite(acquiredAt)
      && Date.now() - acquiredAt < 2 * 60 * 1000
    ) {
      continue
    }
    released.push({
      name,
      owner: instance.lease.owner,
      state: instance.lease.state,
      acquiredAt: instance.lease.acquiredAt,
    })
    releasePoolLease(instance)
  }
  return released
}

async function deleteExpiredPoolProfiles(paths, registry, rows) {
  const removed = []
  for (const [name, instance] of Object.entries(registry.instances)) {
    if (
      !instance.pool
      || isNativeProfile(instance)
      || instance.lease
      || instance.authStatus !== 'expired'
      || findRootProcess(findInstanceProfileProcesses(rows, instance))
    ) {
      continue
    }
    try {
      await fs.rm(instance.profileDir, { recursive: true, force: true })
      await fs.rm(path.join(paths.cliHomesDir, name), {
        recursive: true,
        force: true,
      })
      delete registry.instances[name]
      removed.push(name)
    } catch (error) {
      removed.push({ name, error: error.message })
    }
  }
  return removed
}

async function closeLoginPreviews(name) {
  if (process.platform !== 'darwin') return false
  const prefix = `${name}-login`
  // AppleScript can launch Preview while loading its dictionary before reaching the running check.
  const script = `
function run(args) {
  const preview = Application('com.apple.Preview')
  if (!preview.running()) return

  // Close from the end because document indices shift after each close.
  for (const document of preview.documents().reverse()) {
    if (document.name().startsWith(args[0])) {
      document.close({ saving: 'no' })
    }
  }
}
`
  try {
    const result = await runCommand('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, prefix], {
      timeoutMs: 2000,
      allowFailure: true,
    })
    return result.code === 0
  } catch {
    return false
  }
}

function assertPortsUnique(registry, name, candidate) {
  const values = [
    ['IDE HTTP', candidate.ideHttpPort],
    ['callback', candidate.callbackPort],
    ['CDP', candidate.cdpPort],
    ['Automator', candidate.automationPort],
    ['minicode 主端口', candidate.minicodeMainPort],
    ['minicode 回退端口', candidate.minicodeFallbackPort],
  ].filter(([, value]) => value !== undefined && value !== null)

  const ports = values.map(([, value]) => Number(value))
  if (new Set(ports).size !== ports.length) {
    throw new CliError('同一实例的端口不能重复', EXIT_CODES.usage)
  }

  for (const [otherName, instance] of Object.entries(registry.instances)) {
    if (otherName === name) continue
    for (const [label, port] of values) {
      const existingPorts = [
        instance.ideHttpPort,
        instance.callbackPort,
        instance.cdpPort,
        instance.automationPort,
        instance.minicodeMainPort,
        instance.minicodeFallbackPort,
      ].filter((value) => value !== undefined && value !== null)
      if (existingPorts.some((existingPort) => Number(existingPort) === Number(port))) {
        throw new CliError(
          `${label} 端口 ${port} 已被实例 ${otherName} 使用`,
          EXIT_CODES.conflict,
        )
      }
    }
  }
}

function assertManagedProfile(paths, profileDir, { native = false } = {}) {
  const resolved = path.resolve(profileDir)
  if (native) {
    if (resolved !== path.resolve(paths.nativeProfileDir)) {
      throw new CliError(
        `native profile 必须使用默认开发者工具目录：${paths.nativeProfileDir}`,
        EXIT_CODES.usage,
      )
    }
    return
  }
  const root = `${paths.profilesRoot}${path.sep}`
  if (!`${resolved}${path.sep}`.startsWith(root)) {
    throw new CliError(
      `profile 必须位于 ${paths.profilesRoot} 下，拒绝使用默认开发者工具 profile`,
      EXIT_CODES.usage,
    )
  }
  const defaultRoots = [
    path.join(os.homedir(), 'Library', 'Application Support', '微信开发者工具'),
    path.join(os.homedir(), 'Library', 'Application Support', '微信web开发者工具'),
  ].map((value) => path.resolve(value))
  if (defaultRoots.some((rootPath) => resolved === rootPath || resolved.startsWith(`${rootPath}${path.sep}`))) {
    throw new CliError('不能把实例 profile 指向默认开发者工具数据目录', EXIT_CODES.usage)
  }
}

function formatCacheSize(bytes) {
  return formatBytes(Math.round(Number(bytes || 0) / 1024))
}

async function cleanStoppedProfileCaches(paths, instance, {
  dryRun = false,
} = {}) {
  const runtime = await findInstanceRuntime(instance)
  if (runtime.root) {
    return {
      skipped: true,
      reason: 'running',
      rootPid: runtime.root.pid,
    }
  }
  assertManagedProfile(paths, instance.profileDir, {
    native: isNativeProfile(instance),
  })
  return cleanProfileCaches(instance.profileDir, { dryRun })
}

async function createManagedInstance({
  paths,
  registry,
  name,
  project,
  device,
  flags,
  pool,
}) {
  const allocated = await findFreePorts({ existingInstances: registry.instances })
  const ports = {
    ideHttpPort: flags['ide-port'] ? assertPort(flags['ide-port'], '--ide-port') : null,
    cdpPort: flags['cdp-port'] ? assertPort(flags['cdp-port'], '--cdp-port') : allocated.cdpPort,
    automationPort: flags['automation-port']
      ? assertPort(flags['automation-port'], '--automation-port')
      : allocated.automationPort,
  }
  assertPortsUnique(registry, name, ports)

  const profileDir = path.resolve(
    flags.profile
      ? String(flags.profile)
      : path.join(paths.profilesRoot, name),
  )
  assertManagedProfile(paths, profileDir)

  const instance = {
    managed: true,
    project,
    profileDir,
    device: device || null,
    ...ports,
    createdAt: new Date().toISOString(),
  }
  if (pool) {
    Object.assign(instance, createPoolMetadata())
  }
  registry.instances[name] = instance
  return instance
}

async function prepareInstanceExtension(metadata, registry, name, instance, flags) {
  if (instance.extendedRuntime) return instance
  const { mainPort, fallbackPort } = await allocateMiniCodePorts(
    registry,
    flags['minicode-port'],
    flags['minicode-fallback-port'],
  )
  const prepared = await prepareExtendedRuntime({
    profileDir: instance.profileDir,
    projectPath: instance.project,
    appMetadata: metadata,
    mainPort,
    fallbackPort,
  })
  instance.extendedRuntime = true
  instance.minicodeMainPort = mainPort
  instance.minicodeFallbackPort = fallbackPort
  instance.runtimeVersion = prepared.version
  instance.extendedAt = new Date().toISOString()
  return {
    name,
    instance,
    prepared,
    mainPort,
    fallbackPort,
  }
}

async function ensureTwoInstanceLimit(registry, targetName, rows) {
  const roots = findElectronRootProcesses(rows)
  const target = registry.instances[targetName]
  if (target?.extendedRuntime) return
  const targetProcesses = findInstanceProfileProcesses(rows, target)
  if (findRootProcess(targetProcesses)) return
  if (roots.length >= 2) {
    throw new CliError(
      '当前已经有 2 个开发者工具根实例。当前 Stable 版内置 minicode 只有两个端口，未打补丁时不支持直接启动第 3 个实例。',
      EXIT_CODES.conflict,
      { rootPids: roots.map((row) => row.pid) },
    )
  }
}

async function launchManagedInstance(metadata, name, instance, { background = false } = {}) {
  if (!isNativeProfile(instance)) await ensureDirectory(instance.profileDir)
  const args = [
    '--cli',
    '--enable-service-port',
    ...(!isNativeProfile(instance) ? [`--user-data-dir=${instance.profileDir}`] : []),
    `--remote-debugging-address=127.0.0.1`,
    `--remote-debugging-port=${instance.cdpPort}`,
    `--app-session-id=${nativeSessionId(name, instance)}`,
  ]

  // background 时 buildOpenArgs 会加 open -j，窗口隐藏启动（原因见 lib.mjs）。
  const child = spawn(
    '/usr/bin/open',
    buildOpenArgs(metadata.appPath, args, { background }),
    { detached: true, stdio: 'ignore' },
  )
  child.unref()
}

async function getCliEnvironment(paths, name, instance) {
  if (instance.managed === false || isNativeProfile(instance)) return undefined
  const { cliHome } = await ensureCliHome(paths, name, instance.profileDir)
  return { HOME: cliHome }
}

async function runInstanceCli(metadata, paths, name, instance, args, options = {}) {
  const env = await getCliEnvironment(paths, name, instance)
  return runCommand(metadata.cliPath, args, { ...options, env })
}

async function resolveEffectiveIdeState(instance) {
  if (instance.managed === false) {
    return instance.ideHttpPort
      ? {
          ideHttpPort: instance.ideHttpPort,
          serviceEnabled: true,
        }
      : null
  }
  return resolveManagedIdeState(instance.profileDir)
}

async function readCdpTargets(cdpPort) {
  if (!cdpPort) return []
  try {
    const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
      signal: AbortSignal.timeout(1200),
    })
    if (!response.ok) return []
    const targets = await response.json()
    return Array.isArray(targets) ? targets : []
  } catch {
    return []
  }
}

async function inspectManagedLogin(instance) {
  try {
    return await inspectLoginPage({
      cdpPort: instance.cdpPort,
      timeoutMs: 3000,
    })
  } catch {
    return {
      present: null,
      state: 'unavailable',
    }
  }
}

function loginRequiredGuidance(name, login) {
  switch (login?.state) {
    case 'awaiting_confirmation':
      return `实例 ${name} 已扫码成功，但微信开发者工具的桌面确认尚未完成；请手动确认页面显示的账号，不要重新扫码，然后重新执行 start。`
    case 'scan_pending':
      return `实例 ${name} 已扫码，正在等待手机端确认；不要刷新二维码，请完成手机确认后重新执行 start。`
    case 'expired':
      return `实例 ${name} 的微信登录二维码已过期。请执行 qr ${name} --open 获取新二维码。`
    case 'qr_ready':
      return `实例 ${name} 正在等待微信扫码。请执行 qr ${name} --open 获取二维码；扫码后该命令会继续等待登录，最长 2 分钟。`
    default:
      return `实例 ${name} 尚未登录微信开发者工具。请执行 qr ${name} --open 获取二维码；扫码后该命令会继续等待登录，最长 2 分钟。`
  }
}

function createLoginRequiredError(name, instance, login) {
  return new CliError(
    loginRequiredGuidance(name, login),
    EXIT_CODES.loginRequired,
    {
      name,
      profileDir: instance.profileDir,
      cdpPort: instance.cdpPort,
      loginState: login?.state || 'unknown',
    },
  )
}

function loginWaitStateMessage(state) {
  switch (state) {
    case 'qr_ready':
      return '二维码已打开，等待微信扫码；命令会继续等待，最长 2 分钟。'
    case 'scan_pending':
      return '已检测到扫码，请在手机上完成确认；不要重新扫码。'
    case 'awaiting_confirmation':
      return '已扫码，请手动点击桌面“微信快捷登录”完成确认；脚本不会替你选择账号。'
    case 'login_completed':
      return '登录页已关闭，正在等待开发者工具启动。'
    default:
      return null
  }
}

async function showsLoggedInEntrance(cdpPort) {
  const targets = await readCdpTargets(cdpPort)
  const target = targets.find((item) => (
    item.webSocketDebuggerUrl
    && String(item.url || '').includes('electron-entrance.html')
  ))
  if (!target) return false

  const socket = new WebSocket(target.webSocketDebuggerUrl)
  try {
    await withTimeoutPromise(new Promise((resolve, reject) => {
      socket.once('open', resolve)
      socket.once('error', reject)
    }), 2000, '连接 entrance CDP')
    const result = await withTimeoutPromise(new Promise((resolve, reject) => {
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString())
        if (message.id !== 1) return
        if (message.error) reject(new Error(message.error.message || 'CDP 命令失败'))
        else resolve(message.result)
      })
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: 'document.body?.innerText || ""',
          returnByValue: true,
        },
      }))
    }), 2000, '读取 entrance 页面')
    const text = result?.result?.value || ''
    return (
      text.includes('小程序')
      && text.includes('小游戏')
      && !text.includes('游客模式')
      && !text.includes('微信快捷登录')
    )
  } catch {
    return false
  } finally {
    socket.close()
  }
}

async function waitForQrLoginCompletion(instance, onStateChange = () => {}) {
  const startedAt = Date.now()
  const deadline = startedAt + LOGIN_WAIT_TIMEOUT_MS
  let lastState = 'qr_ready'
  let previousState = null

  while (Date.now() < deadline) {
    const login = await inspectManagedLogin(instance)
    if (login.present) {
      lastState = login.state
      if (login.state !== previousState) {
        previousState = login.state
        onStateChange(login.state)
      }
      if (login.state === 'expired') {
        return {
          loggedIn: false,
          reason: 'expired',
          state: login.state,
          waitedMs: Date.now() - startedAt,
        }
      }
    } else if (login.present === false) {
      if (lastState !== 'login_completed' && previousState !== 'login_completed') {
        previousState = 'login_completed'
        onStateChange('login_completed')
      }
      lastState = 'login_completed'
      const ideState = await resolveManagedIdeState(instance.profileDir)
      if (
        ideState?.serviceEnabled
        && await isTcpPortOpen(ideState.ideHttpPort)
      ) {
        return {
          loggedIn: true,
          state: 'ready',
          ideHttpPort: ideState.ideHttpPort,
          waitedMs: Date.now() - startedAt,
        }
      }
      if (await showsLoggedInEntrance(instance.cdpPort)) {
        return {
          loggedIn: true,
          state: 'logged_in',
          ideHttpPort: ideState?.ideHttpPort || null,
          waitedMs: Date.now() - startedAt,
        }
      }
    }
    await sleep(500)
  }

  return {
    loggedIn: false,
    reason: 'timeout',
    state: lastState,
    waitedMs: Date.now() - startedAt,
  }
}

async function waitForManagedStartup(name, instance, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastState = null
  let missingSince = null
  while (Date.now() < deadline) {
    const runtime = await findInstanceRuntime(instance)
    if (!runtime.root) {
      missingSince ||= Date.now()
      if (Date.now() - missingSince > 5000) {
        throw new CliError(
          '开发者工具进程未启动或已退出，请检查 profile、单实例锁或应用日志',
          EXIT_CODES.unavailable,
          { name, profileDir: instance.profileDir },
        )
      }
      await sleep(300)
      continue
    }
    missingSince = null

    const state = await resolveManagedIdeState(instance.profileDir)
    if (state) {
      lastState = state
      if (state.serviceEnabled && await isTcpPortOpen(state.ideHttpPort)) {
        return { state, loginRequired: false }
      }
    }

    const login = await inspectManagedLogin(instance)
    if (login.present) {
      return {
        state: lastState,
        loginRequired: true,
        login,
      }
    }
    if (await showsLoggedInEntrance(instance.cdpPort)) {
      return {
        state: lastState,
        loginRequired: false,
        restartRequired: true,
        rootPid: runtime.root.pid,
      }
    }
    await sleep(300)
  }

  throw new CliError(
    `实例 ${instance.profileDir} 在 ${timeoutMs}ms 内没有完成启动`,
    EXIT_CODES.unavailable,
    {
      profileDir: instance.profileDir,
      cdpPort: instance.cdpPort,
      state: lastState,
    },
  )
}

async function restartManagedInstance(metadata, name, instance, rootPid, { background = false } = {}) {
  if (rootPid) {
    try {
      process.kill(rootPid, 'SIGTERM')
    } catch {}
  }
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    if (!(await findInstanceRuntime(instance)).root) break
    await sleep(250)
  }
  const remaining = await findInstanceRuntime(instance)
  if (remaining.root) {
    try {
      process.kill(remaining.root.pid, 'SIGKILL')
    } catch {}
  }
  await sleep(500)
  await launchManagedInstance(metadata, name, instance, { background })
}

async function closeExternalNativeInstance(metadata, paths, name, instance, root) {
  if (
    !isNativeProfile(instance)
    || !root
    || isManagedNativeRoot(name, instance, root)
  ) {
    return null
  }

  let method = null
  const ideState = await resolveManagedIdeState(instance.profileDir)
  if (ideState?.ideHttpPort) {
    try {
      await runInstanceCli(
        metadata,
        paths,
        name,
        instance,
        ['quit', '--lang', 'zh'],
        { timeoutMs: 15000 },
      )
      method = 'cli'
    } catch {}
  }

  let deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (!(await findInstanceRuntime(instance)).root) {
      return {
        replaced: true,
        method: method || 'natural-exit',
        pid: root.pid,
      }
    }
    await sleep(250)
  }

  try {
    process.kill(root.pid, 'SIGTERM')
    method = 'sigterm'
  } catch {}
  deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (!(await findInstanceRuntime(instance)).root) {
      return { replaced: true, method, pid: root.pid }
    }
    await sleep(200)
  }

  const remaining = (await findInstanceRuntime(instance)).root
  if (remaining) {
    process.kill(remaining.pid, 'SIGKILL')
    method = 'sigkill'
    await sleep(500)
  }
  if ((await findInstanceRuntime(instance)).root) {
    throw new CliError(
      `无法关闭原生开发者工具进程 ${root.pid}`,
      EXIT_CODES.unavailable,
      { name, pid: root.pid },
    )
  }
  return { replaced: true, method, pid: root.pid }
}

async function findInstanceRuntime(instance) {
  const rows = listProcessRows()
  const profileProcesses = findInstanceProfileProcesses(rows, instance)
  const root = findRootProcess(profileProcesses)
  return {
    rows,
    profileProcesses,
    root,
    pid: root?.pid || null,
    processCount: root ? processTreeCount(rows, root.pid) : 0,
    rssKb: root ? processTreeRssKb(rows, root.pid) : 0,
  }
}

function instanceSummary(name, instance, runtime, ports, login = null) {
  return {
    name,
    managed: instance.managed !== false,
    project: instance.project || null,
    device: describeDevice(instance.device),
    profileDir: instance.profileDir || null,
    ideHttpPort: instance.ideHttpPort,
    callbackPort: instance.callbackPort || null,
    cdpPort: instance.cdpPort || null,
    automationPort: instance.automationPort,
    extendedRuntime: Boolean(instance.extendedRuntime),
    minicodeMainPort: instance.minicodeMainPort || null,
    minicodeFallbackPort: instance.minicodeFallbackPort || null,
    pool: Boolean(instance.pool),
    profileMode: instance.profileMode || 'isolated',
    nativeRunning: isNativeProfile(instance) ? Boolean(runtime?.root) : false,
    nativeManaged: isNativeProfile(instance)
      ? isManagedNativeRoot(name, instance, runtime?.root)
      : false,
    account: instance.account || null,
    accountKey: instance.accountKey || null,
    identityStatus: instance.identityStatus || null,
    authStatus: instance.authStatus || null,
    lease: instance.lease || null,
    process: {
      rootPid: runtime?.pid || null,
      processes: runtime?.processCount || 0,
      rss: runtime?.rssKb ? formatBytes(runtime.rssKb) : null,
    },
    ports: ports || null,
    login,
  }
}

async function readInstanceStatus(name, instance, metadata, paths) {
  const runtime = instance.managed === false
    ? { pid: null, processCount: 0, rssKb: 0 }
    : await findInstanceRuntime(instance)
  const ideState = await resolveEffectiveIdeState(instance)
  if (ideState?.ideHttpPort) {
    instance.ideHttpPort = ideState.ideHttpPort
  }
  const [ideOpen, automationOpen, cdpOpen, minicodeOpen] = await Promise.all([
    instance.ideHttpPort ? isTcpPortOpen(instance.ideHttpPort) : Promise.resolve(false),
    isTcpPortOpen(instance.automationPort),
    instance.cdpPort ? isTcpPortOpen(instance.cdpPort) : Promise.resolve(false),
    instance.minicodeMainPort ? isTcpPortOpen(instance.minicodeMainPort) : Promise.resolve(false),
  ])
  let login = null
  if (ideOpen && metadata) {
    const env = await getCliEnvironment(paths, name, instance)
    const loginResult = await readCliLogin(metadata, {
      ideHttpPort: env ? null : instance.ideHttpPort,
      env,
    })
    login = loginResult.login
  }
  return instanceSummary(
    name,
    instance,
    runtime,
    {
      ideHttp: ideOpen,
      automation: automationOpen,
      cdp: cdpOpen,
      minicode: minicodeOpen,
    },
    login,
  )
}

async function cmdDoctor(flags) {
  requireMacOS()
  const paths = getDefaultPaths()
  const appPath = await resolveAppPath(flags.app)
  const metadata = await readAppMetadata(appPath)
  const staleThresholdMs = parseLeaseTtl(flags.stale)
  const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
  let registry
  let releasedLeases = []
  let staleLeases = []
  let removedProfiles = []
  let rows
  try {
    registry = await loadRegistry(paths)
    rows = listProcessRows()
    releasedLeases = cleanupDeadPoolLeases(registry, rows)
    if (staleThresholdMs) {
      for (const [name, instance] of Object.entries(registry.instances)) {
        if (!instance.pool || !isPoolLeaseStale(instance, staleThresholdMs)) continue
        const staleLease = {
          name,
          owner: instance.lease.owner,
          state: instance.lease.state,
          acquiredAt: instance.lease.acquiredAt,
        }
        try {
          await stopManagedInstance(
            metadata,
            paths,
            name,
            instance,
            { force: true },
          )
          releasePoolLease(instance)
          staleLeases.push(staleLease)
        } catch (error) {
          staleLeases.push({ ...staleLease, error: error.message })
        }
      }
    }
    rows = listProcessRows()
    removedProfiles = await deleteExpiredPoolProfiles(paths, registry, rows)
    if (
      releasedLeases.length > 0
      || staleLeases.length > 0
      || removedProfiles.length > 0
    ) {
      await saveRegistry(paths, registry)
    }
  } finally {
    await releasePoolLock()
  }

  const roots = findElectronRootProcesses(rows)
  const capacity = getInstanceCapacity(roots.length)
  const extendedInstanceCount = Object.values(registry.instances)
    .filter((instance) => instance.extendedRuntime).length
  let automatorAvailable = false
  try {
    const { createRequire } = await import('node:module')
    createRequire(path.join(skillRoot, 'package.json'))('miniprogram-automator')
    automatorAvailable = true
  } catch {
    automatorAvailable = false
  }
  const result = {
    platform: process.platform,
    node: process.version,
    appPath,
    appElectronVersion: metadata.bundleVersion,
    cliPath: metadata.cliPath,
    automatorAvailable,
    stateRoot: paths.stateRoot,
    profilesRoot: paths.profilesRoot,
    nativeProfileDir: paths.nativeProfileDir,
    rootInstances: roots.length,
    rootPids: roots.map((row) => row.pid),
    ...capacity,
    capacityModel: '默认 2 个免扩展直接席位；第 3 个及以后逐台 extend；扩展实例无固定总数上限',
    profilePool: summarizePoolWithRuntime(registry, rows),
    leaseCleanup: {
      releasedDead: releasedLeases,
      releasedStale: staleLeases,
      removedExpiredProfiles: removedProfiles,
    },
    extendedInstanceCount,
    extendedRuntimeSupported: capacity.extendedInstancesSupported,
    warnings: capacity.nextInstanceRequiresExtend
      ? ['默认直接席位已满；新增托管实例必须先执行 extend']
      : [],
  }
  if (flags.json) printJson(result)
  else {
    console.log(`微信开发者工具: ${metadata.appPath}`)
    console.log(`Electron: ${metadata.bundleVersion}`)
    console.log(`CLI: ${metadata.cliPath}`)
    console.log(`Node: ${process.version}`)
    console.log(`Automator 依赖: ${automatorAvailable ? '已安装' : '未安装，请在 skill 目录执行 npm install'}`)
    console.log(`状态目录: ${paths.stateRoot}`)
    console.log(`Profile 根目录: ${paths.profilesRoot}`)
    console.log(`原生共享目录: ${paths.nativeProfileDir}`)
    console.log(`当前根实例: ${roots.length}${roots.length ? ` (PID ${roots.map((row) => row.pid).join(', ')})` : ''}`)
    console.log(`默认免扩展直接席位: ${result.defaultDirectInstanceLimit} 个`)
    console.log(`默认免扩展还可启动: ${result.remainingDefaultDirectSlots} 个`)
    console.log('扩展实例: 无固定总数上限；第 3 个及以后逐台执行 extend')
    console.log(`扩展运行时实例: ${extendedInstanceCount}`)
    console.log(
      `Profile 池: 可用 ${result.profilePool.available}，待登录 ${result.profilePool.pendingLogin}，`
      + `占用 ${result.profilePool.leased}，未绑定 ${result.profilePool.unbound}，`
      + `冲突 ${result.profilePool.conflict}，过期 ${result.profilePool.expired}`,
    )
    if (result.profilePool.nativeRunning) {
      console.log('原生共享 profile: profile-001 正在运行')
    }
    if (releasedLeases.length > 0) {
      console.log(`已释放死租约: ${releasedLeases.map((item) => item.name).join(', ')}`)
    }
    if (staleLeases.length > 0) {
      console.log(
        `已处理超时租约: ${staleLeases.map((item) => item.name).join(', ')}`,
      )
    }
    if (removedProfiles.length > 0) {
      console.log(
        `已删除的过期 profile: ${removedProfiles.map((item) => (
          typeof item === 'string' ? item : item.name
        )).join(', ')}`,
      )
    }
    for (const warning of result.warnings) console.log(`警告: ${warning}`)
  }
  return EXIT_CODES.success
}

function findPoolProfileByAccount(registry, accountKey) {
  return Object.entries(registry.instances)
    .find(([, instance]) => (
      instance.pool === true
      && instance.accountKey === accountKey
    )) || null
}

async function verifyPoolAccountIdentity(registry, name, instance) {
  const identity = await readAccountFingerprint(instance.profileDir).catch(() => null)
  if (!identity) {
    instance.identityStatus = 'missing'
    return { ok: true, identity: null }
  }
  if (
    instance.accountFingerprint
    && instance.accountFingerprint !== identity.fingerprint
  ) {
    instance.identityStatus = 'conflict'
    instance.authStatus = 'conflict'
    return {
      ok: false,
      reason: `实际登录账号与 ${instance.account} 的已绑定身份不一致`,
    }
  }
  const duplicate = Object.entries(registry.instances).find(([otherName, other]) => (
    otherName !== name
    && other.pool === true
    && other.accountFingerprint === identity.fingerprint
  ))
  if (duplicate) {
    instance.identityStatus = 'conflict'
    instance.authStatus = 'conflict'
    return {
      ok: false,
      reason: `该微信账号已绑定 ${duplicate[0]}（${duplicate[1].account}）`,
    }
  }
  instance.accountFingerprint = identity.fingerprint
  instance.fingerprintExpiresAt = identity.expiresAt
  instance.identityStatus = 'verified'
  instance.identityVerifiedAt = new Date().toISOString()
  return { ok: true, identity }
}

function poolProfileSummary(name, instance, runtime = null) {
  return {
    name,
    account: instance.account || null,
    accountKey: instance.accountKey || null,
    authStatus: instance.authStatus,
    lease: instance.lease || null,
    project: instance.project || null,
    profileDir: instance.profileDir,
    device: describeDevice(instance.device),
    extendedRuntime: Boolean(instance.extendedRuntime),
    lastLoginAt: instance.lastLoginAt || null,
    lastVerifiedAt: instance.lastVerifiedAt || null,
    lastUsedAt: instance.lastUsedAt || null,
    identityStatus: instance.identityStatus || 'unverified',
    accountFingerprint: instance.accountFingerprint || null,
    profileMode: instance.profileMode || 'isolated',
    nativeRunning: isNativeProfile(instance) ? Boolean(runtime?.root) : false,
    nativeManaged: isNativeProfile(instance)
      ? isManagedNativeRoot(name, instance, runtime?.root)
      : false,
  }
}

function summarizePoolWithRuntime(registry, rows) {
  const summary = summarizePool(registry.instances)
  const nativeEntry = Object.values(registry.instances)
    .find((instance) => instance.pool && isNativeProfile(instance))
  const nativeRunning = Boolean(
    nativeEntry
    && findRootProcess(findInstanceProfileProcesses(rows, nativeEntry)),
  )
  if (
    nativeRunning
    && !nativeEntry.lease
    && ['verified', 'pending'].includes(nativeEntry.authStatus)
  ) {
    summary.available = Math.max(0, summary.available - 1)
  }
  return {
    ...summary,
    nativeRunning,
  }
}

async function cmdProfile(flags, positionals) {
  requireMacOS()
  const action = positionals[0]
  const paths = getDefaultPaths()

  if (action === 'list') {
    const registry = await loadRegistry(paths)
    const rows = listProcessRows()
    const profiles = Object.entries(registry.instances)
      .filter(([, instance]) => instance.pool === true)
      .map(([name, instance]) => {
        const runtime = isNativeProfile(instance)
          ? {
              root: findRootProcess(findInstanceProfileProcesses(rows, instance)),
            }
          : null
        return poolProfileSummary(name, instance, runtime)
      })
    const summary = summarizePoolWithRuntime(registry, rows)
    if (flags.json) printJson({ summary, profiles })
    else {
      console.log(
        `Profile 池: 共 ${summary.total}，可用 ${summary.available}，`
        + `待登录 ${summary.pendingLogin}，占用 ${summary.leased}，`
        + `未绑定账号 ${summary.unbound}，冲突 ${summary.conflict}，`
        + `过期 ${summary.expired}`,
      )
      if (summary.nativeRunning) {
        console.log('原生共享 profile: profile-001 正在运行')
      }
      for (const profile of profiles) {
        console.log(
          `${profile.name}: ${profile.account || '<未绑定>'} | `
          + `${profile.authStatus} | identity ${profile.identityStatus} | `
          + `${profile.lease?.owner || 'free'} | `
          + `${profile.profileMode}${profile.nativeRunning ? ' running' : ''}`,
        )
      }
    }
    return EXIT_CODES.success
  }

  if (action === 'add') {
    const account = requireAccountLabel(flags.account)
    const accountKey = accountKeyFor(account)
    const project = flags.project
      ? requireAbsolutePath(flags.project, '--project')
      : null
    if (project && !(await pathExists(path.join(project, 'project.config.json')))) {
      throw new CliError(`项目缺少 project.config.json：${project}`, EXIT_CODES.usage)
    }
    const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
    try {
      const registry = await loadRegistry(paths)
      const existing = findPoolProfileByAccount(registry, accountKey)
      if (existing) {
        const result = {
          ...poolProfileSummary(existing[0], existing[1]),
          alreadyExists: true,
        }
        if (flags.json) printJson(result)
        else {
          console.log(`账号 ${account} 已绑定 ${existing[0]}`)
          console.log(`状态: ${existing[1].authStatus}`)
        }
        return EXIT_CODES.success
      }

      const name = nextPoolProfileName(registry.instances)
      const instance = await createManagedInstance({
        paths,
        registry,
        name,
        project,
        device: flags.device ? parseDeviceSpec(flags.device) : null,
        flags,
        pool: true,
      })
      instance.account = account
      instance.accountKey = accountKey
      instance.accountBoundAt = new Date().toISOString()
      instance.identityStatus = 'unverified'
      instance.accountFingerprint = null
      await saveRegistry(paths, registry)

      const result = {
        ...poolProfileSummary(name, instance),
        alreadyExists: false,
      }
      if (flags.json) printJson(result)
      else {
        console.log(`已绑定账号 ${account} → ${name}`)
        console.log(`下一步: start ${name}，扫码登录该账号`)
      }
      return EXIT_CODES.success
    } finally {
      await releasePoolLock()
    }
  }

  if (action === 'bind') {
    if (!positionals[1]) {
      throw new CliError('profile bind 缺少 profile 名称', EXIT_CODES.usage)
    }
    const name = normalizeInstanceName(positionals[1])
    const account = requireAccountLabel(flags.account)
    const accountKey = accountKeyFor(account)
    const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
    try {
      const registry = await loadRegistry(paths)
      const { instance } = requireInstance(registry, name)
      if (!instance.pool) {
        throw new CliError(`${name} 不是 profile 池实例`, EXIT_CODES.usage)
      }
      if (instance.lease || (await findInstanceRuntime(instance)).root) {
        throw new CliError(`绑定账号前先停止并释放 ${name}`, EXIT_CODES.conflict)
      }
      const existing = findPoolProfileByAccount(registry, accountKey)
      if (existing && existing[0] !== name) {
        throw new CliError(
          `账号 ${account} 已绑定 ${existing[0]}`,
          EXIT_CODES.conflict,
        )
      }
      if (flags.native) {
        if (name !== 'profile-001') {
          throw new CliError(
            'native profile 固定使用 profile-001',
            EXIT_CODES.usage,
          )
        }
        if (!flags.force) {
          throw new CliError(
            `将 ${name} 改为 native profile 需要加 --force，原独立 profile 目录会被删除`,
            EXIT_CODES.conflict,
          )
        }
        if (!(await pathExists(paths.nativeProfileDir))) {
          throw new CliError(
            `默认开发者工具目录不存在：${paths.nativeProfileDir}`,
            EXIT_CODES.unavailable,
          )
        }
        const nativeRoot = findRootProcess(findNativeProfileProcesses(listProcessRows()))
        if (nativeRoot) {
          throw new CliError(
            '原生微信开发者工具正在运行，请先关闭后再转换为 native profile',
            EXIT_CODES.conflict,
            { pid: nativeRoot.pid },
          )
        }

        const oldProfileDir = path.resolve(instance.profileDir)
        instance.profileMode = 'native'
        instance.profileDir = paths.nativeProfileDir
        instance.account = account
        instance.accountKey = accountKey
        instance.accountBoundAt = new Date().toISOString()
        instance.authStatus = 'pending'
        instance.identityStatus = 'unverified'
        instance.ideHttpPort = null
        instance.lease = null
        await saveRegistry(paths, registry)

        let cleanupWarning = null
        const profilesRoot = `${paths.profilesRoot}${path.sep}`
        if (
          oldProfileDir !== path.resolve(paths.nativeProfileDir)
          && `${oldProfileDir}${path.sep}`.startsWith(profilesRoot)
        ) {
          await fs.rm(oldProfileDir, { recursive: true, force: true })
            .catch((error) => {
              cleanupWarning = error.message
            })
        }
        await fs.rm(path.join(paths.cliHomesDir, name), {
          recursive: true,
          force: true,
        })

        const result = {
          ...poolProfileSummary(name, instance),
          native: true,
          oldProfileRemoved: cleanupWarning === null,
          cleanupWarning,
        }
        if (flags.json) printJson(result)
        else {
          console.log(`已绑定账号 ${account} → ${name}（native profile）`)
          console.log(`原生目录: ${paths.nativeProfileDir}`)
        }
        return EXIT_CODES.success
      }
      if (instance.accountKey && instance.accountKey !== accountKey && !flags.force) {
        throw new CliError(
          `${name} 已绑定 ${instance.account}；改绑请加 --force`,
          EXIT_CODES.conflict,
        )
      }
      const accountChanged = instance.accountKey !== accountKey
      instance.account = account
      instance.accountKey = accountKey
      instance.accountBoundAt = new Date().toISOString()
      if (flags.force || accountChanged || !instance.identityStatus) {
        instance.authStatus = 'pending'
        instance.identityStatus = 'unverified'
        instance.accountFingerprint = null
        instance.fingerprintExpiresAt = null
      }
      await saveRegistry(paths, registry)
      const result = poolProfileSummary(name, instance)
      if (flags.json) printJson(result)
      else console.log(`已绑定账号 ${account} → ${name}`)
      return EXIT_CODES.success
    } finally {
      await releasePoolLock()
    }
  }

  if (action === 'remove') {
    if (!positionals[1]) {
      throw new CliError('profile remove 缺少 profile 名称', EXIT_CODES.usage)
    }
    const name = normalizeInstanceName(positionals[1])
    const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
    try {
      const registry = await loadRegistry(paths)
      const { instance } = requireInstance(registry, name)
      if (!instance.pool) {
        throw new CliError(`${name} 不是 profile 池实例`, EXIT_CODES.usage)
      }
      if (isNativeProfile(instance)) {
        throw new CliError(
          `${name} 是原生共享 profile，不能删除原生开发者工具目录；请直接取消注册或保留。`,
          EXIT_CODES.conflict,
        )
      }
      if (instance.lease || (await findInstanceRuntime(instance)).root) {
        throw new CliError(
          `删除前先停止并释放 ${name}`,
          EXIT_CODES.conflict,
        )
      }
      await fs.rm(instance.profileDir, { recursive: true, force: true })
      await fs.rm(path.join(paths.cliHomesDir, name), {
        recursive: true,
        force: true,
      })
      delete registry.instances[name]
      await saveRegistry(paths, registry)
      const result = { name, removed: true, account: instance.account || null }
      if (flags.json) printJson(result)
      else console.log(`已删除 ${name}${instance.account ? `（${instance.account}）` : ''}`)
      return EXIT_CODES.success
    } finally {
      await releasePoolLock()
    }
  }

  if (action === 'cache') {
    if (positionals[1] !== 'clean' || !positionals[2]) {
      throw new CliError(
        'profile cache 用法：profile cache clean <profile> [--dry-run] [--json]',
        EXIT_CODES.usage,
      )
    }
    const name = normalizeInstanceName(positionals[2])
    const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
    try {
      const registry = await loadRegistry(paths)
      const { instance } = requireInstance(registry, name)
      if (!instance.pool) {
        throw new CliError(`${name} 不是 profile 池实例`, EXIT_CODES.usage)
      }
      if (instance.lease) {
        throw new CliError(
          `清理缓存前先解除 ${name} 的租约：stop ${name}`,
          EXIT_CODES.conflict,
        )
      }
      const result = await cleanStoppedProfileCaches(paths, instance, {
        dryRun: Boolean(flags['dry-run']),
      })
      if (result.skipped) {
        throw new CliError(
          `${name} 仍在运行，先执行 stop ${name}`,
          EXIT_CODES.conflict,
          { pid: result.rootPid },
        )
      }
      const payload = {
        name,
        account: instance.account || null,
        ...result,
      }
      if (flags.json) printJson(payload)
      else {
        const size = formatCacheSize(
          flags['dry-run'] ? result.candidateBytes : result.freedBytes,
        )
        console.log(
          `${flags['dry-run'] ? '可清理' : '已清理'} ${result.targets.length} 项，`
          + `${flags['dry-run'] ? '预计释放' : '释放'} ${size}`,
        )
        for (const error of result.errors) {
          console.log(`  清理失败 ${error.path}: ${error.message}`)
        }
      }
      return result.errors.length > 0 ? EXIT_CODES.runtime : EXIT_CODES.success
    } finally {
      await releasePoolLock()
    }
  }

  throw new CliError(
    'profile 用法：profile list | profile add --account <name> | '
    + 'profile bind <profile> --account <name> [--native --force] | '
    + 'profile remove <profile> | profile cache clean <profile> [--dry-run]',
    EXIT_CODES.usage,
  )
}

async function cmdAdd(flags, positionals) {
  requireMacOS()
  if (!positionals[0]) {
    throw new CliError(
      '请在 profile 池中添加账号：profile add --account <name>',
      EXIT_CODES.usage,
    )
  }
  const project = requireAbsolutePath(flags.project, '--project')
  if (!(await pathExists(path.join(project, 'project.config.json')))) {
    throw new CliError(`项目缺少 project.config.json：${project}`, EXIT_CODES.usage)
  }

  const paths = getDefaultPaths()
  const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
  let name
  let instance
  try {
    const registry = await loadRegistry(paths)
    name = normalizeInstanceName(positionals[0])
    if (isPoolProfileName(name)) {
      throw new CliError(
        `profile 池实例请使用 profile add --account <name>`,
        EXIT_CODES.usage,
      )
    }
    if (registry.instances[name] && !flags.force) {
      throw new CliError(`实例 ${name} 已存在；更新配置请加 --force`, EXIT_CODES.conflict)
    }
    instance = await createManagedInstance({
      paths,
      registry,
      name,
      project,
      device: flags.device ? parseDeviceSpec(flags.device) : null,
      flags,
      pool: false,
    })
    await saveRegistry(paths, registry)
  } finally {
    await releasePoolLock()
  }

  const result = {
    name,
    project,
    profileDir: instance.profileDir,
    device: describeDevice(instance.device),
    pool: false,
    authStatus: instance.authStatus || 'manual',
    ideHttpPort: instance.ideHttpPort,
    cdpPort: instance.cdpPort,
    automationPort: instance.automationPort,
  }
  if (flags.json) printJson(result)
  else {
    console.log(`已创建实例 ${name}`)
    console.log(`项目: ${project}`)
    console.log(`Profile: ${instance.profileDir}`)
    console.log(`设备: ${result.device}`)
    console.log('类型: 手工实例')
    console.log(`IDE HTTP: ${instance.ideHttpPort || '启动后自动发现'}`)
    console.log(`CDP: ${instance.cdpPort}`)
    console.log(`Automator: ${instance.automationPort}`)
  }
  return EXIT_CODES.success
}

async function cmdRegister(flags, positionals) {
  requireMacOS()
  const name = normalizeInstanceName(positionals[0])
  const ideHttpPort = assertPort(flags['ide-port'], '--ide-port')
  const automationPort = assertPort(flags['automation-port'], '--automation-port')
  const cdpPort = flags['cdp-port'] ? assertPort(flags['cdp-port'], '--cdp-port') : null
  const project = flags.project
    ? requireAbsolutePath(flags.project, '--project')
    : null

  if (project && !(await pathExists(path.join(project, 'project.config.json')))) {
    throw new CliError(`项目缺少 project.config.json：${project}`, EXIT_CODES.usage)
  }

  const paths = getDefaultPaths()
  const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
  try {
    const registry = await loadRegistry(paths)
    if (registry.instances[name] && !flags.force) {
      throw new CliError(`实例 ${name} 已存在；更新配置请加 --force`, EXIT_CODES.conflict)
    }

    const entry = {
      managed: false,
      project,
      profileDir: null,
      device: flags.device ? parseDeviceSpec(flags.device) : null,
      ideHttpPort,
      automationPort,
      cdpPort,
      callbackPort: null,
      registeredAt: new Date().toISOString(),
    }
    assertPortsUnique(registry, name, entry)
    registry.instances[name] = entry
    await saveRegistry(paths, registry)
  } finally {
    await releasePoolLock()
  }
  printJson({
    name,
    managed: false,
    ideHttpPort,
    automationPort,
    cdpPort,
    project,
  })
  return EXIT_CODES.success
}

async function allocateMiniCodePorts(registry, explicitMain, explicitFallback) {
  const reserved = new Set([32123, 33233])
  for (const instance of Object.values(registry.instances)) {
    if (instance.minicodeMainPort) reserved.add(Number(instance.minicodeMainPort))
    if (instance.minicodeFallbackPort) reserved.add(Number(instance.minicodeFallbackPort))
  }

  if (explicitMain || explicitFallback) {
    const mainPort = assertPort(explicitMain, '--minicode-port')
    const fallbackPort = assertPort(explicitFallback, '--minicode-fallback-port')
    if (reserved.has(mainPort) || reserved.has(fallbackPort)) {
      throw new CliError(
        `minicode 端口已被占用或保留：${mainPort}/${fallbackPort}`,
        EXIT_CODES.conflict,
      )
    }
    if (
      await isTcpPortOpen(mainPort)
      || await isTcpPortOpen(fallbackPort)
    ) {
      throw new CliError(
        `minicode 端口正在监听：${mainPort}/${fallbackPort}`,
        EXIT_CODES.conflict,
      )
    }
    return { mainPort, fallbackPort }
  }

  for (let offset = 1; offset <= 100; offset += 1) {
    const mainPort = 32123 + offset
    const fallbackPort = 33233 + offset
    if (reserved.has(mainPort) || reserved.has(fallbackPort)) continue
    if (
      await isTcpPortOpen(mainPort)
      || await isTcpPortOpen(fallbackPort)
    ) {
      continue
    }
    return { mainPort, fallbackPort }
  }
  throw new CliError('找不到可用的 minicode 端口组', EXIT_CODES.unavailable)
}

async function cmdExtend(flags, positionals) {
  requireMacOS()
  const paths = getDefaultPaths()
  const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
  try {
    const registry = await loadRegistry(paths)
    const { name, instance } = requireInstance(registry, positionals[0])
    if (instance.managed === false) {
      throw new CliError('只能给托管实例准备扩展运行时', EXIT_CODES.usage)
    }
    if (isNativeProfile(instance)) {
      throw new CliError(
        `${name} 使用原生共享目录，不使用独立 minicode 扩展运行时`,
        EXIT_CODES.usage,
      )
    }
    assertManagedProfile(paths, instance.profileDir)

    const runtime = await findInstanceRuntime(instance)
    if (runtime.root) {
      throw new CliError(
        `实例 ${name} 正在运行。请先停止该实例，再执行 extend。`,
        EXIT_CODES.conflict,
      )
    }

    const metadata = await readAppMetadata(await resolveAppPath(flags.app))
    const preparedResult = await prepareInstanceExtension(
      metadata,
      registry,
      name,
      instance,
      flags,
    )
    await saveRegistry(paths, registry)

    const result = {
      name,
      profileDir: instance.profileDir,
      runtimeVersion: preparedResult.prepared.version,
      minicodeMainPort: preparedResult.mainPort,
      minicodeFallbackPort: preparedResult.fallbackPort,
      runtimeAsar: preparedResult.prepared.runtimeAsar,
      runtimeUnpacked: preparedResult.prepared.runtimeUnpacked,
    }
    if (flags.json) printJson(result)
    else {
      console.log(`实例 ${name} 的扩展运行时已准备`)
      console.log(`minicode: ${preparedResult.mainPort}/${preparedResult.fallbackPort}`)
      console.log(`运行时: ${preparedResult.prepared.runtimeAsar}`)
      console.log('现在可以执行 start；主应用和默认 profile 未被修改')
    }
    return EXIT_CODES.success
  } finally {
    await releasePoolLock()
  }
}

async function ensureSwiftHelperBinary(sourceName) {
  const sourcePath = path.join(scriptDirectory, sourceName)
  let source
  try {
    source = await fs.readFile(sourcePath, 'utf8')
  } catch {
    return null
  }
  // 编译产物按源码内容哈希缓存到临时目录：源码没变就不重复编译，变了自动换新二进制。
  const outputPath = path.join(
    os.tmpdir(),
    'wechatide-' + sourceName.replace(/.swift$/, '') + '-' + md5Hex(source).slice(0, 12),
  )
  if (await pathExists(outputPath)) return outputPath
  try {
    const result = await runCommand('/usr/bin/swiftc', ['-O', '-o', outputPath, sourcePath], {
      timeoutMs: 120000,
      allowFailure: true,
    })
    if (result.code !== 0) return null
    await fs.chmod(outputPath, 0o755)
    return outputPath
  } catch {
    return null
  }
}

function ensureFocusGuardBinary() {
  return ensureSwiftHelperBinary('focus-guard.swift')
}

async function startFocusGuard(instance) {
  try {
    const runtime = await findInstanceRuntime(instance)
    const targetPid = runtime.root?.pid
    const previousPid = await getFrontmostApplicationPid()
    if (!targetPid || !previousPid || targetPid === previousPid) return null
    const binary = await ensureFocusGuardBinary()
    if (!binary) return null
    const child = spawn(binary, [String(targetPid), String(previousPid)], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    return child
  } catch {
    return null
  }
}

async function listRuntimeAsarPaths(paths) {
  // 同步范围：托管实例目录 + 注册表里每个 profile 的数据目录。
  // native profile（如 profile-001）没有独立运行时副本时直接加载包内 asar，
  // 包补丁天然覆盖它；若以后 IDE 在其目录生成 WeappCode 运行时副本，这里也能扫到并同步。
  const roots = new Set()
  try {
    for (const profileName of await fs.readdir(paths.profilesRoot)) {
      roots.add(path.join(paths.profilesRoot, profileName))
    }
  } catch {}
  try {
    const registry = await loadRegistry(paths)
    for (const instance of Object.values(registry.instances || {})) {
      if (instance.profileDir) roots.add(path.resolve(instance.profileDir))
    }
  } catch {}
  const result = new Set()
  for (const profileDir of roots) {
    let productHashes
    try {
      productHashes = await fs.readdir(profileDir)
    } catch {
      continue
    }
    for (const productHash of productHashes) {
      const versionsDir = path.join(profileDir, productHash, 'WeappCode', 'versions')
      let versions
      try {
        versions = await fs.readdir(versionsDir)
      } catch {
        continue
      }
      for (const version of versions) {
        const asarPath = path.join(versionsDir, version, 'app.asar')
        if (await pathExists(asarPath)) result.add(asarPath)
      }
    }
  }
  return [...result].sort()
}

async function syncPackagePinLocked(paths, metadata, mode) {
  const releasePinLock = await acquireProjectLock(paths, 'wechatide-package-pin')
  try {
    const runtimeAsarPaths = await listRuntimeAsarPaths(paths)
    return await syncPackagePin({ mode, appAsarPath: metadata.appAsarPath, runtimeAsarPaths })
  } catch (error) {
    throw new CliError('同步置顶补丁失败: ' + error.message, EXIT_CODES.runtime)
  } finally {
    await releasePinLock()
  }
}

async function detectBundlePinMode(appAsarPath) {
  try {
    return detectPinMode(await fs.readFile(appAsarPath))
  } catch {
    return 'unknown'
  }
}

async function getTopWindowTitleViaGuard(previousPid) {
  try {
    const binary = await ensureFocusGuardBinary()
    if (!binary || !previousPid) return null
    const result = await runCommand(binary, ['--top-title', String(previousPid)], {
      timeoutMs: 8000,
      allowFailure: true,
    })
    const title = (result.stdout || '').trim()
    return result.code === 0 && title ? title : null
  } catch {
    return null
  }
}

async function getTopWindowViaGuard() {
  try {
    const binary = await ensureFocusGuardBinary()
    if (!binary) return null
    const result = await runCommand(binary, ['--top-window'], {
      timeoutMs: 8000,
      allowFailure: true,
    })
    if (result.code !== 0) return null
    const [pidText, ...titleParts] = (result.stdout || '').split('\n')[0].split('\t')
    const pid = Number(pidText)
    const title = titleParts.join('\t').trim()
    return Number.isInteger(pid) && pid > 0 && title ? { pid, title } : null
  } catch {
    return null
  }
}

async function raisePreviousWindow(previousPid, windowTitle) {
  try {
    const binary = await ensureFocusGuardBinary()
    if (!binary) return false
    const result = await runCommand(binary, ['--raise', String(previousPid), windowTitle || ''], {
      timeoutMs: 8000,
      allowFailure: true,
    })
    return result.code === 0
  } catch {
    return false
  }
}

async function syncHideForStart(paths, metadata, instance) {
  const releaseLock = await acquireProjectLock(paths, 'wechatide-package-pin')
  try {
    const allRuntimePaths = await listRuntimeAsarPaths(paths)
    const profileRoot = path.resolve(instance.profileDir) + path.sep
    const runtimeAsarPaths = instance.extendedRuntime
      ? allRuntimePaths.filter((filePath) => filePath.startsWith(profileRoot))
      : []
    const result = await syncHidePatches({
      appAsarPath: metadata.appAsarPath,
      runtimeAsarPaths,
    })
    return result.files.every((file) => file.status === 'patched' || file.status === 'already')
  } catch {
    return false
  } finally {
    await releaseLock()
  }
}

async function armAutomation(metadata, paths, name, instance, flags) {
  if (!instance.project) {
    throw new CliError(`实例 ${name} 没有项目路径`, EXIT_CODES.usage)
  }
  const ideState = await resolveEffectiveIdeState(instance)
  if (!ideState?.ideHttpPort) {
    const login = instance.managed !== false
      ? await inspectManagedLogin(instance)
      : { present: false, state: 'not_login' }
    if (login.present) throw createLoginRequiredError(name, instance, login)
    throw new CliError(
      `实例 ${name} 尚未生成 IDE 服务端口。请确认实例已登录，并开启设置 → 安全设置 → 服务端口。`,
      EXIT_CODES.unavailable,
      { name, profileDir: instance.profileDir, cdpPort: instance.cdpPort },
    )
  }
  instance.ideHttpPort = ideState.ideHttpPort
  if (!ideState.serviceEnabled) {
    throw new CliError(
      `实例 ${name} 的 CLI 服务端口未开启。请在设置 → 安全设置中开启服务端口后重试。`,
      EXIT_CODES.loginRequired,
      { name, profileDir: instance.profileDir, ideHttpPort: instance.ideHttpPort },
    )
  }

  const ideOpen = await isTcpPortOpen(instance.ideHttpPort)
  if (!ideOpen) {
    throw new CliError(
      `实例 ${name} 的 IDE HTTP 端口未监听：${instance.ideHttpPort}`,
      EXIT_CODES.unavailable,
    )
  }

  const cliEnv = await getCliEnvironment(paths, name, instance)
  const login = await readCliLogin(metadata, {
    ideHttpPort: cliEnv ? null : instance.ideHttpPort,
    env: cliEnv,
  })
  if (login.login === null) {
    throw new CliError(
      `实例 ${name} 登录状态读取失败\n${login.output}`,
      EXIT_CODES.runtime,
      { name, ideHttpPort: instance.ideHttpPort, profileDir: instance.profileDir },
    )
  }
  if (login.login === false) {
    throw new CliError(
      `实例 ${name} 尚未登录微信开发者工具。请扫码；登录页已加载但窗口不可见时执行 qr ${name} --open，然后重新执行 start。`,
      EXIT_CODES.loginRequired,
      {
        name,
        profileDir: instance.profileDir,
        ideHttpPort: instance.ideHttpPort,
      },
    )
  }

  const automationOpen = await isTcpPortOpen(instance.automationPort)
  if (automationOpen && !flags.force) {
    return { reused: true, login: login.login }
  }

  // cli auto 开项目窗口时 IDE 会短暂激活自己。background 模式下先放本机守卫，
  // 它一成为前台就立刻把前台还给启动 cli auto 前的应用，避免窗口先闪到最上面。
  const focusGuard = flags.background ? await startFocusGuard(instance) : null
  let result
  try {
    result = await runInstanceCli(
      metadata,
      paths,
      name,
      instance,
      [
        'auto',
        '--project',
        instance.project,
        '--auto-port',
        String(instance.automationPort),
        '--trust-project',
        '--lang',
        'zh',
      ],
      { timeoutMs: Number(flags.timeout || 90000), allowFailure: true },
    )
  } finally {
    focusGuard?.kill('SIGTERM')
  }
  const combined = `${result.stdout}\n${result.stderr}`.trim()
  const cliFailed = result.code !== 0
    || /(^|\n)\[error\]/m.test(combined)
    || /✖/.test(combined)
  if (cliFailed) {
    const loginRequired = /需要重新登录|未登录|扫码登录|login required/i.test(combined)
    const appIdInvalid = /APPID_ERROR|不存在此 AppID/i.test(combined)
    throw new CliError(
      `实例 ${name} 开启自动化失败`
      + `${loginRequired ? '，需要先扫码登录' : ''}`
      + `${appIdInvalid ? '，项目 AppID 无效或当前账号无权访问' : ''}\n${combined}`,
      loginRequired ? EXIT_CODES.loginRequired : EXIT_CODES.runtime,
      { name, profileDir: instance.profileDir, ideHttpPort: instance.ideHttpPort },
    )
  }
  const ready = await waitForTcp(instance.automationPort, { timeoutMs: 20000 })
  if (!ready) {
    throw new CliError(
      `cli auto 已返回，但 Automator 端口 ${instance.automationPort} 未监听\n${combined}`,
      EXIT_CODES.runtime,
    )
  }
  return { reused: false, login: login.login, cliOutput: combined }
}

async function closeProjectForRestart(metadata, paths, name, instance, projectPath) {
  if (!projectPath) return
  const ideState = await resolveEffectiveIdeState(instance)
  if (!ideState?.ideHttpPort) return
  await runInstanceCli(
    metadata,
    paths,
    name,
    instance,
    ['close', '--project', projectPath, '--lang', 'zh'],
    { timeoutMs: 20000, allowFailure: true },
  )
  await sleep(1000)
}

async function prepareStartTarget(flags, positionals) {
  const paths = getDefaultPaths()
  const requestedName = positionals[0]
    ? normalizeInstanceName(positionals[0])
    : null
  const project = flags.project
    ? requireAbsolutePath(flags.project, '--project')
    : null
  const device = flags.device ? parseDeviceSpec(flags.device) : null
  const requestedAccountKey = flags.account
    ? accountKeyFor(requireAccountLabel(flags.account))
    : null
  const owner = resolveOwner(flags)
  const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
  try {
    const registry = await loadRegistry(paths)
    const rows = listProcessRows()
    cleanupDeadPoolLeases(registry, rows)

    let name = requestedName
    let instance = null
    if (name) {
      instance = requireInstance(registry, name).instance
      if (
        instance.pool
        && requestedAccountKey
        && instance.accountKey !== requestedAccountKey
      ) {
        throw new CliError(
          `${name} 绑定的是 ${instance.account || '<未绑定>'}，不是 ${flags.account}`,
          EXIT_CODES.conflict,
        )
      }
    } else {
      if (!project) {
        throw new CliError(
          '自动分配 profile 时必须提供 --project',
          EXIT_CODES.usage,
        )
      }
      const nativeRunning = Boolean(
        findRootProcess(findNativeProfileProcesses(rows)),
      )
      const selectionInstances = Object.fromEntries(
        Object.entries(registry.instances).filter(([, candidate]) => (
          !(isNativeProfile(candidate) && nativeRunning)
        )),
      )
      const selected = selectPoolProfile(selectionInstances, owner, {
        accountKey: requestedAccountKey,
      })
      if (selected) {
        name = selected.name
        instance = selected.instance
      } else {
        const summary = summarizePoolWithRuntime(registry, rows)
        if (summary.total === 0) {
          throw new CliError(
            'profile 池为空。请先执行 profile add --account <账号名> 添加账号 profile。',
            EXIT_CODES.conflict,
            { profilePool: summary },
          )
        }
        if (requestedAccountKey) {
          const accountProfile = findPoolProfileByAccount(
            registry,
            requestedAccountKey,
          )
          throw new CliError(
            accountProfile
              ? `账号 ${flags.account} 的 profile ${accountProfile[0]} 当前不可租用`
              : `没有找到已绑定的账号 profile：${flags.account}`,
            EXIT_CODES.conflict,
            { profilePool: summary },
          )
        }
        if (summary.unbound > 0) {
          throw new CliError(
            '存在未绑定账号的 profile。请执行 profile bind <profile> --account <账号名>。',
            EXIT_CODES.conflict,
            { profilePool: summary },
          )
        }
        throw new CliError(
          `当前没有空闲 profile。请等待租约释放，或用另一个微信账号执行 profile add --account <账号名>。`,
          EXIT_CODES.conflict,
          { profilePool: summary },
        )
      }
    }

    const previousProject = instance.project
    if (instance.pool) {
      if (!instance.accountKey) {
        throw new CliError(
          `${name} 尚未绑定账号。请执行 profile bind ${name} --account <账号名>`,
          EXIT_CODES.conflict,
        )
      }
      if (instance.lease && instance.lease.owner !== owner) {
        throw new CliError(
          `profile ${name} 已被 ${instance.lease.owner} 占用`,
          EXIT_CODES.conflict,
        )
      }
      if (!instance.lease) {
        assignPoolLease(instance, {
          owner,
          project: project || instance.project,
        })
      }
      if (project) instance.project = project
      if (device) instance.device = device
      instance.lease.project = instance.project
      instance.lease.updatedAt = new Date().toISOString()
    } else {
      if (project) instance.project = project
      if (device) instance.device = device
    }
    await saveRegistry(paths, registry)
    if (!instance.pool) {
      await releasePoolLock()
    }
    return {
      paths,
      registry,
      name,
      instance,
      owner: instance.pool ? owner : null,
      previousProject,
      releasePoolLock: instance.pool ? releasePoolLock : null,
    }
  } catch (error) {
    await releasePoolLock()
    throw error
  }
}

async function cmdPin(flags, positionals) {
  requireMacOS()
  const mode = normalizePinMode(flags.pin !== undefined ? flags.pin : positionals[0])
  if (!mode) {
    throw new CliError('用法: pin false（打不置顶补丁）或 pin reset（还原置顶原版）；也可写 --pin false / --pin reset', EXIT_CODES.usage)
  }
  const paths = getDefaultPaths()
  const metadata = await readAppMetadata(await resolveAppPath(flags.app))
  const result = await syncPackagePinLocked(paths, metadata, mode)
  if (flags.json) {
    printJson(result)
  } else {
    console.log(mode === 'false'
      ? '已打不置顶补丁（模拟器窗口默认不置顶）'
      : '已还原置顶原版（模拟器窗口恢复置顶）')
    for (const file of result.files) {
      const label = file.status === 'already'
        ? '已是目标状态，跳过'
        : (mode === 'false' ? '已打补丁' : '已还原')
      console.log(label + ': ' + file.path)
    }
  }
  return EXIT_CODES.success
}

async function cmdStart(flags, positionals) {
  requireMacOS()
  const pinMode = flags.pin === undefined ? null : normalizePinMode(flags.pin)
  if (flags.pin !== undefined && !pinMode) {
    throw new CliError('--pin 只接受 false（打不置顶补丁）或 reset（还原置顶原版）', EXIT_CODES.usage)
  }
  const {
    paths,
    registry,
    name,
    instance,
    owner,
    previousProject,
    releasePoolLock: releaseTargetPoolLock,
  } = await prepareStartTarget(flags, positionals)
  if (!instance.project) {
    throw new CliError(`实例 ${name} 没有项目路径`, EXIT_CODES.usage)
  }

  const metadata = await readAppMetadata(await resolveAppPath(flags.app))
  const projectChanged = previousProject !== instance.project
  const rearmNeeded = Boolean(flags.force || projectChanged)
  const releaseProjectLock = await acquireProjectLock(paths, instance.project)
  let replacedExternalNative = null
  // --background 只管启动瞬间不抢前台；cli auto 开项目窗口仍可能激活 IDE，
  // 所以先记住原前台应用，结束时在 finally 里把它抢回来。
  const background = Boolean(flags.background)
  const previousFrontmost = background ? await getFrontmostApplicationName() : null
  const previousFrontmostPid = background ? await getFrontmostApplicationPid() : null
  // 恢复目标取显示器1（主显示器）当前桌面最上面的窗口：实例窗口落在显示器1，
  // 用户在其他桌面/显示器工作时恢复它，能让显示器1 保持原样，不用再手动点回去。
  const displayTopWindow = background ? await getTopWindowViaGuard() : null
  const restoreTargetPid = displayTopWindow?.pid || previousFrontmostPid
  let previousWindowTitle = displayTopWindow?.title || null
  if (background && !previousWindowTitle && previousFrontmostPid) {
    previousWindowTitle = (await getTopWindowTitleViaGuard(previousFrontmostPid))
      || (await getFrontmostWindowTitle())
  }

  try {
    let hidePatchOk = false
    if (pinMode) {
      await syncPackagePinLocked(paths, metadata, pinMode)
    }
    let existingRoot = null
    if (instance.managed !== false) {
      assertManagedProfile(paths, instance.profileDir, {
        native: isNativeProfile(instance),
      })
      let rows = listProcessRows()
      const currentRoot = findRootProcess(
        findInstanceProfileProcesses(rows, instance),
      )
      if (
        instance.pool
        && !currentRoot
        && !instance.extendedRuntime
        && findElectronRootProcesses(rows).length >= 2
      ) {
        if (isNativeProfile(instance)) {
          throw new CliError(
            `${name} 使用原生共享运行时，不能执行 extend；请先停止一个现有根实例`,
            EXIT_CODES.conflict,
            {
              rootPids: findElectronRootProcesses(rows).map((row) => row.pid),
            },
          )
        }
        await prepareInstanceExtension(
          metadata,
          registry,
          name,
          instance,
          flags,
        )
        await saveRegistry(paths, registry)
        rows = listProcessRows()
      }
      await ensureTwoInstanceLimit(registry, name, rows)
      existingRoot = findRootProcess(findInstanceProfileProcesses(rows, instance))
      if (
        existingRoot
        && isNativeProfile(instance)
        && !isManagedNativeRoot(name, instance, existingRoot)
      ) {
        replacedExternalNative = await closeExternalNativeInstance(
          metadata,
          paths,
          name,
          instance,
          existingRoot,
        )
        rows = listProcessRows()
        existingRoot = null
      }
    }

    if (instance.managed !== false) {
      if (!existingRoot) {
        if (background) {
          hidePatchOk = await syncHideForStart(paths, metadata, instance)
        }
        await launchManagedInstance(metadata, name, instance, { background })
      }
      let startup = await waitForManagedStartup(
        name,
        instance,
        Number(flags.timeout || 60000),
      )
      if (startup.restartRequired) {
        const startupRoot = listProcessRows()
          .find((row) => row.pid === startup.rootPid) || existingRoot
        if (
          isNativeProfile(instance)
          && !isManagedNativeRoot(name, instance, startupRoot)
        ) {
          throw new CliError(
            `原生开发者工具 ${name} 已在运行，但当前进程没有 CDP。请开启服务端口后重试，或关闭原生窗口后由本 skill 启动。`,
            EXIT_CODES.unavailable,
            { name, pid: startupRoot?.pid || null },
          )
        }
        await restartManagedInstance(
          metadata,
          name,
          instance,
          startup.rootPid,
          { background },
        )
        startup = await waitForManagedStartup(
          name,
          instance,
          Number(flags.timeout || 60000),
        )
        if (startup.restartRequired) {
          throw new CliError(
            `实例 ${name} 已登录，但重启后仍未生成 IDE 服务端口`,
            EXIT_CODES.unavailable,
            { name, profileDir: instance.profileDir, cdpPort: instance.cdpPort },
          )
        }
      }
      if (startup.state?.ideHttpPort) {
        instance.ideHttpPort = startup.state.ideHttpPort
      }
      if (startup.loginRequired) {
        if (instance.pool) {
          markPoolProfileLoginRequired(instance)
        }
        await saveRegistry(paths, registry)
        throw createLoginRequiredError(name, instance, startup.login)
      }
    }

    if (existingRoot && projectChanged) {
      await closeProjectForRestart(
        metadata,
        paths,
        name,
        instance,
        instance.project,
      )
    }

    const armingFlags = rearmNeeded ? { ...flags, force: true } : flags
    let armed
    try {
      armed = await armAutomation(
        metadata,
        paths,
        name,
        instance,
        armingFlags,
      )
    } catch (error) {
      if (instance.pool && error instanceof CliError && error.exitCode === EXIT_CODES.loginRequired) {
        markPoolProfileLoginRequired(instance)
        await saveRegistry(paths, registry)
      }
      throw error
    }
    let appliedDevice = null
    const cdpAvailable = await isTcpPortOpen(instance.cdpPort)
    if (instance.device && cdpAvailable) {
      appliedDevice = await setDeviceViaCdp({
        cdpPort: instance.cdpPort,
        projectPath: instance.project,
        device: instance.device,
        timeoutMs: 10000,
      })
      await sleep(350)
    } else if (instance.device) {
      appliedDevice = {
        ok: false,
        reason: 'cdp_unavailable',
        note: '原生实例不是由本 skill 启动，当前没有 CDP；设备尺寸未切换',
      }
    }
    const runtime = instance.managed === false
      ? { pid: null, processCount: 0, rssKb: 0 }
      : await findInstanceRuntime(instance)
    instance.lastStartedAt = new Date().toISOString()
    if (instance.pool) {
      const identity = await verifyPoolAccountIdentity(
        registry,
        name,
        instance,
      )
      if (!identity.ok) {
        await saveRegistry(paths, registry)
        throw new CliError(
          `profile ${name} 账号身份冲突：${identity.reason}`,
          EXIT_CODES.conflict,
          {
            name,
            account: instance.account,
            identityStatus: instance.identityStatus,
          },
        )
      }
      markPoolProfileVerified(instance)
    }
    await saveRegistry(paths, registry)

    const result = instanceSummary(
      name,
      instance,
      runtime,
      { ideHttp: true, automation: true, cdp: cdpAvailable },
      armed.login,
    )
    result.reusedAutomation = armed.reused
    result.appliedDevice = appliedDevice
    result.replacedExternalNative = replacedExternalNative
    result.owner = owner
    result.pool = Boolean(instance.pool)
    result.authStatus = instance.authStatus || null
    result.windowMode = 'liteMode'
    result.background = background
    result.pinMode = await detectBundlePinMode(metadata.appAsarPath)
    result.hideLite = Boolean(background && hidePatchOk)
    result.note = cdpAvailable || !instance.device
      ? 'cli auto 打开的 liteMode 窗口；模拟器尺寸通过实例 CDP 切换'
      : '原生实例已在运行但没有 CDP；仅完成 CLI/Automator 挂接'

    if (flags.json) printJson(result)
    else {
      console.log(`实例 ${name} 已就绪`)
      console.log(`项目: ${instance.project}`)
      console.log(`设备: ${describeDevice(instance.device)}`)
      console.log(`IDE HTTP: ${instance.ideHttpPort}`)
      console.log(`Automator: ws://127.0.0.1:${instance.automationPort}`)
      if (instance.cdpPort) console.log(`CDP: http://127.0.0.1:${instance.cdpPort}`)
      if (runtime.pid) console.log(`根进程: ${runtime.pid}，进程数: ${runtime.processCount}，RSS: ${formatBytes(runtime.rssKb)}`)
      console.log(`Automation: ${armed.reused ? '复用已有会话' : '本次已开启'}`)
    }
    await closeLoginPreviews(name)
    return EXIT_CODES.success
  } finally {
    if (background && previousFrontmost) {
      const currentFrontmost = await getFrontmostApplicationName()
      // 只在前台变成了开发者工具进程时才抢回，用户中途切到其他应用时不动，避免反抢焦点。
      // 优先按窗口恢复：只激活应用会把该应用所有窗口一起前置（如 Chrome 的 DevTools 窗口），
      // 按启动前记录的窗口抬起，才能保证原来用的窗口在最上面；失败才回退为按应用激活。
      if (currentFrontmost === 'Electron' && currentFrontmost !== previousFrontmost) {
        const raised = restoreTargetPid
          ? await raisePreviousWindow(restoreTargetPid, previousWindowTitle)
          : false
        if (!raised) {
          await activateApplicationByName(previousFrontmost)
        }
      }
    }
    await releaseProjectLock()
    if (releaseTargetPoolLock) await releaseTargetPoolLock()
  }
}

async function cmdStatus(flags, positionals) {
  requireMacOS()
  const paths = getDefaultPaths()
  const registry = await loadRegistry(paths)
  const metadata = await readAppMetadata(await resolveAppPath(flags.app))
  const rows = listProcessRows()
  const names = positionals.length > 0
    ? [normalizeInstanceName(positionals[0])]
    : Object.keys(registry.instances)
  if (names.length === 0) {
    if (flags.json) {
      printJson({
        profilePool: summarizePoolWithRuntime(registry, rows),
        instances: [],
      })
    }
    else console.log('尚未注册实例')
    return EXIT_CODES.success
  }

  const instances = []
  for (const name of names) {
    const { instance } = requireInstance(registry, name)
    instances.push(await readInstanceStatus(name, instance, metadata, paths))
  }

  if (flags.json) {
    printJson({
      profilePool: summarizePoolWithRuntime(registry, rows),
      instances,
    })
  } else {
    const pool = summarizePoolWithRuntime(registry, rows)
    console.log(
      `Profile 池: 可用 ${pool.available}，待登录 ${pool.pendingLogin}，`
      + `占用 ${pool.leased}，未绑定 ${pool.unbound}，冲突 ${pool.conflict}，`
      + `过期 ${pool.expired}`,
    )
    for (const item of instances) {
      console.log(
        `${item.name}: IDE ${item.ports.ideHttp ? 'up' : 'down'}, `
        + `Automator ${item.ports.automation ? 'up' : 'down'}, `
        + `CDP ${item.cdpPort ? (item.ports.cdp ? 'up' : 'down') : 'n/a'}, `
        + `minicode ${item.minicodeMainPort ? (item.ports.minicode ? 'up' : 'down') : 'default-set'}, `
        + `login ${item.login === null ? 'unknown' : item.login}`,
      )
      console.log(
        `  project: ${item.project || '-'} | device: ${item.device} | pid: ${item.process.rootPid || '-'}`,
      )
      if (item.pool) {
        console.log(
          `  account: ${item.account || '<未绑定>'} | profile: ${item.authStatus || '-'} | owner: ${item.lease?.owner || '-'}`
          + ` | lease: ${item.lease?.state || '-'}`,
        )
      }
    }
  }
  return EXIT_CODES.success
}

async function stopManagedInstance(metadata, paths, name, instance, flags) {
  if (instance.managed === false) {
    throw new CliError(
      `实例 ${name} 是登记的外部实例，不执行停止，避免关闭用户原有开发者工具`,
      EXIT_CODES.conflict,
    )
  }

  const runtime = await findInstanceRuntime(instance)
  if (!runtime.root) return { name, stopped: false, reason: 'not_running' }
  if (
    isNativeProfile(instance)
    && !isManagedNativeRoot(name, instance, runtime.root)
  ) {
    return {
      name,
      stopped: false,
      reason: 'native_external',
      pid: runtime.root.pid,
    }
  }

  let quitError = null
  const ideState = await resolveManagedIdeState(instance.profileDir)
  if (ideState?.ideHttpPort) instance.ideHttpPort = ideState.ideHttpPort
  try {
    if (!ideState?.ideHttpPort) {
      throw new Error('实例尚未生成可用的 CLI 服务端口')
    }
    await runInstanceCli(
      metadata,
      paths,
      name,
      instance,
      ['quit', '--lang', 'zh'],
      { timeoutMs: 15000 },
    )
  } catch (error) {
    quitError = error
  }

  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const current = await findInstanceRuntime(instance)
    if (!current.root) return { name, stopped: true }
    await sleep(250)
  }

  if (!flags.force) {
    throw new CliError(
      `实例 ${name} 未能正常退出${quitError ? `：${quitError.message}` : ''}。确认无未保存内容后可加 --force`,
      EXIT_CODES.runtime,
      { pid: runtime.root.pid },
    )
  }

  runtime.root && process.kill(runtime.root.pid, 'SIGTERM')
  await sleep(1500)
  const remaining = await findInstanceRuntime(instance)
  if (remaining.root) process.kill(remaining.root.pid, 'SIGKILL')
  return { name, stopped: true, forced: true }
}

async function cmdStop(flags, positionals) {
  requireMacOS()
  const paths = getDefaultPaths()
  const releasePoolLock = await acquireProjectLock(paths, '__profile-pool__')
  try {
    const registry = await loadRegistry(paths)
    const metadata = await readAppMetadata(await resolveAppPath(flags.app))
    if (!flags.all && !positionals[0]) {
      throw new CliError('请指定实例名或使用 --all', EXIT_CODES.usage)
    }
    const names = flags.all
      ? Object.keys(registry.instances)
      : [normalizeInstanceName(positionals[0])]

    const results = []
    let releasedLease = false
    for (const name of names) {
      const { instance } = requireInstance(registry, name)
      const result = await stopManagedInstance(
        metadata,
        paths,
        name,
        instance,
        flags,
      )
      if (instance.pool) {
        if (result.reason !== 'native_external' && !flags['keep-cache']) {
          try {
            const cacheCleanup = await cleanStoppedProfileCaches(
              paths,
              instance,
            )
            if (!cacheCleanup.skipped) result.cacheCleanup = cacheCleanup
          } catch (error) {
            result.cacheCleanup = { error: error.message }
          }
        }
        releasePoolLease(instance)
        result.releasedLease = true
        releasedLease = true
      } else if (result.reason !== 'native_external' && !flags['keep-cache']) {
        try {
          const cacheCleanup = await cleanStoppedProfileCaches(
            paths,
            instance,
          )
          if (!cacheCleanup.skipped) result.cacheCleanup = cacheCleanup
        } catch (error) {
          result.cacheCleanup = { error: error.message }
        }
      }
      results.push(result)
    }
    if (releasedLease) await saveRegistry(paths, registry)
    if (flags.json) printJson({ results })
    else {
      results.forEach((result) => {
        console.log(
          `${result.name}: ${result.stopped
            ? 'stopped'
            : result.reason === 'native_external'
              ? '原生实例仍在运行，仅释放租约'
              : result.reason}`,
        )
        if (result.releasedLease) console.log(`  已释放 profile 租约`)
        if (result.cacheCleanup?.error) {
          console.log(`  缓存清理失败: ${result.cacheCleanup.error}`)
        } else if (result.cacheCleanup) {
          console.log(
            `  已清理缓存，释放 ${formatCacheSize(result.cacheCleanup.freedBytes)}`,
          )
        }
      })
    }
    return EXIT_CODES.success
  } finally {
    await releasePoolLock()
  }
}

async function cmdVerify(flags, positionals) {
  requireMacOS()
  const paths = getDefaultPaths()
  const registry = await loadRegistry(paths)
  const { name, instance } = requireInstance(registry, positionals[0])
  const automationOpen = await isTcpPortOpen(instance.automationPort)
  if (!automationOpen) {
    throw new CliError(
      `实例 ${name} 的 Automator 端口未监听：${instance.automationPort}`,
      EXIT_CODES.unavailable,
    )
  }

  const { connectReady, withTimeout } = await import('./automator-session.mjs')
  const { miniProgram, page } = await connectReady(
    `ws://127.0.0.1:${instance.automationPort}`,
    { timeoutMs: Number(flags.timeout || 30000) },
  )
  try {
    const systemInfo = await withTimeout(
      miniProgram.systemInfo(),
      10000,
      'systemInfo',
    )
    const expected = typeof instance.device === 'object' ? instance.device : null
    const sizeMatches = !expected
      || (
        Number(systemInfo.screenWidth) === Number(expected.width)
        && Number(systemInfo.screenHeight) === Number(expected.height)
      )
    const result = {
      name,
      page: page.path,
      systemInfo,
      expectedDevice: expected,
      sizeMatches,
    }
    if (flags.json) printJson(result)
    else {
      console.log(`实例 ${name} 验证通过`)
      console.log(`页面: ${page.path}`)
      console.log(`屏幕: ${systemInfo.screenWidth}x${systemInfo.screenHeight}`)
      console.log(`设备: ${systemInfo.model || '-'}`)
      if (expected) console.log(`尺寸匹配: ${sizeMatches ? '是' : '否'}`)
    }
    return sizeMatches ? EXIT_CODES.success : EXIT_CODES.runtime
  } finally {
    await miniProgram.disconnect().catch(() => {})
  }
}

async function cmdEnv(flags, positionals) {
  const paths = getDefaultPaths()
  const registry = await loadRegistry(paths)
  const { name, instance } = requireInstance(registry, positionals[0])
  const ideState = await resolveEffectiveIdeState(instance)
  if (ideState?.ideHttpPort) instance.ideHttpPort = ideState.ideHttpPort
  const values = {
    WECHATIDE_INSTANCE: name,
    WECHATIDE_PROJECT: instance.project || '',
    WECHATIDE_IDE_HTTP_PORT: instance.ideHttpPort ? String(instance.ideHttpPort) : '',
    WECHATIDE_AUTOMATION_PORT: String(instance.automationPort),
    WECHATIDE_CDP_PORT: instance.cdpPort ? String(instance.cdpPort) : '',
    WECHATIDE_MINICODE_PORT: instance.minicodeMainPort
      ? String(instance.minicodeMainPort)
      : '',
    WECHATIDE_PROFILE_DIR: instance.profileDir || '',
  }
  if (flags.shell) {
    for (const [key, value] of Object.entries(values)) {
      console.log(`export ${key}=${shellQuote(value)}`)
    }
  } else {
    printJson(values)
  }
  return EXIT_CODES.success
}

async function cmdQr(flags, positionals) {
  requireMacOS()
  const paths = getDefaultPaths()
  const registry = await loadRegistry(paths)
  const { name, instance } = requireInstance(registry, positionals[0])
  if (!instance.cdpPort) {
    throw new CliError(
      `实例 ${name} 没有可用的 CDP 端口。请用本 skill 启动托管实例，或登记带 loopback CDP 的外部实例。`,
      EXIT_CODES.usage,
    )
  }
  if (isNativeProfile(instance) && !(await isTcpPortOpen(instance.cdpPort))) {
    throw new CliError(
      `原生实例 ${name} 当前没有 CDP。请关闭手动打开的原生窗口，再从本 skill 执行 start；不要尝试事后注入。`,
      EXIT_CODES.unavailable,
      { name, cdpPort: instance.cdpPort },
    )
  }

  let initialLogin = await inspectManagedLogin(instance)
  let resetCachedConfirmation = false
  if (
    flags.open
    && initialLogin.present
    && initialLogin.state === 'awaiting_confirmation'
  ) {
    const switched = await switchToQrLogin({
      cdpPort: instance.cdpPort,
      timeoutMs: 3000,
    }).catch(() => null)
    if (switched?.switched) {
      resetCachedConfirmation = true
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await sleep(250)
        initialLogin = await inspectManagedLogin(instance)
        if (initialLogin.state !== 'awaiting_confirmation') break
      }
    }
  }
  const alreadyScanned = ['scan_pending', 'awaiting_confirmation']
    .includes(initialLogin.state)
  if (alreadyScanned && !flags.open) {
    throw new CliError(
      `实例 ${name} 的二维码已经扫描，不导出或刷新旧二维码。请完成手机或桌面确认后执行 start；也可以执行 qr ${name} --open 继续轮询。`,
      EXIT_CODES.loginRequired,
      {
        name,
        loginState: initialLogin.state,
      },
    )
  }
  let qr = null
  let outputPath = null
  let previousPreviewsClosed = null
  if (!alreadyScanned) {
    qr = await extractLoginQr({
      cdpPort: instance.cdpPort,
      timeoutMs: Number(flags.timeout || 10000),
      refresh: Boolean(flags.open && !resetCachedConfirmation),
    })
    outputPath = flags.output
      ? path.resolve(String(flags.output))
      : path.join(
          paths.stateRoot,
          'login-qrs',
          `${name}-login-${Date.now()}.${qr.extension}`,
        )
    await ensureDirectory(path.dirname(outputPath))
    await fs.writeFile(outputPath, qr.bytes)

    if (flags.open) {
      previousPreviewsClosed = await closeLoginPreviews(name)
      const child = spawn('/usr/bin/open', [outputPath], {
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
    }
  }

  let loginWait = null
  if (flags.open) {
    if (!flags.json) {
      if (resetCachedConfirmation) {
        console.log('登录页原本停在缓存账号确认页，已切回扫码入口；不会替你确认缓存账号')
      }
      if (outputPath) {
        console.log(`实例 ${name} 的微信登录二维码: ${outputPath}`)
        console.log('已用系统默认图片应用打开，开始等待扫码和登录，最长 2 分钟')
      } else {
        console.log('检测到二维码已经扫描，不刷新二维码，继续等待登录，最长 2 分钟')
      }
    }
    const reportState = flags.json
      ? () => {}
      : (state) => {
          const message = loginWaitStateMessage(state)
          if (message) console.log(message)
        }
    loginWait = await waitForQrLoginCompletion(instance, reportState)
    if (loginWait.loggedIn) {
      previousPreviewsClosed = outputPath
        ? await closeLoginPreviews(name)
        : previousPreviewsClosed
    } else {
      const state = loginWait.state
      const message = state === 'expired'
        ? `实例 ${name} 的微信登录二维码已过期，请重新执行 qr ${name} --open。`
        : state === 'awaiting_confirmation'
          ? `实例 ${name} 已扫码，但桌面“微信快捷登录”确认仍未完成。请手动确认所选账号后重新执行 start；不要重新扫码。`
          : `实例 ${name} 在 2 分钟内未检测到登录成功。二维码仍保留，可继续扫码或手动确认后重新执行 start。`
      throw new CliError(message, EXIT_CODES.loginRequired, {
        name,
        outputPath,
        loginState: state,
        waitReason: loginWait.reason,
        waitedMs: loginWait.waitedMs,
      })
    }
  }

  const result = {
    name,
    outputPath,
    bytes: qr?.bytes.length || null,
    contentType: qr?.contentType || null,
    extension: qr?.extension || null,
    refreshed: qr?.refreshed || false,
    refreshMethod: qr?.refreshMethod || null,
    previousPreviewsClosed,
    opened: Boolean(flags.open),
    loginWait,
  }
  if (flags.json) printJson(result)
  else if (!flags.open) {
    console.log(`实例 ${name} 的微信登录二维码: ${outputPath}`)
  } else if (loginWait?.loggedIn) {
    console.log('微信开发者工具登录完成，二维码预览已关闭')
  }
  return EXIT_CODES.success
}

function printHelp() {
  console.log(`wechatide-multi-instance

用法:
  node scripts/wechatide-multi.mjs doctor [--stale [30m|8h|2d]] [--json]
  node scripts/wechatide-multi.mjs profile list [--json]
  node scripts/wechatide-multi.mjs profile add --account <name> [--project <path>] [--device 390x844@3]
  node scripts/wechatide-multi.mjs profile bind <profile> --account <name>
  node scripts/wechatide-multi.mjs profile remove <profile>
  node scripts/wechatide-multi.mjs profile cache clean <profile> [--dry-run] [--json]
  node scripts/wechatide-multi.mjs add <name> --project <path> [--device 390x844@3]
  node scripts/wechatide-multi.mjs register <name> --ide-port <port> --automation-port <port> [--project <path>]
  node scripts/wechatide-multi.mjs extend <name> [--minicode-port 32124 --minicode-fallback-port 33234]
  node scripts/wechatide-multi.mjs pin false|reset [--json]  （或 --pin false|reset）
  node scripts/wechatide-multi.mjs start [<name>] --project <path> [--device <name|WxH@DPR>] [--account <name>] [--owner <id>] [--force] [--background] [--pin false|reset]
  node scripts/wechatide-multi.mjs status [<name>] [--json]
  node scripts/wechatide-multi.mjs verify <name> [--json]
  node scripts/wechatide-multi.mjs env <name> [--shell]
  node scripts/wechatide-multi.mjs qr <name> [--output <path>] [--open] [--json]
  node scripts/wechatide-multi.mjs stop <name|--all> [--force] [--keep-cache]

说明:
  - start 只租用 profile 管理中已绑定账号的 profile；空池或全占用时停止并提示。
  - profile 是账号身份的固定维护入口；空池或全占用时 start 会停止并提示添加账号。
  - profile-001 是主账号预留槽；普通方式打开的目标实例会被 start 自动接管并重启。
  - 同一账号使用稳定 accountKey 去重，不会创建第二个 profile。
  - stop 停止实例、释放租约并清理可再生缓存；--keep-cache 可跳过清理。
  - profile cache clean 只清理已停止且无租约 profile 的缓存；登录态和扩展运行时保留。
  - doctor 默认只释放根进程已退出的死租约；--stale 另外清理超时租约，默认 24h。
  - add 只创建手工实例；账号 profile 必须通过 profile add 创建。
  - start 通过 cli auto 打开 liteMode 窗口并开启 Automator。
  - start --background 以 open -j 隐藏启动，cli auto 期间守卫前台，结束时恢复原前台应用，不抢焦点。
  - pin false 给 /Applications 与现有扩展运行时打不置顶补丁，pin reset 还原置顶原版；start 不带 --pin 时不自动同步，包保持上次状态，start 带 --pin false|reset 时在启动前同步。
  - 托管实例的 IDE HTTP 端口由开发者工具启动后生成，脚本会自动发现。
  - qr 会从实例 CDP 导出当前二维码；--open 刷新并打开二维码后，会轮询登录状态最多 2 分钟。
  - 已扫码后 qr 不会刷新二维码；检测到桌面确认页时只提示用户手动确认，不替用户选择账号。
  - 设备尺寸通过实例 CDP 调用 IDE 内部 store 切换，不使用 Computer Use。
  - 默认有 2 个免扩展直接席位；第 3 个及以后逐台 extend，不是总数上限。
`)
}

async function main() {
  const { command, positionals, flags } = parseCommandLine(process.argv.slice(2))
  if (
    flags.help
    || command === 'help'
    || command === '--help'
    || command === '-h'
  ) {
    printHelp()
    return EXIT_CODES.success
  }
  switch (command) {
    case 'doctor':
      return cmdDoctor(flags)
    case 'profile':
      return cmdProfile(flags, positionals)
    case 'add':
      return cmdAdd(flags, positionals)
    case 'register':
      return cmdRegister(flags, positionals)
    case 'extend':
      return cmdExtend(flags, positionals)
    case 'pin':
    case '--pin':
      return cmdPin(flags, positionals)
    case 'start':
      return cmdStart(flags, positionals)
    case 'status':
      return cmdStatus(flags, positionals)
    case 'verify':
      return cmdVerify(flags, positionals)
    case 'env':
      return cmdEnv(flags, positionals)
    case 'qr':
      return cmdQr(flags, positionals)
    case 'stop':
      return cmdStop(flags, positionals)
    default:
      throw new CliError(`未知命令：${command}`, EXIT_CODES.usage)
  }
}

main()
  .then((exitCode) => {
    process.exitCode = exitCode
  })
  .catch((error) => {
    const exitCode = error instanceof CliError ? error.exitCode : EXIT_CODES.runtime
    if (typeof error === 'string') {
      console.error(error)
    } else {
      console.error(error.stack || error.message)
    }
    if (error.details && Object.keys(error.details).length > 0) {
      console.error(JSON.stringify({ error: error.message, ...error.details }, null, 2))
    }
    process.exitCode = exitCode
  })
