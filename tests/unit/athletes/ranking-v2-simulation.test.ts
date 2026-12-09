import { describe, expect, it } from 'vitest'

import {
  RANKING_POLICY_VERSION,
  RANKING_V2_1_PARAMETERS,
  compareLifetimeRanking,
  examScore,
  lifetimeScoreFromAchievements,
  recognitionScore,
  tournamentScore,
  toLifetimeRankingComparable,
  type CampSeminarAchievement,
  type CampSeminarKind,
  type ExamAchievement,
  type LifetimeAchievement,
  type RankingParameterOverrides,
  type RecognitionAchievement,
  type TournamentAchievement,
} from '@/lib/ranking/lifetime-score'

/**
 * v2.1-candidate simulation.
 *
 * RECOMMENDATION ONLY. These tests execute the candidate formula and print
 * reproducible evidence. They do not activate the policy anywhere.
 */

type TournamentSeed = Omit<TournamentAchievement, 'kind'>
type ExamSeed = Omit<ExamAchievement, 'kind'>
type RecognitionSeed = Omit<RecognitionAchievement, 'kind'>
type CampSeed = Omit<CampSeminarAchievement, 'kind'> & { kind?: CampSeminarKind }

function tournament(seed: TournamentSeed): TournamentAchievement {
  return { kind: 'tournament', ...seed }
}

function exam(seed: ExamSeed): ExamAchievement {
  return { kind: 'exam', ...seed }
}

function recognition(seed: RecognitionSeed): RecognitionAchievement {
  return { kind: 'recognition', ...seed }
}

function camp(seed: CampSeed): CampSeminarAchievement {
  return { kind: 'camp', ...seed }
}

function total(achievements: LifetimeAchievement[], overrides?: RankingParameterOverrides): number {
  return lifetimeScoreFromAchievements(achievements, { parameters: overrides }).totalPoints
}

function fmt(value: number): string {
  return Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2)
}

function logTable(title: string, headers: string[], rows: string[][]) {
  const lines = [
    '',
    `### ${title}`,
    '',
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
    '',
  ]
  console.info(lines.join('\n'))
}

const DATE = '2026-06-01'

