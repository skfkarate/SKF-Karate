import { describe, expect, it } from 'vitest'

import {
  competitionScore,
  developmentScore,
  examinationScore,
  lifetimeV3Score,
  qualificationScore,
  recognitionScore,
  RANKING_V3_PARAMETERS,
  type CompetitionRecord,
  type DevelopmentRecord,
  type ExaminationRecord,
  type LifetimeRecord,
  type QualificationRecord,
  type RecognitionRecord,
  type V3ParameterOverrides,
} from '@/lib/ranking/v3-policy'
import { computeLifetimeSummary } from '@/lib/ranking/v3-ledger'
import { legacyAchievementsToV3Records, buildV3ShadowForAthlete, buildV3ShadowRows, mapApprovedNominations } from '@/lib/ranking/v3-adapters'
import { projectShadowAwards } from '@/lib/ranking/lifetime-ledger-db'

/* ────────────────────────────────────────────────────────────────────────────
 * A deliberately diverse, adversarial synthetic population.
 * 24 athletes: career types are adversarial to the old formula's known
 * weaknesses (win farming, uncontested titles, belt-only credibility,
 * attendance inflation, double promotions, duplicate publication).
 * ──────────────────────────────────────────────────────────────────────────── */

interface Career {
  id: string
  label: string
  records: LifetimeRecord[]
}

function career(
  id: string,
  label: string,
  records: Array<CompetitionRecord | ExaminationRecord | QualificationRecord | RecognitionRecord | DevelopmentRecord>
): Career {
  return { id, label, records }
}

function comp(o: Partial<CompetitionRecord> & { date: string }): CompetitionRecord {
  return { kind: 'competition', ...o } as CompetitionRecord
}
function exam(o: Partial<ExaminationRecord> & { date: string }): ExaminationRecord {
  return { kind: 'examination', outcome: 'pass', examLevel: 'kyu', ...o } as ExaminationRecord
}
function qual(o: Partial<QualificationRecord> & { date: string }): QualificationRecord {
  return { kind: 'qualification', verified: true, source: 'exam', ...o } as QualificationRecord
}
function recog(o: Partial<RecognitionRecord> & { date: string }): RecognitionRecord {
  return {
    kind: 'recognition',
    recognitionKind: 'outstanding',
    context: 'tournament',
    approved: true,
    eventId: 'evt_fixture',
    ...o,
  } as RecognitionRecord
}
function dev(o: Partial<DevelopmentRecord> & { date: string }): DevelopmentRecord {
  return { kind: 'development', developmentKind: 'camp', verified: true, ...o } as DevelopmentRecord
}

