import { describe, expect, it } from 'vitest'

import {
  buildRankingDiagnostics,
  diagnosticCategory,
} from '@/lib/ranking/diagnostics'

const base = {
  skfId: 'SKF26MP001',
  athleteName: 'Asha Rao',
  branchName: 'MPSC',
  currentBelt: 'blue',
}

describe('ranking diagnostics', () => {
  it('counts legacy and published achievements and excludes hidden ones', () => {
    const diagnostics = buildRankingDiagnostics({
      ...base,
      achievements: [
        {
          id: 'legacy',
          type: 'tournament-gold',
          date: '2026-01-10',
          title: 'Legacy gold',
          pointsAwarded: 100,
        },
        {
          id: 'published',
          type: 'belt-pass',
          date: '2026-02-10',
          title: 'Promotion',
          pointsAwarded: 60,
          sourcePublicationState: 'published',
        },
        {
          id: 'pending',
          type: 'tournament-silver',
          date: '2026-03-10',
          title: 'Pending silver',
          pointsAwarded: 70,
          sourcePublicationState: 'pending',
        },
        {
          id: 'withdrawn',
          type: 'tournament-bronze',
          date: '2026-04-10',
          title: 'Withdrawn bronze',
          pointsAwarded: 50,
          sourcePublicationState: 'unpublished',
        },
      ],
    })

    expect(diagnostics.countedPoints).toBe(160)
    expect(diagnostics.excludedPoints).toBe(120)
    expect(diagnostics.entries.map((entry) => entry.id)).toEqual([
      'withdrawn',
      'pending',
      'published',
      'legacy',
    ])
    expect(diagnostics.entries.find((entry) => entry.id === 'pending')?.counted).toBe(false)
    expect(diagnostics.entries.find((entry) => entry.id === 'published')?.counted).toBe(true)
    expect(diagnostics.policy).toBe('legacy_achievement_points_only')
    expect(diagnostics.activation).toBe('not_activated')
  })

  it('never mixes reward points into the sporting total', () => {
    const diagnostics = buildRankingDiagnostics({
      ...base,
      achievements: [
        {
          id: 'gold',
          type: 'tournament-gold',
          date: '2026-01-10',
          title: 'Gold',
          pointsAwarded: 100,
        },
      ],
      rewardPointsBalance: 999,
    })

    expect(diagnostics.countedPoints).toBe(100)
    expect(diagnostics.rewardPointsExcluded).toBe(999)
  })

  it('groups counted points by category', () => {
    const diagnostics = buildRankingDiagnostics({
      ...base,
      achievements: [
        { id: '1', type: 'tournament-gold', pointsAwarded: 100 },
        { id: '2', type: 'tournament-bronze', pointsAwarded: 50 },
        { id: '3', type: 'belt-pass', pointsAwarded: 60 },
        { id: '4', type: 'outstanding-performance', pointsAwarded: 25 },
        { id: '5', type: 'camp', pointsAwarded: 10 },
        { id: '6', type: 'enrollment', pointsAwarded: 0 },
      ],
    })

    expect(diagnostics.breakdown).toEqual([
      { category: 'tournament', points: 150, entries: 2 },
      { category: 'exam', points: 60, entries: 1 },
      { category: 'recognition', points: 25, entries: 1 },
      { category: 'camp_seminar', points: 10, entries: 1 },
      { category: 'other', points: 0, entries: 1 },
    ])
  })

  it('classifies unknown achievement types safely', () => {
    expect(diagnosticCategory(undefined)).toBe('other')
    expect(diagnosticCategory('tournament-silver')).toBe('tournament')
    expect(diagnosticCategory('belt-grading')).toBe('exam')
    expect(diagnosticCategory('special-award')).toBe('recognition')
    expect(diagnosticCategory('seminar')).toBe('camp_seminar')
  })

  it('treats malformed point values as zero rather than NaN', () => {
    const diagnostics = buildRankingDiagnostics({
      ...base,
      achievements: [
        { id: '1', type: 'tournament-gold', pointsAwarded: 'not-a-number' },
        { id: '2', type: 'tournament-gold', pointsAwarded: '40' },
      ],
    })

    expect(diagnostics.countedPoints).toBe(40)
    expect(Number.isNaN(diagnostics.countedPoints)).toBe(false)
  })
})
