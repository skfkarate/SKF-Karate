import { beforeEach, describe, expect, it, vi } from 'vitest'

const athlete = {
  id: 'ath_route_1',
  skfId: 'SKF24001',
  firstName: 'Route',
  lastName: 'Tester',
  branchName: 'M P Sports Club',
  currentBelt: 'black',
  achievements: [
    // 1250 qualification + 40 ordinary dan examination.
    { id: 'grade', type: 'belt-grading', date: '2024-01-10', pointsAwarded: 500, beltEarned: 'black', result: 'pass', sourceEventId: 'evt_grade' },
    // 65 quarterfinal at state/moderate.
    { id: 'quarter', type: 'tournament-quarterfinal', date: '2024-02-10', pointsAwarded: 250, medal: 'quarterfinal', eventCategory: 'kata', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_quarter' },
    // 20 development (two approved camps).
    { id: 'camp1', type: 'camp', date: '2024-03-10', pointsAwarded: 80, sourceEventId: 'evt_camp_1' },
    { id: 'camp2', type: 'camp', date: '2024-04-10', pointsAwarded: 80, sourceEventId: 'evt_camp_2' },
    // Sum of stored legacy award values = 910. This is deliberately NOT the
    // canonical legacy ranking total returned by the legacy engine (670).
    // A withdrawn result must never enter either side.
    { id: 'withdrawn', type: 'tournament-gold', date: '2024-05-10', pointsAwarded: 400, medal: 'gold', eventCategory: 'kumite', tournamentLevel: 'state', difficultyLevel: 3, sourceEventId: 'evt_withdrawn', sourcePublicationState: 'unpublished' },
  ],
}

const nomination = {
  id: 'nom_route_1',
  eventId: 'evt_route_1',
  eventType: 'tournament',
  participantId: 'p_route_1',
  skfId: 'SKF24001',
  athleteName: 'Route Tester',
  branchName: 'M P Sports Club',
  context: 'tournament',
  category: 'kumite',
  contextExamLevel: null,
  eventLevel: 'state',
  eventDifficultyBand: 'moderate',
  recognitionKind: 'outstanding',
  observedTechnicalExcellence: 'Exceptional timing.',
  challengeOrExpectation: 'Unexpected finalist.',
  reason: 'Observed excellence.',
  evidence: ['evt_route_1'],
  status: 'approved',
  nominatedByStaffId: 'staff_1',
  nominatedByName: 'Coach',
  approvedByStaffId: 'staff_2',
  approvedByName: 'Chief Instructor',
  // The authoritative date of the recognised performance. The approval stamp
  // below is deliberately NOT used as the occurrence date.
  occurredOn: '2026-02-10',
  approvedAt: '2026-05-02T10:00:00.000Z',
  rejectionReason: null,
  createdAt: '2026-05-01T10:00:00.000Z',
  updatedAt: '2026-05-02T10:00:00.000Z',
}

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  resolveFeeTrackStaffToken: vi.fn(async () => ({ id: 'staff_1', role: 'admin', branchScope: 'all' })),
}))

const athleteNoBranch = {
  ...athlete,
  id: 'ath_route_2',
  skfId: 'SKF24002',
  branchName: '',
}

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAllAthletesLive: vi.fn(async () => [athlete]),
  getAthleteBySkfIdLive: vi.fn(async (skfId: string) => (
    String(skfId || '').trim().toUpperCase() === 'SKF24002' ? athleteNoBranch : athlete
  )),
}))

vi.mock('@/lib/server/repositories/recognition-reviews', () => ({
  listApprovedRecognitionsForSkfId: vi.fn(async () => ({ nominations: [nomination], available: true })),
}))

vi.mock('@/lib/ranking/lifetime-ledger-db', () => ({
  readDurableLedgerScore: vi.fn(async () => ({
    available: true,
    totalPoints: 1200,
    byContributionType: {},
  })),
}))

// The canonical legacy engine is the only legitimate source of the legacy
// comparison value. Return a total that differs from the stored award sum.
vi.mock('@/lib/utils/rankings', () => ({
  buildCompetitionResultsFromAthletes: vi.fn(() => []),
  getRankedAthletes: vi.fn(() => [{ athleteId: 'ath_route_1', totalPoints: 670 }]),
}))

