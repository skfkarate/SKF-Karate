/**
 * Grading attempt validation (E6).
 *
 * Recording an attempt is a proposal. These checks cover the repository-level
 * validation that runs before anything reaches the database; the independent
 * approval rules themselves are enforced in migration 081 and are exercised
 * by the route tests and SQL acceptance.
 */

import { describe, expect, it } from 'vitest'

import { buildAttemptKey, validateAttempt } from '@/lib/server/repositories/grading-attempts'

const base = {
  skfId: 'SKF26MP001',
  examDate: '2026-07-12',
  attemptedBelt: 'green-ii',
  resultStatus: 'pass',
  promotionType: 'single',
  recordedBy: 'staff_admin_1',
}

describe('grading attempt validation', () => {
  it('accepts a normal single-grade proposal', () => {
    expect(validateAttempt(base)).toEqual({ allowed: true })
  })

  it('rejects an unregistered outcome', () => {
    expect(validateAttempt({ ...base, resultStatus: 'promoted' })).toMatchObject({
      allowed: false,
      code: 'invalid_status',
    })
  })

  it('rejects an unsupported promotion type', () => {
    expect(validateAttempt({ ...base, promotionType: 'quadruple' })).toMatchObject({
      allowed: false,
      code: 'invalid_promotion',
    })
  })

  it('keeps a multiple-grade promotion unresolved instead of inventing a policy', () => {
    expect(validateAttempt({ ...base, promotionType: 'multiple' })).toMatchObject({
      allowed: false,
      code: 'invalid_promotion',
    })
  })

  it('requires a student, belt and outcome', () => {
    expect(validateAttempt({ ...base, skfId: '' }).allowed).toBe(false)
    expect(validateAttempt({ ...base, attemptedBelt: '' }).allowed).toBe(false)
    expect(validateAttempt({ ...base, resultStatus: '' }).allowed).toBe(false)
  })
})

describe('attempt identity', () => {
  it('is stable across retries and distinct for a later attempt', () => {
    const first = buildAttemptKey({ eventId: 'evt_1', skfId: 'skf26mp001' })
    const retry = buildAttemptKey({ eventId: 'evt_1', skfId: 'SKF26MP001' })
    const later = buildAttemptKey({ eventId: 'evt_1', skfId: 'SKF26MP001', attemptNumber: 2 })

    expect(first).toBe(retry)
    expect(first).toBe('exam:evt_1:SKF26MP001:1')
    expect(later).not.toBe(first)
  })
})
