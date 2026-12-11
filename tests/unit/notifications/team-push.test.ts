import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  inQuietHours,
  pushAllowed,
  pushPreferences,
  validDevice,
  sendFeeTrackPushNotification,
} from '@/src/server/services/feetrack-push.service'
import { assertAdmissionScope } from '@/src/server/services/admission.service'
import type { Session } from 'next-auth'

vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification: vi.fn() } }))
const auth = Buffer.alloc(16, 1).toString('base64url')
const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url')
const subscription = (endpoint: string) => ({ endpoint, keys: { auth, p256dh } })
afterEach(() => vi.unstubAllEnvs())

describe('Team SKF device protection', () => {
  it.each([
    'https://web.push.apple.com/qa',
    'https://fcm.googleapis.com/qa',
    'https://updates.push.services.mozilla.com/qa',
  ])('accepts a supported endpoint %s', (endpoint) => {
    expect(validDevice(subscription(endpoint))).toBe(true)
  })
  it.each([
    'http://web.push.apple.com/qa',
    'https://127.0.0.1/qa',
    'https://web.push.apple.com.evil.test/qa',
    'https://web.push.apple.com@evil.test/qa',
    'https://web.push.apple.com:8000/qa',
  ])('rejects untrusted %s', (endpoint) => {
    expect(validDevice(subscription(endpoint))).toBe(false)
  })
  it('rejects invalid encryption keys', () => {
    expect(
      validDevice({
        ...subscription('https://web.push.apple.com/qa'),
        keys: { auth: 'short', p256dh },
      })
    ).toBe(false)
  })
  it('resolves role and branch together, including legacy branch aliases', () => {
    expect(
      pushAllowed({ role: 'instructor', branchScope: 'MPSC' }, 'payments', 'M P Sports Club')
    ).toBe(true)
    expect(pushAllowed({ role: 'instructor', branchScope: 'Herohalli' }, 'payments', 'MPSC')).toBe(
      false
    )
    expect(pushAllowed({ role: 'admin', branchScope: '' }, 'admissions', 'Herohalli')).toBe(false)
    expect(pushAllowed({ role: 'fee_viewer', branchScope: 'all' }, 'payments', 'Herohalli')).toBe(
      false
    )
    expect(pushAllowed({ role: 'instructor', branchScope: 'all' }, 'shop')).toBe(false)
  })
  it('handles India midnight and rejects malformed preferences', () => {
    const preferences = pushPreferences()
    expect(inQuietHours(preferences, new Date('2026-12-31T17:00:00Z'))).toBe(true)
    expect(inQuietHours(preferences, new Date('2027-01-01T03:30:00Z'))).toBe(false)
    expect(() =>
      pushPreferences({ categories: ['unknown'], quietStart: 22, quietEnd: 7 })
    ).toThrow()
    expect(() => pushPreferences({ categories: ['dues'], quietStart: -1, quietEnd: 7 })).toThrow()
  })
  it('holds the broad rollout until owner device acceptance', async () => {
    vi.stubEnv('FEETRACK_TEAM_PUSH_ROLLOUT', '')
    expect(
      await sendFeeTrackPushNotification({
        title: 'QA',
        body: 'QA',
        category: 'payments',
        tag: 'qa',
        url: '/notifications',
      })
    ).toMatchObject({ sent: 0, skipped: true })
  })
})

describe('Admission branch authority', () => {
  const session = (role: string, branchScope: string) =>
    ({ user: { id: 'qa', role, branchScope } }) as unknown as Session
  it('rejects a foreign branch, blank scope and a viewer', () => {
    expect(() =>
      assertAdmissionScope(session('instructor', 'Herohalli'), 'M P Sports Club')
    ).toThrow()
    expect(() => assertAdmissionScope(session('admin', ''), 'Herohalli')).toThrow()
    expect(() => assertAdmissionScope(session('fee_viewer', 'all'), 'Herohalli')).toThrow()
    expect(() =>
      assertAdmissionScope(session('instructor', 'MPSC'), 'M P Sports Club')
    ).not.toThrow()
  })
})

it('matches authorized non-fee branches by their registered name and slug', () => {
  expect(pushAllowed({role:'instructor',branchScope:'Tumkur'},'birthdays','tumkur-main')).toBe(true)
  expect(pushAllowed({role:'instructor',branchScope:'Tumkur'},'birthdays','udupi-main')).toBe(false)
})
