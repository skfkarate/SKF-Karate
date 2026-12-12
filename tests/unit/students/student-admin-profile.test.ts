import { describe, expect, it } from 'vitest'

import {
  branchAccessKey,
  isValidCalendarDate,
  normaliseProfilePatch,
  updateStudentProfile,
} from '@/lib/server/services/student-admin.service'

const adminSession = {
  expires: '2099-01-01T00:00:00.000Z',
  user: { id: 'staff_admin', name: 'Admin', role: 'admin', branchScope: 'all' },
} as never

describe('student profile patch validation', () => {
  it('accepts a single-word name and stores an absent surname as the empty string', () => {
    // `last_name` is NOT NULL in the real schema, so absence is '' everywhere,
    // never null and never a stale previous surname.
    expect(normaliseProfilePatch({ name: 'Cher' })).toEqual({
      first_name: 'Cher',
      last_name: '',
    })
  })

  it('accepts initials, punctuation and Unicode names', () => {
    expect(normaliseProfilePatch({ name: 'A. B. Kumar' })).toMatchObject({
      first_name: 'A.',
      last_name: 'B. Kumar',
    })
    expect(normaliseProfilePatch({ name: 'ಅರ್ಜುನ್ ಕುಮಾರ್' })).toMatchObject({
      first_name: 'ಅರ್ಜುನ್',
      last_name: 'ಕುಮಾರ್',
    })
  })

  it('clears nullable contact fields while rejecting cleared required fields', () => {
    expect(
      normaliseProfilePatch({
        parentName: '',
        phone: '',
        email: '',
      }),
    ).toEqual({
      parent_name: null,
      phone: null,
      email: null,
    })

    // date_of_birth and gender are NOT NULL in the documented schema. Clearing
    // them must be rejected with a field-specific error rather than writing
    // null and failing at the database boundary.
    const dateError = (() => {
      try {
        normaliseProfilePatch({ dateOfBirth: '' })
      } catch (cause) {
        return cause as { details?: { dateOfBirth?: string[] } }
      }
      return null
    })()
    expect(dateError?.details?.dateOfBirth?.[0]).toMatch(/date of birth is required/i)

    const genderError = (() => {
      try {
        normaliseProfilePatch({ gender: '' })
      } catch (cause) {
        return cause as { details?: { gender?: string[] } }
      }
      return null
    })()
    expect(genderError?.details?.gender?.[0]).toMatch(/gender is required/i)
  })

  it('never produces null for a NOT NULL column', () => {
    const patch = normaliseProfilePatch({ name: 'Cher', dateOfBirth: '2015-01-01', gender: 'female' })
    expect(patch.last_name).toBe('')
    expect(patch.first_name).not.toBeNull()
    expect(patch.date_of_birth).toBe('2015-01-01')
    expect(patch.gender).toBe('female')
  })

  it('rejects impossible and future calendar dates', () => {
    expect(isValidCalendarDate('2015-02-30')).toBe(false)
    expect(isValidCalendarDate('2016-02-29')).toBe(true)
    expect(() => normaliseProfilePatch({ dateOfBirth: '2015-02-30' })).toThrow()
    expect(() => normaliseProfilePatch({ dateOfBirth: '2999-01-01' })).toThrow()
  })

  it('rejects malformed email and unsupported gender values', () => {
    expect(() => normaliseProfilePatch({ email: 'not-an-email' })).toThrow()
    expect(() => normaliseProfilePatch({ gender: 'unknown' })).toThrow()
    expect(normaliseProfilePatch({ gender: 'Female' })).toEqual({ gender: 'female' })
  })

  it('ignores fields that are not supplied, so an ordinary correction is minimal', () => {
    expect(normaliseProfilePatch({ phone: '+91 98765 43210' })).toEqual({
      phone: '+91 98765 43210',
    })
  })
})

describe('student profile mutation guardrails', () => {
  it('rejects a fee viewer before any database read or write', async () => {
    const viewer = {
      expires: '2099-01-01T00:00:00.000Z',
      user: { id: 'staff_viewer', name: 'Viewer', role: 'fee_viewer', branchScope: 'M P Sports Club' },
    } as never

    await expect(
      updateStudentProfile(viewer, { skfId: 'SKF00001', phone: '9876543210' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('rejects protected fields before any database read or write', async () => {
    await expect(
      updateStudentProfile(adminSession, {
        skfId: 'SKF00001',
        name: 'Corrected Name',
        currentBelt: 'black',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('explains which protected field was rejected', async () => {
    let error: { details?: { profile?: string[] } } | undefined
    try {
      await updateStudentProfile(adminSession, {
        skfId: 'SKF00001',
        monthlyFee: 1,
      })
    } catch (cause) {
      error = cause as { details?: { profile?: string[] } }
    }

    expect(error?.details?.profile?.[0]).toContain('monthlyFee')
  })
})

describe('branch scope aliases', () => {
  it('treats legacy display names and current branch names as the same scope', () => {
    expect(branchAccessKey('Hero Martial Arts Club')).toBe(branchAccessKey('Herohalli'))
    expect(branchAccessKey('MPSC')).toBe(branchAccessKey('M P Sports Club'))
  })

  it('never maps unrelated branches together', () => {
    expect(branchAccessKey('Kunigal')).not.toBe(branchAccessKey('Herohalli'))
  })

  it('keeps an empty scope distinct from every branch', () => {
    expect(branchAccessKey('')).toBe('')
  })
})
