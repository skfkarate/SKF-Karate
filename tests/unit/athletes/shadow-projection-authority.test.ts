/**
 * Authority rules for the durable shadow ranking projection.
 *
 * The projection must trust persisted approved nominations, never a status
 * copied from a result form, and must never credit more than once per
 * nomination.
 */

import { describe, expect, it } from 'vitest'

import { projectShadowAwards, type ApprovedRecognition } from '@/lib/ranking/lifetime-ledger-db'
import { buildV3ShadowForAthlete, type LegacyAchievement } from '@/lib/ranking/v3-adapters'
import { buildAttemptKey, summariseAttempts, validateAttempt } from '@/lib/server/repositories/grading-attempts'
import type { GradingAttempt } from '@/lib/server/repositories/grading-attempts'

const ACHIEVEMENTS: LegacyAchievement[] = [
  { id: 'a1', type: 'tournament-gold', date: '2026-02-01', pointsAwarded: 850, medal: 'gold', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1' },
  { id: 'a2', type: 'belt-grading', date: '2026-03-01', pointsAwarded: 300, beltEarned: 'green-ii', result: 'pass', sourceEventId: 'evt_2' },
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
    recognitionKind: 'outstanding',
    approvedByStaffId: 'staff_instructor_b',
    occurredOn: '2026-05-01',
    approvedAt: '2026-05-02T10:00:00.000Z',
    eventLevel: 'state',
    eventDifficultyBand: 'moderate',
    ...input,
  }
}

/** A nomination with no approval date must not be silently dated. */
const undated = (input: Partial<ApprovedRecognition> = {}) => approved({ occurredOn: null, approvedAt: null, ...input })

function shadowFor(approvedRecognitions: ApprovedRecognition[], achievements: LegacyAchievement[] = ACHIEVEMENTS) {
  return buildV3ShadowForAthlete({
    id: 'ath_1',
    skfId: 'SKF24001',
    athleteName: 'Test Athlete',
    currentBelt: 'green-ii',
    achievements,
    approvedRecognitions,
  })
}

function project(approvedRecognitions: ApprovedRecognition[], achievements: LegacyAchievement[] = ACHIEVEMENTS) {
  return projectShadowAwards({
    athleteId: 'ath_1',
    contributions: shadowFor(approvedRecognitions, achievements).summary.contributions,
  })
}

