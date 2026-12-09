import { beforeEach, describe, expect, it, vi } from 'vitest'

const athleteRepositoryMocks = vi.hoisted(() => ({
  getAllAthletesLive: vi.fn(),
  updateAthleteSportingFieldsLive: vi.fn(),
}))

const revalidationMocks = vi.hoisted(() => ({
  revalidateAthleteSitePaths: vi.fn(),
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAllAthletesLive: athleteRepositoryMocks.getAllAthletesLive,
  updateAthleteSportingFieldsLive: athleteRepositoryMocks.updateAthleteSportingFieldsLive,
}))

vi.mock('@/lib/server/revalidation', () => ({
  revalidateAthleteSitePaths: revalidationMocks.revalidateAthleteSitePaths,
}))

import {
  clearSyncedEventArtifactsFromAthletes,
  publishSyncedEventArtifacts,
  syncStandaloneEventResultsToAthletes,
  syncTournamentResultsToAthletes,
  unpublishSyncedEventArtifacts,
} from '@/lib/server/event-athlete-sync'
import { buildV3ShadowForAthlete } from '@/lib/ranking/v3-adapters'
import { projectShadowAwards } from '@/lib/ranking/lifetime-ledger-db'

describe('event-athlete-sync', () => {
  beforeEach(() => {
    athleteRepositoryMocks.getAllAthletesLive.mockReset()
    athleteRepositoryMocks.updateAthleteSportingFieldsLive.mockReset()
    revalidationMocks.revalidateAthleteSitePaths.mockReset()
  })

  it('stages grading outcomes as pending and does not change the belt until publication', async () => {
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      {
        id: 'ath_1',
        skfId: 'SKF24RJ001',
        currentBelt: 'white',
        achievements: [
          {
            id: 'legacy_1',
            type: 'seminar-attended',
            title: 'Attended Summer Seminar',
            date: '2026-01-10',
            sourceEventId: 'evt_other',
          },
        ],
      },
    ])

    const summary = await syncStandaloneEventResultsToAthletes({
      id: 'evt_grade_1',
      slug: 'april-grading',
      name: 'April Grading',
      type: 'grading',
      level: '',
      date: '2026-04-15',
      venue: 'HQ',
      city: 'Bengaluru',
      hostingBranch: 'Rajajinagar',
      results: [
        {
          id: 'res_1',
          athleteId: 'ath_1',
          athleteName: 'Asha Kumar',
          skfId: 'SKF24RJ001',
          result: 'pass',
          beltAwarded: 'brown',
          examiner: 'Sensei Rao',
          doublePromotion: true,
          notes: 'Excellent performance',
          specialAward: 'Best Performer',
        },
      ],
    } as any)

    expect(summary).toEqual({ updatedAthletes: 1, staged: true, artifacts: expect.any(Array) })
    // The staged write keeps the pending belt, but the publication artifact is
    // the published projection: publishing the event must advance the belt.
    expect(summary.artifacts).toEqual([
      expect.objectContaining({
        skfId: 'SKF24RJ001',
        currentBelt: 'brown',
        achievements: expect.arrayContaining([
          expect.objectContaining({
            type: 'belt-grading',
            beltEarned: 'brown',
            sourcePublicationState: 'published',
          }),
        ]),
      }),
    ])
    expect(athleteRepositoryMocks.updateAthleteSportingFieldsLive).toHaveBeenCalledWith(
      'ath_1',
      expect.objectContaining({
        // A pending promotion must not become the athlete's public belt.
        currentBelt: 'white',
        achievements: expect.arrayContaining([
          expect.objectContaining({
            type: 'belt-grading',
            result: 'pass',
            beltEarned: 'brown',
            sourceEventId: 'evt_grade_1',
            sourcePublicationState: 'pending',
            examiner: 'Sensei Rao',
            promotionType: 'double',
          }),
          expect.objectContaining({
            type: 'special-award',
            awardReason: 'Best Performer',
            recognitionType: 'outstanding-performance',
            sourceEventId: 'evt_grade_1',
            sourcePublicationState: 'pending',
          }),
        ]),
      })
    )
    expect(revalidationMocks.revalidateAthleteSitePaths).toHaveBeenCalledWith('SKF24RJ001')
  })

  it('applies the belt promotion when the synced artifacts are published', async () => {
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      {
        id: 'ath_1',
        skfId: 'SKF24RJ001',
        currentBelt: 'white',
        achievements: [
          {
            id: 'pending_promotion',
            type: 'belt-grading',
            title: 'Double Promotion — April Grading',
            date: '2026-04-15',
            beltEarned: 'brown',
            result: 'pass',
            pointsAwarded: 300,
            sourceEventId: 'evt_grade_1',
            sourcePublicationState: 'pending',
          },
        ],
      },
    ])

    await publishSyncedEventArtifacts('evt_grade_1')

    expect(athleteRepositoryMocks.updateAthleteSportingFieldsLive).toHaveBeenCalledWith(
      'ath_1',
      expect.objectContaining({
        currentBelt: 'brown',
        achievements: [
          expect.objectContaining({
            id: 'pending_promotion',
            sourcePublicationState: 'published',
          }),
        ],
      })
    )
    expect(revalidationMocks.revalidateAthleteSitePaths).toHaveBeenCalledWith('SKF24RJ001')
  })

  it('replaces stale tournament achievements for the same source event instead of duplicating them', async () => {
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      {
        id: 'ath_2',
        skfId: 'SKF24RJ002',
        currentBelt: 'brown',
        achievements: [
          {
            id: 'old_tournament',
            type: 'tournament-silver',
            title: 'Silver Medal — Old Title',
            date: '2026-03-01',
            sourceEventId: 'tour_1',
          },
          {
            id: 'other_event',
            type: 'camp-completed',
            title: 'Completed Camp',
            date: '2026-02-10',
            sourceEventId: 'evt_other',
          },
        ],
      },
    ])

    await syncTournamentResultsToAthletes({
      id: 'tour_1',
      slug: 'district-open',
      name: 'District Open',
      type: 'tournament',
      level: 'district',
      date: '2026-03-01',
      venue: 'Indoor Hall',
      city: 'Bengaluru',
      winners: [
        {
          id: 'winner_1',
          athleteId: 'ath_2',
          athleteName: 'Rohan Das',
          skfId: 'SKF24RJ002',
          category: 'kata-individual',
          ageGroup: 'sub-junior',
          medal: 'gold',
        },
      ],
    } as any)

    const [, payload] = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls[0]
    const syncedAchievements = payload.achievements.filter(
      (achievement: Record<string, any>) => achievement.sourceEventId === 'tour_1'
    )

    expect(syncedAchievements).toHaveLength(1)
    expect(syncedAchievements[0]).toEqual(
      expect.objectContaining({
        type: 'tournament-gold',
        competitionResult: 'gold',
        sourceEventSlug: 'district-open',
      })
    )
    expect(payload.achievements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'other_event',
          sourceEventId: 'evt_other',
        }),
      ])
    )
  })

  it('clears only achievements that belong to the unpublished or deleted event source', async () => {
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      {
        id: 'ath_3',
        skfId: 'SKF24RJ003',
        currentBelt: 'green',
        achievements: [
          {
            id: 'source_match',
            type: 'seminar-attended',
            title: 'Attended Seminar',
            date: '2026-01-01',
            sourceEventId: 'evt_remove',
          },
          {
            id: 'source_keep',
            type: 'camp-completed',
            title: 'Completed Camp',
            date: '2026-01-15',
            sourceEventId: 'evt_keep',
          },
        ],
      },
    ])

    await clearSyncedEventArtifactsFromAthletes('evt_remove')

    expect(athleteRepositoryMocks.updateAthleteSportingFieldsLive).toHaveBeenCalledWith(
      'ath_3',
      expect.objectContaining({
        currentBelt: 'green',
        achievements: [
          expect.objectContaining({
            id: 'source_keep',
            sourceEventId: 'evt_keep',
          }),
        ],
      })
    )
    expect(revalidationMocks.revalidateAthleteSitePaths).toHaveBeenCalledWith('SKF24RJ003')
  })

  it('publishes tournament participant results into athlete profiles with participation, difficulty, and win metadata', async () => {
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      {
        id: 'ath_4',
        skfId: 'SKF24RJ004',
        currentBelt: 'green',
        achievements: [],
      },
      {
        id: 'ath_5',
        skfId: 'SKF24RJ005',
        currentBelt: 'blue',
        achievements: [],
      },
    ])

    await syncTournamentResultsToAthletes({
      id: 'tour_event_1',
      slug: 'city-challenge',
      name: 'City Challenge',
      type: 'tournament',
      level: 'state',
      date: '2026-05-20',
      venue: 'Indoor Arena',
      city: 'Bengaluru',
      results: [
        {
          id: 'res_win',
          participantId: 'p_1',
          athleteId: 'ath_4',
          athleteName: 'Diya N',
          skfId: 'SKF24RJ004',
          result: 'gold',
          medal: 'gold',
          category: 'kumite-individual',
          ageGroup: 'junior',
          difficultyLevel: 5,
          wins: 4,
        },
        {
          id: 'res_participation',
          participantId: 'p_2',
          athleteId: 'ath_5',
          athleteName: 'Rohit P',
          skfId: 'SKF24RJ005',
          result: 'participation',
          category: 'kata-individual',
          ageGroup: 'junior',
          difficultyLevel: 2,
          wins: 1,
        },
      ],
    } as any)

    expect(athleteRepositoryMocks.updateAthleteSportingFieldsLive).toHaveBeenCalledTimes(2)

    const firstCall = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.find(
      ([athleteId]: unknown[]) => (athleteId as string) === 'ath_4'
    )
    const secondCall = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.find(
      ([athleteId]: unknown[]) => (athleteId as string) === 'ath_5'
    )

    expect(firstCall?.[1]).toEqual(
      expect.objectContaining({
        achievements: expect.arrayContaining([
          expect.objectContaining({
            type: 'tournament-gold',
            wins: 4,
            difficultyLevel: 5,
            sourceEventId: 'tour_event_1',
          }),
        ]),
      })
    )
    expect(secondCall?.[1]).toEqual(
      expect.objectContaining({
        achievements: expect.arrayContaining([
          expect.objectContaining({
            type: 'tournament-participation',
            wins: 1,
            difficultyLevel: 2,
            sourceEventId: 'tour_event_1',
          }),
        ]),
      })
    )
  })

  it('carries the authoritative outcome detail (bouts, walkovers, contestability) into the achievement', async () => {
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      { id: 'ath_6', skfId: 'SKF24RJ006', currentBelt: 'green', achievements: [] },
      { id: 'ath_7', skfId: 'SKF24RJ007', currentBelt: 'blue', achievements: [] },
    ])

    await syncTournamentResultsToAthletes({
      id: 'tour_detail_1',
      slug: 'detail-open',
      name: 'Detail Open',
      type: 'tournament',
      level: 'state',
      date: '2026-06-01',
      results: [
        {
          id: 'res_detail',
          participantId: 'p_detail',
          athleteId: 'ath_6',
          medal: 'silver',
          category: 'kumite-individual',
          wins: 4,
          bouts: 5,
          walkovers: 2,
          judgedPerformance: true,
          teamEvent: true,
        },
        {
          id: 'res_uncontested',
          participantId: 'p_uncontested',
          athleteId: 'ath_7',
          medal: 'gold',
          category: 'kata-individual',
          uncontested: true,
          judgedPerformance: false,
        },
      ],
    } as any)

    const call = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.find(
      ([athleteId]: unknown[]) => (athleteId as string) === 'ath_6'
    )
    const achievement = (call![1].achievements as Array<Record<string, unknown>>).find(
      (entry) => entry.sourceEventId === 'tour_detail_1'
    )
    // Four recorded wins of five bouts, of which two were walkovers, is TWO
    // genuine wins. Walkovers are recorded as walkovers, never as wins.
    expect(achievement).toMatchObject({
      wins: 4,
      bouts: 5,
      walkovers: 2,
      judgedPerformance: true,
      teamEvent: true,
    })

    const uncontestedCall = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.find(
      ([athleteId]: unknown[]) => (athleteId as string) === 'ath_7'
    )
    const uncontestedAchievement = (uncontestedCall![1].achievements as Array<Record<string, unknown>>).find(
      (entry) => entry.sourceEventId === 'tour_detail_1'
    )
    expect(uncontestedAchievement).toMatchObject({
      uncontested: true,
      judgedPerformance: false,
    })
  })

  it('gives a re-published result the same achievement identity instead of a second one', async () => {
    const tournament = {
      id: 'tour_stable_1',
      slug: 'stable-open',
      name: 'Stable Open',
      type: 'tournament',
      level: 'state',
      date: '2026-07-01',
      results: [
        {
          id: 'res_stable',
          participantId: 'p_stable',
          athleteId: 'ath_8',
          medal: 'gold',
          category: 'kumite-individual',
          difficultyLevel: 3,
          wins: 3,
          bouts: 3,
          judgedPerformance: true,
        },
      ],
    } as any

    let storedAchievements: Array<Record<string, unknown>> = []
    athleteRepositoryMocks.getAllAthletesLive.mockImplementation(async () => [
      { id: 'ath_8', skfId: 'SKF24RJ008', currentBelt: 'green', achievements: storedAchievements },
    ])
    athleteRepositoryMocks.updateAthleteSportingFieldsLive.mockImplementation(async (_athleteId, payload) => {
      storedAchievements = (payload.achievements as Array<Record<string, unknown>>) || []
    })

    // First publication: sync stages the artifact, publish makes it countable.
    await syncTournamentResultsToAthletes(tournament)
    await publishSyncedEventArtifacts('tour_stable_1')
    const firstPayload = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.at(-1)![1]
    const firstIds = (firstPayload.achievements as Array<Record<string, unknown>>).map((entry) => entry.id)

    // Withdraw, then re-publish the identical result, then re-sync and publish.
    await unpublishSyncedEventArtifacts('tour_stable_1')
    await syncTournamentResultsToAthletes(tournament)
    await publishSyncedEventArtifacts('tour_stable_1')
    const secondPayload = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.at(-1)![1]
    const secondIds = (secondPayload.achievements as Array<Record<string, unknown>>).map((entry) => entry.id)

    expect(secondIds).toEqual(firstIds)
    expect(secondPayload.achievements).toHaveLength(1)
    // A stable identity, never a fresh UUID per publication.
    expect(String(firstIds[0])).toBe('ach:tourstable1:pstable:tournament:gold-kumite-individual')

    // The durable projection after each synchronization must consume the SAME
    // stable sporting identity. A re-publish therefore cannot mint a second
    // ledger entry or additional credit.
    const source = (achievements: unknown[]) => ({
      id: 'ath_8',
      skfId: 'SKF24RJ008',
      currentBelt: 'green',
      achievements: achievements as Array<Record<string, unknown>>,
    })
    const firstProjection = projectShadowAwards({
      athleteId: 'ath_8',
      contributions: buildV3ShadowForAthlete(source(firstPayload.achievements)).summary.contributions,
    })
    const secondProjection = projectShadowAwards({
      athleteId: 'ath_8',
      contributions: buildV3ShadowForAthlete(source(secondPayload.achievements)).summary.contributions,
    })
    expect(secondProjection).toEqual(firstProjection)
    expect(firstProjection.length).toBeGreaterThan(0)
  })
})

