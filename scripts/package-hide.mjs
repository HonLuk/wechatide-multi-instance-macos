// 无头补丁同步：把 lite 模拟器窗口的显示条件改成受环境变量 WDT_HIDE_LITE 控制。
// 不打开窗口走 show:false，窗口不上屏也不会激活应用，焦点和鼠标完全不动。
// 补丁通过 @electron/asar 流式重打包实现（只改目标文件内容，其余文件原样流转，
// unpacked 文件保持 unpacked 标记且不改动原 unpacked 目录）。重复同步时已打补丁直接跳过。
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createPackageFromStreams, extractFile, getRawHeader, uncacheAll } from '@electron/asar'

const HIDE_MARKER = 'WDT_HIDE_LITE'
const ORIGINAL_FUNC = 'exports.resolveCreateWindowShow=function(o){const t=e(o),r=!1!==o.show;return{hasPosition:t,constructorShow:!t&&r,showAfterBounds:t&&r}}'
const PATCHED_FUNC = 'exports.resolveCreateWindowShow=function(o){const t=e(o),r=!1!==o.show&&!(o.always_on_top&&process.env.WDT_HIDE_LITE);return{hasPosition:t,constructorShow:!t&&r,showAfterBounds:t&&r}}'

export async function detectHidePatch(archivePath) {
  try {
    const buffer = await fsp.readFile(archivePath)
    return buffer.includes(HIDE_MARKER)
  } catch {
    return false
  }
}

function locateTargetFile(archivePath, buffer, header) {
  const dataStart = 8 + header.headerSize
  const needle = Buffer.from('exports.resolveCreateWindowShow=')
  const at = buffer.indexOf(needle)
  if (at < 0) throw new Error('找不到 resolveCreateWindowShow（可能开发者工具已升级）: ' + archivePath)
  let found = null
  function scan(node, prefix) {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix ? prefix + '/' + name : name
      if (entry.files) {
        scan(entry, rel)
      } else if (entry.offset !== undefined) {
        const off = dataStart + Number(entry.offset)
        if (at >= off && at < off + entry.size) found = rel
      }
    }
  }
  scan(header.header, '')
  if (!found) throw new Error('无法定位 resolveCreateWindowShow 所在文件: ' + archivePath)
  return found
}

function fakeStat(mode, size) {
  return {
    mode,
    size,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  }
}

function collectStreams(archivePath, header, targetRel, patchedBuffer, archiveBuffer) {
  const dataStart = 8 + header.headerSize
  const streams = []
  function walk(node, prefix) {
    for (const [name, entry] of Object.entries(node.files || {})) {
      const rel = prefix ? prefix + '/' + name : name
      if (entry.files) {
        streams.push({ path: rel, type: 'directory', unpacked: !!entry.unpacked })
        walk(entry, rel)
      } else if (entry.link !== undefined) {
        streams.push({
          path: rel,
          type: 'link',
          symlink: entry.link,
          unpacked: !!entry.unpacked,
          stat: fakeStat(0o120777, 0),
        })
      } else {
        const unpacked = !!entry.unpacked
        const size = entry.size
        let mode = 0o100644
        if (unpacked) {
          try { mode = fs.statSync(archivePath + '.unpacked/' + rel).mode } catch {}
        }
        const off = entry.offset !== undefined ? dataStart + Number(entry.offset) : 0
        streams.push({
          path: rel,
          type: 'file',
          unpacked,
          stat: fakeStat(mode, rel === targetRel ? patchedBuffer.length : size),
          // packed 文件从已读入的归档缓冲区切片供流：共享 fd 的二次读取位置不可靠，会写坏后续文件内容。
          streamGenerator: rel === targetRel
            ? () => Readable.from([patchedBuffer])
            : unpacked
              ? () => fs.createReadStream(archivePath + '.unpacked/' + rel)
              : () => (size === 0
                ? Readable.from([])
                : Readable.from([archiveBuffer.subarray(off, off + size)])),
        })
      }
    }
  }
  walk(header.header, '')
  return streams
}

export async function syncHidePatch(archivePath) {
  const buffer = await fsp.readFile(archivePath)
  if (buffer.includes(HIDE_MARKER)) {
    return { path: archivePath, status: 'already' }
  }
  const header = getRawHeader(archivePath)
  const targetRel = locateTargetFile(archivePath, buffer, header)
  const original = extractFile(archivePath, targetRel)
  const text = original.toString('latin1')
  if (text.split(ORIGINAL_FUNC).length - 1 !== 1) {
    throw new Error('resolveCreateWindowShow 位点对不上（可能开发者工具已升级）: ' + archivePath)
  }
  const patchedBuffer = Buffer.from(text.replace(ORIGINAL_FUNC, PATCHED_FUNC), 'latin1')
  const tmpDest = archivePath + '.wdt-tmp'
  await fsp.rm(tmpDest, { force: true })
  await fsp.rm(tmpDest + '.unpacked', { recursive: true, force: true })
  const streams = collectStreams(archivePath, header, targetRel, patchedBuffer, buffer)
  await createPackageFromStreams(tmpDest, streams)
  // 替换前先验包：目标文件内容必须与补丁后一致，防止写坏归档后才发现。
  const verifyBuffer = extractFile(tmpDest, targetRel)
  if (!verifyBuffer.equals(patchedBuffer)) {
    await fsp.rm(tmpDest, { force: true })
    await fsp.rm(tmpDest + '.unpacked', { recursive: true, force: true })
    throw new Error('无头补丁重打包校验失败: ' + archivePath)
  }
  const backupPath = archivePath + '.wdt-backup'
  await fsp.rename(archivePath, backupPath)
  try {
    await fsp.rename(tmpDest, archivePath)
  } catch (error) {
    await fsp.rename(backupPath, archivePath)
    throw error
  }
  await fsp.rm(tmpDest + '.unpacked', { recursive: true, force: true })
  await fsp.rm(backupPath, { force: true })
  // 同进程内 @electron/asar 按路径缓存头信息，换包后不清缓存会按旧偏移读到错位内容。
  uncacheAll()
  return { path: archivePath, status: 'patched' }
}

export async function syncHidePatches({ appAsarPath, runtimeAsarPaths = [] }) {
  const files = []
  for (const filePath of [appAsarPath, ...runtimeAsarPaths]) {
    files.push(await syncHidePatch(filePath))
  }
  return { files }
}