describe('shadow projection authority', () => {
  it('credits outstanding merit only from approved nominations', () => {
    const withoutNomination = project([])
    expect(withoutNomination.some((row) => row.contributionType === 'recognition')).toBe(false)

    const withNomination = project([approved()])
    const recognition = withNomination.filter((row) => row.contributionType === 'recognition')
    expect(recognition).toHaveLength(1)
    // Per-nomination scoring via the v3 policy calculator (not proportional share).
    // State level, moderate difficulty → 75 points for an outstanding tournament gold.
    expect(recognition[0].points).toBe(75)
    expect(recognition[0].stableSourceId).toContain('nom_1')
    // The approval reference and approval revision travel with the contribution.
    expect(recognition[0].approvalReference).toBe('staff_instructor_b')
    expect(recognition[0].sourceRevision).toBe('2026-05-02T10:00:00.000Z')
  })

  it('assigns independent per-nomination merit points without proportional share', () => {
    const projection = project([
      approved({ nominationId: 'nom_1', category: 'kumite' }),
      approved({ nominationId: 'nom_2', category: 'kata' }),
    ])
    const rows = projection.filter((row) => row.contributionType === 'recognition')
    expect(rows).toHaveLength(2)
    // Each nomination earns its own points independently (not divided from the total).
    expect(rows.reduce((sum, row) => sum + row.points, 0)).toBe(150)
    expect(rows[0].stableSourceId).not.toBe(rows[1].stableSourceId)
  })

  it('never credits a nomination belonging to another student', () => {
    const projection = project([approved({ skfId: 'SKF24099' })])
    expect(projection.some((row) => row.contributionType === 'recognition')).toBe(false)
  })

  it('ignores the recognition status written on a result form', () => {
    const projection = project([], [
      { id: 'a3', type: 'special-award', date: '2026-02-01', pointsAwarded: 150, recognitionStatus: 'approved', sourceEventId: 'evt_1' },
    ])
    expect(projection.some((row) => row.contributionType === 'recognition')).toBe(false)
  })

  it('never fabricates a date for an undated nomination', () => {
    expect(project([undated()]).some((row) => row.contributionType === 'recognition')).toBe(false)
  })

  it('requires event identity, level and difficulty rather than inventing defaults', () => {
    const noLevel = project([approved({ eventLevel: null })])
    expect(noLevel.some((row) => row.contributionType === 'recognition')).toBe(false)

    const noDifficulty = project([approved({ eventDifficultyBand: null })])
    expect(noDifficulty.some((row) => row.contributionType === 'recognition')).toBe(false)

    const noEvent = project([approved({ eventId: '' })])
    expect(noEvent.some((row) => row.contributionType === 'recognition')).toBe(false)
  })

  it('scores tournament and examination recognition from authoritative metadata', () => {
    const tournament = approved({
      nominationId: 'nom_tournament',
      eventId: 'evt_tournament',
      category: 'kata',
      eventLevel: 'state',
      eventDifficultyBand: 'difficult',
    })
    const examination = approved({
      nominationId: 'nom_exam',
      eventId: 'evt_exam',
      category: 'examination',
      context: 'examination',
      contextExamLevel: 'kyu',
      eventLevel: null,
      eventDifficultyBand: null,
    })

    const shadow = shadowFor([tournament, examination])
    // State/difficult gold reference: 300 * 1 * 1.25 = 375; 25% = 93.75.
    // Kyu examination recognition = 60. Total = 153.75.
    expect(shadow.summary.outstandingMeritPoints).toBe(153.75)

    const persisted = project([tournament, examination])
      .filter((row) => row.contributionType === 'recognition')
    expect(persisted).toHaveLength(2)
    expect(persisted.reduce((sum, row) => sum + row.points, 0)).toBe(153.75)

    // Preview and persistence must be the same fact, not two derivations.
    const previewRecognition = shadow.summary.contributions
      .filter((contribution) => contribution.contributionType === 'recognition')
      .map((contribution) => ({
        categoryKey: contribution.categoryKey,
        points: contribution.points,
        sourceRevision: contribution.sourceRevision,
      }))
      .sort((a, b) => a.categoryKey.localeCompare(b.categoryKey))
    const persistedRecognition = persisted
      .map((row) => ({
        categoryKey: row.categoryKey,
        points: row.points,
        sourceRevision: row.sourceRevision,
      }))
      .sort((a, b) => a.categoryKey.localeCompare(b.categoryKey))
    expect(persistedRecognition).toEqual(previewRecognition)
  })

  it('produces one stable projection per contribution family', () => {
    const projection = project([approved()])
    const keys = projection.map((row) => `${row.categoryKey}:${row.stableSourceId}`)
    expect(new Set(keys).size).toBe(keys.length)

    // Re-running the projection yields the identical source identities, so an
    // idempotent award cannot be created twice.
    const again = project([approved()])
    expect(again.map((row) => row.stableSourceId)).toEqual(projection.map((row) => row.stableSourceId))
  })

  it('projects each competition result and category as its own durable award', () => {
    const projection = project([], [
      { id: 'a_kata', type: 'tournament-gold', date: '2024-01-01', medal: 'gold', eventCategory: 'kata', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_a' },
      { id: 'a_kumite', type: 'tournament-silver', date: '2024-01-01', medal: 'silver', eventCategory: 'kumite', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_a', teamEvent: true },
      { id: 'b_kata', type: 'tournament-bronze', date: '2024-02-01', medal: 'bronze', eventCategory: 'kata', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_b' },
    ])
    const competition = projection.filter((row) => row.contributionType === 'competition')
    expect(competition).toHaveLength(3)
    expect(competition.reduce((sum, row) => sum + row.points, 0)).toBe(560)
    expect(competition.filter((row) => row.sourceEventId === 'evt_a')).toHaveLength(2)
    expect(competition.filter((row) => row.sourceEventId === 'evt_b')).toHaveLength(1)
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

  it('treats a multi-grade promotion as a proposal and never as pre-authorized', () => {
    const proposal = validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: 'green-ii',
      resultStatus: 'pass',
      promotionType: 'double',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    })
    // Recording is proposal-first: a double promotion is accepted as a
    // proposal and applied only after a separate authenticated approval.
    expect(proposal.allowed).toBe(true)

    // A client-supplied approver string is history, not proof, so it cannot
    // change the validation outcome either way.
    const withClientApprover = validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: 'green-ii',
      resultStatus: 'pass',
      promotionType: 'double',
      multiGradeAuthorizedBy: 'staff_admin_1',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    })
    expect(withClientApprover).toEqual({ allowed: true })

    // "multiple" has no defined policy and stays unresolved.
    expect(validateAttempt({
      skfId: 'SKF24001',
      attemptedBelt: 'green-ii',
      resultStatus: 'pass',
      promotionType: 'multiple',
      recordedBy: 'staff_1',
      examDate: '2026-06-01',
    }).allowed).toBe(false)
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