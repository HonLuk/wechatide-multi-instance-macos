// 包置顶补丁同步：/Applications 的 app.asar 与扩展运行时 asar 里的四处置顶位点，
// 可在不置顶补丁和原版置顶之间等长替换切换。不自动同步：只有显式 pin 命令
// 或 start --pin 时才改文件；不带参数启动时包保持上次切换后的状态。
import fs from 'node:fs/promises'

// 每处位点原文与补丁文必须等长（补丁文用空格填齐），切换只改字节内容不改文件长度，
// 这样 asar 内部索引不需要重算，与现有 minicode 等长补丁是同一约束。
function defineSite(name, original, patchedCore) {
  const patched = patchedCore.length < original.length
    ? patchedCore + ' '.repeat(original.length - patchedCore.length)
    : patchedCore
  if (patched.length !== original.length) {
    throw new Error('置顶补丁位点长度不一致: ' + name)
  }
  return { name, original, patched }
}

export const PIN_SITES = [
  defineSite('置顶状态初始值',
    'this._alwaysOnTop=!!e.default.liteProject',
    'this._alwaysOnTop=!1'),
  defineSite('pin 组件挂载强行置顶',
    'setAlwaysOnTop(t.default.winId,!0)',
    'setAlwaysOnTop(t.default.winId,!1)'),
  defineSite('窗口已存在时聚焦强行置顶',
    'setAlwaysOnTop(W,!0)',
    'setAlwaysOnTop(W,!1)'),
  defineSite('创建窗口 alwaysOnTop 选项',
    'alwaysOnTop:o.always_on_top||!1',
    'alwaysOnTop:!1'),
]

export function normalizePinMode(value) {
  if (typeof value !== 'string') return null
  const mode = value.trim().toLowerCase()
  return mode === 'false' || mode === 'reset' ? mode : null
}

function countOccurrences(buffer, text) {
  const needle = Buffer.from(text)
  let count = 0
  let index = 0
  while ((index = buffer.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

export function detectPinMode(buffer) {
  let original = 0
  let patched = 0
  for (const site of PIN_SITES) {
    if (countOccurrences(buffer, site.original) > 0) original += 1
    if (countOccurrences(buffer, site.patched) > 0) patched += 1
  }
  if (patched === PIN_SITES.length && original === 0) return 'non-pin'
  if (original === PIN_SITES.length && patched === 0) return 'original'
  return 'mixed'
}

export async function syncPinFile(filePath, mode) {
  const targetMode = mode === 'false' ? 'non-pin' : 'original'
  const buffer = await fs.readFile(filePath)
  let changed = false
  for (const site of PIN_SITES) {
    const from = targetMode === 'non-pin' ? site.original : site.patched
    const to = targetMode === 'non-pin' ? site.patched : site.original
    const fromCount = countOccurrences(buffer, from)
    const toCount = countOccurrences(buffer, to)
    if (fromCount === 1 && toCount === 0) {
      const index = buffer.indexOf(Buffer.from(from))
      buffer.write(to, index, 'latin1')
      changed = true
    } else if (fromCount === 0 && toCount === 1) {
      // 已是目标状态，不重复写文件。
    } else {
      throw new Error(
        '置顶补丁位点对不上（可能开发者工具已升级）: ' + site.name + '，文件: ' + filePath,
      )
    }
  }
  if (changed) {
    await fs.writeFile(filePath, buffer)
  }
  return {
    path: filePath,
    status: changed ? (targetMode === 'non-pin' ? 'patched' : 'restored') : 'already',
  }
}

export async function syncPackagePin({ mode, appAsarPath, runtimeAsarPaths = [] }) {
  const normalized = normalizePinMode(mode)
  if (!normalized) throw new Error('pin 模式只接受 false 或 reset')
  const files = []
  for (const filePath of [appAsarPath, ...runtimeAsarPaths]) {
    files.push(await syncPinFile(filePath, normalized))
  }
  return { mode: normalized === 'false' ? 'non-pin' : 'original', files }
}
