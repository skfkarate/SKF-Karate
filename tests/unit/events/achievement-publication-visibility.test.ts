import { describe, expect, it } from 'vitest'

import {
  filterPublicAchievements,
  isAchievementPubliclyVisible,
} from '@/lib/utils/athlete-achievements'
import { buildCompetitionResultsFromAthletes } from '@/lib/utils/rankings'
import type { Athlete } from '@/data/types'

const base = {
  date: '2026-02-01',
  title: 'SKF Cup',
  pointsAwarded: 100,
}

describe('achievement publication visibility', () => {
  it('keeps legacy and explicitly published achievements visible', () => {
    expect(isAchievementPubliclyVisible({ ...base })).toBe(true)
    expect(
      isAchievementPubliclyVisible({ ...base, sourcePublicationState: 'published' })
    ).toBe(true)
  })

  it('hides pending and unpublished event achievements', () => {
    expect(
      isAchievementPubliclyVisible({ ...base, sourcePublicationState: 'pending' })
    ).toBe(false)
    expect(
      isAchievementPubliclyVisible({ ...base, sourcePublicationState: 'unpublished' })
    ).toBe(false)
  })

  it('filters a mixed achievement list without mutating the input', () => {
    const input = [
      { ...base, id: 'legacy' },
      { ...base, id: 'pending', sourcePublicationState: 'pending' as const },
      { ...base, id: 'published', sourcePublicationState: 'published' as const },
      { ...base, id: 'withdrawn', sourcePublicationState: 'unpublished' as const },
    ]

    expect(filterPublicAchievements(input).map((entry) => entry.id)).toEqual([
      'legacy',
      'published',
    ])
    expect(input).toHaveLength(4)
  })

  it('excludes pending tournament results from the public rankings dataset', () => {
    const athlete = {
      id: 'a_1',
      skfId: 'SKF26MP001',
      firstName: 'Asha',
      lastName: 'Rao',
      dateOfBirth: '2010-01-01',
      gender: 'female',
      branchName: 'MPSC',
      currentBelt: 'blue',
      status: 'active',
      achievements: [
        {
          ...base,
          id: 'r_pending',
          type: 'tournament-gold',
          sourceEventId: 'e_1',
          sourcePublicationState: 'pending',
          competitionResult: 'gold',
          eventCategory: 'kata-individual',
        },
        {
          ...base,
          id: 'r_published',
          type: 'tournament-silver',
          sourceEventId: 'e_2',
          sourcePublicationState: 'published',
          competitionResult: 'silver',
          eventCategory: 'kata-individual',
        },
      ],
    } as unknown as Athlete

    const results = buildCompetitionResultsFromAthletes([athlete])

    expect(results.map((result) => result.id)).toEqual(['r_published'])
  })
})
