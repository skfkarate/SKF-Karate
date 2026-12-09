/**
 * Application-route test for the publication commit path.
 *
 * The route module is imported with its database, sync and revalidation
 * dependencies mocked, then the `publish_event_results` action is driven through
 * the real handler so the commit mechanism, not just the standalone RPCs, is
 * exercised.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }))
vi.mock('@/src/server/lib/logger', () => ({ logger: loggerMock }))

const mocks = vi.hoisted(() => ({
  sweepStalePublications: vi.fn(async () => ({ available: true, marked: 0 })),
  updateEventRecordLive: vi.fn(),
  getEventByIdAdminLive: vi.fn(),
  publishEventResultsAtomically: vi.fn(),
  beginPublication: vi.fn(),
  commitPublicationBound: vi.fn(),
  bindPublicationSignature: vi.fn(),
  completePublication: vi.fn(),
  abortPublication: vi.fn(),
  publishSyncedEventArtifacts: vi.fn(),
  unpublishSyncedEventArtifacts: vi.fn(),
  syncTournamentResultsToAthletes: vi.fn(),
  syncStandaloneEventResultsToAthletes: vi.fn(),
  revalidateTournamentSitePaths: vi.fn(),
  revalidateEventSitePaths: vi.fn(),
  revalidateAthleteSitePaths: vi.fn(),
  getActiveStaffById: vi.fn(),
  resolveFeeTrackStaffToken: vi.fn(),
  getAllAthletesLive: vi.fn(),
}))

vi.mock('@/lib/server/repositories/events-live', () => ({
  createEventRecordLive: vi.fn(),
  deleteEventRecordLive: vi.fn(),
  getEventByIdAdminLive: mocks.getEventByIdAdminLive,
  updateEventRecordLive: mocks.updateEventRecordLive,
}))

vi.mock('@/lib/server/repositories/publication-transactions', () => ({
  abortPublication: mocks.abortPublication,
  beginPublication: mocks.beginPublication,
  bindPublicationSignature: mocks.bindPublicationSignature,
  publishEventResultsAtomically: mocks.publishEventResultsAtomically,
  sweepStalePublications: mocks.sweepStalePublications,
  commitPublicationBound: mocks.commitPublicationBound,
  completePublication: mocks.completePublication,
  publicationIdempotencyKey: vi.fn(() => 'op-key'),
  publicationResultsSignature: vi.fn(() => 'op-signature'),
  commitPublication: vi.fn(),
  getPublicationReconciliationQueue: vi.fn(),
  setPublicationQualificationApplyState: vi.fn(async () => undefined),
  payloadDigest: vi.fn(() => 'digest'),
}))

vi.mock('@/lib/server/event-athlete-sync', () => ({
  clearSyncedEventArtifactsFromAthletes: vi.fn(),
  publishSyncedEventArtifacts: mocks.publishSyncedEventArtifacts,
  syncStandaloneEventResultsToAthletes: mocks.syncStandaloneEventResultsToAthletes,
  syncTournamentResultsToAthletes: mocks.syncTournamentResultsToAthletes,
  unpublishSyncedEventArtifacts: mocks.unpublishSyncedEventArtifacts,
}))

vi.mock('@/lib/server/revalidation', () => ({
  revalidateAthleteSitePaths: mocks.revalidateAthleteSitePaths,
  revalidateEventSitePaths: mocks.revalidateEventSitePaths,
  revalidatePortalSitePaths: vi.fn(),
  revalidateTournamentSitePaths: mocks.revalidateTournamentSitePaths,
}))

vi.mock('@/lib/server/auth/staff', () => ({
  authorizeStaffCredentials: vi.fn(),
  getActiveStaffById: mocks.getActiveStaffById,
}))

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  issueFeeTrackStaffToken: vi.fn(),
  isFeeTrackTokenSigningConfigured: vi.fn(() => true),
  resolveFeeTrackStaffToken: mocks.resolveFeeTrackStaffToken,
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAllAthletesLive: mocks.getAllAthletesLive,
}))

vi.mock('@/lib/server/repositories/recognition-reviews', () => ({
  listRecognitionNominations: vi.fn(async () => ({ nominations: [], available: true })),
  createRecognitionNomination: vi.fn(async () => ({ available: false })),
  reviewRecognitionNomination: vi.fn(async () => ({ available: false, decision: { allowed: true } })),
}))

vi.mock('@/lib/server/repositories/shop', () => ({
  getAllShopOrders: vi.fn(async () => []),
  getProducts: vi.fn(async () => []),
  updateShopOrderStatus: vi.fn(),
  upsertProduct: vi.fn(),
}))

const TOURNAMENT_ROW = {
  type: 'tournament',
  id: 'ttn_route',
  slug: 'ttn-route',
  name: 'Route Tournament',
  short_name: 'Route',
  shortName: 'Route',
  level: 'state',
  date: '2026-05-01',
  end_date: '',
  venue: 'Test Venue',
  city: 'Bengaluru',
  state: 'Karnataka',
  description: '',
  cover_image_url: '',
  affiliated_body: '',
  total_participants: 2,
  skf_participants: 2,
  medals: '{"gold":0,"silver":0,"bronze":0}',
  status: 'completed',
  is_published: true,
  is_results_published: false,
  show_in_journey: true,
  results_applied_at: null,
  participants: [],
  winners: [],
  results: [],
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
}

function eventRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ttn_route',
    slug: 'ttn-route',
    name: 'Route Tournament',
    shortName: 'Route',
    type: 'tournament',
    level: 'state',
    status: 'completed',
    date: '2026-05-01',
    endDate: '',
    venue: 'Test Venue',
    city: 'Bengaluru',
    state: 'Karnataka',
    description: '',
    coverImageUrl: '',
    affiliatedBody: '',
    totalParticipants: 2,
    skfParticipants: 2,
    hostingBranch: '',
    isPublished: true,
    isResultsPublished: false,
    showInJourney: true,
    resultsAppliedAt: '',
    participants: [],
    results: [],
    winners: [],
    ...overrides,
  }
}

async function loadRoute() {
  return await import('@/app/api/integrations/feetrack/route')
}

function buildRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/integrations/feetrack', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-feetrack-api-key': 'synthetic-test-integration-key-32',
    },
    body: JSON.stringify(body),
  })
}

describe('publish_event_results application route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.FEETRACK_API_KEY = 'synthetic-test-integration-key-32'

    mocks.resolveFeeTrackStaffToken.mockResolvedValue({
      id: 'staff_admin_1',
      name: 'Admin One',
      role: 'admin',
      branchScope: 'all',
    })
    mocks.getActiveStaffById.mockResolvedValue(null)
    mocks.getAllAthletesLive.mockResolvedValue([])
    // The sync returns the exact athlete outcomes that must become visible with
    // the event, so the route can hand them to the atomic publication statement.
    mocks.syncTournamentResultsToAthletes.mockResolvedValue({
      updatedAthletes: 1,
      artifacts: [
        {
          athleteId: 'ath_1',
          skfId: 'SKF24001',
          athleteName: 'A Athlete',
          branchName: 'Herohalli',
          achievements: [
            {
              id: 'ach_1',
              type: 'tournament-gold',
              date: '2026-05-01',
              title: 'Gold — Route Tournament',
              pointsAwarded: 315,
              sourceEventId: 'ttn_route',
              sourcePublicationState: 'pending',
            },
          ],
          currentBelt: 'white',
        },
      ],
    })
    mocks.syncStandaloneEventResultsToAthletes.mockResolvedValue({
      updatedAthletes: 1,
      artifacts: [
        {
          athleteId: 'ath_1',
          skfId: 'SKF24001',
          athleteName: 'A Athlete',
          branchName: 'Herohalli',
          achievements: [],
          currentBelt: 'white',
        },
      ],
    })
    mocks.beginPublication.mockResolvedValue({
      available: true,
      operationId: 'op_1',
      status: 'in_progress',
    })
    mocks.bindPublicationSignature.mockResolvedValue({ available: true, bound: true })
    mocks.commitPublicationBound.mockResolvedValue({ available: true, committed: true })
    mocks.completePublication.mockResolvedValue({ available: true, completed: true })
    mocks.publishEventResultsAtomically.mockResolvedValue({
      available: true,
      committed: true,
      athletesUpdated: 1,
    })
    mocks.commitPublicationBound.mockResolvedValue({ available: true, committed: true })
    mocks.abortPublication.mockResolvedValue({ available: true, aborted: true })
    mocks.publishSyncedEventArtifacts.mockResolvedValue(undefined)
    mocks.unpublishSyncedEventArtifacts.mockResolvedValue(undefined)

    // First read returns the event with results recorded but hidden; every
    // later read returns the committed event.
    let reads = 0
    mocks.getEventByIdAdminLive.mockImplementation(async () => TOURNAMENT_ROW)
    mocks.updateEventRecordLive.mockImplementation(async (_id: string, _payload: Record<string, unknown>) => {
      reads += 1
      if (reads === 1) {
        return eventRecord({
          results: [
            {
              id: 'res_1',
              participantId: 'p_1',
              athleteId: 'ath_1',
              skfId: 'SKF24001',
              athleteName: 'Test Athlete',
              medal: 'gold',
              result: 'gold',
              category: 'kumite-individual',
            },
          ],
        })
      }
      return eventRecord({
        isResultsPublished: true,
        resultsAppliedAt: '2026-05-02T00:00:00.000Z',
        results: [
          {
            id: 'res_1',
            participantId: 'p_1',
            athleteId: 'ath_1',
            skfId: 'SKF24001',
            athleteName: 'Test Athlete',
            medal: 'gold',
            result: 'gold',
            category: 'kumite-individual',
          },
        ],
      })
    })
  })

  it('commits publication through the operation, not the multi-step fallback', async () => {
    const { POST } = await loadRoute()
    const response = await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        {
          id: 'res_1',
          participantId: 'p_1',
          athleteId: 'ath_1',
          skfId: 'SKF24001',
          athleteName: 'Test Athlete',
          medal: 'gold',
          result: 'gold',
          category: 'kumite-individual',
        },
      ],
    }))
    await response.json()
    expect(response.status).toBe(200)

    // ONE statement publishes the event and its athlete outcomes.
    expect(mocks.beginPublication).toHaveBeenCalledTimes(1)
    expect(mocks.bindPublicationSignature).toHaveBeenCalledTimes(1)
    expect(mocks.publishEventResultsAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: 'op_1',
        kind: 'tournament',
        resultsSignature: 'op-signature',
      })
    )
    expect(mocks.completePublication).toHaveBeenCalledTimes(1)
    // There is no separate achievement-flip step to fall back on.
    expect(mocks.publishSyncedEventArtifacts).not.toHaveBeenCalled()
    expect(mocks.commitPublicationBound).not.toHaveBeenCalled()
    expect(mocks.abortPublication).not.toHaveBeenCalled()
  })

  it('passes the server-computed athlete outcomes into the single statement', async () => {
    mocks.publishEventResultsAtomically.mockResolvedValue({
      available: true, committed: true, athletesUpdated: 1,
    })
    const { POST } = await loadRoute()
    await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        { id: 'res_1', participantId: 'p_1', athleteId: 'ath_1', skfId: 'SKF24001', athleteName: 'A Athlete', medal: 'gold', result: 'gold', category: 'kumite-individual' },
      ],
    }))
    const payload = (mocks.publishEventResultsAtomically.mock.calls.at(-1)?.[0] ?? {}) as {
      athleteUpdates?: Array<{ skf_id: string; current_belt: string }>
    }
    expect(payload.athleteUpdates).toEqual([
      expect.objectContaining({ skf_id: 'SKF24001', current_belt: 'white' }),
    ])
  })

  it('binds the exact result signature so a changed result set cannot commit', async () => {
    const { POST } = await loadRoute()
    await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        { id: 'res_1', participantId: 'p_1', athleteId: 'ath_1', skfId: 'SKF24001', athleteName: 'A Athlete', medal: 'gold', result: 'gold', category: 'kumite-individual' },
      ],
    }))

    const { publicationResultsSignature } = await import('@/lib/server/repositories/publication-transactions')
    expect(publicationResultsSignature).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ medal: 'gold' })])
    )
    expect(mocks.bindPublicationSignature).toHaveBeenCalledWith({
      operationId: 'op_1',
      resultsSignature: 'op-signature',
    })
  })

  it('refuses a concurrent second operation instead of queueing it', async () => {
    mocks.beginPublication.mockResolvedValue({
      available: true,
      operationId: 'op_blocked',
      status: 'in_progress',
      blocked: true,
      reason: 'Another publication operation is currently in progress for this event.',
    })

    const { POST } = await loadRoute()
    const response = await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        { id: 'res_1', participantId: 'p_1', athleteId: 'ath_1', skfId: 'SKF24001', athleteName: 'A Athlete', medal: 'gold', result: 'gold', category: 'kumite-individual' },
      ],
    }))
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.success).toBe(false)
    expect(mocks.commitPublicationBound).not.toHaveBeenCalled()
  })

  it('aborts the operation when the atomic commit is refused', async () => {
    mocks.publishEventResultsAtomically.mockResolvedValue({
      available: true,
      committed: false,
      reason: 'result_signature_mismatch',
    })

    const { POST } = await loadRoute()
    const response = await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        { id: 'res_1', participantId: 'p_1', athleteId: 'ath_1', skfId: 'SKF24001', athleteName: 'A Athlete', medal: 'gold', result: 'gold', category: 'kumite-individual' },
      ],
    }))
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.success).toBe(false)
    expect(mocks.abortPublication).toHaveBeenCalledTimes(1)
    expect(mocks.completePublication).not.toHaveBeenCalled()
  })

  it('aborts the operation when achievement publication is not available, without exposing anything', async () => {
    mocks.publishEventResultsAtomically.mockResolvedValue({
      available: false,
      committed: false,
      reason: 'missing_rpc',
    })

    const { POST } = await loadRoute()
    const response = await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        { id: 'res_1', participantId: 'p_1', athleteId: 'ath_1', skfId: 'SKF24001', athleteName: 'A Athlete', medal: 'gold', result: 'gold', category: 'kumite-individual' },
      ],
    }))

    expect(response.status).toBe(503)
    // Fails closed: the event is NOT exposed and no achievement is applied.
    expect(mocks.abortPublication).toHaveBeenCalledTimes(1)
    expect(mocks.completePublication).not.toHaveBeenCalled()
  })

  it('fails closed when the publication operation table is not applied', async () => {
    mocks.beginPublication.mockResolvedValue({ available: false, reason: 'table_missing' })

    const { POST } = await loadRoute()
    const response = await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'signed-token',
      results: [
        {
          id: 'res_1',
          participantId: 'p_1',
          athleteId: 'ath_1',
          skfId: 'SKF24001',
          athleteName: 'A Athlete',
          medal: 'gold',
          result: 'gold',
          category: 'kumite-individual',
        },
      ],
    }))
    const payload = await response.json()

    // Never a silent multi-step fallback: it refuses to publish.
    expect(response.status).toBe(503)
    expect(payload.success).toBe(false)
    expect(payload.code).toBe('PUBLICATION_UNAVAILABLE')
    expect(mocks.publishEventResultsAtomically).not.toHaveBeenCalled()
    expect(mocks.publishSyncedEventArtifacts).not.toHaveBeenCalled()
  })

  it('requires an authorized staff session', async () => {
    mocks.resolveFeeTrackStaffToken.mockResolvedValue(null)
    const { POST } = await loadRoute()
    const response = await POST(buildRequest({
      action: 'publish_event_results',
      eventId: 'ttn_route',
      staffToken: 'bad-token',
      results: [{ id: 'res_1', participantId: 'p_1', skfId: 'SKF24001', medal: 'gold' }],
    }))

    expect(response.status).toBe(401)
    expect(mocks.beginPublication).not.toHaveBeenCalled()
  })
})
