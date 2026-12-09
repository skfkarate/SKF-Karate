import { describe, expect, it } from 'vitest'

import {
  canApproveRecognition,
  canNominate,
  isDuplicateRecognition,
  normaliseContext,
  normaliseEvidence,
  reviewTransition,
  validateNomination,
  type RecognitionNomination,
  type StaffActor,
} from '@/lib/server/repositories/recognition-reviews'

const NOMINATION: RecognitionNomination = {
  id: 'nom_1',
  eventId: 'evt_1',
  eventType: 'tournament',
  participantId: 'p_1',
  skfId: 'SKF24001',
  athleteName: 'Test Athlete',
  branchName: 'Herohalli',
  context: 'tournament',
  category: 'kumite',
  contextExamLevel: null,
  eventLevel: 'state',
  eventDifficultyBand: 'moderate',
  recognitionKind: 'outstanding',
  occurredOn: '2026-01-10',
  observedTechnicalExcellence: 'Clean turning punch under sustained pressure.',
  challengeOrExpectation: 'Fought two seeded opponents with no seeding of her own.',
  reason: 'Recognised after winning every bout from behind.',
  evidence: ['https://example.org/clip-1'],
  status: 'pending',
  nominatedByStaffId: 'staff_instructor_a',
  nominatedByName: 'Instructor A',
  approvedByStaffId: null,
  approvedByName: null,
  approvedAt: null,
  rejectionReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const ADMIN: StaffActor = { id: 'staff_admin', name: 'Admin', role: 'admin', branchScope: 'all' }
const INSTRUCTOR: StaffActor = {
  id: 'staff_instructor_b',
  name: 'Instructor B',
  role: 'instructor',
  branchScope: 'all',
}
const INSTRUCTOR_HEROHALLI: StaffActor = {
  id: 'staff_instructor_c',
  name: 'Instructor C',
  role: 'instructor',
  branchScope: 'Herohalli',
}
const INSTRUCTOR_MPSC: StaffActor = {
  id: 'staff_instructor_d',
  name: 'Instructor D',
  role: 'instructor',
  branchScope: 'M P Sports Club',
}
const FEE_MANAGER: StaffActor = {
  id: 'staff_fee',
  name: 'Fee Manager',
  role: 'fee_manager',
  branchScope: 'all',
}
const FEE_VIEWER: StaffActor = {
  id: 'staff_viewer',
  name: 'Fee Viewer',
  role: 'fee_viewer',
  branchScope: 'all',
}

function nominationInput(overrides: Partial<Parameters<typeof validateNomination>[0]> = {}) {
  return {
    eventId: 'evt_1',
    context: 'tournament',
    category: 'kumite',
    observedTechnicalExcellence: 'Exceptional technique under pressure.',
    challengeOrExpectation: 'Unexpected rise from an unseeded branch.',
    reason: 'Exceeded every reasonable expectation.',
    evidence: ['https://example.org/evidence'],
    ...overrides,
  }
}

describe('recognition nomination evidence', () => {
  it('requires an applicable event and category', () => {
    expect(validateNomination(nominationInput()).allowed).toBe(true)
    expect(validateNomination(nominationInput({ context: 'spiritual' })).allowed).toBe(false)
  })

  it('requires observed technical excellence', () => {
    const result = validateNomination(nominationInput({ observedTechnicalExcellence: '   ' }))
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.code).toBe('missing_evidence')
  })

  it('requires the challenge or prior expectation', () => {
    const result = validateNomination(nominationInput({ challengeOrExpectation: '' }))
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.code).toBe('missing_reason')
  })

  it('requires a reason and supporting evidence', () => {
    expect(validateNomination(nominationInput({ reason: '' })).allowed).toBe(false)
    expect(validateNomination(nominationInput({ evidence: [] })).allowed).toBe(false)
    expect(validateNomination(nominationInput({ evidence: ['clip-1'] })).allowed).toBe(true)
  })

  it('states that a gold medal alone is not sufficient', () => {
    const result = validateNomination(
      nominationInput({ observedTechnicalExcellence: '', challengeOrExpectation: 'Won the category.' })
    )
    expect(result.allowed).toBe(false)
    if (!result.allowed) {
      expect(result.reason).toContain('medal result alone is not sufficient')
    }
  })

  it('normalises contexts and evidence', () => {
    expect(normaliseContext('Tournament')).toBe('tournament')
    expect(normaliseContext('nonsense')).toBeNull()
    expect(normaliseEvidence('single-clip')).toEqual(['single-clip'])
    expect(normaliseEvidence(['clip-1', '', 'clip-2'])).toEqual(['clip-1', 'clip-2'])
  })
})

