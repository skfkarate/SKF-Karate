import { beforeEach, describe, expect, it, vi } from 'vitest'

const staffState = vi.hoisted(() => ({
  getActiveStaffById: vi.fn(),
}))

vi.mock('@/lib/server/auth/staff', () => ({
  getActiveStaffById: staffState.getActiveStaffById,
}))

import {
  FEETRACK_STAFF_TOKEN_TTL_MS,
  issueFeeTrackStaffToken,
  resolveFeeTrackStaffToken,
  verifyFeeTrackStaffToken,
} from '@/lib/server/auth/feetrack-token'

describe('FeeTrack staff token', () => {
  beforeEach(() => {
    vi.stubEnv('FEETRACK_STAFF_TOKEN_SECRET', 'test-feetrack-staff-secret')
    vi.stubEnv('FEETRACK_API_KEY', 'test-feetrack-api-key')
    staffState.getActiveStaffById.mockReset()
  })

  it('round-trips a valid token', () => {
    const token = issueFeeTrackStaffToken('staff-1', { now: 1_000 })

    expect(verifyFeeTrackStaffToken(token, { now: 1_001 })).toEqual({ staffId: 'staff-1' })
  })

  it('rejects an expired token', () => {
    const token = issueFeeTrackStaffToken('staff-1', {
      now: 1_000,
      ttlMs: FEETRACK_STAFF_TOKEN_TTL_MS,
    })

    expect(
      verifyFeeTrackStaffToken(token, { now: 1_000 + FEETRACK_STAFF_TOKEN_TTL_MS + 1 })
    ).toBeNull()
  })

  it('rejects a tampered payload or signature', () => {
    const token = issueFeeTrackStaffToken('staff-1', { now: 1_000 })
    const [payload, signature] = token.split('.')

    expect(verifyFeeTrackStaffToken(`${payload}x.${signature}`, { now: 1_001 })).toBeNull()
    expect(verifyFeeTrackStaffToken(`${payload}.${signature}x`, { now: 1_001 })).toBeNull()
    expect(verifyFeeTrackStaffToken('not-a-token', { now: 1_001 })).toBeNull()
  })

  it('rejects a token signed with a different secret', () => {
    const token = issueFeeTrackStaffToken('staff-1', { now: 1_000 })
    vi.stubEnv('FEETRACK_STAFF_TOKEN_SECRET', 'rotated-secret')

    expect(verifyFeeTrackStaffToken(token, { now: 1_001 })).toBeNull()
  })

  it('fails closed when the independent signing secret is missing', () => {
    vi.stubEnv('FEETRACK_STAFF_TOKEN_SECRET', '')
    // The integration key is still present; it must not be accepted as a
    // signing secret or as a fallback.
    vi.stubEnv('FEETRACK_API_KEY', 'test-feetrack-api-key')

    expect(() => issueFeeTrackStaffToken('staff-1', { now: 1_000 })).toThrow(
      /FEETRACK_STAFF_TOKEN_SECRET/
    )
    expect(verifyFeeTrackStaffToken('payload.signature', { now: 1_001 })).toBeNull()
  })

  it('does not verify a token signed with the integration API key value', () => {
    vi.stubEnv('FEETRACK_STAFF_TOKEN_SECRET', 'test-feetrack-staff-secret')
    vi.stubEnv('FEETRACK_API_KEY', 'shared-integration-key')
    const token = issueFeeTrackStaffToken('staff-1', { now: 1_000 })

    // Simulate a deployment that rotated the staff secret and now only has the
    // API key available. The old token must not become valid again.
    vi.stubEnv('FEETRACK_STAFF_TOKEN_SECRET', '')
    expect(verifyFeeTrackStaffToken(token, { now: 1_001 })).toBeNull()

    vi.stubEnv('FEETRACK_STAFF_TOKEN_SECRET', 'shared-integration-key')
    expect(verifyFeeTrackStaffToken(token, { now: 1_001 })).toBeNull()
  })

  it('reloads the staff account and returns null when the account is inactive', async () => {
    const token = issueFeeTrackStaffToken('staff-1')
    staffState.getActiveStaffById.mockResolvedValueOnce(null)

    await expect(resolveFeeTrackStaffToken(token)).resolves.toBeNull()
    expect(staffState.getActiveStaffById).toHaveBeenCalledWith('staff-1')
  })

  it('returns the authoritative staff record for a valid token', async () => {
    const token = issueFeeTrackStaffToken('staff-1')
    const staff = { id: 'staff-1', name: 'Asha', role: 'fee_manager', branchScope: 'Kunigal' }
    staffState.getActiveStaffById.mockResolvedValueOnce(staff)

    await expect(resolveFeeTrackStaffToken(token)).resolves.toEqual(staff)
  })
})
