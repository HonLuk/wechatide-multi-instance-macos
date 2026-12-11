import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildOpenArgs,
  emptyRegistry,
  findElectronRootProcesses,
  findNativeProfileProcesses,
  findProfileProcesses,
  findRootProcess,
  getDefaultPaths,
  getInstanceCapacity,
  loadRegistry,
  parseCommandLine,
  parseDeviceSpec,
  resolveManagedIdeState,
  saveRegistry,
  validateRegistry,
} from '../scripts/lib.mjs'

test('buildOpenArgs adds -j only in background mode', () => {
  assert.deepEqual(
    buildOpenArgs('/Applications/x.app', ['--cli']),
    ['-n', '--env', 'WDT_HIDE_LITE=', '/Applications/x.app', '--args', '--cli'],
  )
  assert.deepEqual(
    buildOpenArgs('/Applications/x.app', ['--cli'], { background: true }),
    ['-n', '-j', '--env', 'WDT_HIDE_LITE=1', '/Applications/x.app', '--args', '--cli'],
  )
})

test('parseDeviceSpec supports named and custom devices', () => {
  assert.equal(parseDeviceSpec('iPhone 12/13 (Pro)'), 'iPhone 12/13 (Pro)')
  assert.deepEqual(parseDeviceSpec('390x844@3'), {
    name: 'Codex 390x844@3',
    width: 390,
    height: 844,
    dpr: 3,
  })
  assert.throws(() => parseDeviceSpec('100x200@3'), /设备宽度/)
  assert.throws(() => parseDeviceSpec('390x844@5'), /DPR/)
})

test('parseCommandLine handles flags and positionals', () => {
  assert.deepEqual(
    parseCommandLine([
      'add',
      'a',
      '--project',
      '/tmp/project',
      '--device=390x844@3',
      '--force',
    ]),
    {
      command: 'add',
      positionals: ['a'],
      flags: {
        project: '/tmp/project',
        device: '390x844@3',
        force: true,
      },
    },
  )
})

test('registry round-trips and validates ports', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-registry-'))
  const paths = getDefaultPaths({
    HOME: tempRoot,
    CODEX_HOME: path.join(tempRoot, '.codex'),
  })
  const registry = emptyRegistry()
  registry.instances.a = {
    managed: true,
    project: '/tmp/project',
    profileDir: path.join(paths.profilesRoot, 'a'),
    ideHttpPort: 44510,
    callbackPort: 38010,
    cdpPort: 9330,
    automationPort: 9430,
    minicodeMainPort: 32124,
    minicodeFallbackPort: 33234,
  }
  await saveRegistry(paths, registry)
  assert.deepEqual(await loadRegistry(paths), registry)
  assert.equal(
    paths.nativeProfileDir,
    path.join(tempRoot, 'Library', 'Application Support', '微信开发者工具'),
  )
})

test('IDE state prefers the most recently written native data directory', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-native-'))
  const olderDir = path.join(profileDir, 'older', 'Default')
  const newerDir = path.join(profileDir, 'newer', 'Default')
  await fs.mkdir(olderDir, { recursive: true })
  await fs.mkdir(newerDir, { recursive: true })
  await fs.writeFile(path.join(olderDir, '.ide'), '40001\n')
  await fs.writeFile(path.join(olderDir, '.ide-status'), 'On\n')
  await fs.writeFile(path.join(newerDir, '.ide'), '40002\n')
  await fs.writeFile(path.join(newerDir, '.ide-status'), 'On\n')
  const past = new Date(Date.now() - 60_000)
  await fs.utimes(path.join(olderDir, '.ide'), past, past)

  const result = await resolveManagedIdeState(profileDir)
  assert.equal(result.ideHttpPort, 40002)
  assert.equal(result.serviceEnabled, true)
})

test('root process detection excludes MCP and helper processes', () => {
  const rows = [
    {
      pid: 1,
      ppid: 0,
      rssKb: 100,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron',
    },
    {
      pid: 2,
      ppid: 1,
      rssKb: 10,
      command: '/Applications/wechatwebdevtools.app/Contents/Frameworks/wechatwebdevtools Helper --type=renderer',
    },
    {
      pid: 3,
      ppid: 0,
      rssKb: 20,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron -e bootstrap skill-index.js mcp',
    },
  ]
  assert.deepEqual(
    findElectronRootProcesses(rows).map((row) => row.pid),
    [1],
  )
  assert.equal(findRootProcess(rows)?.pid, 1)
})

test('profile process matching respects argument boundaries', () => {
  const rows = [
    {
      pid: 1,
      ppid: 0,
      rssKb: 100,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron --user-data-dir=/tmp/instances/crm05-main',
    },
    {
      pid: 2,
      ppid: 0,
      rssKb: 100,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron --user-data-dir=/tmp/instances/crm05',
    },
  ]
  assert.deepEqual(
    findProfileProcesses(rows, '/tmp/instances/crm05').map((row) => row.pid),
    [2],
  )
  assert.deepEqual(
    findProfileProcesses(rows, '/tmp/instances/crm05-main').map((row) => row.pid),
    [1],
  )
})

test('native profile detection excludes isolated profiles and helpers', () => {
  const rows = [
    {
      pid: 1,
      ppid: 0,
      rssKb: 100,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron',
    },
    {
      pid: 2,
      ppid: 0,
      rssKb: 100,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron --user-data-dir=/tmp/profile-002',
    },
    {
      pid: 3,
      ppid: 0,
      rssKb: 100,
      command: '/Applications/wechatwebdevtools.app/Contents/MacOS/Electron -e bootstrap skill-index.js mcp',
    },
  ]
  assert.deepEqual(
    findNativeProfileProcesses(rows).map((row) => row.pid),
    [1],
  )
})

test('registry rejects duplicate account bindings', () => {
  const createProfile = (name, cdpPort, automationPort) => ({
    managed: true,
    pool: true,
    account: 'Account A',
    accountKey: 'account a',
    authStatus: 'pending',
    identityStatus: 'unverified',
    lease: null,
    project: null,
    profileDir: `/tmp/${name}`,
    device: null,
    ideHttpPort: null,
    cdpPort,
    automationPort,
  })
  const registry = emptyRegistry()
  registry.instances['profile-001'] = createProfile('profile-001', 19330, 19430)
  registry.instances['profile-002'] = createProfile('profile-002', 19331, 19431)
  assert.throws(() => validateRegistry(registry), /重复账号/)
})

test('instance capacity distinguishes default direct slots from extended instances', () => {
  assert.deepEqual(getInstanceCapacity(0), {
    defaultDirectInstanceLimit: 2,
    remainingDefaultDirectSlots: 2,
    extendedInstanceLimit: null,
    extendedInstancesSupported: true,
    totalInstanceHardLimit: null,
    nextInstanceRequiresExtend: false,
  })
  assert.equal(getInstanceCapacity(1).remainingDefaultDirectSlots, 1)
  assert.equal(getInstanceCapacity(2).nextInstanceRequiresExtend, true)
  assert.equal(getInstanceCapacity(5).remainingDefaultDirectSlots, 0)
  assert.equal(getInstanceCapacity(5).extendedInstanceLimit, null)
  assert.throws(() => getInstanceCapacity(-1), /根实例数量无效/)
})

