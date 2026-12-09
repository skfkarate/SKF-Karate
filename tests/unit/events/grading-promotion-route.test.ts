/**
 * Promotion approval actions (E6).
 *
 * The integration route is driven through its real handler with the grading
 * repository mocked, so the route-level guarantees are checked directly:
 * recording never applies a promotion, the approver is always the
 * authenticated staff identity, and rejected approvals never report success.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveFeeTrackStaffToken: vi.fn(),
  getActiveStaffById: vi.fn(),
  getAllAthletesLive: vi.fn(),
  getEventByIdAdminLive: vi.fn(),
  recordGradingAttempt: vi.fn(),
  approveGradingPromotion: vi.fn(),
  applyGradingPromotion: vi.fn(),
  readPromotionApproval: vi.fn(),
  readAssessmentRevision: vi.fn(),
  listGradingAttempts: vi.fn(),
  buildAttemptKey: vi.fn(() => 'exam:evt_grading:SKF26MP001:1'),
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
  updateEventRecordLive: vi.fn(),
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
  approveGradingPromotion: mocks.approveGradingPromotion,
  applyGradingPromotion: mocks.applyGradingPromotion,
  buildAttemptKey: mocks.buildAttemptKey,
  listGradingAttempts: mocks.listGradingAttempts,
  readAssessmentRevision: mocks.readAssessmentRevision,
  readPromotionApproval: mocks.readPromotionApproval,
  readQualification: vi.fn(),
  recordGradingAttempt: mocks.recordGradingAttempt,
  summariseAttempts: vi.fn(() => ({ total: 0, passed: 0, failed: 0, outstanding: 0, applied: [] })),
  validateAttempt: vi.fn(() => ({ allowed: true })),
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

vi.mock('@/lib/server/repositories/blackbelt-live', () => ({
  getAllBBCandidatesAcrossPrograms: vi.fn(async () => []),
  updateBBCandidateAdmin: vi.fn(),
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
]

function gradingEvent() {
  return {
    id: 'evt_grading',
    slug: 'evt-grading',
    name: 'Winter Grading',
    shortName: 'WinterGrading',
    type: 'grading',
    level: 'district',
    status: 'upcoming',
    date: '2026-07-12',
    endDate: '2026-07-12',
    venue: 'MPSC Hall',
    city: 'Bengaluru',
    state: 'Karnataka',
    description: 'Synthetic grading fixture',
    coverImageUrl: '',
    affiliatedBody: 'SKF',
    hostingBranch: 'M P Sports Club',
    totalParticipants: 1,
    skfParticipants: 1,
    medals: '{"gold":0,"silver":0,"bronze":0}',
    participants: [
      {
        id: 'p_evt_grading_ath_mp_1',
        athleteId: 'ath_mp_1',
        skfId: 'SKF26MP001',
        athleteName: 'Asha Rao',
        branchName: 'M P Sports Club',
        belt: 'green-i',
        registrationCategories: ['kata-individual'],
      },
    ],
    results: [],
    winners: [],
    isPublished: false,
    isResultsPublished: false,
    showInJourney: false,
  }
}

function attempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attempt_1',
    attemptKey: 'exam:evt_grading:SKF26MP001:1',
    skfId: 'SKF26MP001',
    eventId: 'evt_grading',
    eventName: 'Winter Grading',
    examDate: '2026-07-12',
    previousBelt: 'green-i',
    attemptedBelt: 'green-ii',
    awardedBelt: 'green-ii',
    beltRankOrder: 5,
    examinerName: 'Examiner One',
    assessmentScore: 82,
    grade: 'A',
    remarks: '',
    resultStatus: 'pass',
    promotionType: 'single',
    multiGradeAuthorizedBy: null,
    needsReview: false,
    certificateNumber: null,
    appliedToQualification: false,
    recognitionType: null,
    recordedBy: 'staff_admin_1',
    createdAt: '2026-07-12T10:00:00.000Z',
    ...overrides,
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

describe('grading promotion actions', () => {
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
    mocks.getEventByIdAdminLive.mockImplementation(async () => gradingEvent())
    mocks.recordGradingAttempt.mockResolvedValue({
      applied: true,
      attempt: attempt(),
      alreadyRecorded: false,
    })
    mocks.approveGradingPromotion.mockResolvedValue({
      approved: true,
      approval: { id: 'approval_1', attemptKey: 'exam:evt_grading:SKF26MP001:1' },
    })
    mocks.readPromotionApproval.mockResolvedValue({ available: true, valid: true, reason: '', approval: { id: 'approval_1' } })
    mocks.readAssessmentRevision.mockResolvedValue('revision-abc')
    mocks.listGradingAttempts.mockResolvedValue([attempt()])
  })

  it('records an attempt as a proposal and ignores a request-body approver', async () => {
    const response = await POST(
      request('record_grading_attempt', {
        eventId: 'evt_grading',
        attempt: {
          skfId: 'SKF26MP001',
          attemptedBelt: 'green-ii',
          awardedBelt: 'green-ii',
          resultStatus: 'pass',
          promotionType: 'multiple',
          multiGradeAuthorizedBy: 'Fake Approver',
        },
      })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.data.promotionState).toBe('proposed')
    expect(payload.data.appliedToQualification).toBe(false)

    const sent = mocks.recordGradingAttempt.mock.calls.at(-1)?.[0] as Record<string, unknown>
    // A request-body approver is history at most; it is never proof.
    expect(sent.multiGradeAuthorizedBy).toBeNull()
    expect(mocks.applyGradingPromotion).not.toHaveBeenCalled()
  })

  it('approves as the authenticated staff account, not a request-body identity', async () => {
    const response = await POST(
      request('approve_grading_promotion', {
        attemptKey: 'exam:evt_grading:SKF26MP001:1',
        approvedBy: 'staff_forged_9',
        approvedByName: 'Forged Person',
        assessmentRevision: 'revision-abc',
      })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.data.promotionState).toBe('approved')
    const sent = mocks.approveGradingPromotion.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(sent.approvedBy).toBe('staff_admin_1')
    expect(sent.approvedBy).not.toBe('staff_forged_9')
  })

  it('rejects approval from an unverifiable staff account', async () => {
    mocks.getActiveStaffById.mockResolvedValue(null)
    const response = await POST(
      request('approve_grading_promotion', { attemptKey: 'exam:evt_grading:SKF26MP001:1' })
    )
    expect(response.status).toBe(403)
    expect(mocks.approveGradingPromotion).not.toHaveBeenCalled()
  })

  it('rejects approval from a staff role that cannot approve', async () => {
    mocks.getActiveStaffById.mockResolvedValue({ id: 'staff_admin_1', role: 'student', branchScope: 'all' })
    const response = await POST(
      request('approve_grading_promotion', { attemptKey: 'exam:evt_grading:SKF26MP001:1' })
    )
    expect(response.status).toBe(403)
    expect(mocks.approveGradingPromotion).not.toHaveBeenCalled()
  })

  it('reports a database rejection such as self-approval or a stale revision', async () => {
    mocks.approveGradingPromotion.mockImplementation(async () => ({ approved: false, reason: 'self_approval' }))
    const response = await POST(
      request('approve_grading_promotion', { attemptKey: 'exam:evt_grading:SKF26MP001:1', assessmentRevision: 'revision-abc' })
    )
    const payload = await response.json()
    expect(response.status).toBe(400)
    expect(payload.success).toBe(false)
    expect(payload.error).toBe('self_approval')
  })

  it('rejects approval when assessment revision is missing', async () => {
    const response = await POST(
      request('approve_grading_promotion', { attemptKey: 'exam:evt_grading:SKF26MP001:1' })
    )
    const payload = await response.json()
    expect(response.status).toBe(400)
    // ValidationError shape: {success:false,error:{message,details:{assessmentRevision:[...]}}} or similar
    const detailText = JSON.stringify(payload)
    expect(detailText).toMatch(/assessment revision|assessmentRevision/i)
    expect(mocks.approveGradingPromotion).not.toHaveBeenCalled()
  })

  it('reports the promotion state without applying anything', async () => {
    mocks.readPromotionApproval.mockResolvedValue({ available: true, valid: false, reason: 'approval_required', approval: null })
    const response = await POST(
      request('get_grading_promotion_state', {
        attemptKey: 'exam:evt_grading:SKF26MP001:1',
        skfId: 'SKF26MP001',
      })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.data.promotionState).toBe('proposed')
    expect(payload.data.assessmentRevision).toBe('revision-abc')
    expect(mocks.applyGradingPromotion).not.toHaveBeenCalled()
  })

  it('reports an already-applied promotion as awarded', async () => {
    mocks.listGradingAttempts.mockResolvedValue([attempt({ appliedToQualification: true })])
    const response = await POST(
      request('get_grading_promotion_state', {
        attemptKey: 'exam:evt_grading:SKF26MP001:1',
        skfId: 'SKF26MP001',
      })
    )
    const payload = await response.json()
    expect(payload.data.promotionState).toBe('awarded')
  })
})
