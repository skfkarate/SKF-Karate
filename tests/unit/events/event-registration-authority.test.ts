/**
 * Registration authority (E2).
 *
 * The integration route is driven through its real handler with the student
 * repository and event repository mocked, so the authority rules — never
 * trusting a request body for identity, failing closed on scope, rejecting
 * duplicates — are exercised on the actual code path.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveFeeTrackStaffToken: vi.fn(),
  getActiveStaffById: vi.fn(),
  getAllAthletesLive: vi.fn(),
  getEventByIdAdminLive: vi.fn(),
  updateEventRecordLive: vi.fn(),
}))

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  issueFeeTrackStaffToken: vi.fn(),
  isFeeTrackTokenSigningConfigured: vi.fn(() => true),
  resolveFeeTrackStaffToken: mocks.resolveFeeTrackStaffToken,
}))

vi.mock('@/lib/server/auth/staff', () => ({
  authorizeStaffCredentials: vi.fn(),
  getActiveStaffById: mocks.getActiveStaffById,
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAllAthletesLive: mocks.getAllAthletesLive,
  getAthleteBySkfIdLive: vi.fn(),
  updateAthleteLive: vi.fn(),
  updateAthleteEventArtifactsLive: vi.fn(),
}))

vi.mock('@/lib/server/repositories/events-live', () => ({
  createEventRecordLive: vi.fn(),
  deleteEventRecordLive: vi.fn(),
  getEventByIdAdminLive: mocks.getEventByIdAdminLive,
  updateEventRecordLive: mocks.updateEventRecordLive,
}))

vi.mock('@/lib/server/repositories/publication-transactions', () => ({
  abortPublication: vi.fn(),
  beginPublication: vi.fn(),
  bindPublicationSignature: vi.fn(),
  publishEventResultsAtomically: vi.fn(),
  sweepStalePublications: vi.fn(),
  commitPublicationBound: vi.fn(),
  completePublication: vi.fn(),
  publicationIdempotencyKey: vi.fn(() => 'op-key'),
  publicationResultsSignature: vi.fn(() => 'op-signature'),
  commitPublication: vi.fn(),
  getPublicationReconciliationQueue: vi.fn(),
  payloadDigest: vi.fn(() => 'digest'),
}))

vi.mock('@/lib/server/event-athlete-sync', () => ({
  clearSyncedEventArtifactsFromAthletes: vi.fn(),
  publishSyncedEventArtifacts: vi.fn(),
  syncStandaloneEventResultsToAthletes: vi.fn(),
  syncTournamentResultsToAthletes: vi.fn(),
  unpublishSyncedEventArtifacts: vi.fn(),
}))

vi.mock('@/lib/server/repositories/recognition-reviews', () => ({
  createRecognitionNomination: vi.fn(),
  listRecognitionNominations: vi.fn(async () => ({ nominations: [], available: true })),
  reviewRecognitionNomination: vi.fn(),
}))

vi.mock('@/lib/server/repositories/grading-attempts', () => ({
  applyGradingPromotionsForEvent: vi.fn(async () => ({ available: true, results: [] })),
  approveGradingPromotion: vi.fn(),
  buildAttemptKey: vi.fn(),
  listGradingAttempts: vi.fn(async () => []),
  readAssessmentRevision: vi.fn(async () => 'rev'),
  readPromotionApproval: vi.fn(async () => ({ available: true, valid: false, reason: 'approval_required', approval: null })),
  readQualification: vi.fn(),
  recordGradingAttempt: vi.fn(),
  summariseAttempts: vi.fn(() => ({ total: 0, passed: 0, failed: 0, outstanding: 0, applied: [] })),
}))

vi.mock('@/lib/server/repositories/shop', () => ({
  getAllShopOrders: vi.fn(async () => []),
  getProducts: vi.fn(async () => []),
  updateShopOrderStatus: vi.fn(),
  upsertProduct: vi.fn(),
}))

vi.mock('@/lib/server/revalidation', () => ({
  revalidateAthleteSitePaths: vi.fn(),
  revalidateEventSitePaths: vi.fn(),
  revalidatePortalSitePaths: vi.fn(),
  revalidateTournamentSitePaths: vi.fn(),
}))

vi.mock('@/lib/server/sheets', () => ({
  getPendingWebsiteSheetNotifications: vi.fn(async () => []),
  markWebsiteSheetNotificationContacted: vi.fn(),
}))

vi.mock('@/lib/server/site-analytics', () => ({
  getWebsiteAnalyticsSummary: vi.fn(async () => ({})),
}))

vi.mock('@/lib/server/repositories/portal-content-live', () => ({
  createPracticeFolder: vi.fn(),
  createPortalVideo: vi.fn(),
  deletePracticeFolder: vi.fn(),
  deletePracticePhoto: vi.fn(),
  deletePortalVideo: vi.fn(),
  getAllBranchTimetablesAdmin: vi.fn(async () => []),
  getAllPracticeFoldersAdmin: vi.fn(async () => []),
  getAllPracticePhotosAdmin: vi.fn(async () => []),
  getAllPortalVideosAdmin: vi.fn(async () => []),
  getHomePracticeAnalytics: vi.fn(async () => ({})),
  reorderPracticeContent: vi.fn(),
  updatePracticeFolder: vi.fn(),
  updatePortalVideo: vi.fn(),
}))

vi.mock('@/lib/server/repositories/gallery-live', () => ({
  createGalleryPhoto: vi.fn(),
  deleteGalleryPhoto: vi.fn(),
  GALLERY_CATEGORY_OPTIONS: [],
  getAllGalleryPhotosAdmin: vi.fn(async () => []),
  getEventGalleryPhotosAdmin: vi.fn(async () => []),
  updateGalleryPhoto: vi.fn(),
}))

vi.mock('@/src/server/services/admission.service', () => ({
  AdmissionService: {},
}))

vi.mock('@/src/server/services/event-fees.service', () => ({
  EventFeesService: {
    list: vi.fn(async () => ({ events: [] })),
    generate: vi.fn(),
    eligibleBeltExamRows: vi.fn(async () => ({ rows: [], summary: { eligible: 0, needsReview: 0, excluded: 0 } })),
  },
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: {
    roles: ['admin', 'instructor', 'fee_manager', 'fee_viewer'],
    getExamMonths: vi.fn(async () => []),
    setExamMonth: vi.fn(),
  },
}))

vi.mock('@/src/server/services/feetrack-push.service', () => ({
  getFeeTrackPushPublicKey: vi.fn(),
  saveFeeTrackPushSubscription: vi.fn(),
}))

import { POST } from '@/app/api/integrations/feetrack/route'

const ATHLETES = [
  {
    id: 'ath_mp_1',
    skfId: 'SKF26MP001',
    firstName: 'Asha',
    lastName: 'Rao',
    dateOfBirth: '2014-04-10',
    branchName: 'M P Sports Club',
    currentBelt: 'green-i',
    status: 'active',
  },
  {
    id: 'ath_hero_1',
    skfId: 'SKF26HH001',
    firstName: 'Bala',
    lastName: 'Kumar',
    dateOfBirth: '2012-01-05',
    branchName: 'Herohalli',
    currentBelt: 'blue',
    status: 'active',
  },
]

function eventFixture(participants: unknown[] = []) {
  return {
    id: 'evt_reg',
    slug: 'evt-reg',
    name: 'Registration Tournament',
    shortName: 'RegTournament',
    type: 'tournament',
    level: 'district',
    status: 'upcoming',
    date: '2026-06-15',
    endDate: '2026-06-15',
    venue: 'MPSC Hall',
    city: 'Bengaluru',
    state: 'Karnataka',
    description: 'Synthetic registration tournament fixture',
    coverImageUrl: '',
    affiliatedBody: 'SKF',
    hostingBranch: 'M P Sports Club',
    totalParticipants: 1,
    skfParticipants: 1,
    medals: '{"gold":0,"silver":0,"bronze":0}',
    participants,
    results: [],
    winners: [],
    isPublished: false,
    isResultsPublished: false,
    showInJourney: false,
  }
}

function request(action: string, body: Record<string, unknown>, staffId = 'staff_admin_1') {
  return new Request('http://127.0.0.1/api/integrations/feetrack', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-feetrack-api-key': 'synthetic-key',
    },
    body: JSON.stringify({ action, staffToken: `token:${staffId}`, ...body }),
  })
}

describe('event registration authority', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.FEETRACK_API_KEY = 'synthetic-key'
    process.env.FEETRACK_STAFF_TOKEN_SECRET = 'synthetic-staff-secret'
    mocks.resolveFeeTrackStaffToken.mockImplementation(async (token: string) => ({
      id: String(token).replace('token:', ''),
      name: 'Admin One',
      role: 'admin',
      branchScope: 'all',
    }))
    mocks.getActiveStaffById.mockImplementation(async (id: string) => ({
      id,
      name: 'Admin One',
      role: 'admin',
      branchScope: 'all',
    }))
    mocks.getAllAthletesLive.mockResolvedValue(ATHLETES)
    mocks.getEventByIdAdminLive.mockImplementation(async () => eventFixture())
    mocks.updateEventRecordLive.mockImplementation(async (_id: string, payload: Record<string, unknown>) => ({
      ...eventFixture(),
      ...payload,
      id: 'evt_reg',
      participants: (payload.participants as unknown[]) ?? [],
    }))
  })

  it('keeps Dan attendance attached to the assigned athlete, participant ID and target', async () => {
    const candidate = {
      id: 'stable', athleteId: 'ath_mp_1', skfId: 'SKF26MP001',
      athleteName: 'Asha Rao', qualificationTarget: 'Shodan',
    }
    mocks.getEventByIdAdminLive.mockResolvedValue({
      ...eventFixture([candidate]), type: 'grading', certificateCategory: 'D',
    })
    const update = (skfId: string, athleteId: string) => POST(request('upsert_event_registration', {
      eventId: 'evt_reg', registration: {
        participantId: 'stable', skfId, athleteId, attendance: 'present', qualificationTarget: 'Nidan',
      },
    }))
    expect((await update('SKF26HH001', 'ath_hero_1')).status).toBe(400)
    expect(mocks.updateEventRecordLive).not.toHaveBeenCalled()
    expect((await update(candidate.skfId, candidate.athleteId)).status).toBe(200)
    expect(mocks.updateEventRecordLive.mock.calls[0][1]).toMatchObject({
      participants: [expect.objectContaining({ ...candidate, registrationAttendance: 'present' })],
    })
  })

  it('registers a student using the authoritative identity and computed age', async () => {
    const response = await POST(
      request('upsert_event_registration', {
        eventId: 'evt_reg',
        registration: {
          skfId: 'SKF26MP001',
          // Forged metadata: none of this may reach the stored record.
          athleteName: 'Someone Else Entirely',
          branchName: 'Herohalli',
          belt: 'black',
          categories: ['kata-individual'],
          weightCategory: '-45 kg',
          weightVerified: true,
        },
      })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.success).toBe(true)
    const registration = payload.data.registration
    expect(registration.athleteName).toBe('Asha Rao')
    expect(registration.branchName).toBe('M P Sports Club')
    expect(registration.belt).toBe('green-i')
    expect(registration.skfId).toBe('SKF26MP001')
    // Actual age at the 2026-06-15 event date from the verified DOB.
    expect(registration.ageAtEvent).toBe(12)
    // Registration facts round-trip through the same keys the read mappers use.
    expect(registration.registrationAgeAtEvent).toBe(12)
    expect(registration.registrationWeightCategory).toBe('-45 kg')
    expect(registration.registrationWeightVerified).toBe(true)
    expect(registration.registrationAgeGroup).toBe('')

    const stored = mocks.updateEventRecordLive.mock.calls.at(-1)?.[1] as { participants: Array<Record<string, unknown>> }
    expect(stored.participants[0].athleteName).toBe('Asha Rao')
    expect(stored.participants[0].belt).toBe('green-i')
    expect(stored.participants[0].registrationWeightVerified).toBe(true)
  })

  it('re-registering the same student updates the existing registration instead of duplicating', async () => {
    const participants = [
      {
        id: 'p_evt_reg_ath_mp_1',
        athleteId: 'ath_mp_1',
        skfId: 'SKF26MP001',
        athleteName: 'Asha Rao',
        branchName: 'M P Sports Club',
        belt: 'green-i',
        registrationCategories: ['kata-individual'],
      },
    ]
    mocks.getEventByIdAdminLive.mockImplementation(async () => eventFixture(participants))
    mocks.updateEventRecordLive.mockImplementation(async (_id: string, payload: Record<string, unknown>) => ({
      ...eventFixture(participants),
      ...payload,
      id: 'evt_reg',
      participants: (payload.participants as unknown[]) ?? participants,
    }))

    const response = await POST(
      request('upsert_event_registration', {
        eventId: 'evt_reg',
        registration: { skfId: 'SKF26MP001', categories: ['kumite-individual'] },
      })
    )
    expect(response.status).toBe(200)
    const stored = mocks.updateEventRecordLive.mock.calls.at(-1)?.[1] as { participants: Array<Record<string, unknown>> }
    expect(stored.participants).toHaveLength(1)
    expect(stored.participants[0].registrationCategories).toEqual(['kumite-individual'])
  })

  it('is idempotent on retry: the same registration updates instead of duplicating', async () => {
    const participants = [
      {
        id: 'p_evt_reg_ath_mp_1',
        athleteId: 'ath_mp_1',
        skfId: 'SKF26MP001',
        athleteName: 'Asha Rao',
        branchName: 'M P Sports Club',
        belt: 'green-i',
        registrationCategories: ['kata-individual'],
      },
    ]
    mocks.getEventByIdAdminLive.mockImplementation(async () => eventFixture(participants))
    mocks.updateEventRecordLive.mockImplementation(async (_id: string, payload: Record<string, unknown>) => ({
      ...eventFixture(),
      ...payload,
      id: 'evt_reg',
      participants: (payload.participants as unknown[]) ?? [],
    }))

    const response = await POST(
      request('upsert_event_registration', {
        eventId: 'evt_reg',
        registration: {
          participantId: 'p_evt_reg_ath_mp_1',
          skfId: 'SKF26MP001',
          categories: ['kumite-individual'],
          weightVerified: true,
        },
      })
    )
    expect(response.status).toBe(200)
    const stored = mocks.updateEventRecordLive.mock.calls.at(-1)?.[1] as { participants: Array<Record<string, unknown>> }
    expect(stored.participants).toHaveLength(1)
    expect(stored.participants[0].registrationCategories).toEqual(['kumite-individual'])
  })

  it('fails closed on an unknown student', async () => {
    const response = await POST(
      request('upsert_event_registration', {
        eventId: 'evt_reg',
        registration: { skfId: 'SKF26XX999', categories: ['kata-individual'] },
      })
    )
    expect(response.status).toBe(404)
  })

  it('rejects a forged internal athlete ID that does not resolve', async () => {
    const response = await POST(
      request('upsert_event_registration', {
        eventId: 'evt_reg',
        registration: {
          athleteId: 'ath_does_not_exist',
          athleteName: 'Invented Student',
          branchName: 'M P Sports Club',
          belt: 'black',
          categories: ['kata-individual'],
        },
      })
    )
    const payload = await response.json()
    expect(response.status).toBe(404)
    expect(String(payload.error)).toContain('Student')
  })

  it('rejects a registration outside the staff branch scope', async () => {
    mocks.resolveFeeTrackStaffToken.mockImplementation(async (token: string) => ({
      id: String(token).replace('token:', ''),
      name: 'Branch Admin',
      role: 'admin',
      branchScope: 'M P Sports Club',
    }))
    const response = await POST(
      request('upsert_event_registration', {
        eventId: 'evt_reg',
        registration: { skfId: 'SKF26HH001', categories: ['kumite-individual'] },
      })
    )
    const payload = await response.json()
    expect(response.status).toBe(403)
    expect(String(payload.error)).toContain('branch scope')
  })

  it('bulk update verifies every student before writing anything', async () => {
    const participants = [
      {
        id: 'p_evt_reg_ath_mp_1',
        athleteId: 'ath_mp_1',
        skfId: 'SKF26MP001',
        athleteName: 'Asha Rao',
        branchName: 'M P Sports Club',
        belt: 'green-i',
        registrationCategories: [],
      },
    ]
    mocks.getEventByIdAdminLive.mockImplementation(async () => eventFixture(participants))

    const response = await POST(
      request('bulk_update_event_registrations', {
        eventId: 'evt_reg',
        updates: [
          { skfId: 'SKF26MP001', categories: ['kata-individual'], parentConfirmed: true },
          { skfId: 'SKF26MP001', categories: [], weightVerified: true },
          { skfId: 'SKF26XX999', categories: ['kumite-individual'] },
        ],
      })
    )
    const payload = await response.json()

    // A student that is not registered for this event fails the whole
    // operation closed: nothing is written for the valid rows either.
    expect(response.status).toBe(400)
    expect(payload.success).toBe(false)
    expect(JSON.stringify(payload)).toContain('SKF26XX999')
    expect(mocks.updateEventRecordLive).not.toHaveBeenCalled()
  })

  it('bulk update applies verified updates and keeps a concurrent participant', async () => {
    const participants = [
      {
        id: 'p_evt_reg_ath_mp_1',
        athleteId: 'ath_mp_1',
        skfId: 'SKF26MP001',
        athleteName: 'Asha Rao',
        branchName: 'M P Sports Club',
        belt: 'green-i',
        registrationCategories: [],
      },
      {
        id: 'p_evt_reg_ath_hero_1',
        athleteId: 'ath_hero_1',
        skfId: 'SKF26HH001',
        athleteName: 'Bala Kumar',
        branchName: 'Herohalli',
        belt: 'blue',
        registrationCategories: [],
      },
    ]
    mocks.getEventByIdAdminLive.mockImplementation(async () => eventFixture(participants))
    mocks.updateEventRecordLive.mockImplementation(async (_id: string, payload: Record<string, unknown>) => ({
      ...eventFixture(),
      ...payload,
      id: 'evt_reg',
      participants: (payload.participants as unknown[]) ?? [],
    }))

    const response = await POST(
      request('bulk_update_event_registrations', {
        eventId: 'evt_reg',
        updates: [{ skfId: 'SKF26MP001', categories: ['kata-individual'], parentConfirmed: true }],
      })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.data.updated).toBe(1)
    const stored = mocks.updateEventRecordLive.mock.calls.at(-1)?.[1] as { participants: Array<Record<string, unknown>> }
    // The other administrator's participant is preserved, not overwritten.
    expect(stored.participants).toHaveLength(2)
    expect(stored.participants[0].registrationParentConfirmed).toBe(true)
    expect(stored.participants[1].skfId).toBe('SKF26HH001')
  })
})