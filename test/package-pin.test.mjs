import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  detectPinMode,
  normalizePinMode,
  syncPackagePin,
} from '../scripts/package-pin.mjs'

const ORIGINAL_SNIPPETS = [
  'this._alwaysOnTop=!!e.default.liteProject',
  'setAlwaysOnTop(t.default.winId,!0)',
  'setAlwaysOnTop(W,!0)',
  'alwaysOnTop:o.always_on_top||!1',
].join(' | ')

test('normalizePinMode accepts false and reset only', () => {
  assert.equal(normalizePinMode('false'), 'false')
  assert.equal(normalizePinMode('RESET'), 'reset')
  assert.equal(normalizePinMode('true'), null)
  assert.equal(normalizePinMode(''), null)
  assert.equal(normalizePinMode(true), null)
  assert.equal(normalizePinMode(undefined), null)
})

test('syncPackagePin toggles between non-pin and original', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-pin-'))
  const appAsar = path.join(tempRoot, 'app.asar')
  const runtimeAsar = path.join(tempRoot, 'runtime.asar')
  const originalContent = 'prefix ' + ORIGINAL_SNIPPETS + ' suffix'
  await fs.writeFile(appAsar, originalContent)
  await fs.writeFile(runtimeAsar, originalContent)
  assert.equal(detectPinMode(Buffer.from(originalContent)), 'original')

  const patched = await syncPackagePin({ mode: 'false', appAsarPath: appAsar, runtimeAsarPaths: [runtimeAsar] })
  assert.equal(patched.mode, 'non-pin')
  assert.deepEqual(patched.files.map((file) => file.status), ['patched', 'patched'])
  const patchedContent = await fs.readFile(appAsar)
  assert.equal(patchedContent.length, Buffer.byteLength(originalContent))
  assert.equal(detectPinMode(patchedContent), 'non-pin')

  const again = await syncPackagePin({ mode: 'false', appAsarPath: appAsar, runtimeAsarPaths: [runtimeAsar] })
  assert.deepEqual(again.files.map((file) => file.status), ['already', 'already'])
  assert.deepEqual(await fs.readFile(appAsar), patchedContent)

  const restored = await syncPackagePin({ mode: 'reset', appAsarPath: appAsar, runtimeAsarPaths: [runtimeAsar] })
  assert.equal(restored.mode, 'original')
  assert.deepEqual(restored.files.map((file) => file.status), ['restored', 'restored'])
  assert.equal(await fs.readFile(appAsar, 'utf8'), originalContent)
  assert.equal(detectPinMode(await fs.readFile(appAsar)), 'original')
})

test('syncPackagePin rejects files without the expected snippets', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-pin-'))
  const appAsar = path.join(tempRoot, 'app.asar')
  await fs.writeFile(appAsar, 'no pin sites here')
  await assert.rejects(
    syncPackagePin({ mode: 'false', appAsarPath: appAsar }),
    /置顶补丁位点对不上/,
  )
})
