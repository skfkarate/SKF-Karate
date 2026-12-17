import { describe, expect, it } from 'vitest'
import { assertFeeTrackActionAccess, GLOBAL_MANAGEMENT_ACTIONS } from '@/lib/server/auth/feetrack-action-access'
import { canAccessBranchForScope } from '@/lib/server/auth/branch-scope'

describe('FeeTrack academy management authority', () => {
  it.each([...GLOBAL_MANAGEMENT_ACTIONS])('requires administrator role and explicit global scope for %s', action => {
    for (const role of ['fee_viewer', 'instructor', 'fee_manager']) expect(() => assertFeeTrackActionAccess(action, { role, branchScope: 'all' })).toThrow()
    for (const branchScope of ['', 'Herohalli', 'MPSC']) expect(() => assertFeeTrackActionAccess(action, { role: 'admin', branchScope })).toThrow()
    expect(() => assertFeeTrackActionAccess(action, { role: 'admin', branchScope: 'all' })).not.toThrow()
  })
  it('preserves branch-owned fee and event actions for their existing checks', () => {
    expect(() => assertFeeTrackActionAccess('get_students', { role: 'instructor', branchScope: 'MPSC' })).not.toThrow()
  })
})

describe('Staff branch scope boundaries', () => {
  it('normalizes registered branches and fails closed without scope', () => {
    expect(canAccessBranchForScope('MPSC', 'M P Sports Club')).toBe(true)
    expect(canAccessBranchForScope('Herohalli', 'M P Sports Club')).toBe(false)
    expect(canAccessBranchForScope('', 'Herohalli')).toBe(false)
    expect(canAccessBranchForScope('MPSC', undefined)).toBe(false)
    expect(canAccessBranchForScope('all', 'M P Sports Club')).toBe(true)
  })
})
