import { describe, expect, it } from 'vitest'
import { assertFeeTrackActionAccess, GLOBAL_MANAGEMENT_ACTIONS } from '@/lib/server/auth/feetrack-action-access'
import { assertCandidateOperator, canAccessCandidateBranch, validateCandidatePatch } from '@/lib/server/auth/feetrack-candidate-access'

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

describe('Candidate branch and field boundaries', () => {
  it('normalizes registered branches and fails closed without scope', () => {
    expect(canAccessCandidateBranch('MPSC', 'M P Sports Club')).toBe(true)
    expect(canAccessCandidateBranch('Herohalli', 'M P Sports Club')).toBe(false)
    expect(canAccessCandidateBranch('', 'Herohalli')).toBe(false)
    expect(canAccessCandidateBranch('MPSC', undefined)).toBe(false)
    expect(() => assertCandidateOperator('fee_viewer')).toThrow()
  })
  it.each(['id', 'skf_id', 'program_id', 'display_name', 'created_at'])('rejects assignment to protected %s', key => {
    expect(() => validateCandidatePatch({ [key]: 'other' })).toThrow()
  })
  it('accepts editable fields and rejects invalid values', () => {
    expect(validateCandidatePatch({ exam_score: 0, instructor_notes: 'Reviewed', first_aid_status: 'completed' })).toMatchObject({ exam_score: 0 })
    for (const value of [{ exam_score: 101 }, { exam_score: -1 }, { video_count: 1.5 }, { exam_result: ['pass'] }, { self_defense_months: { january: 'yes' } }, {}]) expect(() => validateCandidatePatch(value)).toThrow()
  })
})
