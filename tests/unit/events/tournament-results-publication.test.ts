import { describe, expect, it } from 'vitest'

import {
  hideUnpublishedResults,
  mapTournamentRowToRecord,
} from '@/lib/server/repositories/tournaments-live'
import { validateTournamentPayload } from '@/lib/server/validation'
import type { TournamentRecord } from '@/lib/server/repositories/tournaments'

const baseRow = {
  id: 't_1',
  slug: 'skf-cup',
  name: 'SKF Cup',
  short_name: 'SKF Cup',
  date: '2026-02-01',
  is_published: true,
}

const results = [
  {
    id: 'r_1',
    athleteName: 'Asha',
    skfId: 'SKF26MP001',
    result: 'gold',
    category: 'kata-individual',
  },
]

describe('tournament results publication gate', () => {
  it('keeps explicit false even when the tournament has results', () => {
    const record = mapTournamentRowToRecord({
      ...baseRow,
      is_results_published: false,
      results,
    })

    expect(record.isResultsPublished).toBe(false)
  })

  it('honours an explicit true', () => {
    const record = mapTournamentRowToRecord({
      ...baseRow,
      is_results_published: true,
    })

    expect(record.isResultsPublished).toBe(true)
  })

  it('never infers approval from a pre-migration null value', () => {
    expect(
      mapTournamentRowToRecord({ ...baseRow, is_results_published: null, results })
        .isResultsPublished
    ).toBe(false)
    expect(
      mapTournamentRowToRecord({ ...baseRow, is_results_published: null, results: [] })
        .isResultsPublished
    ).toBe(false)
    expect(
      mapTournamentRowToRecord({
        ...baseRow,
        is_published: false,
        is_results_published: null,
        results,
      }).isResultsPublished
    ).toBe(false)
  })

  it('strips results, winners, medals and applied timestamp from unpublished results', () => {
    const tournament = {
      id: 't_1',
      name: 'SKF Cup',
      isPublished: true,
      isResultsPublished: false,
      results,
      winners: [{ athleteName: 'Asha', medal: 'gold' }],
      medals: { gold: 1, silver: 0, bronze: 0 },
      resultsAppliedAt: '2026-02-02T00:00:00.000Z',
    } as unknown as TournamentRecord

    const hidden = hideUnpublishedResults(tournament)

    expect(hidden.results).toEqual([])
    expect(hidden.winners).toEqual([])
    expect(hidden.medals).toEqual({ gold: 0, silver: 0, bronze: 0 })
    expect(hidden.resultsAppliedAt).toBe('')
  })

  it('leaves published results untouched', () => {
    const tournament = {
      id: 't_1',
      name: 'SKF Cup',
      isPublished: true,
      isResultsPublished: true,
      results,
      winners: [{ athleteName: 'Asha', medal: 'gold' }],
      medals: { gold: 1, silver: 0, bronze: 0 },
      resultsAppliedAt: '2026-02-02T00:00:00.000Z',
    } as unknown as TournamentRecord

    expect(hideUnpublishedResults(tournament)).toBe(tournament)
  })

  it('validates and preserves isResultsPublished on the write payload', () => {
    const payload = validateTournamentPayload({
      name: 'SKF Cup',
      shortName: 'SKF Cup',
      date: '2026-02-01',
      venue: 'SKF Dojo',
      city: 'Bengaluru',
      state: 'Karnataka',
      description: 'Annual tournament',
      totalParticipants: 1,
      isPublished: true,
      isResultsPublished: false,
    })

    expect(payload.isResultsPublished).toBe(false)
  })

  it('defaults isResultsPublished to false when absent', () => {
    const payload = validateTournamentPayload({
      name: 'SKF Cup',
      shortName: 'SKF Cup',
      date: '2026-02-01',
      venue: 'SKF Dojo',
      city: 'Bengaluru',
      state: 'Karnataka',
      description: 'Annual tournament',
      totalParticipants: 1,
      isPublished: true,
    })

    expect(payload.isResultsPublished).toBe(false)
  })
})
