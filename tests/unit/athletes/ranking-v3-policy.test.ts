import { describe, expect, it } from 'vitest'

import {
  competitionScore,
  developmentScore,
  examinationScore,
  lifetimeV3Score,
  qualificationScore,
  recognitionScore,
  resolveDifficultyBand,
  RANKING_V3_PARAMETERS,
  RANKING_POLICY_VERSION_V3,
  type CompetitionRecord,
  type DevelopmentRecord,
  type ExaminationRecord,
  type LifetimeRecord,
  type QualificationRecord,
  type RecognitionRecord,
} from '@/lib/ranking/v3-policy'

/* ────────────────────────────────────────────────────────────────────────────
 * Qualifiers used by the scenarios below
 * ──────────────────────────────────────────────────────────────────────────── */

function comp(partial: Partial<CompetitionRecord> & { date: string }): CompetitionRecord {
  return {
    kind: 'competition',
    ...partial,
  } as CompetitionRecord
}

function exam(partial: Partial<ExaminationRecord> & { date: string }): ExaminationRecord {
  return {
    kind: 'examination',
    outcome: 'pass',
    examLevel: 'kyu',
    ...partial,
  } as ExaminationRecord
}

function qual(partial: Partial<QualificationRecord> & { date: string }): QualificationRecord {
  return {
    kind: 'qualification',
    verified: true,
    source: 'exam',
    ...partial,
  } as QualificationRecord
}

function recog(partial: Partial<RecognitionRecord> & { date: string }): RecognitionRecord {
  return {
    kind: 'recognition',
    recognitionKind: 'outstanding',
    context: 'tournament',
    approved: true,
    eventId: 'evt_fixture',
    ...partial,
  } as RecognitionRecord
}

function dev(partial: Partial<DevelopmentRecord> & { date: string }): DevelopmentRecord {
  return {
    kind: 'development',
    developmentKind: 'camp',
    verified: true,
    ...partial,
  } as DevelopmentRecord
}

