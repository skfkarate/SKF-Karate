import { describe, expect, it } from 'vitest'

import { getBeltOrder } from '@/data/constants/belts'
import {
  EVENT_TIER_WEIGHTS,
  RESULT_BASE_POINTS,
  TOURNAMENT_DIFFICULTY_FACTORS,
  calculateEventAchievementPoints,
  calculateResultPoints,
  calculateTimeDecayFactor,
  normaliseDifficultyLevel,
  normaliseEventTier,
  normaliseResult,
  normaliseWinCount,
} from '@/lib/utils/points'
import {
  buildCompetitionResultsFromAthletes,
  compareRankingEntries,
  getAgeCategory,
  getAthleteCompetitionResults,
  getAthleteRankEntry,
  getRankedAthletes,
  isWhiteBeltOnly,
} from '@/lib/utils/rankings'

/**
 * LEGACY CHARACTERIZATION TESTS
 *
 * These tests lock in CURRENT behavior as a baseline before future ranking
 * redesign. They are NOT desired future business requirements where they encode
 * known defects or intentionally-scheduled-for-replacement behavior.
 *
 * Known defects / scheduled replacements captured here:
 * - Belt-first comparator (skill>belt requirement will replace this later).
 * - Cadet age-out exclusion from competition results (lifetime-no-reset will replace).
 * - Tournament-only ranking inclusion (exams/outstanding/developmental will change).
 * - Graph/board cross-surface ordering inconsistencies are documented in matrix, not here.
 */
