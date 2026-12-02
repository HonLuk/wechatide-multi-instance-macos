const POOL_PROFILE_PATTERN = /^profile-(\d{3,})$/

export function normalizeAccountLabel(value) {
  const label = String(value || '').trim()
  if (!label) throw new Error('账号名称不能为空')
  if (label.length > 64) throw new Error('账号名称不能超过 64 个字符')
  if (/[\u0000-\u001f\u007f]/u.test(label)) {
    throw new Error('账号名称不能包含控制字符')
  }
  return label
}

export function accountKeyFor(label) {
  return normalizeAccountLabel(label).normalize('NFKC').toLowerCase()
}

export function isPoolProfileName(name) {
  return POOL_PROFILE_PATTERN.test(String(name || ''))
}

export function nextPoolProfileName(instances) {
  let maximum = 0
  for (const name of Object.keys(instances)) {
    const match = name.match(POOL_PROFILE_PATTERN)
    if (match) maximum = Math.max(maximum, Number(match[1]))
  }
  return `profile-${String(maximum + 1).padStart(3, '0')}`
}

export function createPoolMetadata(now = new Date()) {
  const timestamp = now.toISOString()
  return {
    pool: true,
    authStatus: 'pending',
    createdAt: timestamp,
    lastLoginAt: null,
    lastVerifiedAt: null,
    lastUsedAt: null,
    lease: null,
  }
}

export function assignPoolLease(instance, {
  owner,
  project,
  state = 'reserved',
  now = new Date(),
}) {
  const timestamp = now.toISOString()
  instance.lease = {
    owner: String(owner),
    project,
    state,
    acquiredAt: timestamp,
    updatedAt: timestamp,
  }
  instance.lastUsedAt = timestamp
}

export function releasePoolLease(instance, now = new Date()) {
  instance.lease = null
  instance.lastReleasedAt = now.toISOString()
}

export function markPoolProfileLoginRequired(instance, now = new Date()) {
  const timestamp = now.toISOString()
  if (instance.lease) {
    instance.lease.state = 'login_required'
    instance.lease.updatedAt = timestamp
  }
  if (instance.authStatus === 'verified') {
    instance.authStatus = 'expired'
  }
}

export function markPoolProfileVerified(instance, now = new Date()) {
  const timestamp = now.toISOString()
  instance.authStatus = 'verified'
  instance.lastLoginAt = timestamp
  instance.lastVerifiedAt = timestamp
  instance.lastUsedAt = timestamp
  if (instance.lease) {
    instance.lease.state = 'active'
    instance.lease.updatedAt = timestamp
  }
}

export function selectPoolProfile(instances, owner, {
  accountKey = null,
} = {}) {
  const entries = Object.entries(instances)
    .filter(([, instance]) => (
      instance.pool === true
      && Boolean(instance.accountKey)
      && (!accountKey || instance.accountKey === accountKey)
    ))

  const owned = entries
    .filter(([, instance]) => instance.lease?.owner === owner)
    .sort((left, right) => (
      String(left[1].lease?.acquiredAt || '')
        .localeCompare(String(right[1].lease?.acquiredAt || ''))
    ))
  const resumable = owned.find(([, instance]) => (
    instance.lease?.state === 'login_required'
  ))
  if (resumable) return { name: resumable[0], instance: resumable[1], mode: 'resume' }
  if (owned[0]) return { name: owned[0][0], instance: owned[0][1], mode: 'active' }

  const sortByUse = (left, right) => {
    const leftTime = left[1].lastUsedAt || left[1].lastVerifiedAt || left[1].createdAt || ''
    const rightTime = right[1].lastUsedAt || right[1].lastVerifiedAt || right[1].createdAt || ''
    return leftTime.localeCompare(rightTime)
  }
  const verified = entries
    .filter(([, instance]) => !instance.lease && instance.authStatus === 'verified')
    .sort(sortByUse)
  if (verified[0]) {
    return { name: verified[0][0], instance: verified[0][1], mode: 'verified' }
  }

  const pending = entries
    .filter(([, instance]) => !instance.lease && instance.authStatus === 'pending')
    .sort(sortByUse)
  if (pending[0]) {
    return { name: pending[0][0], instance: pending[0][1], mode: 'pending' }
  }
  return null
}

export function parseLeaseTtl(value, {
  defaultHours = 24,
} = {}) {
  if (value === undefined || value === false || value === null) return null
  if (value === true) return defaultHours * 60 * 60 * 1000
  const match = String(value).trim().match(/^(\d+)(m|h|d)$/i)
  if (!match) {
    throw new Error('超时时间必须使用 30m、8h 或 2d 格式')
  }
  const amount = Number(match[1])
  const unit = match[2].toLowerCase()
  if (unit === 'm') return amount * 60 * 1000
  if (unit === 'h') return amount * 60 * 60 * 1000
  return amount * 24 * 60 * 60 * 1000
}

export function isPoolLeaseStale(instance, thresholdMs, now = Date.now()) {
  if (!instance.pool || !instance.lease?.acquiredAt || !thresholdMs) return false
  const acquiredAt = Date.parse(instance.lease.acquiredAt)
  return Number.isFinite(acquiredAt) && now - acquiredAt >= thresholdMs
}

export function summarizePool(instances) {
  const profiles = Object.entries(instances)
    .filter(([, instance]) => instance.pool === true)
  return {
    total: profiles.length,
    unbound: profiles.filter(([, instance]) => !instance.accountKey).length,
    available: profiles.filter(([, instance]) => (
      instance.accountKey
      && !instance.lease
      && instance.authStatus === 'verified'
    )).length,
    pendingLogin: profiles.filter(([, instance]) => (
      (
        instance.accountKey
        && instance.authStatus === 'pending'
      )
      || (
        instance.accountKey
        && instance.lease?.state === 'login_required'
      )
    )).length,
    leased: profiles.filter(([, instance]) => Boolean(instance.lease)).length,
    expired: profiles.filter(([, instance]) => instance.authStatus === 'expired').length,
    conflict: profiles.filter(([, instance]) => instance.authStatus === 'conflict').length,
  }
}
