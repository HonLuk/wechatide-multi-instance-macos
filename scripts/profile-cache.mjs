import fs from 'node:fs/promises'
import path from 'node:path'

const BROWSER_CACHE_DIRECTORIES = [
  'Cache',
  'Code Cache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GPUCache',
  'GrShaderCache',
  'ShaderCache',
]

const WEAPP_CACHE_DIRECTORIES = [
  'WeappCompileCache',
  'WeappSimualtorSdkApiTransferData',
  'WeappTraceFiles',
]

function isMissing(error) {
  return error?.code === 'ENOENT'
}

async function lstat(target) {
  return fs.lstat(target).catch((error) => {
    if (isMissing(error)) return null
    throw error
  })
}

async function readDirectoryEntries(target) {
  return fs.readdir(target, { withFileTypes: true }).catch((error) => {
    if (isMissing(error)) return []
    throw error
  })
}

async function pathSize(target) {
  const stat = await lstat(target)
  if (!stat || stat.isSymbolicLink()) return 0
  if (stat.isFile()) return stat.size
  if (!stat.isDirectory()) return 0

  let total = 0
  for (const entry of await readDirectoryEntries(target)) {
    total += await pathSize(path.join(target, entry.name))
  }
  return total
}

function addTarget(targets, profileDir, target, category) {
  const resolved = path.resolve(target)
  const root = `${path.resolve(profileDir)}${path.sep}`
  if (!`${resolved}${path.sep}`.startsWith(root)) {
    throw new Error(`缓存清理目标越出 profile 目录：${resolved}`)
  }
  if (!targets.has(resolved)) targets.set(resolved, { category })
}

async function addDirectoryTarget(targets, profileDir, target, category) {
  const stat = await lstat(target)
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return false
  addTarget(targets, profileDir, target, category)
  return true
}

async function addBrowserCacheTargets(targets, profileDir, baseDir) {
  for (const name of BROWSER_CACHE_DIRECTORIES) {
    await addDirectoryTarget(
      targets,
      profileDir,
      path.join(baseDir, name),
      'browser-cache',
    )
  }
}

async function addPackageTargets(targets, profileDir, applicationDir) {
  for (const entry of await readDirectoryEntries(applicationDir)) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.pkg')) continue
    addTarget(
      targets,
      profileDir,
      path.join(applicationDir, entry.name),
      'updater-package',
    )
  }
}

async function addProfileRootTargets(targets, profileDir) {
  await addBrowserCacheTargets(targets, profileDir, profileDir)
  await addDirectoryTarget(
    targets,
    profileDir,
    path.join(profileDir, 'Crashpad'),
    'runtime-log',
  )

  const partitionsDir = path.join(profileDir, 'Partitions')
  for (const entry of await readDirectoryEntries(partitionsDir)) {
    if (!entry.isDirectory()) continue
    await addBrowserCacheTargets(
      targets,
      profileDir,
      path.join(partitionsDir, entry.name),
    )
  }
}

async function addProductDataTargets(targets, profileDir, productDir) {
  await addBrowserCacheTargets(targets, profileDir, productDir)
  await addDirectoryTarget(
    targets,
    profileDir,
    path.join(productDir, 'Crashpad'),
    'runtime-log',
  )
  await addDirectoryTarget(
    targets,
    profileDir,
    path.join(productDir, 'WeappLog'),
    'runtime-log',
  )

  const defaultDir = path.join(productDir, 'Default')
  await addBrowserCacheTargets(targets, profileDir, defaultDir)
  await addDirectoryTarget(
    targets,
    profileDir,
    path.join(defaultDir, 'Editor', 'user-data', 'logs'),
    'runtime-log',
  )

  const weappCacheDir = path.join(productDir, 'WeappCache')
  for (const name of WEAPP_CACHE_DIRECTORIES) {
    await addDirectoryTarget(
      targets,
      profileDir,
      path.join(weappCacheDir, name),
      'compile-cache',
    )
  }
  await addPackageTargets(
    targets,
    profileDir,
    path.join(weappCacheDir, 'WeappApplication'),
  )
}

async function collectTargets(profileDir) {
  const targets = new Map()
  await addProfileRootTargets(targets, profileDir)

  for (const entry of await readDirectoryEntries(profileDir)) {
    if (!entry.isDirectory() || entry.name === 'Partitions' || entry.name.startsWith('.')) {
      continue
    }
    await addProductDataTargets(
      targets,
      profileDir,
      path.join(profileDir, entry.name),
    )
  }
  return [...targets.entries()]
    .map(([target, metadata]) => ({ target, ...metadata }))
    .sort((left, right) => left.target.localeCompare(right.target))
}

export async function cleanProfileCaches(profileDir, { dryRun = false } = {}) {
  if (!profileDir) throw new Error('缓存清理缺少 profile 目录')
  const root = path.resolve(profileDir)
  const rootStat = await lstat(root)
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(`profile 目录不存在或不是普通目录：${root}`)
  }

  const result = {
    profileDir: root,
    dryRun: Boolean(dryRun),
    candidateBytes: 0,
    freedBytes: 0,
    targets: [],
    errors: [],
  }

  for (const candidate of await collectTargets(root)) {
    const relativePath = path.relative(root, candidate.target)
    const bytes = await pathSize(candidate.target)
    result.candidateBytes += bytes
    const targetResult = {
      path: relativePath,
      category: candidate.category,
      bytes,
      removed: false,
    }
    if (!dryRun) {
      try {
        await fs.rm(candidate.target, { recursive: true, force: true })
        targetResult.removed = true
        result.freedBytes += bytes
      } catch (error) {
        targetResult.error = error.message
        result.errors.push({
          path: relativePath,
          message: error.message,
        })
      }
    }
    result.targets.push(targetResult)
  }

  return result
}