describe('recognition permissions', () => {
  it('lets an event-write role nominate but not read-only staff', () => {
    expect(canNominate(INSTRUCTOR).allowed).toBe(true)
    expect(canNominate(FEE_MANAGER).allowed).toBe(true)
    expect(canNominate(FEE_VIEWER).allowed).toBe(false)
  })

  it('does not treat ordinary event-write permission as approval permission', () => {
    const result = canApproveRecognition(FEE_MANAGER, NOMINATION)
    expect(result.allowed).toBe(false)
    if (!result.allowed) expect(result.code).toBe('not_approver')
  })

  it('lets an administrator approve', () => {
    expect(canApproveRecognition(ADMIN, NOMINATION).allowed).toBe(true)
    expect(canApproveRecognition(INSTRUCTOR, NOMINATION).allowed).toBe(true)
  })

  it('enforces branch scope on approval', () => {
    expect(canApproveRecognition(INSTRUCTOR_MPSC, NOMINATION).allowed).toBe(false)
    expect(canApproveRecognition(INSTRUCTOR_HEROHALLI, NOMINATION).allowed).toBe(true)
  })

  it('blocks self-approval unless explicitly authorized', () => {
    const selfApprover: StaffActor = {
      id: NOMINATION.nominatedByStaffId,
      name: 'Instructor A',
      role: 'instructor',
      branchScope: 'all',
    }
    expect(canApproveRecognition(selfApprover, NOMINATION).allowed).toBe(false)
    expect(canApproveRecognition(ADMIN, NOMINATION, { allowSelfApproval: false }).allowed).toBe(true)
  })

  it('allows an unauthorized explicit self-approval only by policy flag', () => {
    const selfAdmin: StaffActor = { id: 'staff_instructor_a', name: 'Instructor A', role: 'admin', branchScope: 'all' }
    expect(canApproveRecognition(selfAdmin, NOMINATION).allowed).toBe(false)
    expect(canApproveRecognition(selfAdmin, NOMINATION, { allowSelfApproval: true }).allowed).toBe(true)
  })
})

describe('recognition review transitions', () => {
  it('accepts approval and rejection of a pending nomination only', () => {
    expect(reviewTransition({ status: 'pending' }, 'approve').allowed).toBe(true)
    expect(reviewTransition({ status: 'pending' }, 'reject').allowed).toBe(true)
    expect(reviewTransition({ status: 'approved' }, 'reject').allowed).toBe(false)
    expect(reviewTransition({ status: 'rejected' }, 'approve').allowed).toBe(false)
  })

  it('allows withdrawal of a pending nomination but not a closed one', () => {
    expect(reviewTransition({ status: 'pending' }, 'withdraw').allowed).toBe(true)
    expect(reviewTransition({ status: 'rejected' }, 'withdraw').allowed).toBe(false)
  })
})

describe('recognition duplicate prevention', () => {
  it('prevents multiple labels describing the same performance', () => {
    const existing: RecognitionNomination[] = [{ ...NOMINATION, id: 'nom_2', status: 'approved' }]
    expect(
      isDuplicateRecognition(existing, {
        eventId: 'evt_1',
        skfId: 'SKF24001',
        context: 'tournament',
        category: 'kumite',
      })
    ).toBe(true)
    expect(
      isDuplicateRecognition(existing, {
        eventId: 'evt_1',
        skfId: 'SKF24001',
        context: 'tournament',
        category: 'kata',
      })
    ).toBe(false)
  })

  it('ignores withdrawn nominations', () => {
    const existing: RecognitionNomination[] = [{ ...NOMINATION, id: 'nom_3', status: 'withdrawn' }]
    expect(
      isDuplicateRecognition(existing, {
        eventId: 'evt_1',
        skfId: 'SKF24001',
        context: 'tournament',
        category: 'kumite',
      })
    ).toBe(false)
  })
})