describe('recognition approval gating', () => {
  it('records an unapproved recognition as history with zero merit', async () => {
    const { syncStandaloneEventResultsToAthletes } = await import('@/lib/server/event-athlete-sync')
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      {
        id: 'ath_2',
        skfId: 'SKF24RJ002',
        currentBelt: 'white',
        achievements: [],
      },
    ])

    await syncStandaloneEventResultsToAthletes({
      id: 'evt_gate',
      name: 'Camp Grading',
      type: 'grading',
      date: '2026-04-15',
      results: [
        {
          id: 'res_gate',
          skfId: 'SKF24RJ002',
          athleteId: 'ath_2',
          beltAwarded: 'yellow',
          result: 'pass',
          specialAward: 'Outstanding Performance',
          recognitionType: 'outstanding-performance',
          recognitionStatus: 'pending',
        },
      ],
    } as never)

    const call = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.at(-1)
    expect(call).toBeDefined()
    const achievements = call![1].achievements as Array<Record<string, unknown>>
    const award = achievements.find((entry) => entry.type === 'special-award')
    expect(award).toBeDefined()
    expect(award!.recognitionStatus).toBe('pending')
    expect(award!.recognisedAsExceptional).toBe(false)
    expect(award!.pointsAwarded).toBe(0)
  })

  it('credits an approved outstanding-performance recognition', async () => {
    const { syncStandaloneEventResultsToAthletes } = await import('@/lib/server/event-athlete-sync')
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      { id: 'ath_3', skfId: 'SKF24RJ003', currentBelt: 'white', achievements: [] },
    ])

    await syncStandaloneEventResultsToAthletes({
      id: 'evt_gate_ok',
      name: 'Camp Grading',
      type: 'grading',
      date: '2026-04-15',
      results: [
        {
          id: 'res_gate_ok',
          skfId: 'SKF24RJ003',
          athleteId: 'ath_3',
          beltAwarded: 'yellow',
          result: 'pass',
          specialAward: 'Outstanding Performance',
          recognitionType: 'outstanding-performance',
          recognitionStatus: 'approved',
        },
      ],
    } as never)

    const call = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.at(-1)
    const achievements = call![1].achievements as Array<Record<string, unknown>>
    const award = achievements.find((entry) => entry.type === 'special-award')
    expect(award!.recognisedAsExceptional).toBe(true)
    expect(award!.pointsAwarded).toBe(150)
  })

  it('never treats a technical or sportsmanship award as exceptional merit', async () => {
    const { syncStandaloneEventResultsToAthletes } = await import('@/lib/server/event-athlete-sync')
    athleteRepositoryMocks.getAllAthletesLive.mockResolvedValue([
      { id: 'ath_4', skfId: 'SKF24RJ004', currentBelt: 'white', achievements: [] },
    ])

    await syncStandaloneEventResultsToAthletes({
      id: 'evt_gate_tech',
      name: 'Camp Grading',
      type: 'grading',
      date: '2026-04-15',
      results: [
        {
          id: 'res_gate_tech',
          skfId: 'SKF24RJ004',
          athleteId: 'ath_4',
          beltAwarded: 'yellow',
          result: 'pass',
          specialAward: 'Best Technique',
          recognitionType: 'technical',
          recognitionStatus: 'approved',
        },
      ],
    } as never)

    const call = athleteRepositoryMocks.updateAthleteSportingFieldsLive.mock.calls.at(-1)
    const achievements = call![1].achievements as Array<Record<string, unknown>>
    const award = achievements.find((entry) => entry.type === 'special-award')
    expect(award!.recognisedAsExceptional).toBe(false)
    expect(award!.pointsAwarded).toBe(0)
  })
})
