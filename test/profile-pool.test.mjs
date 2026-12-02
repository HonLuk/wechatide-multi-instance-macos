import assert from 'node:assert/strict'
import test from 'node:test'
import {
  accountKeyFor,
  assignPoolLease,
  createPoolMetadata,
  isPoolLeaseStale,
  isPoolProfileName,
  markPoolProfileLoginRequired,
  markPoolProfileVerified,
  nextPoolProfileName,
  normalizeAccountLabel,
  parseLeaseTtl,
  releasePoolLease,
  selectPoolProfile,
  summarizePool,
} from '../scripts/profile-pool.mjs'

test('pool profile names use profile-001 sequence', () => {
  assert.equal(isPoolProfileName('profile-001'), true)
  assert.equal(isPoolProfileName('profile-main'), false)
  assert.equal(nextPoolProfileName({}), 'profile-001')
  assert.equal(nextPoolProfileName({
    'profile-001': {},
    'profile-007': {},
    manual: {},
  }), 'profile-008')
})

test('account labels normalize into stable unique keys', () => {
  assert.equal(normalizeAccountLabel('  Account-A  '), 'Account-A')
  assert.equal(accountKeyFor('Account-A'), 'account-a')
  assert.equal(accountKeyFor('ACCOUNT-A'), 'account-a')
  assert.throws(() => normalizeAccountLabel('   '), /不能为空/)
})

test('pool selection resumes owned login and otherwise prefers verified profiles', () => {
  const instances = {
    'profile-001': {
      ...createPoolMetadata(new Date('2026-01-01T00:00:00Z')),
      account: 'Account A',
      accountKey: 'account a',
      authStatus: 'verified',
      lastUsedAt: '2026-01-01T00:00:00Z',
    },
    'profile-002': {
      ...createPoolMetadata(new Date('2026-01-02T00:00:00Z')),
      account: 'Account B',
      accountKey: 'account b',
      authStatus: 'verified',
      lastUsedAt: '2026-01-02T00:00:00Z',
    },
  }
  assert.equal(selectPoolProfile(instances, 'thread-a').name, 'profile-001')

  assignPoolLease(instances['profile-001'], {
    owner: 'thread-a',
    project: '/tmp/a',
    state: 'login_required',
  })
  assert.deepEqual(
    {
      name: selectPoolProfile(instances, 'thread-a').name,
      mode: selectPoolProfile(instances, 'thread-a').mode,
    },
    { name: 'profile-001', mode: 'resume' },
  )
  assert.equal(selectPoolProfile(instances, 'thread-b').name, 'profile-002')
  assert.equal(
    selectPoolProfile(instances, 'thread-b', { accountKey: 'account b' }).name,
    'profile-002',
  )
  assert.equal(
    selectPoolProfile(instances, 'thread-b', { accountKey: 'missing' }),
    null,
  )
})

test('pool lease transitions release profiles for reuse', () => {
  const instance = createPoolMetadata()
  instance.account = 'Account A'
  instance.accountKey = 'account a'
  assignPoolLease(instance, {
    owner: 'thread-a',
    project: '/tmp/project',
  })
  markPoolProfileLoginRequired(instance)
  assert.equal(instance.lease.state, 'login_required')
  assert.equal(instance.authStatus, 'pending')
  assert.deepEqual(summarizePool({ 'profile-001': instance }), {
    total: 1,
    unbound: 0,
    available: 0,
    pendingLogin: 1,
    leased: 1,
    expired: 0,
    conflict: 0,
  })

  markPoolProfileVerified(instance)
  assert.equal(instance.lease.state, 'active')
  assert.equal(instance.authStatus, 'verified')
  assert.ok(instance.lastLoginAt)
  assert.deepEqual(
    {
      name: selectPoolProfile({ 'profile-001': instance }, 'thread-a').name,
      mode: selectPoolProfile({ 'profile-001': instance }, 'thread-a').mode,
    },
    { name: 'profile-001', mode: 'active' },
  )

  releasePoolLease(instance)
  assert.equal(instance.lease, null)
  assert.deepEqual(summarizePool({ 'profile-001': instance }), {
    total: 1,
    unbound: 0,
    available: 1,
    pendingLogin: 0,
    leased: 0,
    expired: 0,
    conflict: 0,
  })
})

test('stale lease timeout supports explicit duration and 24 hour default', () => {
  assert.equal(parseLeaseTtl(undefined), null)
  assert.equal(parseLeaseTtl(true), 24 * 60 * 60 * 1000)
  assert.equal(parseLeaseTtl('30m'), 30 * 60 * 1000)
  assert.equal(parseLeaseTtl('8h'), 8 * 60 * 60 * 1000)
  assert.equal(parseLeaseTtl('2d'), 2 * 24 * 60 * 60 * 1000)
  assert.throws(() => parseLeaseTtl('tomorrow'), /超时时间/)

  const instance = createPoolMetadata()
  assignPoolLease(instance, {
    owner: 'thread-a',
    project: '/tmp/project',
    now: new Date('2026-01-01T00:00:00Z'),
  })
  assert.equal(
    isPoolLeaseStale(instance, 24 * 60 * 60 * 1000, Date.parse('2026-01-02T01:00:00Z')),
    true,
  )
  assert.equal(
    isPoolLeaseStale(instance, 24 * 60 * 60 * 1000, Date.parse('2026-01-01T23:00:00Z')),
    false,
  )
})
