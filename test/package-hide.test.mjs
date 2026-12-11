import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPackage } from '@electron/asar'
import { extractFile, uncacheAll } from '@electron/asar'
import { detectHidePatch, syncHidePatch } from '../scripts/package-hide.mjs'

const ORIGINAL_FUNC = 'exports.resolveCreateWindowShow=function(o){const t=e(o),r=!1!==o.show;return{hasPosition:t,constructorShow:!t&&r,showAfterBounds:t&&r}}'

test('syncHidePatch repacks archive with env-gated lite window', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-hide-'))
  const srcDir = path.join(tempRoot, 'src')
  await fs.mkdir(path.join(srcDir, 'js'), { recursive: true })
  await fs.writeFile(path.join(srcDir, 'js', 'target.js'), 'before ' + ORIGINAL_FUNC + ' after')
  await fs.writeFile(path.join(srcDir, 'other.txt'), 'other content')
  const archivePath = path.join(tempRoot, 'app.asar')
  await createPackage(srcDir, archivePath)
  assert.equal(await detectHidePatch(archivePath), false)

  const patched = await syncHidePatch(archivePath)
  uncacheAll()
  assert.equal(patched.status, 'patched')
  assert.equal(await detectHidePatch(archivePath), true)
  const target = extractFile(archivePath, 'js/target.js').toString('latin1')
  assert.ok(target.includes('process.env.WDT_HIDE_LITE'))
  assert.equal(extractFile(archivePath, 'other.txt').toString('utf8'), 'other content')

  const again = await syncHidePatch(archivePath)
  assert.equal(again.status, 'already')
})

test('syncHidePatch rejects archives without the expected snippet', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-hide-'))
  const srcDir = path.join(tempRoot, 'src')
  await fs.mkdir(srcDir, { recursive: true })
  await fs.writeFile(path.join(srcDir, 'a.js'), 'nothing here')
  const archivePath = path.join(tempRoot, 'app.asar')
  await createPackage(srcDir, archivePath)
  await assert.rejects(syncHidePatch(archivePath), /找不到 resolveCreateWindowShow/)
})