describe('legacy ranking characterization (baseline, not future requirements)', () => {
  it('locks existing placement base values', () => {
    expect(RESULT_BASE_POINTS).toMatchObject({
      gold: 100,
      silver: 70,
      bronze: 50,
      '5th-place': 30,
      semifinalist: 30,
      quarterfinalist: 20,
      'round-of-16': 12,
      'first-round': 5,
      participation: 10,
      pass: 60,
      fail: 0,
      completed: 30,
      attended: 10,
      absent: 0,
    })
  })

  it('locks existing tournament level weights', () => {
    expect(EVENT_TIER_WEIGHTS).toMatchObject({
      international: 12,
      national: 8,
      state: 5,
      district: 3,
      invitational: 2,
      'inter-dojo': 2,
      open: 2,
    })
  })

  it('locks difficulty normalization/factors (legacy 1.0-1.6)', () => {
    expect(normaliseDifficultyLevel(undefined)).toBeNull()
    expect(normaliseDifficultyLevel(null)).toBeNull()
    expect(normaliseDifficultyLevel('')).toBeNull()
    expect(normaliseDifficultyLevel(0)).toBe(1)
    expect(normaliseDifficultyLevel(1)).toBe(1)
    expect(normaliseDifficultyLevel(5)).toBe(5)
    expect(normaliseDifficultyLevel(6)).toBe(5)
    expect(normaliseDifficultyLevel(3.9)).toBe(3)
    expect(TOURNAMENT_DIFFICULTY_FACTORS).toEqual({ 1: 1, 2: 1.15, 3: 1.3, 4: 1.45, 5: 1.6 })
  })

  it('locks verified-win normalization and wins bonus formula', () => {
    expect(normaliseWinCount(undefined)).toBe(0)
    expect(normaliseWinCount(null)).toBe(0)
    expect(normaliseWinCount('')).toBe(0)
    expect(normaliseWinCount(-1)).toBe(0)
    expect(normaliseWinCount(2.9)).toBe(2)

    // State gold, diff 3, 2 wins: 100*5*1.3 + 2*max(4, round(5*2)) = 670
    expect(calculateResultPoints({ level: 'state', result: 'gold', difficultyLevel: 3, wins: 2 }).activePoints).toBe(670)
  })

  it('locks result normalization aliases', () => {
    expect(normaliseResult('1st')).toBe('gold')
    expect(normaliseResult('silver medal')).toBe('silver')
    expect(normaliseResult('3')).toBe('bronze')
    expect(normaliseResult('semi-finalist')).toBe('5th-place')
    expect(normaliseResult('quarter-finalist')).toBe('quarterfinalist')
    expect(normaliseResult('round of 16')).toBe('round-of-16')
    expect(normaliseResult('first round')).toBe('first-round')
    expect(normaliseResult('passed')).toBe('pass')
    expect(normaliseResult('failed')).toBe('fail')
    expect(normaliseResult('unknown-weird-result')).toBe('participation')
    expect(normaliseEventTier('national championship')).toBe('national')
    expect(normaliseEventTier('unknown-level')).toBe('invitational')
  })

  it('locks rounding to 2 decimals and no decay', () => {
    const points = calculateResultPoints({ level: 'state', result: 'gold', difficultyLevel: 2, wins: 0 }, new Date('2026-01-01'))
    expect(points.rawPoints).toBe(575)
    expect(points.decayFactor).toBe(1)
    expect(points.finalPoints).toBe(575)
    expect(points.activePoints).toBe(575)
    expect(calculateTimeDecayFactor('2020-01-01', new Date('2026-01-01'))).toBe(1)
  })

  it('locks existing category filters and age-group normalization', () => {
    expect(getAgeCategory('2014-01-01', new Date('2026-01-02'))).toBe('cadet')
    expect(getAgeCategory('2010-01-01', new Date('2026-01-02'))).toBe('junior')
    expect(getAgeCategory('2000-01-01', new Date('2026-01-02'))).toBe('senior')
  })

  it('locks existing belt-first comparator (legacy behavior; scheduled for replacement)', () => {
    const a = { currentBelt: 'black', beltOrder: getBeltOrder('black'), totalPoints: 0, athleteName: 'A' }
    const b = { currentBelt: 'brown-i', beltOrder: getBeltOrder('brown-i'), totalPoints: 2740, athleteName: 'B' }
    expect(compareRankingEntries(a as any, b as any)).toBeLessThan(0) // A before B
  })

  it('locks existing age-out behavior for cadet tournament results (legacy behavior)', () => {
    const athlete = {
      id: 'ath1',
      dateOfBirth: '2010-01-01', // 16 in 2026, no longer cadet
      gender: 'male',
    }
    const results = [
      {
        athleteId: 'ath1',
        date: '2023-01-01',
        ageGroup: 'cadet',
        level: 'state',
        result: 'gold',
        wins: 0,
        difficultyLevel: 1,
      },
    ]
    const included = getAthleteCompetitionResults(athlete as any, results as any, new Date('2026-06-01'))
    expect(included).toHaveLength(0)
  })

  it('locks exclusion of non-tournament achievements from ranking totals', () => {
    const athletes = [
      {
        id: 'ath1',
        skfId: 'SKF1',
        firstName: 'A',
        lastName: 'B',
        branchName: 'Br',
        currentBelt: 'brown-i',
        status: 'active',
        dateOfBirth: '2010-01-01',
        gender: 'male',
        achievements: [
          { id: 'g1', type: 'belt-grading', date: '2026-01-01', result: 'pass' },
          { id: 's1', type: 'special-award', date: '2026-01-02', title: 'Best' },
          { id: 'c1', type: 'camp-completed', date: '2026-01-03' },
        ],
      },
    ]
    const comp = buildCompetitionResultsFromAthletes(athletes as any)
    expect(comp).toHaveLength(0)
    const ranked = getRankedAthletes(athletes as any, comp as any, { currentDate: new Date('2026-02-01') })
    expect(ranked[0].totalPoints).toBe(0)
    expect(calculateEventAchievementPoints({ eventType: 'grading', result: 'pass' })).toBe(240)
  })

  it('locks separation from reward points (ranking uses achievements, not reward fields)', () => {
    const athletes = [
      {
        id: 'ath1',
        skfId: 'SKF1',
        firstName: 'A',
        lastName: 'B',
        branchName: 'Br',
        currentBelt: 'brown-i',
        status: 'active',
        dateOfBirth: '2010-01-01',
        gender: 'male',
        pointsBalance: 99999,
        pointsLifetime: 88888,
        achievements: [],
      },
    ]
    const ranked = getRankedAthletes(athletes as any, [], { currentDate: new Date('2026-02-01') })
    expect(ranked[0].totalPoints).toBe(0)

    const rankEntry = getAthleteRankEntry('ath1', athletes as any, [])
    expect(rankEntry?.totalPoints).toBe(0)
  })

  it('locks white-belt-only exclusion from rankings (legacy)', () => {
    expect(isWhiteBeltOnly({ currentBelt: 'white', achievements: [{ type: 'enrollment' }] })).toBe(true)
    expect(isWhiteBeltOnly({ currentBelt: 'white', achievements: [{ type: 'belt-grading' }] })).toBe(false)
    expect(isWhiteBeltOnly({ currentBelt: 'yellow', achievements: [] })).toBe(false)
  })
})
