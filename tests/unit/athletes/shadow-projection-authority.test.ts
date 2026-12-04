/**
 * Authority rules for the durable shadow ranking projection.
 *
 * The projection must trust persisted approved nominations, never a status
 * copied from a result form, and must never credit more than once per
 * nomination.
 */

import { describe, expect, it } from 'vitest'

import { projectShadowAwards, type ApprovedRecognition } from '@/lib/ranking/lifetime-ledger-db'
import { buildAttemptKey, summariseAttempts, validateAttempt } from '@/lib/server/repositories/grading-attempts'
import type { GradingAttempt } from '@/lib/server/repositories/grading-attempts'

const SUMMARY = {
  qualificationPoints: 310,
  competitionPoints: 500,
  examinationPoints: 60,
  outstandingMeritPoints: 100,
  developmentPoints: 10,
}

const ACHIEVEMENTS = [
  { id: 'a1', type: 'tournament-gold', date: '2026-02-01', pointsAwarded: 850, sourceEventId: 'evt_1' },
  { id: 'a2', type: 'belt-grading', date: '2026-03-01', pointsAwarded: 300, beltEarned: 'green-ii' },
  { id: 'a3', type: 'special-award', date: '2026-02-01', pointsAwarded: 150, recognitionStatus: 'approved', sourceEventId: 'evt_1' },
]

function approved(input: Partial<ApprovedRecognition> = {}): ApprovedRecognition {
  return {
    nominationId: 'nom_1',
    skfId: 'SKF24001',
    eventId: 'evt_1',
    participantId: 'p_1',
    category: 'kumite',
    context: 'tournament',
    approvedByStaffId: 'staff_instructor_b',
    occurredOn: '2026-05-01',
    ...input,
  }
}

/** A nomination with no approval date must not be silently dated. */
const undated = (input: Partial<ApprovedRecognition> = {}) => approved({ occurredOn: null, ...input })

describe('shadow projection authority', () => {
  it('credits outstanding merit only from approved nominations', () => {
    const withoutNomination = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [],
      summary: SUMMARY,
    })
    expect(withoutNomination.some((row) => row.categoryKey === 'outstanding')).toBe(false)

    const withNomination = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [approved()],
      summary: SUMMARY,
    })
    const recognition = withNomination.filter((row) => row.categoryKey === 'outstanding')
    expect(recognition).toHaveLength(1)
    // Per-nomination scoring via the v3 policy calculator (not proportional share).
    // Default: state level, moderate difficulty → 75 points for an outstanding tournament gold.
    expect(recognition[0].points).toBe(75)
    expect(recognition[0].stableSourceId).toContain('nom_1')
  })

  it('assigns independent per-nomination merit points without proportional share', () => {
    const projection = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [approved({ nominationId: 'nom_1', category: 'kumite' }), approved({ nominationId: 'nom_2', category: 'kata' })],
      summary: { ...SUMMARY, outstandingMeritPoints: 100 },
    })
    const rows = projection.filter((row) => row.categoryKey === 'outstanding')
    expect(rows).toHaveLength(2)
    // Each nomination earns its own points independently (not divided from the total).
    // With default state/moderate tournament parameters each gets 75 points.
    expect(rows.reduce((sum, row) => sum + row.points, 0)).toBe(150)
    expect(rows[0].stableSourceId).not.toBe(rows[1].stableSourceId)
  })

  it('never credits a nomination belonging to another student', () => {
    const projection = projectShadowAwards({
      athleteId: 'ath_2',
      skfId: 'SKF24002',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [approved({ skfId: 'SKF24099' })],
      summary: SUMMARY,
    })
    expect(projection.some((row) => row.categoryKey === 'outstanding')).toBe(false)
  })

  it('ignores the recognition status written on a result form', () => {
    const projection = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      // The achievement claims approval, but no nomination record exists.
      achievements: [
        { id: 'a3', type: 'special-award', date: '2026-02-01', pointsAwarded: 150, recognitionStatus: 'approved', sourceEventId: 'evt_1' },
      ],
      approvedRecognitions: [],
      summary: SUMMARY,
    })
    expect(projection.some((row) => row.categoryKey === 'outstanding')).toBe(false)
  })

  it('never fabricates a date for an undated nomination', () => {
    const projection = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [undated()],
      summary: SUMMARY,
    })
    expect(projection.some((row) => row.categoryKey === 'outstanding')).toBe(false)
  })

  it('produces one stable projection per contribution family', () => {
    const projection = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [approved()],
      summary: SUMMARY,
    })
    const keys = projection.map((row) => row.categoryKey)
    expect(new Set(keys).size).toBe(keys.length)

    // Re-running the projection yields the identical source identities, so an
    // idempotent award cannot be created twice.
    const again = projectShadowAwards({
      athleteId: 'ath_1',
      skfId: 'SKF24001',
      achievements: ACHIEVEMENTS,
      approvedRecognitions: [approved()],
      summary: SUMMARY,
    })
    expect(again.map((row) => row.stableSourceId)).toEqual(projection.map((row) => row.stableSourceId))
  })
})