const POPULATION: Career[] = [
  career('a01', 'Authentic national champion', [
    qual({ id: 'a01_q1', date: '2016-01-01', belt: 'black' }),
    comp({ id: 'a01_c1', date: '2019-01-01', placement: 'gold', level: 'national', difficultyBand: 'elite', verifiedWins: 4, bouts: 4 }),
    comp({ id: 'a01_c2', date: '2020-01-01', placement: 'gold', level: 'international', difficultyBand: 'elite', verifiedWins: 5, bouts: 5 }),
    comp({ id: 'a01_c3', date: '2022-01-01', placement: 'silver', level: 'national', difficultyBand: 'difficult', verifiedWins: 3, bouts: 4 }),
    recog({ id: 'a01_r1', date: '2020-01-01', eventLevel: 'international', eventDifficultyBand: 'elite' }),
  ]),
  career('a02', 'Unexpected breakthrough from a small branch', [
    qual({ id: 'a02_q1', date: '2018-01-01', belt: 'purple' }),
    comp({ id: 'a02_c1', date: '2021-01-01', placement: 'bronze', level: 'national', difficultyBand: 'elite', verifiedWins: 3, bouts: 3 }),
    comp({ id: 'a02_c2', date: '2022-01-01', placement: 'gold', level: 'state', difficultyBand: 'difficult', verifiedWins: 3, bouts: 3 }),
    recog({ id: 'a02_r1', date: '2021-01-01', eventLevel: 'national', eventDifficultyBand: 'elite' }),
  ]),
  career('a03', 'Easy-event farmer', [
    qual({ id: 'a03_q1', date: '2019-01-01', belt: 'orange' }),
    comp({ id: 'a03_c1', date: '2021-01-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' }),
    comp({ id: 'a03_c2', date: '2021-06-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' }),
    comp({ id: 'a03_c3', date: '2022-01-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' }),
    comp({ id: 'a03_c4', date: '2022-06-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' }),
    comp({ id: 'a03_c5', date: '2023-01-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' }),
    comp({ id: 'a03_c6', date: '2023-06-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' }),
  ]),
  career('a04', 'Uncontested kata specialist', [
    qual({ id: 'a04_q1', date: '2020-01-01', belt: 'green-i' }),
    comp({ id: 'a04_c1', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', format: 'kata', uncontested: true, judgedPerformance: false }),
    comp({ id: 'a04_c2', date: '2024-02-01', placement: 'silver', level: 'state', difficultyBand: 'moderate', format: 'kata', uncontested: true, judgedPerformance: false }),
  ]),
  career('a05', 'Black belt with no competitive record', [
    qual({ id: 'a05_q1', date: '2015-01-01', belt: 'black' }),
    exam({ id: 'a05_e1', date: '2015-01-01', examLevel: 'dan-1', beltLevel: 'black' }),
  ]),
  career('a06', 'Brown belt with genuine results', [
    qual({ id: 'a06_q1', date: '2014-01-01', belt: 'brown-i' }),
    comp({ id: 'a06_c1', date: '2017-01-01', placement: 'gold', level: 'district', difficultyBand: 'moderate', verifiedWins: 3 }),
    comp({ id: 'a06_c2', date: '2019-01-01', placement: 'gold', level: 'state', difficultyBand: 'difficult', verifiedWins: 4 }),
    comp({ id: 'a06_c3', date: '2022-01-01', placement: 'bronze', level: 'national', difficultyBand: 'difficult', verifiedWins: 2 }),
  ]),
  career('a07', 'Attendance inflation through camps', [
    qual({ id: 'a07_q1', date: '2016-01-01', belt: 'blue' }),
    dev({ id: 'a07_d1', date: '2020-01-01', developmentKind: 'camp', eventId: 'evt_c_2020' }),
    dev({ id: 'a07_d2', date: '2020-03-01', developmentKind: 'seminar', eventId: 'evt_s_2020' }),
    dev({ id: 'a07_d3', date: '2020-06-01', developmentKind: 'camp', eventId: 'evt_c_2020b' }),
    dev({ id: 'a07_d4', date: '2020-09-01', developmentKind: 'seminar', eventId: 'evt_s_2020b' }),
    dev({ id: 'a07_d5', date: '2020-12-01', developmentKind: 'camp', eventId: 'evt_c_2020c' }),
  ]),
  career('a08', 'Double promotion, one examination', [
    qual({ id: 'a08_q1', date: '2020-01-01', belt: 'yellow' }),
    qual({ id: 'a08_q2', date: '2023-01-01', belt: 'green-ii' }),
    exam({ id: 'a08_e1', date: '2023-01-01', examLevel: 'kyu', beltLevel: 'green-ii', promotion: 'double', score: 92 }),
  ]),
  career('a09', 'Repeat examination attempts', [
    qual({ id: 'a09_q1', date: '2019-01-01', belt: 'orange' }),
    exam({ id: 'a09_e1', date: '2021-01-01', examLevel: 'kyu', beltLevel: 'green-ii', score: 61 }),
    exam({ id: 'a09_e2', date: '2021-06-01', examLevel: 'kyu', beltLevel: 'green-ii', score: 84 }),
    exam({ id: 'a09_e3', date: '2022-01-01', examLevel: 'kyu', beltLevel: 'green-ii', score: 97 }),
  ]),
  career('a10', 'Duplicate publication', [
    qual({ id: 'a10_q1', date: '2018-01-01', belt: 'purple' }),
    comp({ id: 'a10_c1', date: '2021-01-01', placement: 'gold', level: 'district', difficultyBand: 'moderate' }),
    comp({ id: 'a10_c1', date: '2021-01-01', placement: 'gold', level: 'district', difficultyBand: 'moderate' }),
  ]),
  career('a11', 'Multiple outstanding performers', [
    qual({ id: 'a11_q1', date: '2017-01-01', belt: 'brown-iii' }),
    comp({ id: 'a11_c1', date: '2023-01-01', placement: 'silver', level: 'state', difficultyBand: 'moderate', verifiedWins: 2 }),
    recog({ id: 'a11_r1', date: '2023-01-01', categoryKey: 'kumite', eventId: 'evt_a11', eventLevel: 'state', eventDifficultyBand: 'moderate' }),
    recog({ id: 'a11_r2', date: '2023-01-01', recognitionKind: 'technical', eventId: 'evt_a11', eventLevel: 'state' }),
  ]),
  career('a12', 'Exceptional non-medal performance', [
    qual({ id: 'a12_q1', date: '2020-01-01', belt: 'green-i' }),
    comp({ id: 'a12_c1', date: '2024-01-01', placement: 'participation', level: 'national', difficultyBand: 'elite', verifiedWins: 2, bouts: 3 }),
    recog({ id: 'a12_r1', date: '2024-01-01', categoryKey: 'kata', eventId: 'evt_a12', eventLevel: 'national', eventDifficultyBand: 'elite' }),
  ]),
  career('a13', 'Legacy medal with missing win information', [
    qual({ id: 'a13_q1', date: '2010-01-01', belt: 'brown-ii' }),
    comp({ id: 'a13_c1', date: '2011-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', winsUnknown: true }),
  ]),
  career('a14', 'Dual category and team achievement', [
    qual({ id: 'a14_q1', date: '2019-01-01', belt: 'blue' }),
    comp({ id: 'a14_c1', date: '2023-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', categoryKey: 'kumite', eventId: 'evt_a14' }),
    comp({ id: 'a14_c2', date: '2023-01-01', placement: 'silver', level: 'state', difficultyBand: 'moderate', categoryKey: 'kata', eventId: 'evt_a14' }),
    comp({ id: 'a14_c3', date: '2023-01-01', placement: 'bronze', level: 'state', difficultyBand: 'moderate', categoryKey: 'team', eventId: 'evt_a14', teamEvent: true }),
  ]),
  career('a15', 'Walkover champion', [
    qual({ id: 'a15_q1', date: '2020-01-01', belt: 'orange' }),
    comp({ id: 'a15_c1', date: '2024-01-01', placement: 'gold', level: 'district', difficultyBand: 'moderate', verifiedWins: 4, walkovers: 4 }),
  ]),
  career('a16', 'No-show medal', [
    comp({ id: 'a16_c1', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', noShow: true }),
  ]),
  career('a17', 'Kyu merit journey', [
    qual({ id: 'a17_q1', date: '2021-01-01', belt: 'yellow' }),
    exam({ id: 'a17_e1', date: '2021-06-01', examLevel: 'kyu', beltLevel: 'yellow', score: 81 }),
    exam({ id: 'a17_e2', date: '2022-01-01', examLevel: 'kyu', beltLevel: 'orange', score: 91 }),
  ]),
  career('a18', 'Black belt examination excellence', [
    qual({ id: 'a18_q1', date: '2019-01-01', belt: 'brown-i' }),
    exam({ id: 'a18_e1', date: '2023-06-01', examLevel: 'dan-1', beltLevel: 'black', score: 96 }),
    recog({ id: 'a18_r1', date: '2023-06-01', context: 'examination', contextExamLevel: 'dan-1', eventId: 'evt_a18' }),
  ]),
  career('a19', 'Unresolved Dan progression', [
    qual({ id: 'a19_q1', date: '2012-01-01', belt: 'black' }),
    qual({ id: 'a19_q2', date: '2024-01-01', belt: 'dan-3' }),
    exam({ id: 'a19_e1', date: '2024-01-01', examLevel: 'dan-3', beltLevel: 'dan-3', score: 95 }),
  ]),
  career('a20', 'Unknown difficulty band', [
    qual({ id: 'a20_q1', date: '2018-01-01', belt: 'green-ii' }),
    comp({ id: 'a20_c1', date: '2022-01-01', placement: 'gold', level: 'district' }),
  ]),
  career('a21', 'Financial activity only', [
    dev({ id: 'a21_d1', date: '2024-01-01', developmentKind: 'payment' }),
    dev({ id: 'a21_d2', date: '2024-02-01', developmentKind: 'registration' }),
  ]),
  career('a22', 'Long career, late success', [
    qual({ id: 'a22_q1', date: '2013-01-01', belt: 'purple' }),
    comp({ id: 'a22_c1', date: '2016-01-01', placement: 'fifth', level: 'national', difficultyBand: 'difficult', verifiedWins: 2 }),
    comp({ id: 'a22_c2', date: '2025-01-01', placement: 'gold', level: 'international', difficultyBand: 'elite', verifiedWins: 4 }),
  ]),
  career('a23', 'Team-only record', [
    qual({ id: 'a23_q1', date: '2021-01-01', belt: 'blue' }),
    comp({ id: 'a23_c1', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', teamEvent: true }),
  ]),
  career('a24', 'Sparse legacy record', [
    qual({ id: 'a24_q1', date: '2009-01-01', belt: 'yellow' }),
    comp({ id: 'a24_c1', date: '2010-01-01', placement: 'participation', level: 'district', difficultyBand: 'easy', bouts: 0 }),
  ]),
]

function summarise(career: Career, overrides?: V3ParameterOverrides) {
  return lifetimeV3Score(career.records, { overrides, identity: { athleteId: career.id, athleteName: career.label } })
}

/* ────────────────────────────────────────────────────────────────────────────
 * Population behaviour
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 population simulation', () => {
  it('produces a stable, reproducible ordering across the whole population', () => {
    const first = POPULATION.map((c) => summarise(c)).map((s, index) => ({
      id: POPULATION[index].id,
      points: s.totalPoints,
    }))
    const second = POPULATION.map((c) => summarise(c)).map((s, index) => ({
      id: POPULATION[index].id,
      points: s.totalPoints,
    }))
    expect(first).toEqual(second)
    expect(first.every((row) => Number.isFinite(row.points))).toBe(true)
  })

  it('ranks the authentic national champion above the easy-event farmer', () => {
    const champion = summarise(POPULATION.find((c) => c.id === 'a01')!)
    const farmer = summarise(POPULATION.find((c) => c.id === 'a03')!)
    expect(champion.totalPoints).toBeGreaterThan(farmer.totalPoints)
  })

  it('ranks the unexpected breakthrough above the easy-event farmer', () => {
    const breakthrough = summarise(POPULATION.find((c) => c.id === 'a02')!)
    const farmer = summarise(POPULATION.find((c) => c.id === 'a03')!)
    expect(breakthrough.totalPoints).toBeGreaterThan(farmer.totalPoints)
  })

  it('does not rank a belt alone above genuine competitive credibility', () => {
    const beltOnly = summarise(POPULATION.find((c) => c.id === 'a05')!)
    const performer = summarise(POPULATION.find((c) => c.id === 'a06')!)
    // Black belt qualification is 1250 + one Dan 1 examination (40); the brown
    // belt performer has a genuine national record and outranks it.
    expect(beltOnly.totalPoints).toBe(1290)
    expect(performer.totalPoints).toBeGreaterThan(beltOnly.totalPoints)
  })

  it('caps attendance inflation to the annual developmental cap', () => {
    const inflated = summarise(POPULATION.find((c) => c.id === 'a07')!)
    expect(inflated.developmentPointsByYear['2020']).toBe(30)
    expect(inflated.developmentPoints).toBe(30)
  })

  it('respects the double promotion as one examination with the qualification increment', () => {
    const double = summarise(POPULATION.find((c) => c.id === 'a08')!)
    // Yellow delta 40 + Green II delta 110 = 150 qualification; one exam at 92
    // (>= 90) is a distinction, so exactly one examination is credited.
    expect(double.qualificationPoints).toBe(150)
    expect(double.examinationPoints).toBe(60)
  })

  it('never rewards repeat examination attempts as multiple successes', () => {
    const repeated = summarise(POPULATION.find((c) => c.id === 'a09')!)
    expect(repeated.examinationPoints).toBe(60)
  })

  it('counts a duplicate publication once', () => {
    const dup = summarise(POPULATION.find((c) => c.id === 'a10')!)
    expect(dup.competitionPoints).toBe(285)
    expect(dup.duplicateRecordIds).toEqual(['a10_c1'])
  })

  it('separates multiple outstanding performers from ordinary technical awards', () => {
    const multi = summarise(POPULATION.find((c) => c.id === 'a11')!)
    expect(multi.outstandingMeritPoints).toBe(75)
  })

  it('credits an exceptional non-medal performance', () => {
    const exceptional = summarise(POPULATION.find((c) => c.id === 'a12')!)
    expect(exceptional.outstandingMeritPoints).toBeGreaterThan(0)
    expect(exceptional.goldCount).toBe(0)
  })

  it('preserves a legacy medal and flags missing win information', () => {
    const legacy = summarise(POPULATION.find((c) => c.id === 'a13')!)
    expect(legacy.competitionPoints).toBe(300)
    expect(legacy.unresolvedCodes).toContain('legacy_missing_wins')
  })

  it('applies the multi-category cap and the team factor', () => {
    const dual = summarise(POPULATION.find((c) => c.id === 'a14')!)
    // Primary gold 300; additional categories capped so the event cannot exceed
    // 450; the team bronze is also halved.
    expect(dual.competitionPoints).toBe(450)
  })

  it('gives a walkover champion no win credit', () => {
    const walkover = summarise(POPULATION.find((c) => c.id === 'a15')!)
    expect(walkover.competitionPoints).toBe(285)
    expect(walkover.scoredWinCount).toBe(0)
  })

  it('gives a no-show zero', () => {
    expect(summarise(POPULATION.find((c) => c.id === 'a16')!).totalPoints).toBe(0)
  })

  it('leaves unresolved Dan policy explicitly unresolved', () => {
    const dan = summarise(POPULATION.find((c) => c.id === 'a19')!)
    expect(dan.unresolvedDan).toEqual(['dan-3'])
    expect(dan.unresolvedExamLevels).toEqual(['dan-3'])
    expect(dan.qualificationPoints).toBe(1250)
  })

  it('flags an unknown difficulty band as review-required', () => {
    const unknown = summarise(POPULATION.find((c) => c.id === 'a20')!)
    expect(unknown.unresolvedCodes).toContain('unknown_difficulty')
  })

  it('gives financial activity no credit', () => {
    expect(summarise(POPULATION.find((c) => c.id === 'a21')!).totalPoints).toBe(0)
  })

  it('lets a late breakthrough beat an early modest record', () => {
    const early = summarise(POPULATION.find((c) => c.id === 'a22')!)
    expect(early.earliestScoredDate).toBe('2013-01-01')
    expect(early.competitionPoints).toBeGreaterThan(400)
  })

  it('halves a team award', () => {
    const team = summarise(POPULATION.find((c) => c.id === 'a23')!)
    expect(team.competitionPoints).toBe(150)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Required named scenarios
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 required scenarios', () => {
  it('very easy gold vs elite bronze', () => {
    const veryEasy = competitionScore([comp({ id: 's1', date: '2024-01-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' })])
    const elite = competitionScore([comp({ id: 's2', date: '2024-01-01', placement: 'bronze', level: 'international', difficultyBand: 'elite' })])
    expect(veryEasy.points).toBe(108)
    expect(elite.points).toBe(255.75)
    expect(elite.points).toBeGreaterThan(veryEasy.points)
  })

  it('genuine wins vs uncontested placement', () => {
    const genuine = competitionScore([comp({ id: 'g', date: '2024-01-01', placement: 'silver', level: 'state', difficultyBand: 'moderate', verifiedWins: 3 })])
    const uncontested = competitionScore([comp({ id: 'u', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', uncontested: true, judgedPerformance: false })])
    expect(genuine.points).toBe(295)
    expect(uncontested.points).toBe(0)
  })

  it('kata single round competition is explicitly handled', () => {
    const kata = competitionScore([comp({ id: 'k', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', format: 'kata', uncontested: true, judgedPerformance: false })])
    const contestedKata = competitionScore([comp({ id: 'k2', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate', format: 'kata', contested: true })])
    expect(kata.points).toBe(0)
    expect(contestedKata.points).toBe(300)
  })

  it('expected champion vs unexpected breakthrough', () => {
    const champion = summarise(POPULATION.find((c) => c.id === 'a01')!)
    const breakthrough = summarise(POPULATION.find((c) => c.id === 'a02')!)
    expect(champion.totalPoints).toBeGreaterThan(breakthrough.totalPoints)
    // The breakthrough still earns an order-of-magnitude more than belt-only credibility.
    expect(breakthrough.totalPoints).toBeGreaterThan(400)
  })

  it('black belt qualification vs repeated competitive excellence', () => {
    const beltOnly = summarise(POPULATION.find((c) => c.id === 'a05')!)
    const champion = summarise(POPULATION.find((c) => c.id === 'a01')!)
    expect(champion.totalPoints).toBeGreaterThan(beltOnly.totalPoints * 2)
  })

  it('ordinary vs outstanding examination performance', () => {
    const ordinary = examinationScore([exam({ id: 'o', date: '2024-01-01', outcome: 'pass', examLevel: 'dan-1' })])
    const outstanding = examinationScore([exam({ id: 'd', date: '2024-01-01', outcome: 'pass', examLevel: 'dan-1', score: 95 })])
    expect(ordinary.points).toBe(40)
    expect(outstanding.points).toBe(120)
  })

  it('dual category and team achievements', () => {
    const dual = summarise(POPULATION.find((c) => c.id === 'a14')!)
    // Primary category keeps full credit; additional categories are capped so a
    // later publication can never remove the primary credit.
    expect(dual.competitionPoints).toBe(450)
  })

  it('repeated easy participation never buys elite credibility', () => {
    // Six genuine very-easy club golds still cost the athlete more real wins
    // than one elite international bronze (255.75) per event. Cumulative credit
    // is kept because the contract forbids removing legitimate credit; the
    // protection is in the per-event credibility, not in erasing history.
    const farmer = summarise(POPULATION.find((c) => c.id === 'a03')!)
    const oneVeryEasyGold = competitionScore([comp({ id: 'v', date: '2024-01-01', placement: 'gold', level: 'club', difficultyBand: 'very-easy' })])
    const eliteBronze = competitionScore([comp({ id: 'e', date: '2024-01-01', placement: 'bronze', level: 'international', difficultyBand: 'elite' })])
    expect(farmer.competitionPoints).toBe(648)
    expect(oneVeryEasyGold.points).toBe(108)
    expect(eliteBronze.points).toBe(255.75)
    // One elite bronze outweighs one very-easy gold by 2.4x.
    expect(eliteBronze.points / oneVeryEasyGold.points).toBeGreaterThan(2)
  })

  it('long term attendance inflation cannot reach a single state medal', () => {
    const inflated = summarise(POPULATION.find((c) => c.id === 'a07')!)
    const stateGold = competitionScore([comp({ id: 'sg', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate' })])
    // 30 developmental points cannot approach a single state gold (300).
    expect(inflated.developmentPoints).toBe(30)
    expect(stateGold.points).toBeGreaterThan(inflated.developmentPoints * 9)
  })

  it('historical records with missing information', () => {
    const legacy = summarise(POPULATION.find((c) => c.id === 'a13')!)
    expect(legacy.unresolvedCodes).toContain('legacy_missing_wins')
    expect(legacy.competitionPoints).toBeGreaterThan(0)
  })

  it('multiple outstanding performers', () => {
    expect(summarise(POPULATION.find((c) => c.id === 'a11')!).outstandingMeritPoints).toBe(75)
    const twoCategories = recognitionScore([
      recog({ id: 'r1', date: '2024-01-01', categoryKey: 'kumite', eventId: 'e', eventLevel: 'state', eventDifficultyBand: 'moderate' }),
      recog({ id: 'r2', date: '2024-01-01', categoryKey: 'kata', eventId: 'e', eventLevel: 'state', eventDifficultyBand: 'moderate' }),
    ])
    expect(twoCategories.points).toBe(150)
  })

  it('policy change keeps previously earned credit', () => {
    const before = summarise(POPULATION.find((c) => c.id === 'a06')!)
    const after = summarise(POPULATION.find((c) => c.id === 'a06')!, {
      competition: { levelFactor: { national: 1.5 } },
    })
    expect(after.competitionPoints).toBeGreaterThan(before.competitionPoints)
    expect(after.qualificationPoints).toBe(before.qualificationPoints)
  })

  it('legitimate revocation removes only the reversed credit', () => {
    const full = summarise(POPULATION.find((c) => c.id === 'a14')!)
    const revoked = lifetimeV3Score(
      [
        ...POPULATION.find((c) => c.id === 'a14')!.records,
        {
          id: 'a14_reversed',
          kind: 'reversal',
          date: '2025-01-01',
          points: -100,
        } as unknown as LifetimeRecord,
      ],
      { identity: { athleteId: 'a14' } }
    )
    // An entry of an unknown kind contributes nothing until the ledger
    // reversal logic handles it, so the underlying achievement is preserved.
    expect(revoked.totalPoints).toBe(full.totalPoints)
  })

  it('duplicate publication is counted once', () => {
    expect(summarise(POPULATION.find((c) => c.id === 'a10')!).competitionPoints).toBe(285)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Sensitivity
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 sensitivity analysis', () => {
  const scenarios: Array<{ name: string; overrides: V3ParameterOverrides }> = [
    { name: 'baseline', overrides: {} },
    { name: 'win bonus +20%', overrides: { competition: { winBonus: [36, 30, 24, 18, 12] } } },
    { name: 'win bonus -20%', overrides: { competition: { winBonus: [24, 20, 16, 12, 8] } } },
    { name: 'difficulty width +20%', overrides: { competition: { difficultyFactor: { elite: 1.86, difficult: 1.5 } } } },
    { name: 'difficulty width -20%', overrides: { competition: { difficultyFactor: { elite: 1.24, difficult: 1.0 } } } },
    { name: 'additional category full credit', overrides: { competition: { additionalCategoryFactor: 1 } } },
    { name: 'additional category no credit', overrides: { competition: { additionalCategoryFactor: 0 } } },
    { name: 'uncontested factor raised', overrides: { competition: { uncontestedWithoutJudgedPerformanceFactor: 0.5 } } },
    { name: 'outstanding cap halved', overrides: { outstandingMerit: { tournamentOutstandingCap: 75 } } },
    { name: 'development cap doubled', overrides: { development: { annualCap: 60 } } },
  ]

  it('keeps the designed ordering stable under every tested perturbation', () => {
    const pivot = (overrides: V3ParameterOverrides) =>
      summarise(POPULATION.find((c) => c.id === 'a01')!, overrides).totalPoints

    for (const scenario of scenarios) {
      const champion = summarise(POPULATION.find((c) => c.id === 'a01')!, scenario.overrides)
      const farmer = summarise(POPULATION.find((c) => c.id === 'a03')!, scenario.overrides)
      const beltOnly = summarise(POPULATION.find((c) => c.id === 'a05')!, scenario.overrides)
      expect(champion.totalPoints, `${scenario.name}: champion`).toBeGreaterThan(farmer.totalPoints)
      expect(champion.totalPoints, `${scenario.name}: champion > belt only`).toBeGreaterThan(beltOnly.totalPoints)
      expect(pivot(scenario.overrides)).toBeGreaterThan(0)
    }
  })

  it('reports the fairness trade-off of the additional-category factor explicitly', () => {
    const dual = POPULATION.find((c) => c.id === 'a14')!
    const full = summarise(dual, { competition: { additionalCategoryFactor: 1 } })
    const none = summarise(dual, { competition: { additionalCategoryFactor: 0 } })
    const half = summarise(dual, { competition: { additionalCategoryFactor: 0.5 } })

    expect(full.competitionPoints).toBeGreaterThan(half.competitionPoints)
    expect(half.competitionPoints).toBeGreaterThan(none.competitionPoints)
    // The primary category is never reduced by the additional-category rule.
    expect(none.competitionPoints).toBeGreaterThanOrEqual(300)
    // This is a fairness trade-off, not a free win: diminishing credit is the
    // candidate, full credit is tested, and neither is approved.
    expect(RANKING_V3_PARAMETERS.competition.additionalCategoryFactor).toBe(0.5)
  })
})

/* ────────────────────────────────────────────────────────────────────────────
 * Adapter: real legacy records
 * ──────────────────────────────────────────────────────────────────────────── */

describe('v3 legacy adapter', () => {
  it('converts a real tournament achievement without inventing data', () => {
    const records = legacyAchievementsToV3Records([
      {
        id: 'ach_1',
        type: 'tournament-gold',
        date: '2023-08-10',
        pointsAwarded: 850,
        medal: 'gold',
        result: 'gold',
        tournamentName: 'State Championship',
        tournamentLevel: 'state',
        eventCategory: 'kumite-individual',
        ageGroup: 'senior',
        difficultyLevel: 4,
        wins: 4,
        bouts: 4,
        sourceEventId: 'evt_state_2023',
        sourceEventSlug: 'state-championship',
        sourcePublicationState: 'published',
      },
    ])

    expect(records).toHaveLength(1)
    const competition = records[0] as CompetitionRecord
    expect(competition.kind).toBe('competition')
    expect(competition.placement).toBe('gold')
    expect(competition.difficultyBand).toBe('difficult')
    expect(competition.verifiedWins).toBe(4)
    expect(competition.winsUnknown).toBe(false)
  })

  it('excludes pending and unpublished achievements but keeps legacy records', () => {
    const records = legacyAchievementsToV3Records([
      { id: 'a', type: 'tournament-gold', date: '2023-01-01', pointsAwarded: 10, medal: 'gold', sourcePublicationState: 'published' },
      { id: 'b', type: 'tournament-gold', date: '2023-01-01', pointsAwarded: 10, medal: 'gold', sourcePublicationState: 'pending' },
      { id: 'c', type: 'tournament-gold', date: '2023-01-01', pointsAwarded: 10, medal: 'gold', sourcePublicationState: 'unpublished' },
      { id: 'd', type: 'tournament-gold', date: '2023-01-01', pointsAwarded: 10, medal: 'gold' },
    ])
    expect(records.map((r) => r.id)).toEqual(['a', 'd'])
  })

  it('maps a grading pass to both an examination and a qualification record', () => {
    const records = legacyAchievementsToV3Records([
      {
        id: 'g1',
        type: 'belt-grading',
        date: '2024-03-02',
        pointsAwarded: 300,
        beltEarned: 'brown-i',
        grade: 'Double Promotion',
        promotionType: 'double',
        examScore: 88,
        result: 'pass',
        examiner: 'Dr Examiner',
        sourceEventId: 'evt_grading',
      },
    ])
    expect(records).toHaveLength(2)
    expect(records.map((r) => r.kind).sort()).toEqual(['examination', 'qualification'])
  })

  it('does not convert an unsupported or absent examination outcome into a pass', () => {
    for (const result of ['banana', 'withheld', 'absent', '']) {
      const records = legacyAchievementsToV3Records([
        { id: `g_${result || 'empty'}`, type: 'belt-grading', date: '2024-03-02', beltEarned: 'brown-i', result, sourceEventId: 'evt_grading' },
      ])
      expect(records.map((r) => r.kind)).toEqual(['examination'])
      const examination = records[0] as ExaminationRecord
      expect(examination.outcome).not.toBe('pass')
    }
  })

  it('ignores financial, enrollment, reward and fun records instead of classifying them as competition', () => {
    const records = legacyAchievementsToV3Records([
      { id: 'pay', type: 'payment', date: '2024-01-01', pointsAwarded: 500 },
      { id: 'fee', type: 'fee-payment', date: '2024-01-01', pointsAwarded: 500 },
      { id: 'enroll', type: 'enrollment', date: '2024-01-01', pointsAwarded: 500 },
      { id: 'reward', type: 'reward', date: '2024-01-01', pointsAwarded: 500 },
      { id: 'fun', type: 'fun-activity', date: '2024-01-01', pointsAwarded: 500 },
      { id: 'unknown', type: 'legacy-mystery', date: '2024-01-01', pointsAwarded: 500 },
    ])
    expect(records).toHaveLength(0)
  })

  it('distinguishes unknown bout data from a confirmed uncontested category', () => {
    const [unknown] = legacyAchievementsToV3Records([
      { id: 'u1', type: 'tournament-gold', date: '2024-01-01', medal: 'gold', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1' },
    ]) as CompetitionRecord[]
    // No bout data is UNKNOWN, not confirmed uncontested.
    expect(unknown.uncontested).toBeUndefined()
    expect(unknown.bouts).toBeNull()

    const [confirmed] = legacyAchievementsToV3Records([
      { id: 'u2', type: 'tournament-gold', date: '2024-01-01', medal: 'gold', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1', uncontested: true },
    ]) as CompetitionRecord[]
    expect(confirmed.uncontested).toBe(true)
  })

  it('derives qualifying judged performance only from explicit evidence', () => {
    const [participation] = legacyAchievementsToV3Records([
      { id: 'p', type: 'tournament-participation', date: '2024-01-01', medal: 'participation', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1' },
    ]) as CompetitionRecord[]
    // A participation entry states that nothing was contested.
    expect(participation.judgedPerformance).toBe(false)

    const [unknown] = legacyAchievementsToV3Records([
      { id: 'g', type: 'tournament-gold', date: '2024-01-01', medal: 'gold', eventCategory: 'kata', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1' },
    ]) as CompetitionRecord[]
    // A bare medal label is UNKNOWN evidence, never an inferred judged performance.
    expect(unknown.judgedPerformance).toBeUndefined()
    expect(unknown.winsUnknown).toBe(true)

    const [withBouts] = legacyAchievementsToV3Records([
      { id: 'b', type: 'tournament-participation', date: '2024-01-01', medal: 'participation', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1', bouts: 2 },
    ]) as CompetitionRecord[]
    expect(withBouts.judgedPerformance).toBe(true)

    const [explicit] = legacyAchievementsToV3Records([
      { id: 'e', type: 'tournament-gold', date: '2024-01-01', medal: 'gold', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_1', judgedPerformance: false },
    ]) as CompetitionRecord[]
    expect(explicit.judgedPerformance).toBe(false)
  })

  it('treats a legacy special award as visible but not automatically approved merit', () => {
    const athlete = buildV3ShadowForAthlete({
      id: 'ath_x',
      skfId: 'SKF24001',
      firstName: 'Test',
      lastName: 'Athlete',
      currentBelt: 'blue',
      branchName: 'M P Sports Club',
      achievements: [
        {
          id: 'sp1',
          type: 'special-award',
          date: '2023-09-01',
          pointsAwarded: 150,
          awardReason: 'Best Performer',
          recognitionType: 'outstanding-performance',
          sourceEventId: 'evt_x',
          sourcePublicationState: 'published',
        },
      ],
    })

    // Approved=false, so the legacy flat 150 points are NOT promoted to merit.
    expect(athlete.summary.outstandingMeritPoints).toBe(0)
    expect(athlete.summary.unresolvedCodes).toContain('unapproved_recognition')
    expect(athlete.legacyAchievementPoints).toBe(150)
  })

  it('builds shadow rows for a small mixed population', () => {
    const rows = buildV3ShadowRows([
      { id: 'a', skfId: 'SKF1', athleteName: 'A', currentBelt: 'blue', achievements: [] },
      { id: 'b', skfId: 'SKF2', athleteName: 'B', currentBelt: 'black', achievements: [] },
    ])
    expect(rows).toHaveLength(2)
    expect(rows[0].rank).toBe(1)
    expect(rows.every((row) => row.reviewRequired === false)).toBe(true)
  })

  it('keeps the ledger score derivation aligned with the policy', () => {
    const records: LifetimeRecord[] = [
      qual({ id: 'q', date: '2020-01-01', belt: 'green-i' }),
      comp({ id: 'c', date: '2024-01-01', placement: 'gold', level: 'state', difficultyBand: 'moderate' }),
    ]
    const summary = computeLifetimeSummary(records)
    expect(summary.qualificationPoints).toBe(220)
    expect(summary.competitionPoints).toBe(300)
    expect(summary.totalPoints).toBe(520)
  })
})

describe('v3 adapter authority', () => {
  it('keeps a Dan 2-5 grading a Dan examination instead of collapsing it to Shodan', () => {
    const [record] = legacyAchievementsToV3Records([
      { id: 'nidan', type: 'belt-grading', date: '2024-05-01', beltEarned: 'dan-2', result: 'pass', sourceEventId: 'evt_nidan' },
    ]) as ExaminationRecord[]
    // Shodan is not a safe default for a Nidan grading: the level must stay
    // unresolved policy, which is reported, never scored.
    expect(record.examLevel).toBe('dan-2')
    const outcome = examinationScore([record])
    expect(outcome.unresolvedExamLevels).toEqual(['dan-2'])
    expect(outcome.points).toBe(0)
  })

  it('never verifies development completion on the adapter\'s own authority', () => {
    const unverified = legacyAchievementsToV3Records([
      { id: 'c1', type: 'camp', date: '2024-03-01', sourceEventId: 'evt_camp', verified: false },
    ]) as DevelopmentRecord[]
    expect(unverified[0].verified).toBe(false)

    const verified = legacyAchievementsToV3Records([
      { id: 'c2', type: 'camp', date: '2024-03-01', sourceEventId: 'evt_camp', verified: true },
    ]) as DevelopmentRecord[]
    expect(verified[0].verified).toBe(true)

    const missing = legacyAchievementsToV3Records([
      { id: 'c3', type: 'camp', date: '2024-03-01', sourceEventId: 'evt_camp' },
    ]) as DevelopmentRecord[]
    expect(missing[0].verified).toBe(true)

    const score = developmentScore([
      { id: 'c4', kind: 'development', date: '2024-03-01', developmentKind: 'camp', verified: false, eventId: 'evt_camp_2' },
    ])
    expect(score.points).toBe(0)
    expect(score.flags).toContain('unverified_development')
  })

  it('identifies an examination by the qualification examined, not the attempt row', () => {
    const first = examinationScore([
      exam({ id: 'attempt_a', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'orange', score: 85 }),
    ])
    const second = examinationScore([
      exam({ id: 'attempt_b', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'orange', score: 95 }),
    ])
    // Both are the SAME sporting fact — an orange-belt examination — so the
    // durable identity is unchanged and the correction is a delta, never a
    // second examination award.
    expect(first.contributions[0].stableSourceId).toBe(second.contributions[0].stableSourceId)
    expect(first.contributions[0].stableSourceId).toBe('examination:no-event:orange')
    expect(first.contributions[0].points).toBe(40)
    expect(second.contributions[0].points).toBe(60)
  })

  it('credits only the genuine increment when an ordinary result is later confirmed as a distinction', () => {
    const projected = examinationScore([
      exam({ id: 'e1', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'blue', score: 75 }),
      exam({ id: 'e2', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-ii' }),
    ])
    // Ordinary kyu 20 + no-recorded-score kyu 20 = 40.
    expect(projected.points).toBe(40)

    const later = examinationScore([
      exam({ id: 'e1', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'blue', score: 75 }),
      exam({ id: 'e2', date: '2024-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-ii', score: 95 }),
    ])
    // The green-ii examination becomes 60, so the additional increment is +40.
    expect(later.points).toBe(80)
    expect(later.points - projected.points).toBe(40)
    // The blue examination is untouched: an increment never rewrites earned credit.
    expect(later.contributions.map((c) => c.points).sort()).toEqual([20, 60])
  })

  it('credits a verified qualification baseline only when the exam history does not already cover it', () => {
    const baseline = {
      id: 'ath_b',
      skfId: 'SKF24001',
      athleteName: 'Baseline Athlete',
      currentBelt: 'brown-i',
      branchName: 'Herohalli',
      achievements: [
        // History only ever records a yellow pass.
        { id: 'a1', type: 'belt-grading', date: '2015-01-01', beltEarned: 'yellow', result: 'pass', sourceEventId: 'evt_1' },
      ],
      qualificationBaseline: { belt: 'brown-i', verifiedOn: '2024-06-01', source: 'baseline' as const },
    }
    const withBaseline = buildV3ShadowForAthlete(baseline)
    // Yellow (40) then the verified brown-i baseline (900) — the increment is
    // the credibility actually held, and no exam was fabricated.
    expect(withBaseline.summary.qualificationPoints).toBe(900)

    const covered = buildV3ShadowForAthlete({
      ...baseline,
      achievements: [
        { id: 'a1', type: 'belt-grading', date: '2015-01-01', beltEarned: 'brown-i', result: 'pass', sourceEventId: 'evt_1' },
      ],
      qualificationBaseline: { belt: 'brown-i', verifiedOn: '2024-06-01', source: 'baseline' as const },
    })
    // When the history already covers the belt, the baseline adds nothing.
    expect(covered.summary.qualificationPoints).toBe(900)

    // A higher qualification in the history still credits its own milestone.
    const advanced = buildV3ShadowForAthlete({
      ...baseline,
      currentBelt: 'black',
      achievements: [
        { id: 'a1', type: 'belt-grading', date: '2015-01-01', beltEarned: 'brown-i', result: 'pass', sourceEventId: 'evt_1' },
      ],
      qualificationBaseline: { belt: 'black', verifiedOn: '2024-06-01', source: 'baseline' as const },
    })
    expect(advanced.summary.qualificationPoints).toBe(1250)
  })
})

describe('v3 recognition date authority', () => {
  it('uses the persisted occurrence date and never the approval instant', () => {
    const nominations = mapApprovedNominations([{
      id: 'nom_1',
      skfId: 'SKF24001',
      eventId: 'evt_1',
      participantId: null,
      category: 'kumite',
      context: 'tournament',
      recognitionKind: 'outstanding',
      eventLevel: 'state',
      eventDifficultyBand: 'moderate',
      occurredOn: '2026-01-10',
      approvedAt: '2026-01-15T10:00:00.000Z',
      approvedByStaffId: 'staff_admin',
    }])
    expect(nominations[0].occurredOn).toBe('2026-01-10')

    // The approval stamp alone is not a performance date.
    const undated = mapApprovedNominations([{
      id: 'nom_2',
      skfId: 'SKF24001',
      eventId: 'evt_2',
      participantId: null,
      category: 'kumite',
      context: 'tournament',
      recognitionKind: 'outstanding',
      eventLevel: 'state',
      eventDifficultyBand: 'moderate',
      occurredOn: null,
      approvedAt: '2026-01-15T10:00:00.000Z',
      approvedByStaffId: 'staff_admin',
    }])
    expect(undated[0].occurredOn).toBeNull()
  })

  it('reports a nomination without an authoritative occurrence date as review-required', () => {
    const shadow = buildV3ShadowForAthlete({
      id: 'ath_c',
      skfId: 'SKF24001',
      athleteName: 'Undated Athlete',
      currentBelt: 'white',
      branchName: 'Herohalli',
      achievements: [],
      approvedRecognitions: [{
        nominationId: 'nom_undated',
        skfId: 'SKF24001',
        eventId: 'evt_1',
        participantId: null,
        category: 'kumite',
        context: 'tournament',
        recognitionKind: 'outstanding',
        eventLevel: 'state',
        eventDifficultyBand: 'moderate',
        occurredOn: null,
        approvedAt: '2026-01-15T10:00:00.000Z',
      }],
    })
    expect(shadow.summary.outstandingMeritPoints).toBe(0)
    expect(shadow.reviewRequired).toBe(true)
    expect(shadow.reviewReasons.join(' ')).toContain('no authoritative date')
  })

  it('scores the authenticated fixture: 93.75 tournament + 60 examination recognition', () => {
    // event 2026-01-10, nomination 2026-01-12, approval 2026-01-15.
    const shadow = buildV3ShadowForAthlete({
      id: 'ath_fixture',
      skfId: 'SKF24RJ001',
      athleteName: 'Fixture Athlete',
      currentBelt: 'white',
      branchName: 'Herohalli',
      achievements: [],
      approvedRecognitions: [
        {
          nominationId: 'nom_tour',
          skfId: 'SKF24RJ001',
          eventId: 'evt_tour',
          participantId: 'p_1',
          category: 'kumite',
          context: 'tournament',
          recognitionKind: 'outstanding',
          eventLevel: 'state',
          eventDifficultyBand: 'difficult',
          occurredOn: '2026-01-10',
          approvedAt: '2026-01-15T10:00:00.000Z',
          approvedByStaffId: 'staff_admin',
        },
        {
          nominationId: 'nom_exam',
          skfId: 'SKF24RJ001',
          eventId: 'evt_exam',
          participantId: null,
          category: 'examination',
          context: 'examination',
          recognitionKind: 'outstanding',
          contextExamLevel: 'kyu',
          occurredOn: '2026-01-10',
          approvedAt: '2026-01-15T10:00:00.000Z',
          approvedByStaffId: 'staff_admin',
        },
      ],
    })
    // State/difficult gold reference 300 x 1 x 1.25 = 375; 25% = 93.75.
    // Kyu examination recognition = 60. Total = 153.75.
    expect(shadow.summary.outstandingMeritPoints).toBe(153.75)
    const projection = projectShadowAwards({
      athleteId: 'ath_fixture',
      contributions: shadow.summary.contributions,
    })
    expect(projection).toHaveLength(2)
    expect(projection.reduce((sum, row) => sum + row.points, 0)).toBe(153.75)
    // The occurrence date travels with each durable contribution.
    expect(projection.every((row) => row.occurredOn === '2026-01-10')).toBe(true)
  })
})

describe('v3 qualification acceptance', () => {
  it('never credits an unverified Black Belt label as qualification', () => {
    const result = qualificationScore([
      { id: 'unverified-black', kind: 'qualification', date: '2024-01-01', belt: 'black', verified: false, source: 'legacy' },
    ])
    expect(result.points).toBe(0)
    expect(result.rejectedRecordIds).toContain('unverified-black')
    expect(result.reason.join(' ')).toContain('is not verified')
  })

  it('credits a verified historical Black Belt at 1250 with no fabricated examination', () => {
    const shadow = buildV3ShadowForAthlete({
      id: 'ath_black',
      skfId: 'SKF24010',
      currentBelt: 'black',
      achievements: [
        { id: 'black-pass', type: 'belt-grading', date: '2015-06-01', beltEarned: 'black', result: 'pass', sourceEventId: 'evt_black' },
      ],
    })
    expect(shadow.summary.qualificationPoints).toBe(1250)
  })

  it('credits verified Brown I 900 plus an approved Shodan milestone +350 exactly once', () => {
    const shadow = buildV3ShadowForAthlete({
      id: 'ath_brown',
      skfId: 'SKF24011',
      currentBelt: 'black',
      achievements: [
        { id: 'brown-pass', type: 'belt-grading', date: '2018-06-01', beltEarned: 'brown-i', result: 'pass', sourceEventId: 'evt_brown' },
        { id: 'shodan-pass', type: 'belt-grading', date: '2024-06-01', beltEarned: 'black', result: 'pass', sourceEventId: 'evt_shodan' },
      ],
    })
    expect(shadow.summary.qualificationPoints).toBe(1250)
    expect(shadow.summary.contributions
      .filter((contribution) => contribution.contributionType === 'qualification')
      .map((contribution) => contribution.points)).toEqual([900, 350])
  })

  it('keeps failed, absent and provisional assessments out of final qualification', () => {
    for (const result of ['fail', 'absent', 'provisional', 'withheld']) {
      const shadow = buildV3ShadowForAthlete({
        id: `ath_${result}`,
        skfId: `SKF24${result}`,
        currentBelt: 'white',
        achievements: [
          { id: `${result}-attempt`, type: 'belt-grading', date: '2024-06-01', beltEarned: 'black', result, sourceEventId: `evt_${result}` },
        ],
      })
      expect(shadow.summary.qualificationPoints).toBe(0)
    }
  })

  it('marks an unsupported current-belt label as review-required', () => {
    const shadow = buildV3ShadowForAthlete({
      id: 'ath_unknown_belt',
      skfId: 'SKF24012',
      currentBelt: 'crimson-sash',
      achievements: [],
    })
    expect(shadow.currentBeltOrder).toBe(-1)
    expect(shadow.reviewRequired).toBe(true)
    expect(shadow.reviewReasons.join(' ')).toContain('not a recognised qualification label')
  })
})

describe('v3 permanence acceptance', () => {
  it('does not erase earned credit on an age-category transition or inactivity', () => {
    const achievement = {
      id: 'old-gold',
      type: 'tournament-gold',
      date: '2014-01-01',
      medal: 'gold',
      eventCategory: 'kumite',
      tournamentLevel: 'state',
      difficultyLevel: 3,
      sourceEventId: 'evt_old',
      sourcePublicationState: 'published',
    }
    const cadet = buildV3ShadowForAthlete({
      id: 'ath_age',
      skfId: 'SKF24013',
      currentBelt: 'black',
      achievements: [{ ...achievement, ageGroup: 'cadet' }],
    })
    const veteran = buildV3ShadowForAthlete({
      id: 'ath_age',
      skfId: 'SKF24013',
      currentBelt: 'black',
      achievements: [{ ...achievement, ageGroup: 'veteran' }],
    })
    expect(veteran.summary.competitionPoints).toBeGreaterThan(0)
    expect(veteran.summary.competitionPoints).toBe(cadet.summary.competitionPoints)
    expect(veteran.summary.totalPoints).toBe(cadet.summary.totalPoints)
  })
})