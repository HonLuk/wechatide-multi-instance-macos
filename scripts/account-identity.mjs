import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const MAXIMUM_CREDENTIAL_FILE_BYTES = 2 * 1024 * 1024
const LOGIN_FILE_PATTERN = /^localstorage_.*\.json$/u

function loginCandidates(value, now) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  return [value, value.currentUser, value.loginUser]
    .filter((candidate) => candidate && typeof candidate === 'object' && !Array.isArray(candidate))
    .flatMap((candidate) => {
      const signatureExpiredTime = Number(
        candidate.signatureExpiredTime ?? candidate.signatureExpiresAt,
      )
      if (
        !(candidate.loginStatus === undefined || candidate.loginStatus === 'SUCCESS')
        || candidate.isTourist === true
        || typeof candidate.openid !== 'string'
        || candidate.openid.length === 0
        || candidate.openid.length > 1024
      ) {
        return []
      }
      return [{
        openid: candidate.openid,
        signatureExpiredTime: Number.isSafeInteger(signatureExpiredTime)
          && signatureExpiredTime > now
          ? signatureExpiredTime
          : null,
      }]
    })
}

export async function readAccountFingerprint(profileDir, now = Date.now()) {
  const candidates = []
  const profileEntries = await fs.readdir(profileDir, { withFileTypes: true })
    .catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  for (const entry of profileEntries) {
    if (!entry.isDirectory()) continue
    const localDataRoot = path.join(profileDir, entry.name, 'WeappLocalData')
    const names = await fs.readdir(localDataRoot).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const name of names) {
      if (!LOGIN_FILE_PATTERN.test(name)) continue
      const filePath = path.join(localDataRoot, name)
      const stat = await fs.stat(filePath).catch(() => null)
      if (!stat?.isFile() || stat.size > MAXIMUM_CREDENTIAL_FILE_BYTES) continue
      let parsed
      try {
        parsed = JSON.parse(await fs.readFile(filePath, 'utf8'))
      } catch {
        continue
      }
      candidates.push(...loginCandidates(parsed, now).map((candidate) => ({
        ...candidate,
        sourceMtimeMs: stat.mtimeMs,
      })))
    }
  }

  const latest = candidates.sort(
    (left, right) => (
      right.sourceMtimeMs - left.sourceMtimeMs
      || (right.signatureExpiredTime || 0) - (left.signatureExpiredTime || 0)
    ),
  )[0]
  if (!latest) return null
  return {
    fingerprint: crypto.createHash('sha256').update(latest.openid).digest('hex').slice(0, 32),
    expiresAt: latest.signatureExpiredTime,
  }
}
