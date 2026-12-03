import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { cleanProfileCaches } from '../scripts/profile-cache.mjs'

const execFileAsync = promisify(execFile)
const scriptPath = path.resolve('scripts/wechatide-multi.mjs')

async function writeFixture(filePath) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `fixture:${filePath}\n`)
}

async function exists(target) {
  return fs.access(target).then(() => true, () => false)
}

test('profile cache cleanup removes regenerable data and preserves account state', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-cache-'))
  const productDir = path.join(profileDir, 'product-hash')
  const removable = [
    path.join(profileDir, 'Cache', 'Cache_Data', 'data'),
    path.join(profileDir, 'Partitions', 'appservice_0', 'Code Cache', 'code'),
    path.join(profileDir, 'Partitions', 'simulator_0', 'GPUCache', 'gpu'),
    path.join(productDir, 'Default', 'Code Cache', 'editor-code'),
    path.join(productDir, 'WeappCache', 'WeappCompileCache', 'compile'),
    path.join(productDir, 'WeappCache', 'WeappTraceFiles', 'trace'),
    path.join(productDir, 'WeappCache', 'WeappSimualtorSdkApiTransferData', 'data'),
    path.join(productDir, 'WeappCache', 'WeappApplication', 'wechat_devtools.pkg'),
    path.join(productDir, 'WeappLog', 'runtime.log'),
    path.join(productDir, 'Crashpad', 'report.dmp'),
    path.join(productDir, 'Default', 'Editor', 'user-data', 'logs', 'editor.log'),
  ]
  const preserved = [
    path.join(profileDir, 'Partitions', 'appservice_0', 'Cookies'),
    path.join(profileDir, 'Partitions', 'simulator_0', 'Service Worker', 'CacheStorage', 'data'),
    path.join(productDir, 'WeappLocalData', 'localstorage_account.json'),
    path.join(productDir, 'WeappCode', 'versions', 'runtime', 'app.asar'),
    path.join(productDir, 'WeappPlugin', 'plugin.js'),
    path.join(productDir, 'WeappCache', 'WeappApiMock', 'mock.json'),
  ]
  for (const filePath of [...removable, ...preserved]) await writeFixture(filePath)

  const result = await cleanProfileCaches(profileDir)

  assert.ok(result.freedBytes > 0)
  assert.equal(result.candidateBytes, result.freedBytes)
  assert.equal(result.errors.length, 0)
  assert.ok(result.targets.some((target) => target.category === 'compile-cache'))
  assert.ok(result.targets.some((target) => target.category === 'updater-package'))
  for (const filePath of removable) {
    assert.equal(await exists(filePath), false, filePath)
  }
  for (const filePath of preserved) {
    assert.equal(await exists(filePath), true, filePath)
  }
})

test('profile cache cleanup supports dry-run without deleting files', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-cache-dry-'))
  const cacheFile = path.join(profileDir, 'Cache', 'Cache_Data', 'data')
  await writeFixture(cacheFile)

  const result = await cleanProfileCaches(profileDir, { dryRun: true })

  assert.ok(result.candidateBytes > 0)
  assert.equal(result.freedBytes, 0)
  assert.equal(result.targets[0].removed, false)
  assert.equal(await exists(cacheFile), true)
})

test('profile cache cleanup does not follow cache symlinks', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-cache-link-'))
  const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-cache-external-'))
  const externalFile = path.join(externalDir, 'keep.txt')
  const cacheLink = path.join(profileDir, 'Cache')
  await fs.writeFile(externalFile, 'keep\n')
  await fs.symlink(externalDir, cacheLink, 'dir')

  const result = await cleanProfileCaches(profileDir)

  assert.equal(result.errors.length, 0)
  assert.equal(await exists(externalFile), true)
  assert.equal(await exists(cacheLink), true)
})

test('profile cache clean command uses an isolated registry', {
  skip: process.platform !== 'darwin',
}, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-cache-cli-'))
  const profileDir = path.join(tempRoot, 'instances', 'profile-002')
  const cacheFile = path.join(profileDir, 'Cache', 'Cache_Data', 'data')
  const loginFile = path.join(
    profileDir,
    'product-hash',
    'WeappLocalData',
    'localstorage_account.json',
  )
  await writeFixture(cacheFile)
  await writeFixture(loginFile)
  await fs.writeFile(
    path.join(tempRoot, 'instances.json'),
    `${JSON.stringify({
      version: 1,
      instances: {
        'profile-002': {
          managed: true,
          pool: true,
          account: 'Test Account',
          accountKey: 'test account',
          authStatus: 'verified',
          identityStatus: 'verified',
          lease: null,
          project: '/tmp/test-project',
          profileDir,
          device: null,
          ideHttpPort: null,
          cdpPort: 19330,
          automationPort: 19430,
        },
      },
    }, null, 2)}\n`,
  )

  const { stdout } = await execFileAsync(process.execPath, [
    scriptPath,
    'profile',
    'cache',
    'clean',
    'profile-002',
    '--json',
  ], {
    env: {
      ...process.env,
      HOME: tempRoot,
      WECHATIDE_MULTI_HOME: tempRoot,
    },
  })
  const result = JSON.parse(stdout)

  assert.equal(result.name, 'profile-002')
  assert.ok(result.freedBytes > 0)
  assert.equal(result.errors.length, 0)
  assert.equal(await exists(cacheFile), false)
  assert.equal(await exists(loginFile), true)
})

test('profile cache clean refuses a leased profile', {
  skip: process.platform !== 'darwin',
}, async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-cache-lease-'))
  const profileDir = path.join(tempRoot, 'instances', 'profile-002')
  const cacheFile = path.join(profileDir, 'Cache', 'Cache_Data', 'data')
  await writeFixture(cacheFile)
  const now = new Date().toISOString()
  await fs.writeFile(
    path.join(tempRoot, 'instances.json'),
    `${JSON.stringify({
      version: 1,
      instances: {
        'profile-002': {
          managed: true,
          pool: true,
          account: 'Test Account',
          accountKey: 'test account',
          authStatus: 'verified',
          identityStatus: 'verified',
          lease: {
            owner: 'thread-a',
            project: '/tmp/test-project',
            state: 'active',
            acquiredAt: now,
            updatedAt: now,
          },
          project: '/tmp/test-project',
          profileDir,
          device: null,
          ideHttpPort: null,
          cdpPort: 19330,
          automationPort: 19430,
        },
      },
    }, null, 2)}\n`,
  )

  await assert.rejects(
    execFileAsync(process.execPath, [
      scriptPath,
      'profile',
      'cache',
      'clean',
      'profile-002',
      '--json',
    ], {
      env: {
        ...process.env,
        HOME: tempRoot,
        WECHATIDE_MULTI_HOME: tempRoot,
      },
    }),
    /清理缓存前先解除 profile-002 的租约/,
  )
  assert.equal(await exists(cacheFile), true)
})