describe('v3 preview route uses canonical legacy ranking', () => {
  beforeEach(() => {
  vi.stubEnv('FEETRACK_API_KEY', 'test-feetrack-api-key-123456')
  })

  it('returns the canonical legacy total for the same athlete identity', async () => {
    const { GET } = await import('@/app/api/admin/ranking-v3-preview/route')
    const response = await GET(
      new Request('http://localhost/api/admin/ranking-v3-preview?durable=1', {
        headers: {
          'x-feetrack-api-key': 'test-feetrack-api-key-123456',
          'x-feetrack-staff-token': 'test-staff-token',
        },
      })
    )

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.data.activation).toBe('not_activated')
    expect(payload.data.rows).toHaveLength(1)

    const row = payload.data.rows[0]
    // 1250 qualification + 40 examination + 65 competition + 20 development + 75 recognition.
    expect(row.shadowTotalPoints).toBe(1450)
    // Stored award sum is 910; canonical legacy engine says 670.
    expect(row.legacyAchievementPoints).toBe(910)
    expect(payload.data.comparison.rows[0].legacyTotalPoints).toBe(670)
    expect(payload.data.comparison.rows[0].shadowTotalPoints).toBe(1450)
    expect(row.durableTotalPoints).toBe(1200)
  })

  it('excludes withdrawn results, reads the durable ledger, and stays shadow-only', async () => {
    const { GET } = await import('@/app/api/admin/ranking-v3-preview/route')
    const response = await GET(
      new Request('http://localhost/api/admin/ranking-v3-preview?skfId=SKF24001&durable=1', {
        headers: {
          'x-feetrack-api-key': 'test-feetrack-api-key-123456',
          'x-feetrack-staff-token': 'test-staff-token',
        },
      })
    )

    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.data.activation).toBe('not_activated')
    expect(payload.data.policyVersion).toBe('v3-shadow-candidate')

    // The withdrawn tournament result contributes nothing: not to the stored
    // award sum, not to the shadow, not to the durable ledger.
    expect(payload.data.legacyAchievementPoints).toBe(910)
    expect(payload.data.summary.totalPoints).toBe(1450)
    expect(payload.data.summary.competitionPoints).toBe(65)
    expect(payload.data.ledger.durable.totalPoints).toBe(1200)
    expect(payload.data.ledger.written).toEqual([])

    // The durable history is read, never written, from the read-only preview.
    // The withdrawn result never reaches any response surface at all.
    expect(JSON.stringify(payload.data)).not.toContain('evt_withdrawn')
  })

  it('refuses a branch-scoped actor for a student outside the branch, and fails closed on an unresolved branch', async () => {
    const token = (await import('@/lib/server/auth/feetrack-token')).resolveFeeTrackStaffToken
    const mocked = vi.mocked(token)

    mocked.mockResolvedValue({ id: 'staff_scoped', name: 'Scoped Instructor', role: 'instructor', branchScope: 'Rajajinagar' } as never)
    const { GET } = await import('@/app/api/admin/ranking-v3-preview/route')
    const outside = await GET(
      new Request('http://localhost/api/admin/ranking-v3-preview?skfId=SKF24001', {
        headers: {
          'x-feetrack-api-key': 'test-feetrack-api-key-123456',
          'x-feetrack-staff-token': 'test-staff-token',
        },
      })
    )
    expect(outside.status).toBe(403)

    // An athlete record with no resolvable branch is a refusal, not a bypass.
    const unbranched = await GET(
      new Request('http://localhost/api/admin/ranking-v3-preview?skfId=SKF24002', {
        headers: {
          'x-feetrack-api-key': 'test-feetrack-api-key-123456',
          'x-feetrack-staff-token': 'test-staff-token',
        },
      })
    )
    expect(unbranched.status).toBe(403)

    // An admin scope of `all` is unaffected.
    mocked.mockResolvedValue({ id: 'staff_admin', name: 'Admin', role: 'admin', branchScope: 'all' } as never)
    const inScope = await GET(
      new Request('http://localhost/api/admin/ranking-v3-preview?skfId=SKF24002', {
        headers: {
          'x-feetrack-api-key': 'test-feetrack-api-key-123456',
          'x-feetrack-staff-token': 'test-staff-token',
        },
      })
    )
    expect(inScope.status).toBe(200)
  })
})