describe('ranking v2.1 candidate simulation', () => {
  it('exports the candidate policy version and a single parameter object', () => {
    expect(RANKING_POLICY_VERSION).toBe('v2.1-candidate')
    expect(RANKING_V2_1_PARAMETERS.tournament.placementBase.gold).toBe(100)
    expect(RANKING_V2_1_PARAMETERS.tournament.winBonus.unit).toBe(18)
    expect(RANKING_V2_1_PARAMETERS.exam.blackBeltDan1Pass).toBe(400)
    expect(RANKING_V2_1_PARAMETERS.campSeminar.annualCap).toBe(30)
  })

  it('prints the exact scenario table', () => {
    const introDistrictGold = lifetimeScoreFromAchievements([
      tournament({
        id: 't-district-dev-gold',
        date: DATE,
        placement: 'gold',
        level: 'district',
        difficultyBand: 'developmental',
        bouts: 1,
      }),
    ])

    const eliteNationalBronze = lifetimeScoreFromAchievements([
      tournament({
        id: 't-national-elite-bronze',
        date: DATE,
        placement: 'bronze',
        level: 'national',
        difficultyBand: 'elite',
        verifiedWins: 2,
        bouts: 3,
      }),
    ])

    const stateSilverUncontested = lifetimeScoreFromAchievements([
      tournament({
        id: 't-state-silver-0',
        date: DATE,
        placement: 'silver',
        level: 'state',
        difficultyBand: 'standard',
        verifiedWins: 0,
        bouts: 2,
      }),
    ])

    const stateSilverWithWins = lifetimeScoreFromAchievements([
      tournament({
        id: 't-state-silver-3',
        date: DATE,
        placement: 'silver',
        level: 'state',
        difficultyBand: 'standard',
        verifiedWins: 3,
        bouts: 3,
      }),
    ])

    const routineChampion = lifetimeScoreFromAchievements([
      tournament({
        id: 't-routine-state-gold',
        date: DATE,
        placement: 'gold',
        level: 'state',
        difficultyBand: 'standard',
        verifiedWins: 0,
        bouts: 2,
      }),
    ])

    const breakthrough = lifetimeScoreFromAchievements([
      tournament({
        id: 't-breakthrough-bronze',
        date: DATE,
        placement: 'bronze',
        level: 'state',
        difficultyBand: 'elite',
        verifiedWins: 5,
        bouts: 5,
      }),
      recognition({
        id: 'r-breakthrough',
        date: DATE,
        recognitionType: 'outstanding-performance',
        criteria: ['unseeded-breakthrough'],
        eventKey: 'state-elite-2026',
        eventLevel: 'state',
        eventDifficultyBand: 'elite',
      }),
    ])

    const ordinaryKyu = lifetimeScoreFromAchievements([
      exam({ id: 'e-kyu-ordinary', date: DATE, outcome: 'pass', examLevel: 'kyu', beltLevel: 'yellow' }),
    ])

    const excellentKyu = lifetimeScoreFromAchievements([
      exam({
        id: 'e-kyu-distinction',
        date: DATE,
        outcome: 'pass',
        examLevel: 'kyu',
        beltLevel: 'yellow',
        score: 95,
      }),
    ])

    const blackBelt = lifetimeScoreFromAchievements([
      exam({ id: 'e-black', date: DATE, outcome: 'pass', examLevel: 'dan-1', beltLevel: 'black' }),
    ])

    const fiveKyus = lifetimeScoreFromAchievements([
      exam({ id: 'e-kyu-1', date: '2025-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'yellow' }),
      exam({ id: 'e-kyu-2', date: '2025-03-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'orange' }),
      exam({ id: 'e-kyu-3', date: '2025-05-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-ii' }),
      exam({ id: 'e-kyu-4', date: '2025-07-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-i' }),
      exam({ id: 'e-kyu-5', date: '2025-09-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'blue' }),
    ])

    const threeNationalGolds = lifetimeScoreFromAchievements([
      tournament({ id: 't-nat-gold-1', date: '2024-06-01', placement: 'gold', level: 'national', difficultyBand: 'strong' }),
      tournament({ id: 't-nat-gold-2', date: '2025-06-01', placement: 'gold', level: 'national', difficultyBand: 'strong' }),
      tournament({ id: 't-nat-gold-3', date: '2026-06-01', placement: 'gold', level: 'national', difficultyBand: 'strong' }),
    ])

    const tenDistrictGolds = lifetimeScoreFromAchievements(
      Array.from({ length: 10 }, (_, index) =>
        tournament({
          id: `t-district-gold-${index}`,
          date: `2026-${String((index % 9) + 1).padStart(2, '0')}-10`,
          placement: 'gold',
          level: 'district',
          difficultyBand: 'developmental',
          bouts: 1,
        })
      )
    )

    const threeGenuineNationalRuns = lifetimeScoreFromAchievements(
      Array.from({ length: 3 }, (_, index) =>
        tournament({
          id: `t-genuine-national-${index}`,
          date: `202${4 + index}-06-01`,
          placement: 'gold',
          level: 'national',
          difficultyBand: 'strong',
          verifiedWins: 2,
          bouts: 2,
        })
      )
    )

    const outstandingRecipients = ['recipient-1', 'recipient-2', 'recipient-3'].map((athleteId) =>
      lifetimeScoreFromAchievements([
        recognition({
          id: `r-outstanding-${athleteId}`,
          date: DATE,
          athleteId,
          recognitionType: 'outstanding-performance',
          criteria: ['unseeded-breakthrough'],
          eventKey: 'state-strong-2026',
          eventLevel: 'state',
          eventDifficultyBand: 'strong',
        }),
      ])
    )

    const outstandingSameAthleteTwice = lifetimeScoreFromAchievements([
      recognition({
        id: 'r-outstanding-a',
        date: DATE,
        recognitionType: 'outstanding-performance',
        criteria: ['unseeded-breakthrough'],
        eventKey: 'state-strong-2026',
        eventLevel: 'state',
        eventDifficultyBand: 'strong',
      }),
      recognition({
        id: 'r-outstanding-b',
        date: DATE,
        recognitionType: 'outstanding-performance',
        criteria: ['seeded-upset'],
        eventKey: 'state-strong-2026',
        eventLevel: 'state',
        eventDifficultyBand: 'strong',
      }),
    ])

    const technicalRecognition = lifetimeScoreFromAchievements([
      recognition({
        id: 'r-technical',
        date: DATE,
        recognitionType: 'technical',
        eventKey: 'state-strong-2026',
        eventLevel: 'state',
        eventDifficultyBand: 'strong',
      }),
    ])

    const outstandingNoCriterion = lifetimeScoreFromAchievements([
      recognition({
        id: 'r-no-criterion',
        date: DATE,
        recognitionType: 'outstanding-performance',
        criteria: [],
        eventKey: 'state-strong-2026',
        eventLevel: 'state',
        eventDifficultyBand: 'strong',
      }),
    ])

    const tenCamps = lifetimeScoreFromAchievements(
      Array.from({ length: 10 }, (_, index) =>
        camp({ id: `camp-${index}`, date: '2026-07-01', kind: 'camp' })
      )
    )

    const funEvent = lifetimeScoreFromAchievements([
      camp({ id: 'fun-1', date: DATE, kind: 'fun' }),
    ])

    const participationNoBout = lifetimeScoreFromAchievements([
      tournament({
        id: 't-part-no-bout',
        date: DATE,
        placement: 'participation',
        level: 'district',
        difficultyBand: 'standard',
        bouts: 0,
      }),
    ])

    const participationOneBout = lifetimeScoreFromAchievements([
      tournament({
        id: 't-part-one-bout',
        date: DATE,
        placement: 'participation',
        level: 'district',
        difficultyBand: 'standard',
        verifiedWins: 0,
        bouts: 1,
      }),
    ])

    const feesShopRewards = lifetimeScoreFromAchievements([
      camp({ id: 'fee-1', date: DATE, kind: 'fee' }),
      camp({ id: 'shop-1', date: DATE, kind: 'shop' }),
      camp({ id: 'reward-1', date: DATE, kind: 'reward' }),
    ])

    const duplicateAchievement = lifetimeScoreFromAchievements([
      tournament({ id: 't-duplicate', date: DATE, placement: 'gold', level: 'national', difficultyBand: 'strong' }),
      tournament({ id: 't-duplicate', date: DATE, placement: 'gold', level: 'national', difficultyBand: 'strong' }),
    ])

    const unverifiedWins = lifetimeScoreFromAchievements([
      tournament({
        id: 't-unverified',
        date: DATE,
        placement: 'silver',
        level: 'state',
        difficultyBand: 'standard',
        bouts: 3,
      }),
    ])

    const rows: string[][] = [
      ['Introductory district gold (developmental, no wins)', fmt(introDistrictGold.totalPoints), 'placement only'],
      ['Elite national bronze (+2 verified wins)', fmt(eliteNationalBronze.totalPoints), 'higher level beats lower-level gold'],
      ['State silver, uncontested (0 wins)', fmt(stateSilverUncontested.totalPoints), 'placement only'],
      ['State silver, 3 verified wins', fmt(stateSilverWithWins.totalPoints), 'wins materially matter'],
      ['Routine expected champion: state gold, 0 wins', fmt(routineChampion.totalPoints), 'placement only'],
      ['Extraordinary breakthrough: state elite bronze, 5 wins, outstanding', fmt(breakthrough.totalPoints), 'underdog run can beat routine gold'],
      ['Ordinary Kyu pass', fmt(ordinaryKyu.totalPoints), 'recorded pass only'],
      ['Excellent Kyu pass (score 95)', fmt(excellentKyu.totalPoints), 'quality distinguished only when recorded'],
      ['Black Belt / Dan 1 milestone', fmt(blackBelt.totalPoints), 'substantial, once'],
      ['Five Kyu passes', fmt(fiveKyus.totalPoints), 'below one Black Belt milestone'],
      ['Three national strong golds', fmt(threeNationalGolds.totalPoints), 'repeated genuine excellence'],
      ['Ten district developmental golds', fmt(tenDistrictGolds.totalPoints), 'easy-event volume'],
      ['Three national strong golds, 2 wins each', fmt(threeGenuineNationalRuns.totalPoints), 'genuine performance'],
      ['Outstanding performance, state strong (each recipient)', fmt(outstandingRecipients[0].totalPoints), `${outstandingRecipients.length} recipients allowed`],
      ['Same athlete, two outstanding awards, same event', fmt(outstandingSameAthleteTwice.totalPoints), 'one per athlete per event'],
      ['Technical recognition, state strong', fmt(technicalRecognition.totalPoints), 'separate from outstanding'],
      ['Outstanding without an approved criterion', fmt(outstandingNoCriterion.totalPoints), 'criterion required'],
      ['Ten camps in one calendar year', fmt(tenCamps.totalPoints), 'annual cap 30'],
      ['Fun event', fmt(funEvent.totalPoints), 'never scores'],
      ['District participation, no bout', fmt(participationNoBout.totalPoints), 'no bout = 0'],
      ['District participation, one bout', fmt(participationOneBout.totalPoints), 'participation with a bout'],
      ['Fees + shop + reward redemption', fmt(feesShopRewards.totalPoints), 'never score'],
      ['Duplicate achievement identity (same id twice)', fmt(duplicateAchievement.totalPoints), 'counted once'],
      ['State silver, bouts recorded but wins unverified', fmt(unverifiedWins.totalPoints), 'unverified wins do not score'],
    ]

    logTable('v2.1-candidate scenario results', ['Scenario', 'Points', 'Note'], rows)

    // Ordering properties
    expect(eliteNationalBronze.totalPoints).toBeGreaterThan(introDistrictGold.totalPoints)
    expect(stateSilverWithWins.totalPoints).toBeGreaterThan(stateSilverUncontested.totalPoints)
    expect(breakthrough.totalPoints).toBeGreaterThan(routineChampion.totalPoints)
    expect(excellentKyu.totalPoints).toBeGreaterThan(ordinaryKyu.totalPoints)
    expect(blackBelt.totalPoints).toBeGreaterThan(ordinaryKyu.totalPoints)
    expect(blackBelt.totalPoints).toBeLessThan(threeNationalGolds.totalPoints)
    expect(blackBelt.totalPoints).toBeLessThan(fiveKyus.totalPoints * 2)
    expect(threeGenuineNationalRuns.totalPoints).toBeGreaterThan(tenDistrictGolds.totalPoints)
    expect(technicalRecognition.totalPoints).toBeGreaterThan(0)
    expect(technicalRecognition.totalPoints).toBeLessThan(outstandingRecipients[0].totalPoints)
    expect(outstandingNoCriterion.totalPoints).toBe(0)
    expect(participationNoBout.totalPoints).toBe(0)
    expect(participationOneBout.totalPoints).toBeGreaterThan(0)
    expect(feesShopRewards.totalPoints).toBe(0)
    expect(funEvent.totalPoints).toBe(0)
    expect(duplicateAchievement.totalPoints).toBe(
      total([tournament({ id: 't-single', date: DATE, placement: 'gold', level: 'national', difficultyBand: 'strong' })])
    )
    expect(duplicateAchievement.countedAchievementIds).toHaveLength(1)
    expect(duplicateAchievement.duplicateAchievementIds).toEqual(['t-duplicate'])
    expect(unverifiedWins.totalPoints).toBe(total([
      tournament({ id: 't-unverified-control', date: DATE, placement: 'silver', level: 'state', difficultyBand: 'standard' }),
    ]))
    expect(tenCamps.campSeminarPointsByYear['2026']).toBe(30)
    expect(tenCamps.totalPoints).toBe(30)
    expect(outstandingSameAthleteTwice.totalPoints).toBe(outstandingRecipients[0].totalPoints)
    expect(outstandingRecipients.every((entry) => entry.totalPoints === 115)).toBe(true)
    expect(new Set(outstandingRecipients.map((entry) => entry.totalPoints)).size).toBe(1)

    // Direct function checks (the public API is not only the aggregator).
    expect(tournamentScore(tournament({
      id: 't-direct',
      date: DATE,
      placement: 'gold',
      level: 'state',
      difficultyBand: 'standard',
    }))).toBe(400)
    expect(examScore(exam({ id: 'e-direct', date: DATE, outcome: 'pass', examLevel: 'kyu' }))).toBe(60)
    expect(recognitionScore(recognition({
      id: 'r-direct',
      date: DATE,
      recognitionType: 'outstanding-performance',
      criteria: ['seeded-upset'],
      eventLevel: 'state',
      eventDifficultyBand: 'strong',
    }))).toBe(115)
  })

  it('keeps Black Belt below repeated genuine competitive excellence', () => {
    const black = total([
      exam({ id: 'e-black', date: DATE, outcome: 'pass', examLevel: 'dan-1', beltLevel: 'black' }),
    ])
    const oneKyu = total([
      exam({ id: 'e-kyu', date: DATE, outcome: 'pass', examLevel: 'kyu', beltLevel: 'yellow' }),
    ])
    const fiveNationalGolds = total(
      Array.from({ length: 5 }, (_, index) =>
        tournament({
          id: `t-nat-${index}`,
          date: `202${2 + index}-06-01`,
          placement: 'gold',
          level: 'national',
          difficultyBand: 'strong',
        })
      )
    )

    expect(black).toBeGreaterThan(oneKyu)
    expect(black).toBeLessThan(fiveNationalGolds)
    expect(black).toBe(400)
    expect(oneKyu).toBe(60)
  })

  it('reserves Dan 2-5 without inventing a value and documents the gap', () => {
    const dan2 = total([
      exam({ id: 'e-dan2', date: DATE, outcome: 'pass', examLevel: 'dan-2', beltLevel: 'dan-2' }),
    ])
    const dan5 = total([
      exam({ id: 'e-dan5', date: DATE, outcome: 'pass', examLevel: 'dan-5', beltLevel: 'dan-5' }),
    ])
    const summary = lifetimeScoreFromAchievements([
      exam({ id: 'e-dan2', date: DATE, outcome: 'pass', examLevel: 'dan-2', beltLevel: 'dan-2' }),
    ])

    expect(dan2).toBe(0)
    expect(dan5).toBe(0)
    expect(summary.reservedExamLevels).toEqual(['dan-2'])
  })

  it('counts a belt retake once and keeps the best recorded result', () => {
    const summary = lifetimeScoreFromAchievements([
      exam({
        id: 'e-retake-1',
        date: '2026-01-01',
        outcome: 'pass',
        examLevel: 'kyu',
        beltLevel: 'yellow',
        score: 70,
      }),
      exam({
        id: 'e-retake-2',
        date: '2026-06-01',
        outcome: 'pass',
        examLevel: 'kyu',
        beltLevel: 'yellow',
        score: 95,
      }),
    ])

    expect(summary.examPoints).toBe(72)
    expect(summary.countedAchievementIds).toHaveLength(2)
  })

  it('caps multi-category tournament entry per event at 1.5x the best category', () => {
    const summary = lifetimeScoreFromAchievements([
      tournament({
        id: 't-cat-gold',
        date: DATE,
        placement: 'gold',
        level: 'state',
        difficultyBand: 'standard',
        eventKey: 'state-open-2026',
        category: 'kata',
      }),
      tournament({
        id: 't-cat-silver',
        date: DATE,
        placement: 'silver',
        level: 'state',
        difficultyBand: 'standard',
        eventKey: 'state-open-2026',
        category: 'kumite',
      }),
      tournament({
        id: 't-cat-bronze',
        date: DATE,
        placement: 'bronze',
        level: 'state',
        difficultyBand: 'standard',
        eventKey: 'state-open-2026',
        category: 'team',
      }),
    ])

    // 400 + 280 + 200 = 880, capped at 1.5 x 400 = 600.
    expect(summary.tournamentPoints).toBe(600)
    expect(summary.bestSingleTournament).toBe(400)
  })

  it('applies the camp/seminar annual cap per calendar year, not lifetime', () => {
    const summary = lifetimeScoreFromAchievements([
      ...Array.from({ length: 4 }, (_, index) =>
        camp({ id: `camp-2025-${index}`, date: '2025-07-01', kind: 'camp' })
      ),
      ...Array.from({ length: 4 }, (_, index) =>
        camp({ id: `camp-2026-${index}`, date: '2026-07-01', kind: 'camp' })
      ),
    ])

    expect(summary.campSeminarPointsByYear).toEqual({ '2025': 30, '2026': 30 })
    expect(summary.campSeminarPoints).toBe(60)
  })

  it('keeps the comparator performance-first with belt only as a late tie-break', () => {
    const brownWithPoints = {
      name: 'Brown Contender',
      beltOrder: 9,
      lifetimePoints: 500,
      goldCount: 1,
      silverCount: 0,
      bronzeCount: 0,
      bestSingleTournament: 400,
      highestExamLevel: 1,
      earliestAchievementDate: '2024-01-01',
    }
    const blackWithoutPoints = {
      name: 'Black Contender',
      beltOrder: 10,
      lifetimePoints: 0,
      goldCount: 0,
      silverCount: 0,
      bronzeCount: 0,
      bestSingleTournament: 0,
      highestExamLevel: 10,
      earliestAchievementDate: '2024-01-01',
    }

    expect(compareLifetimeRanking(brownWithPoints, blackWithoutPoints)).toBeLessThan(0)

    const blackTie = { ...brownWithPoints, name: 'Black Tie-break', beltOrder: 10 }
    const brownTie = { ...brownWithPoints, name: 'Brown Tie-break', beltOrder: 9 }
    expect(compareLifetimeRanking(blackTie, brownTie)).toBeLessThan(0)
  })

  it('prints a sensitivity table and keeps the designed ranking stable', () => {
    const pool: Array<{ name: string; beltOrder: number; achievements: LifetimeAchievement[] }> = [
      {
        name: 'Aarav',
        beltOrder: 10,
        achievements: [
          tournament({ id: 'a1-nat-elite-gold', date: '2024-06-01', placement: 'gold', level: 'national', difficultyBand: 'elite', verifiedWins: 3, bouts: 3 }),
          tournament({ id: 'a1-state-silver', date: '2025-06-01', placement: 'silver', level: 'state', difficultyBand: 'standard' }),
          tournament({ id: 'a1-state-gold', date: '2026-06-01', placement: 'gold', level: 'state', difficultyBand: 'standard' }),
          exam({ id: 'a1-black', date: '2023-01-01', outcome: 'pass', examLevel: 'dan-1', beltLevel: 'black' }),
        ],
      },
      {
        name: 'Bela',
        beltOrder: 9,
        achievements: [
          ...Array.from({ length: 4 }, (_, index) =>
            tournament({
              id: `b1-state-gold-${index}`,
              date: `202${3 + index}-06-01`,
              placement: 'gold',
              level: 'state',
              difficultyBand: 'strong',
              verifiedWins: 2,
              bouts: 2,
            })
          ),
          exam({ id: 'b1-kyu', date: '2023-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'brown-i' }),
        ],
      },
      {
        name: 'Chetan',
        beltOrder: 8,
        achievements: [
          ...Array.from({ length: 10 }, (_, index) =>
            tournament({
              id: `c1-district-gold-${index}`,
              date: `2026-${String((index % 9) + 1).padStart(2, '0')}-10`,
              placement: 'gold',
              level: 'district',
              difficultyBand: 'developmental',
              bouts: 1,
            })
          ),
          ...Array.from({ length: 5 }, (_, index) =>
            camp({ id: `c1-camp-${index}`, date: '2026-07-01', kind: 'camp' })
          ),
        ],
      },
      {
        name: 'Divya',
        beltOrder: 10,
        achievements: [
          tournament({ id: 'd1-intl-bronze', date: '2024-06-01', placement: 'bronze', level: 'international', difficultyBand: 'elite', verifiedWins: 5, bouts: 5 }),
          recognition({ id: 'd1-outstanding', date: '2024-06-01', recognitionType: 'outstanding-performance', criteria: ['seeded-upset'], eventKey: 'intl-elite-2024', eventLevel: 'international', eventDifficultyBand: 'elite' }),
          exam({ id: 'd1-black', date: '2023-01-01', outcome: 'pass', examLevel: 'dan-1', beltLevel: 'black' }),
        ],
      },
      {
        name: 'Esha',
        beltOrder: 10,
        achievements: [
          exam({ id: 'e1-black', date: '2022-01-01', outcome: 'pass', examLevel: 'dan-1', beltLevel: 'black' }),
          exam({ id: 'e1-kyu-1', date: '2021-01-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'yellow' }),
          exam({ id: 'e1-kyu-2', date: '2021-03-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'orange' }),
          exam({ id: 'e1-kyu-3', date: '2021-05-01', outcome: 'pass', examLevel: 'kyu', beltLevel: 'green-ii' }),
          ...Array.from({ length: 3 }, (_, index) =>
            camp({ id: `e1-seminar-${index}`, date: '2024-07-01', kind: 'seminar' })
          ),
        ],
      },
      {
        name: 'Farhan',
        beltOrder: 9,
        achievements: [
          tournament({ id: 'f1-nat-silver', date: '2024-06-01', placement: 'silver', level: 'national', difficultyBand: 'standard', verifiedWins: 3, bouts: 3 }),
          recognition({ id: 'f1-technical', date: '2024-06-01', recognitionType: 'technical', eventKey: 'nat-standard-2024', eventLevel: 'national', eventDifficultyBand: 'standard' }),
          tournament({ id: 'f1-state-bronze', date: '2025-06-01', placement: 'bronze', level: 'state', difficultyBand: 'standard' }),
        ],
      },
      {
        name: 'Gita',
        beltOrder: 5,
        achievements: [
          ...Array.from({ length: 3 }, (_, index) =>
            camp({ id: `g1-camp-${index}`, date: '2026-07-01', kind: 'camp' })
          ),
        ],
      },
    ]

    const rankPool = (overrides?: RankingParameterOverrides) =>
      pool
        .map((athlete) =>
          toLifetimeRankingComparable(
            lifetimeScoreFromAchievements(athlete.achievements, { parameters: overrides }),
            { name: athlete.name, athleteId: athlete.name, beltOrder: athlete.beltOrder }
          )
        )
        .sort(compareLifetimeRanking)

    const baseRanked = rankPool()
    const winUpRanked = rankPool({
      tournament: { winBonus: { unit: RANKING_V2_1_PARAMETERS.tournament.winBonus.unit * 1.2 } },
    })
    const winDownRanked = rankPool({
      tournament: { winBonus: { unit: RANKING_V2_1_PARAMETERS.tournament.winBonus.unit * 0.8 } },
    })

    const baseBands = RANKING_V2_1_PARAMETERS.tournament.difficultyBand
    const scaledBands = (scale: number) => ({
      developmental: 1 + (baseBands.developmental - 1) * scale,
      standard: 1,
      strong: 1 + (baseBands.strong - 1) * scale,
      elite: 1 + (baseBands.elite - 1) * scale,
    })
    const bandUpRanked = rankPool({
      tournament: { difficultyBand: scaledBands(1.2) },
    })
    const bandDownRanked = rankPool({
      tournament: { difficultyBand: scaledBands(0.8) },
    })

    const baseOrder = baseRanked.map((entry) => entry.name)
    const winUp = winUpRanked.map((entry) => entry.name)
    const winDown = winDownRanked.map((entry) => entry.name)
    const bandUp = bandUpRanked.map((entry) => entry.name)
    const bandDown = bandDownRanked.map((entry) => entry.name)

    logTable(
      'v2.1-candidate sensitivity analysis (designed pool)',
      ['Variant', 'Order', 'Top score'],
      [
        ['Base', baseOrder.join(' > '), fmt(baseRanked[0].lifetimePoints)],
        ['Verified win unit +20%', winUp.join(' > '), fmt(winUpRanked[0].lifetimePoints)],
        ['Verified win unit -20%', winDown.join(' > '), fmt(winDownRanked[0].lifetimePoints)],
        ['Difficulty band width +20%', bandUp.join(' > '), fmt(bandUpRanked[0].lifetimePoints)],
        ['Difficulty band width -20%', bandDown.join(' > '), fmt(bandDownRanked[0].lifetimePoints)],
      ]
    )

    expect(baseOrder).toEqual(['Aarav', 'Bela', 'Chetan', 'Divya', 'Farhan', 'Esha', 'Gita'])
    expect(winUp).toEqual(baseOrder)
    expect(winDown).toEqual(baseOrder)
    expect(bandUp).toEqual(baseOrder)
    expect(bandDown).toEqual(baseOrder)
  })
})