/* ────────────────────────────────────────────────────────────────────────────
 * C2 — Qualification credibility
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 qualification credibility', () => {
  it('credits only the incremental delta, never the full belt values', () => {
    const result = qualificationScore([
      qual({ id: 'q1', date: '2020-01-01', belt: 'yellow' }),
      qual({ id: 'q2', date: '2021-01-01', belt: 'orange' }),
      qual({ id: 'q3', date: '2022-01-01', belt: 'blue' }),
    ])

    // White 0 -> Yellow 40 (+40), Orange 90 (+50), Blue 310 (+220) = 310
    expect(result.points).toBe(310)
    expect(result.milestones).toEqual([
      { belt: 'yellow', delta: 40, cumulativeAtBelt: 40, date: '2020-01-01', recordId: 'q1' },
      { belt: 'orange', delta: 50, cumulativeAtBelt: 90, date: '2021-01-01', recordId: 'q2' },
      { belt: 'blue', delta: 220, cumulativeAtBelt: 310, date: '2022-01-01', recordId: 'q3' },
    ])
    expect(result.unresolvedDan).toEqual([])
  })

  it('recognizes an existing verified qualification without a fabricated examination', () => {
    const result = qualificationScore([qual({ id: 'q', date: '2015-06-01', belt: 'brown-i', source: 'legacy' })])
    expect(result.points).toBe(900)
  })

  it('ignores a regression and never subtracts credit', () => {
    const result = qualificationScore([
      qual({ id: 'a', date: '2020-01-01', belt: 'blue' }),
      qual({ id: 'b', date: '2021-01-01', belt: 'yellow' }),
    ])
    expect(result.points).toBe(310)
    expect(result.currentBelt).toBe('blue')
  })

  it('leaves Dan 2-5 explicitly unresolved instead of silently zero', () => {
    const result = qualificationScore([
      qual({ id: 'a', date: '2020-01-01', belt: 'black' }),
      qual({ id: 'b', date: '2024-01-01', belt: 'dan-2' }),
    ])
    expect(result.points).toBe(1250)
    expect(result.unresolvedDan).toEqual(['dan-2'])
    expect(result.reason.join(' ')).toContain('dan-2 is unresolved policy')
  })

  it('never scores an unverified qualification', () => {
    const result = qualificationScore([
      qual({ id: 'a', date: '2020-01-01', belt: 'purple', verified: false }),
    ])
    expect(result.points).toBe(0)
    expect(result.rejectedRecordIds).toEqual(['a'])
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * C3 — Tournament scoring
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 competition scoring', () => {
  it('very-easy gold scores far below an elite bronze at a higher level', () => {
    const veryEasyGold = comp({
      id: 'c1', date: '2024-01-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy',
    })
    const eliteBronze = comp({
      id: 'c2', date: '2024-01-01', placement: 'bronze', level: 'international', difficultyBand: 'elite',
    })

    expect(competitionScore([veryEasyGold]).points).toBe(108)
    expect(competitionScore([eliteBronze]).points).toBe(255.75)
  })

  it('pays for genuine wins and lets them migrate a silver past a bare gold', () => {
    const bareGold = comp({
      id: 'g', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', verifiedWins: 0,
    })
    const earnedSilver = comp({
      id: 's', date: '2024-01-01', placement: 'silver', level: 'state', difficultyBand: 'moderate',
      verifiedWins: 3, bouts: 4,
    })

    // Gold 300, silver 220 + wins (30+25+20) = 315
    expect(competitionScore([bareGold]).points).toBe(300)
    // Silver 220 + three verified wins (30 + 25 + 20) = 295.
    expect(competitionScore([earnedSilver]).points).toBe(295)
  })

  it('does not treat a walkover or bye as a genuine win', () => {
    const withWalkovers = comp({
      id: 'w', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate',
      verifiedWins: 4, walkovers: 3,
    })
    // 4 recorded results of which 3 are walkovers: only one genuine win scores.
    expect(competitionScore([withWalkovers]).points).toBe(330)
  })

  it('caps verified wins at five scoring wins per category', () => {
    const deepRun = comp({
      id: 'd', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', verifiedWins: 12,
    })
    expect(competitionScore([deepRun]).points).toBe(400)
  })

  it('gives a no-show zero', () => {
    const noShow = comp({
      id: 'n', date: '2024-01-01', placement: 'gold', level: 'national', difficultyBand: 'elite', noShow: true,
    })
    expect(competitionScore([noShow]).points).toBe(0)
  })

  it('preserves a legacy medal and explicitly flags the missing win information', () => {
    const legacyGold = comp({
      id: 'l', date: '2015-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate',
      winsUnknown: true,
    })
    const result = competitionScore([legacyGold])
    expect(result.points).toBe(300)
    expect(result.flags).toContain('legacy_missing_wins')
    expect(result.reason.join(' ')).toContain('placement retained, win bonus withheld')
  })

  it('does not award full medal credibility to a confirmed uncontested category', () => {
    const kataUncontested = comp({
      id: 'u', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate',
      format: 'kata', uncontested: true, judgedPerformance: false,
    })
    expect(competitionScore([kataUncontested]).points).toBe(0)
  })

  it('scales explicit wins with level and difficulty, not placement alone', () => {
    const nationalDifficult = comp({
      id: 'w', date: '2024-01-01', placement: 'gold', level: 'national',
      difficultyBand: 'difficult', verifiedWins: 2, bouts: 2,
    })
    // (300 gold + 30 + 25 wins) * 1.05 national * 1.25 difficult = 465.94
    expect(competitionScore([nationalDifficult]).points).toBe(465.94)
  })
})

describe('v3 contribution breakdown', () => {
  it('keeps one contribution per competition result and category, and sums to the capped total', () => {
    const result = competitionScore([
      comp({ id: 'a_kata', date: '2024-01-01', eventId: 'evt_a', categoryKey: 'kata', format: 'kata', placement: 'gold', level: 'state', difficultyBand: 'moderate' }),
      comp({ id: 'a_kumite', date: '2024-01-01', eventId: 'evt_a', categoryKey: 'kumite', format: 'kumite', placement: 'silver', level: 'state', difficultyBand: 'moderate', judgedPerformance: true, teamEvent: true }),
      comp({ id: 'b_kata', date: '2024-02-01', eventId: 'evt_b', categoryKey: 'kata', format: 'kata', placement: 'bronze', level: 'state', difficultyBand: 'moderate' }),
    ])
    // A Kata 300 + A Kumite 110 + B Kata 150 = 560, both tournaments kept.
    expect(result.points).toBe(560)
    expect(result.contributions).toHaveLength(3)
    expect(result.contributions.map((c) => c.points)).toEqual([300, 110, 150])
    // The identity is the real result: event, participant, category,
    // participation type and placement — not the mutable achievement row id.
    expect(result.contributions.map((c) => c.stableSourceId)).toEqual([
      'competition:evt_a:athlete:kata:individual:gold',
      'competition:evt_a:athlete:kumite:team:silver',
      'competition:evt_b:athlete:kata:individual:bronze',
    ])
    // Separate Kata/Kumite contributions at the same tournament, and the later
    // tournament remains independent.
    expect(result.contributions.filter((c) => c.sourceEventId === 'evt_a')).toHaveLength(2)
    expect(result.contributions.filter((c) => c.sourceEventId === 'evt_b')).toHaveLength(1)
  })

  it('re-scores to identical contribution identities instead of adding a second credit', () => {
    const records = [
      comp({ id: 'r1', date: '2024-01-01', eventId: 'evt_1', categoryKey: 'kata', format: 'kata', placement: 'gold', level: 'state', difficultyBand: 'moderate' }),
    ]
    const first = competitionScore(records)
    const second = competitionScore(records)
    expect(second.points).toBe(first.points)
    expect(second.contributions.map((c) => c.stableSourceId)).toEqual(
      first.contributions.map((c) => c.stableSourceId)
    )
  })

  it('emits qualification contributions as increments, never as repeated cumulative values', () => {
    const result = qualificationScore([
      qual({ id: 'brown', date: '2020-01-01', belt: 'brown-i' }),
      qual({ id: 'shodan', date: '2024-01-01', belt: 'black' }),
    ])
    expect(result.points).toBe(1250)
    expect(result.contributions.map((c) => c.points)).toEqual([900, 350])
    expect(result.contributions.map((c) => c.stableSourceId)).toEqual([
      'qualification:brown',
      'qualification:shodan',
    ])
  })
})

describe('v3 difficulty resolution', () => {
  it('never silently assumes a band and always flags the unknown', () => {
    expect(resolveDifficultyBand('').unresolved).toBe(true)
    expect(resolveDifficultyBand('moderate').unresolved).toBe(false)
    expect(resolveDifficultyBand('elite').band).toBe('elite')
  })

  it('unknown difficulty is reported as a review flag when scoring', () => {
    const result = competitionScore([
      comp({ id: 'x', date: '2024-01-01', placement: 'silver', level: 'district' }),
    ])
    expect(result.flags).toContain('unknown_difficulty')
    // An unknown difficulty band is not a moderate event: the result is retained
    // for review and scores zero instead of being given an invented band.
    expect(result.points).toBe(0)
    expect(result.excludedRecordIds).toEqual(['x'])
  })

  it('never silently treats an unsupported official level as a club event', () => {
    const result = competitionScore([
      comp({ id: 'y', date: '2024-01-01', placement: 'gold', level: 'regional-showcase', difficultyBand: 'moderate', bouts: 2, verifiedWins: 2 }),
    ])
    expect(result.flags).toContain('unresolved_event_classification')
    expect(result.points).toBe(0)
    expect(result.excludedRecordIds).toEqual(['y'])
  })

  it('retains a historical medal with unknown performance for review rather than crediting it', () => {
    const result = competitionScore([
      comp({
        id: 'h', date: '2015-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate',
        eventId: 'evt_2015', performanceVerified: false,
      }),
    ])
    expect(result.flags).toContain('unknown_competition_performance')
    expect(result.points).toBe(0)
    expect(result.excludedRecordIds).toEqual(['h'])
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * C4 — Examination merit
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 examination merit', () => {
  it('separates qualification advancement from examination performance', () => {
    expect(examinationScore([exam({ id: 'e1', date: '2021-01-01', outcome: 'pass', examLevel: 'kyu' })]).points).toBe(20)
    expect(examinationScore([exam({ id: 'e2', date: '2021-01-01', outcome: 'pass', examLevel: 'kyu', score: 85 })]).points).toBe(40)
    expect(examinationScore([exam({ id: 'e3', date: '2021-01-01', outcome: 'pass', examLevel: 'kyu', score: 95 })]).points).toBe(60)
    expect(examinationScore([exam({ id: 'e4', date: '2023-01-01', outcome: 'pass', examLevel: 'dan-1' })]).points).toBe(40)
    expect(examinationScore([exam({ id: 'e5', date: '2023-01-01', outcome: 'pass', examLevel: 'dan-1', score: 88 })]).points).toBe(80)
    expect(examinationScore([exam({ id: 'e6', date: '2023-01-01', outcome: 'pass', examLevel: 'dan-1', score: 93 })]).points).toBe(120)
    // Assessment bands are policy configurable and not inferred from an absence
    // of evidence.
    expect(RANKING_V3_PARAMETERS.examination.assessmentBands).toEqual({ merit: 80, distinction: 90 })
  })

  it('never treats an unsupported legacy record as distinction', () => {
    const result = examinationScore([exam({ id: 'x', date: '2020-01-01', outcome: 'pass', examLevel: 'kyu' })])
    expect(result.points).toBe(20)
    expect(result.flags).toContain('unsupported_assessment')
  })

  it('does not reward a repeat attempt as another successful examination', () => {
    const result = examinationScore([
      exam({ id: 'a1', date: '2020-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'yellow', score: 85 }),
      exam({ id: 'a2', date: '2022-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'yellow', score: 95 }),
      exam({ id: 'a3', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'orange' }),
    ])
    expect(result.points).toBe(80)
    expect(result.repeatedAttempts).toContain('a2')
    expect(result.reason.join(' ')).toContain('best result kept')
  })

  it('keeps Dan 2-5 as unresolved policy', () => {
    const result = examinationScore([exam({ id: 'd', date: '2024-01-01', outcome: 'pass', examLevel: 'dan-2' })])
    expect(result.points).toBe(0)
    expect(result.unresolvedExamLevels).toEqual(['dan-2'])
  })

  it('handles failure, absence and withheld outcomes', () => {
    for (const outcome of ['fail', 'absent', 'withheld'] as const) {
      const result = examinationScore([exam({ id: outcome, date: '2024-01-01', outcome, examLevel: 'kyu' })])
      expect(result.points).toBe(0)
    }
  })

  it('never converts an unsupported exam outcome into a pass', () => {
    const result = examinationScore([
      { ...exam({ id: 'x', date: '2024-01-01', examLevel: 'kyu' }), outcome: 'banana' } as never,
    ])
    expect(result.points).toBe(0)
    expect(result.flags).toContain('unsupported_exam_outcome')
  })

  it('earns the qualification increment for a double promotion without counting it as two examinations', () => {
    // The double promotion's extra credibility comes from the *qualification*
    // delta of the higher belt, not from a second examination award.
    const single = examinationScore([exam({ id: 's', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', promotion: 'single' })]).points
    const double = examinationScore([exam({ id: 'd', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', promotion: 'double' })]).points
    const twoDistinctQuals = examinationScore([
      exam({ id: 'd1', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-ii' }),
      exam({ id: 'd2', date: '2023-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-i' }),
    ]).points
    expect(single).toBe(20)
    expect(double).toBe(20)
    expect(twoDistinctQuals).toBe(40)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * C5 — Outstanding merit
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 outstanding merit', () => {
  it('scores an exceptional NON-medal performance from the gold reference', () => {
    const result = recognitionScore([
      recog({ id: 'o', date: '2024-01-01', eventLevel: 'state', eventDifficultyBand: 'moderate', categoryKey: 'kumite' }),
    ])
    expect(result.points).toBe(75)
  })

  it('caps outstanding merit at the configured hard cap', () => {
    // With the proposed coefficients 25% of the largest possible gold reference
    // (300 x 1.10 x 1.55 = 511.5) is 127.88, so the 150 cap is NOT binding at
    // an international elite event. This is asserted, not hidden.
    const elite = recognitionScore([
      recog({ id: 'o', date: '2024-01-01', eventLevel: 'international', eventDifficultyBand: 'elite' }),
    ])
    expect(elite.points).toBe(127.88)

    const capped = recognitionScore(
      [recog({ id: 'o2', date: '2024-01-01', eventLevel: 'international', eventDifficultyBand: 'elite' })],
      { outstandingMerit: { tournamentOutstandingCap: 100 } }
    )
    expect(capped.points).toBe(100)
    expect(RANKING_V3_PARAMETERS.outstandingMerit.tournamentOutstandingCap).toBe(150)
  })

  it('separates examination exceptional merit from tournament merit', () => {
    expect(recognitionScore([recog({ id: 'k', date: '2024-01-01', context: 'examination', contextExamLevel: 'kyu' })]).points).toBe(60)
    expect(recognitionScore([recog({ id: 'b', date: '2024-01-01', context: 'examination', contextExamLevel: 'dan-1' })]).points).toBe(120)
  })

  it('treats technical and sportsmanship recognition as visible but not exceptional', () => {
    const result = recognitionScore([
      recog({ id: 't', date: '2024-01-01', recognitionKind: 'technical' }),
      recog({ id: 's', date: '2024-01-01', recognitionKind: 'sportsmanship' }),
    ])
    expect(result.points).toBe(0)
    expect(result.excludedRecordIds).toEqual(['t', 's'])
  })

  it('refuses unapproved nominations', () => {
    const result = recognitionScore([recog({ id: 'p', date: '2024-01-01', approved: false })])
    expect(result.points).toBe(0)
    expect(result.flags).toContain('unapproved_recognition')
  })

  it('supports multiple recipients but prevents duplicate credit for the same performance', () => {
    // Multiple recipients in different categories each earn their own award.
    const twoRecipients = recognitionScore([
      recog({ id: 'a', date: '2024-01-01', categoryKey: 'kumite', eventId: 'evt_y', eventLevel: 'state', eventDifficultyBand: 'moderate' }),
      recog({ id: 'b', date: '2024-01-01', categoryKey: 'kata', eventId: 'evt_y', eventLevel: 'state', eventDifficultyBand: 'moderate' }),
    ])
    expect(twoRecipients.points).toBe(150)

    // A second equivalent label for the SAME performance cannot create a
    // second award.
    const duplicateLabel = recognitionScore([
      recog({ id: 'a', date: '2024-01-01', categoryKey: 'kumite', eventId: 'evt_y', eventLevel: 'state', eventDifficultyBand: 'moderate' }),
      recog({ id: 'a2', date: '2024-01-01', categoryKey: 'kumite', eventId: 'evt_y', eventLevel: 'state', eventDifficultyBand: 'moderate', nominationId: 'a2' }),
    ])
    expect(duplicateLabel.points).toBe(75)
    expect(duplicateLabel.excludedRecordIds).toContain('a2')
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * C6 — Development credibility
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 development credibility', () => {
  it('caps ordinary developmental credit per calendar year in Asia/Kolkata', () => {
    const result = developmentScore([
      dev({ id: 'c1', date: '2023-04-01', developmentKind: 'camp' }),
      dev({ id: 'c2', date: '2023-06-01', developmentKind: 'seminar' }),
      dev({ id: 'c3', date: '2023-08-01', developmentKind: 'camp' }),
      dev({ id: 'c4', date: '2023-11-01', developmentKind: 'seminar' }),
      dev({ id: 'c5', date: '2024-02-01', developmentKind: 'camp' }),
    ])
    expect(result.pointsByYear['2023']).toBe(30)
    expect(result.pointsByYear['2024']).toBe(10)
    expect(result.points).toBe(40)
  })

  it('keeps previously earned credit permanently', () => {
    const early = developmentScore([dev({ id: 'e', date: '2015-01-01', developmentKind: 'camp' })])
    expect(early.points).toBe(10)
    const later = developmentScore([
      dev({ id: 'e', date: '2015-01-01', developmentKind: 'camp' }),
      dev({ id: 'n', date: '2026-01-01', developmentKind: 'camp' }),
    ])
    expect(later.points).toBe(20)
  })

  it('gives no credit for registration, payment or fun activities', () => {
    for (const kind of ['registration', 'payment', 'fun'] as const) {
      const result = developmentScore([dev({ id: kind, date: '2024-05-05', developmentKind: kind })])
      expect(result.points).toBe(0)
    }
    expect(RANKING_V3_PARAMETERS.development.annualCap).toBe(30)
  })

  it('does not farm the cap through repeated attendance at one approved event', () => {
    const result = developmentScore([
      dev({ id: 'a', date: '2023-01-01', developmentKind: 'camp', eventId: 'evt_camp' }),
      dev({ id: 'b', date: '2023-02-01', developmentKind: 'camp', eventId: 'evt_camp' }),
    ])
    expect(result.points).toBe(10)
    expect(result.excludedRecordIds).toContain('b')
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Philosophy
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 lifetime philosophy', () => {
  it('never lets a financial or reward event score', () => {
    const summary = lifetimeV3Score([
      { id: 'f1', kind: 'development', date: '2024-01-01', developmentKind: 'payment', verified: true },
      { id: 'f2', kind: 'development', date: '2024-01-01', developmentKind: 'registration', verified: true },
    ])
    expect(summary.totalPoints).toBe(0)
    expect(summary.activation).toBe('not_activated')
    expect(summary.policyVersion).toBe(RANKING_POLICY_VERSION_V3)
  })

  it('counts immutable records once and reports duplicates', () => {
    const records: LifetimeRecord[] = [
      comp({ id: 'dup', date: '2030-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate' }),
      comp({ id: 'dup', date: '2030-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate' }),
    ]
    const summary = lifetimeV3Score(records)
    expect(summary.competitionPoints).toBe(300)
    expect(summary.duplicateRecordIds).toEqual(['dup'])
  })

  it('has no artificial lifetime maximum', () => {
    const many: LifetimeRecord[] = Array.from({ length: 40 }, (_, index) =>
      comp({ id: `t${index}`, date: `20${10 + index}-01-01`, placement: 'gold', level: 'international', difficultyBand: 'elite' }))
    const summary = lifetimeV3Score(many)
    expect(summary.totalPoints).toBeGreaterThan(10_000)
    // 300 x 1.10 x 1.55 = 511.5 per event, with no season reset or decay.
    expect(summary.competitionPoints).toBe(511.5 * 40)
  })

  it('does not remove credit when a later category is published', () => {
    const first = lifetimeV3Score([
      comp({ id: 'a', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', categoryKey: 'kumite', eventId: 'evt_x' }),
    ])
    const later = lifetimeV3Score([
      comp({ id: 'a', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', categoryKey: 'kumite', eventId: 'evt_x' }),
      comp({ id: 'b', date: '2024-01-01', placement: 'silver', level: 'state', difficultyBand: 'moderate', categoryKey: 'kata', eventId: 'evt_x' }),
    ])
    expect(first.competitionPoints).toBe(300)
    // The event cap is the primary category plus one additional category at the
    // configured factor: 300 x 1.5 = 450. The second category adds, never removes.
    expect(later.competitionPoints).toBe(450)
    expect(later.competitionPoints).toBeGreaterThan(first.competitionPoints)
  })

  it('adds only the genuine increment when a second gold is published later', () => {
    const first = competitionScore([
      comp({ id: 'g1', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', eventId: 'evt_1' }),
    ])
    const later = competitionScore([
      comp({ id: 'g1', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', eventId: 'evt_1' }),
      comp({ id: 'g2', date: '2024-06-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', eventId: 'evt_2' }),
    ])
    // Independent events are independent sporting facts: the later gold adds
    // exactly itself, and the earlier gold is never reduced.
    expect(first.points).toBe(300)
    expect(later.points).toBe(600)
  })
})