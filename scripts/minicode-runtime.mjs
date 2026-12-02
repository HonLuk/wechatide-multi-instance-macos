import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ensureDirectory,
  md5Hex,
  pathExists,
  runCommand,
  stableHash,
  writeFileAtomic,
} from './lib.mjs'

const ORIGINAL_MAIN_PORT = '32123'
const ORIGINAL_FALLBACK_PORT = '33233'

function countOccurrences(text, needle) {
  let count = 0
  let index = 0
  while ((index = text.indexOf(needle, index)) >= 0) {
    count += 1
    index += needle.length
  }
  return count
}

function assertFiveDigitPort(value, label) {
  const text = String(value)
  if (!/^\d{5}$/.test(text)) {
    throw new Error(`${label} 必须是 5 位数字，才能保持 asar 文件长度不变`)
  }
  return text
}

export function patchMiniCodeRuntimeBuffer(input, mainPort, fallbackPort) {
  const targetMain = assertFiveDigitPort(mainPort, 'minicode 主端口')
  const targetFallback = assertFiveDigitPort(fallbackPort, 'minicode 回退端口')
  if (targetMain === ORIGINAL_MAIN_PORT || targetFallback === ORIGINAL_FALLBACK_PORT) {
    throw new Error('扩展运行时不能继续使用默认 minicode 端口 32123/33233')
  }

  const original = Buffer.from(input)
  let text = original.toString('latin1')
  const replacements = [
    {
      from: `this.currentPort=${ORIGINAL_MAIN_PORT}`,
      to: `this.currentPort=${targetMain}`,
      count: 2,
    },
    {
      from: `this.currentPort=${ORIGINAL_FALLBACK_PORT}`,
      to: `this.currentPort=${targetFallback}`,
      count: 1,
    },
    {
      from: `${ORIGINAL_MAIN_PORT}===this.currentPort`,
      to: `${targetMain}===this.currentPort`,
      count: 1,
    },
  ]

  for (const replacement of replacements) {
    const actual = countOccurrences(text, replacement.from)
    if (actual !== replacement.count) {
      throw new Error(
        `当前开发者工具版本的 minicode 代码结构与预期不同：`
        + `${replacement.from} 出现 ${actual} 次，预期 ${replacement.count} 次。拒绝修改。`,
      )
    }
    text = text.split(replacement.from).join(replacement.to)
  }
  if (!text.includes('minicode server started')) {
    throw new Error('没有找到 MiniCodeService 特征串，拒绝修改')
  }

  const output = Buffer.from(text, 'latin1')
  if (output.length !== original.length) {
    throw new Error('minicode 补丁改变了 asar 长度，拒绝写入')
  }
  return output
}

export function inspectMiniCodeRuntimeBuffer(input) {
  const text = Buffer.from(input).toString('latin1')
  return {
    mainPorts: [...new Set(text.match(/this\.currentPort=(\d{5})/g) || [])],
    hasMainCondition: text.includes(`${ORIGINAL_MAIN_PORT}===this.currentPort`),
    hasMarker: text.includes('minicode server started'),
  }
}

async function copyWithApfsClone(source, destination, directory = false) {
  const args = directory ? ['-cR', source, destination] : ['-c', source, destination]
  const result = await runCommand('/bin/cp', args, {
    timeoutMs: 120000,
    allowFailure: true,
  })
  if (result.code !== 0) {
    throw new Error(
      `复制驱动运行时失败：${source} -> ${destination}\n${result.stderr || result.stdout}`,
    )
  }
}

export async function prepareExtendedRuntime({
  profileDir,
  projectPath,
  appMetadata,
  mainPort,
  fallbackPort,
}) {
  const productHash = md5Hex(appMetadata.appAsarPath)
  const dataPath = path.join(profileDir, productHash)
  const version = `minicode-${mainPort}-${fallbackPort}`
  const versionDir = path.join(dataPath, 'WeappCode', 'versions', version)
  const runtimeAsar = path.join(versionDir, 'app.asar')
  const runtimeUnpacked = path.join(versionDir, 'app.asar.unpacked')
  const readyPath = path.join(versionDir, 'ready')
  const activePath = path.join(dataPath, 'WeappCode', 'active.json')

  if (await pathExists(runtimeAsar)) {
    const current = await fs.readFile(runtimeAsar)
    const inspection = inspectMiniCodeRuntimeBuffer(current)
    if (
      !inspection.mainPorts.includes(`this.currentPort=${mainPort}`)
      || !inspection.mainPorts.includes(`this.currentPort=${fallbackPort}`)
    ) {
      throw new Error(
        `扩展运行时已存在但端口不匹配：${runtimeAsar}。`
        + '请换一个版本目录或删除该扩展运行时后重建。',
      )
    }
  } else {
    await ensureDirectory(versionDir)
    await copyWithApfsClone(appMetadata.appAsarPath, runtimeAsar)
    await copyWithApfsClone(
      appMetadata.appAsarUnpackedPath,
      runtimeUnpacked,
      true,
    )
    const original = await fs.readFile(runtimeAsar)
    const patched = patchMiniCodeRuntimeBuffer(original, mainPort, fallbackPort)
    await writeFileAtomic(runtimeAsar, patched, 0o644)
  }

  await writeFileAtomic(readyPath, '')
  await writeFileAtomic(
    activePath,
    `${JSON.stringify({
      version,
      lastKnownGood: version,
      updatedAt: Date.now(),
    }, null, 2)}\n`,
  )

  return {
    profileDir,
    dataPath,
    version,
    versionDir,
    runtimeAsar,
    runtimeUnpacked,
    mainPort,
    fallbackPort,
    fingerprint: stableHash(
      `${profileDir}:${projectPath}:${version}`,
    ).slice(0, 16),
  }
}