describe('grading attempt validation', () => {
  it('requires a student and an attempted belt', () => {
    expect(validateAttempt({
      skfId: '',
      attemptedBelt: 'green-ii',
      resultStatus: 'pass',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    }).allowed).toBe(false)
    expect(validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: '',
      resultStatus: 'pass',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    }).allowed).toBe(false)
  })

  it('requires explicit authorization for a multi-grade promotion', () => {
    const unauthorized = validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: 'green-ii',
      resultStatus: 'pass',
      promotionType: 'double',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    })
    expect(unauthorized.allowed).toBe(false)
    if (!unauthorized.allowed) expect(unauthorized.reason).toContain('explicit authorizing approver')

    const authorized = validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: 'green-ii',
      resultStatus: 'pass',
      promotionType: 'double',
      multiGradeAuthorizedBy: 'staff_admin_1',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    })
    expect(authorized.allowed).toBe(true)
  })

  it('rejects an unsupported outcome', () => {
    expect(validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: 'green-ii',
      resultStatus: 'fantastic',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    }).allowed).toBe(false)
  })

  it('builds a stable attempt key per event, student and attempt number', () => {
    expect(buildAttemptKey({ eventId: 'evt_1', skfId: 'skf24001' })).toBe('exam:evt_1:SKF24001:1')
    expect(buildAttemptKey({ eventId: 'evt_1', skfId: 'skf24001', attemptNumber: 2 })).toBe('exam:evt_1:SKF24001:2')
    expect(buildAttemptKey({ skfId: 'skf24001' })).toBe('exam:no-event:SKF24001:1')
  })

  it('summarises a permanent attempt history', () => {
    const attempts: GradingAttempt[] = [
      {
        id: '1', attemptKey: 'k1', skfId: 'SKF1', eventId: 'e1', eventName: 'E', examDate: '2026-01-01',
        previousBelt: null, attemptedBelt: 'green-ii', awardedBelt: null, beltRankOrder: null,
        examinerName: null, assessmentScore: null, grade: null, remarks: null, resultStatus: 'fail',
        promotionType: 'single', multiGradeAuthorizedBy: null, needsReview: false,
        certificateNumber: null, appliedToQualification: false, recognitionType: null, recordedBy: null,
        createdAt: '',
      },
      {
        id: '2', attemptKey: 'k2', skfId: 'SKF1', eventId: 'e2', eventName: 'E2', examDate: '2026-06-01',
        previousBelt: 'green-ii', attemptedBelt: 'green-ii', awardedBelt: 'green-i', beltRankOrder: 4,
        examinerName: 'Sensei', assessmentScore: 88, grade: 'A', remarks: null, resultStatus: 'pass',
        promotionType: 'single', multiGradeAuthorizedBy: null, needsReview: false,
        certificateNumber: null, appliedToQualification: true, recognitionType: null, recordedBy: null,
        createdAt: '',
      },
    ]
    const summary = summariseAttempts(attempts)
    expect(summary).toEqual({ total: 2, passed: 1, failed: 1, outstanding: 0, applied: [attempts[1]] })
  })
})