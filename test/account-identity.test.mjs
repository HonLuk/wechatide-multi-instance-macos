import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readAccountFingerprint } from '../scripts/account-identity.mjs'

test('account fingerprint is stable without exposing openid', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-account-'))
  const dataRoot = path.join(profileDir, 'product-hash', 'WeappLocalData')
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.writeFile(
    path.join(dataRoot, 'localstorage_test.json'),
    JSON.stringify({
      loginStatus: 'SUCCESS',
      openid: 'account-a-openid',
      signature: 'secret-signature',
      signatureExpiredTime: 1999999999999,
    }),
  )

  const result = await readAccountFingerprint(profileDir, 1799999999999)
  assert.match(result.fingerprint, /^[a-f0-9]{32}$/)
  assert.equal(result.expiresAt, 1999999999999)
  assert.equal(JSON.stringify(result).includes('account-a-openid'), false)
  assert.equal(JSON.stringify(result).includes('secret-signature'), false)
})

test('account fingerprint rejects failed login records', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-account-'))
  const dataRoot = path.join(profileDir, 'product-hash', 'WeappLocalData')
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.writeFile(
    path.join(dataRoot, 'localstorage_test.json'),
    JSON.stringify({
      loginStatus: 'SUCCESS',
      openid: 'expired-openid',
      signature: 'expired-signature',
      loginStatus: 'FAILED',
      signatureExpiredTime: 1000,
    }),
  )
  assert.equal(await readAccountFingerprint(profileDir, 2000), null)
})

test('account fingerprint can identify a successful login without signature metadata', async () => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wechatide-account-'))
  const dataRoot = path.join(profileDir, 'product-hash', 'WeappLocalData')
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.writeFile(
    path.join(dataRoot, 'localstorage_test.json'),
    JSON.stringify({
      loginStatus: 'SUCCESS',
      openid: 'account-without-signature',
    }),
  )
  const result = await readAccountFingerprint(profileDir, 2000)
  assert.match(result.fingerprint, /^[a-f0-9]{32}$/)
  assert.equal(result.expiresAt, null)
})
