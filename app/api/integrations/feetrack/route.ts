import { canonicalDanQualification } from '@/lib/grading/qualifications'
import { isCertificatesEnabled } from '@/lib/server/feature-flags'
import { listEventCertificates } from '@/lib/certificates/CertificateWorkflow'
import { canonicalBranchSlug } from '@/data/constants/branches'
import { canAccessBranchForScope } from '@/lib/server/auth/branch-scope'
import { assertFeeTrackActionAccess } from '@/lib/server/auth/feetrack-action-access'
import type { Session } from 'next-auth'
import { revalidatePath, revalidateTag } from 'next/cache'
import { ZodError } from 'zod'

import { ApiError, ConflictError } from '@/lib/server/api'
import {
  getPendingWebsiteSheetNotifications,
  markWebsiteSheetNotificationContacted,
} from '@/lib/server/sheets'
import { SHOP_PRODUCTS_CACHE_TAG } from '@/lib/shop/cache'
import { authorizeStaffCredentials, type AuthUser } from '@/lib/server/auth/staff'
import { issueFeeTrackStaffToken, isFeeTrackTokenSigningConfigured, resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { getWebsiteAnalyticsSummary } from '@/lib/server/site-analytics'
import type { TournamentRecord } from '@/data/types'

import { getAllAthletesLive } from '@/lib/server/repositories/athletes-live'
import {
  authorizedBranches,
  getStudentDocuments,
  getStudentFinance,
  getStudentProfile,
  getStudentSporting,
  searchStudents,
  updateStudentProfile as updateStudentProfileAuthoritative,
} from '@/lib/server/services/student-admin.service'
import {
  createEventRecordLive,
  deleteEventRecordLive,
  getEventByIdAdminLive,
  updateEventRecordLive,
} from '@/lib/server/repositories/events-live'
import {
  createPracticeFolder,
  createPortalVideo,
  deletePracticeFolder,
  deletePracticePhoto,
  deletePortalVideo,
  getAllBranchTimetablesAdmin,
  getAllPracticeFoldersAdmin,
  getAllPracticePhotosAdmin,
  getAllPortalVideosAdmin,
  getHomePracticeAnalytics,
  reorderPracticeContent,
  updatePracticeFolder,
  updatePortalVideo,
} from '@/lib/server/repositories/portal-content-live'
import {
  createGalleryPhoto,
  deleteGalleryPhoto,
  GALLERY_CATEGORY_OPTIONS,
  getAllGalleryPhotosAdmin,
  getEventGalleryPhotosAdmin,
  updateGalleryPhoto,
} from '@/lib/server/repositories/gallery-live'
import {
  getAllShopOrders,
  getProducts,
  getShopOrderById,
  updateShopOrderStatus,
  upsertProduct,
  type SaveShopProductInput,
} from '@/lib/server/repositories/shop'
import { cancelShopOrder } from '@/lib/server/repositories/shop-redemption-atomic'
import {
  createRecognitionNomination,
  listRecognitionNominations,
  reviewRecognitionNomination,
} from '@/lib/server/repositories/recognition-reviews'
import {
  applyGradingPromotionsForEvent,
  approveGradingPromotion,
  buildAttemptKey,
  listGradingAttempts,
  readAssessmentRevision,
  readPromotionApproval,
  readQualification,
  recordGradingAttempt,
  summariseAttempts,
} from '@/lib/server/repositories/grading-attempts'
import { getActiveStaffById } from '@/lib/server/auth/staff'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import {
  clearSyncedEventArtifactsFromAthletes,
  syncStandaloneEventResultsToAthletes,
  syncTournamentResultsToAthletes,
  unpublishSyncedEventArtifacts,
} from '@/lib/server/event-athlete-sync'
import {
  abortPublication,
  beginPublication,
  sweepStalePublications,
  bindPublicationSignature,
  completePublication,
  getQualificationRecoveryQueue,
  publishEventResultsAtomically,
  publicationIdempotencyKey,
  publicationResultsSignature,
  setPublicationQualificationApplyState,
} from '@/lib/server/repositories/publication-transactions'
import {
  prepareEventCertificates,
} from '@/lib/certificates/CertificateWorkflow'
import { resolveServerAthleteProfilePhoto } from '@/lib/server/profile-photos'
import {
  revalidateAthleteSitePaths,
  revalidateEventSitePaths,
  revalidatePortalSitePaths,
  revalidateTournamentSitePaths,
} from '@/lib/server/revalidation'
import {
  validateEventPayload,
  validateTournamentPayload,
} from '@/lib/server/validation'
import { normaliseSkfId } from '@/lib/utils/registration'
import {
  admissionBranchSettingsSchema,
  admissionListQuerySchema,
  admissionPromoCodeSchema,
  admissionRejectSchema,
} from '@/src/server/api/validators/admission.validator'
import {
  eventFeeConfigSchema,
  eventFeeDepositSchema,
  eventFeeExpenseSchema,
  eventFeeGenerateSchema,
  editMonthlyFeeSchema,
  eventFeePreviewSchema,
  feeReminderSendSchema,
  feeTypeSchema,
  manualStudentFeeSchema,
  feeRemovalSchema,
} from '@/src/server/api/validators/fees.validator'
import { AppError, AuthenticationError, AuthorizationError, NotFoundError, RateLimitError, ValidationError } from '@/src/server/lib/errors'
import { logger } from '@/src/server/lib/logger'
import { applyRateLimit } from '@/src/server/lib/rate-limit'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { AdmissionService, assertAdmissionScope } from '@/src/server/services/admission.service'
import { EventFeesService } from '@/src/server/services/event-fees.service'
import { FeeOperationsService } from '@/src/server/services/fee-operations.service'
import {
  getFeeTrackNotificationReadiness,
  saveFeeTrackPushSubscription,
  deviceAction,
  readNoticeState,
} from '@/src/server/services/feetrack-push.service'

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

const FEE_TRACK_ROLES = new Set(FeeOperationsService.roles)
const FEE_TRACK_EVENT_WRITE_ROLES = new Set(['admin', 'instructor', 'fee_manager'])
const MAX_INTEGRATION_BODY_BYTES = 1024 * 1024

type ActionBody = Record<string, unknown> & {
  action?: string
  staffToken?: string
}

type FeeTrackSession = Session & {
  user: Session['user'] & {
    id: string
    name: string
    role: string
    branchScope?: string
  }
}

type LedgerEntry = {
  id?: string
  skfId: string
  feeType: string
  amount: number
  status: string
  receiptId?: string | null
  paidDate?: string | null
  sourceId?: string | null
  sourceLabel?: string | null
  dueDate?: string | null
  metadata?: Record<string, unknown>
  month?: string
  year?: number
}

type FeeTrackAthlete = {
  id?: string | null
  skfId?: string | null
  firstName?: string | null
  lastName?: string | null
  dateOfBirth?: string | null
  branchName?: string | null
  currentBelt?: string | null
  gender?: string | null
  photoUrl?: string | null
  status?: string | null
}

type FeeTrackEventParticipant = {
  qualificationTarget?: string | null
  id?: string | null
  athleteId?: string | null
  athleteName?: string | null
  skfId?: string | null
  branchName?: string | null
  belt?: string | null
  photoUrl?: string | null

  registrationCategories?: string[]
  registrationAgeGroup?: string
  registrationAgeAtEvent?: number | null
  registrationWeightCategory?: string
  /** Legacy keys written by an earlier build; read for compatibility only. */
  ageGroup?: string
  weightCategory?: string
  registrationWeightVerified?: boolean | null
  registrationParentConfirmed?: boolean | null
  registrationApproved?: boolean | null
  registrationAttendance?: 'present' | 'absent' | null
  registrationWithdrawn?: boolean
  registrationFeeCategory?: string
  registrationNotes?: string
}

type FeeTrackEventResult = Record<string, unknown> & {
  id?: string
  participantId?: string
  athleteId?: string
  athleteName?: string
  skfId?: string
  branchName?: string
  belt?: string
  photoUrl?: string
  medal?: string
  result?: string
  position?: number | string
  category?: string
  ageGroup?: string
  weightCategory?: string
  difficultyLevel?: number | string
  wins?: number | string
  beltAwarded?: string
  promotion?: string
  promotionType?: string
  doublePromotion?: boolean
  examiner?: string
  grade?: string
  score?: number | string
  daysAttended?: number | string
  specialAward?: string
  award?: string
  awardRank?: number | string
  recognitionType?: string
  notes?: string
}

type FeeTrackEvent = Record<string, unknown> & {
  id: string
  slug?: string
  name: string
  shortName?: string
  type?: string
  level?: string
  status?: string
  date?: string
  endDate?: string
  venue?: string
  city?: string
  state?: string
  description?: string
  coverImageUrl?: string
  affiliatedBody?: string
  totalParticipants?: number
  skfParticipants?: number
  hostingBranch?: string
  isPublished?: boolean
  isFeatured?: boolean
  isResultsPublished?: boolean
  showInJourney?: boolean
  participants?: FeeTrackEventParticipant[]
  results?: FeeTrackEventResult[]
  winners?: FeeTrackEventResult[]
  resultsAppliedAt?: string
}

/**
 * Server-side self-approval policy for recognition nominations.
 *
 * A staff member may not approve a nomination they created themselves. Only an
 * explicitly configured server-side policy can allow an administrator to do so
 * — a flag in the request body never can, because the body is supplied by the
 * very party being authorized.
 */
const RECOGNITION_SELF_APPROVAL_POLICY: 'never' | 'admin' =
  String(process.env.RECOGNITION_SELF_APPROVAL_POLICY || '').trim().toLowerCase() === 'admin'
    ? 'admin'
    : 'never'

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('Cache-Control', 'private, no-store')
  responseHeaders.set('X-Content-Type-Options', 'nosniff')

  return Response.json(data, {
    status,
    headers: responseHeaders,
  })
}

async function applyIntegrationRateLimit(request: Request) {
  const rateLimit = await applyRateLimit(request, 'authed', 'feetrack-integration')
  if (!rateLimit.allowed) {
    throw new RateLimitError(rateLimit.headers)
  }
  return rateLimit.headers
}

async function readActionBody(request: Request): Promise<ActionBody> {
  const contentLength = request.headers.get('content-length')
  if (contentLength) {
    const parsedLength = Number(contentLength)
    if (Number.isFinite(parsedLength) && parsedLength > MAX_INTEGRATION_BODY_BYTES) {
      throw new ValidationError({
        body: [`Request body exceeds ${MAX_INTEGRATION_BODY_BYTES} bytes.`],
      })
    }
  }

  let text: string
  try {
    text = await request.text()
  } catch {
    throw new ValidationError({ body: ['Invalid request body.'] })
  }

  const byteLength = new TextEncoder().encode(text).byteLength
  if (byteLength > MAX_INTEGRATION_BODY_BYTES) {
    throw new ValidationError({
      body: [`Request body exceeds ${MAX_INTEGRATION_BODY_BYTES} bytes.`],
    })
  }

  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected JSON object.')
    }
    return parsed as ActionBody
  } catch {
    throw new ValidationError({ body: ['Invalid JSON body.'] })
  }
}

function integrationContext(body: ActionBody | null) {
  return {
    action: body?.action || 'unknown',
    branch: body?.branch,
    status: body?.status,
    month: body?.month,
    year: body?.year,
  }
}

function assertApiKey(request: Request) {
  const expected = process.env.FEETRACK_API_KEY
  if (!expected) {
    throw new AppError(
      'FEETRACK_NOT_CONFIGURED',
      'FeeTrack integration API key is not configured.',
      503
    )
  }

  const actual = request.headers.get('x-feetrack-api-key') || ''
  if (!timingSafeStringEqual(actual, expected)) {
    throw new AuthenticationError('Invalid FeeTrack integration key.')
  }
}

function sessionFromStaff(staff: AuthUser): FeeTrackSession {
  return {
    expires: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
    user: {
      id: staff.id,
      name: staff.name || staff.id,
      role: staff.role,
      // Preserve explicit scope only; missing/blank scope must not become global.
      branchScope: staff.branchScope ?? '',
    },
  } as FeeTrackSession
}

async function assertStaff(body: ActionBody) {
  // Identity MUST come from the backend-signed token. The API key only proves
  // the request came from FeeTrack; it is never a role grant. Role, branch and
  // active status are reloaded from the staff account on every request.
  const staff = await resolveFeeTrackStaffToken(body.staffToken)
  if (!staff?.id || !staff.role) {
    throw new AuthenticationError('FeeTrack staff session is required.')
  }

  if (!FEE_TRACK_ROLES.has(staff.role)) {
    throw new AuthorizationError('This staff account cannot access FeeTrack.')
  }

  return sessionFromStaff(staff)
}

function normalizeKey(value: unknown) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeBranch(value: unknown, options: { allowOverall?: boolean } = {}) {
  const raw = String(value || '').trim()
  const key = normalizeKey(raw)

  if (options.allowOverall && (!key || key === 'overall' || key === 'all' || key === 'both')) {
    return ''
  }

  if (['mpsc', 'mp', 'mp sports club', 'm p sports club'].includes(key)) {
    return 'M P Sports Club'
  }

  if (['herohalli', 'hero'].includes(key)) {
    return 'Herohalli'
  }

  throw new ValidationError({ branch: ['FeeTrack currently supports only M P Sports Club and Herohalli.'] })
}

function normalizeScope(value: unknown) {
  const key = normalizeKey(value)
  if (['mpsc', 'mp', 'mp sports club', 'm p sports club'].includes(key)) return 'M P Sports Club'
  if (['herohalli', 'hero'].includes(key)) return 'Herohalli'
  if (!key || key === 'both' || key === 'all' || key === 'bangalore') return 'Both'
  return String(value || '').trim() || 'Both'
}

function feeTrackScope(value: unknown) {
  const key = normalizeKey(value)
  if (['m p sports club', 'mp sports club', 'mpsc', 'mp'].includes(key)) return 'MPSC'
  if (key === 'herohalli') return 'Herohalli'
  if (!key || key === 'both' || key === 'all' || key === 'bangalore') return 'Both'
  return String(value || '').trim() || 'Both'
}

function assertEventWrite(session: FeeTrackSession) {
  if (!FEE_TRACK_EVENT_WRITE_ROLES.has(session.user.role)) {
    throw new AuthorizationError('Fee viewer access is read-only.')
  }
}

function isExplicitGlobalScope(value: unknown) {
  const key = normalizeKey(value)
  return key === 'all' || key === 'global' || key === 'both'
}

function sessionBranchScope(session: FeeTrackSession) {
  const raw = (session.user as { branchScope?: string } | undefined)?.branchScope
  return raw === null || raw === undefined ? '' : String(raw).trim()
}

function canAccessBranch(session: FeeTrackSession, branch?: string | null) {
  return canAccessBranchForScope(sessionBranchScope(session), branch ?? undefined)
}

function assertBranchAccess(session: FeeTrackSession, branch?: string | null) {
  if (!canAccessBranch(session, branch)) {
    throw new AuthorizationError('This event is outside your branch scope.')
  }
}

function defaultEventBranch(session: FeeTrackSession) {
  const rawScope = sessionBranchScope(session)
  if (isExplicitGlobalScope(rawScope) || !normalizeKey(rawScope)) return ''
  return normalizeBranch(rawScope)
}

function slugify(value: unknown) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
}

function nameForAthlete(athlete: FeeTrackAthlete) {
  return [athlete.firstName, athlete.lastName].filter(Boolean).join(' ').trim() || String(athlete.skfId || 'SKF Athlete')
}

function resolvedProfilePhoto(source: {
  skfId?: string | null
  photoUrl?: string | null
  gender?: string | null
}) {
  return resolveServerAthleteProfilePhoto({
    skfId: source.skfId || '',
    photoUrl: source.photoUrl || '',
    gender: source.gender || '',
  })
}

function mapAthleteForFeeTrack(athlete: FeeTrackAthlete) {
  return {
    id: String(athlete.id || ''),
    skfId: String(athlete.skfId || ''),
    firstName: String(athlete.firstName || ''),
    lastName: String(athlete.lastName || ''),
    branchName: String(athlete.branchName || ''),
    currentBelt: String(athlete.currentBelt || ''),
    photoUrl: resolvedProfilePhoto(athlete),
  }
}

function mapEventParticipant(participant: FeeTrackEventParticipant) {
  return {
    qualificationTarget: participant.qualificationTarget,
    id: String(participant.id || ''),
    athleteId: String(participant.athleteId || ''),
    athleteName: String(participant.athleteName || participant.skfId || 'SKF Athlete'),
    skfId: String(participant.skfId || ''),
    branchName: String(participant.branchName || ''),
    belt: String(participant.belt || ''),
    photoUrl: resolvedProfilePhoto(participant),
    // Registration metadata. Payment status is deliberately absent: paying a fee
    // is not participation, approval or sporting achievement.
    registrationCategories: participant.registrationCategories ?? [],
    registrationAgeGroup: String(participant.registrationAgeGroup || ''),
    // Actual age at the event date from the verified DOB. Null means unknown;
    // the workspace shows it as unknown and never substitutes the age group.
    registrationAgeAtEvent: typeof participant.registrationAgeAtEvent === 'number'
      ? participant.registrationAgeAtEvent
      : null,
    registrationWeightCategory: String(participant.registrationWeightCategory || ''),
    registrationWeightVerified: participant.registrationWeightVerified ?? null,
    registrationParentConfirmed: participant.registrationParentConfirmed ?? null,
    registrationApproved: participant.registrationApproved ?? null,
    registrationAttendance: participant.registrationAttendance ?? null,
    registrationWithdrawn: participant.registrationWithdrawn ?? false,
    registrationFeeCategory: String(participant.registrationFeeCategory || ''),
    registrationNotes: String(participant.registrationNotes || ''),
  }
}

function mapEventResult(result: FeeTrackEventResult) {
  return {
    ...result,
    photoUrl: resolvedProfilePhoto({
      skfId: String(result.skfId || ''),
      photoUrl: String(result.photoUrl || ''),
    }),
  }
}

function mapEventForFeeTrack(event: FeeTrackEvent) {
  return {
    id: event.id,
    slug: event.slug || '',
    name: event.name,
    shortName: event.shortName || event.name,
    type: event.type || '',
    level: event.level || '',
    status: event.status || '',
    date: event.date || '',
    endDate: event.endDate || '',
    venue: event.venue || '',
    city: event.city || '',
    state: event.state || '',
    description: event.description || '',
    coverImageUrl: event.coverImageUrl || '',
    affiliatedBody: event.affiliatedBody || '',
    totalParticipants: Number(event.totalParticipants || 0),
    skfParticipants: Number(event.skfParticipants || 0),
    hostingBranch: event.hostingBranch || '',
    certificateCategory: event.certificateCategory ?? null,
    qualificationTarget: event.qualificationTarget ?? null,
    isPublished: Boolean(event.isPublished),
    isFeatured: Boolean(event.isFeatured),
    isResultsPublished: Boolean(event.isResultsPublished),
    showInJourney: Boolean(event.showInJourney),
    participants: (event.participants || []).map(mapEventParticipant),
    results: Array.isArray(event.results) ? event.results.map(mapEventResult) : [],
    resultsAppliedAt: event.resultsAppliedAt || '',
  }
}

function collectParticipantSkfIds(event: FeeTrackEvent | null | undefined) {
  return new Set(
    (event?.participants || [])
      .map((participant) => normaliseSkfId(String(participant.skfId || '')))
      .filter(Boolean)
  )
}

async function withLegacyApiError<T>(callback: () => Promise<T> | T) {
  try {
    return await callback()
  } catch (error) {
    if (error instanceof ApiError) {
      const status = Number.isFinite(error.status) ? error.status : 400
      const code = status === 409 ? 'CONFLICT' : status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR'
      throw new AppError(code, error.message, status, error.details)
    }
    throw error
  }
}

function monthName(input: unknown) {
  if (typeof input === 'number' || /^\d+$/.test(String(input || '').trim())) {
    const index = Number(input)
    if (index >= 0 && index < MONTHS.length) return MONTHS[index]
  }

  const key = String(input || '').trim().toLowerCase()
  const match = MONTHS.find((month) => {
    const lower = month.toLowerCase()
    return lower === key || lower.slice(0, 3) === key.slice(0, 3)
  })

  return match || MONTHS[new Date().getMonth()]
}

function requireMonthName(input: unknown) {
  const raw = String(input || '').trim()
  if (/^\d+$/.test(raw)) {
    const index = Number(raw)
    if (index >= 0 && index < MONTHS.length) return MONTHS[index]
    throw new ValidationError({ month: ['Choose a valid month.'] })
  }

  const key = raw.toLowerCase()
  if (key.length < 3) throw new ValidationError({ month: ['Choose a valid month.'] })
  const match = MONTHS.find((month) => {
    const lower = month.toLowerCase()
    return lower === key || lower.slice(0, 3) === key.slice(0, 3)
  })
  if (!match) throw new ValidationError({ month: ['Choose a valid month.'] })
  return match
}

function monthNameFromDateValue(input: unknown) {
  const raw = String(input || '').trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const parsed = new Date(`${raw.slice(0, 10)}T00:00:00.000Z`)
    if (Number.isFinite(parsed.getTime())) return MONTHS[parsed.getUTCMonth()]
  }
  return monthName(input)
}

function monthIndex(input: unknown) {
  const normalized = monthName(input)
  return MONTHS.findIndex((month) => month === normalized)
}

function optionalMonthIndex(input: unknown) {
  const raw = String(input || '').trim()
  if (!raw) return null
  return monthIndex(raw)
}

function targetYear(input: unknown) {
  const year = Number(input || new Date().getFullYear())
  return Number.isFinite(year) ? Math.trunc(year) : new Date().getFullYear()
}

function statusToMonthStatus(status: string) {
  if (status === 'paid') return 'Paid'
  if (status === 'break') return 'Break'
  if (status === 'discontinued') return 'Discontinued'
  if (status === 'waived') return 'N/A'
  if (status === 'pending_verification') return 'Pending Verification'
  return 'Pending'
}

function readAmount(value: unknown) {
  const amount = Number(value || 0)
  return Number.isFinite(amount) ? Math.max(0, amount) : 0
}

function readSignedAmount(value: unknown) {
  const amount = Number(value || 0)
  return Number.isFinite(amount) ? amount : 0
}

function hasAmount(value: unknown) {
  return value !== undefined && value !== null && value !== ''
}

function stringArray(value: unknown) {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry || '').trim()).filter(Boolean)
  }
  const single = String(value || '').trim()
  return single ? [single] : []
}

function compactDate(value: unknown) {
  return String(value || '').split('T')[0] || ''
}

async function getNonRecurringRows(session: FeeTrackSession, year: number, branch: string) {
  const ledger = await FeeOperationsService.getLedger(session, {
    year,
    city: 'bangalore',
    branch,
    feeType: 'all',
  })
  const bySkfId = new Map<string, { admission?: LedgerEntry; dress?: LedgerEntry; eventDues: LedgerEntry[] }>()

  for (const entry of ledger.entries as LedgerEntry[]) {
    if (!['admission', 'dress', 'belt_exam', 'tournament', 'event', 'other'].includes(entry.feeType)) continue
    const current = bySkfId.get(entry.skfId) || { eventDues: [] }
    if (entry.feeType === 'admission' && !current.admission) current.admission = entry
    if (entry.feeType === 'dress' && !current.dress) current.dress = entry
    if (['belt_exam', 'tournament', 'event', 'other'].includes(entry.feeType)) current.eventDues.push(entry)
    bySkfId.set(entry.skfId, current)
  }

  return bySkfId
}

function mapStudent(
  row: Record<string, unknown>,
  extras?: { admission?: LedgerEntry; dress?: LedgerEntry; eventDues?: LedgerEntry[] },
  period?: { month: string; year: number }
) {
  const rawStatus = String(row.status || 'due')
  const billingStatus = normalizeKey(row.billingStatus)
  const status = billingStatus === 'discontinued' && rawStatus === 'waived'
    ? 'discontinued'
    : rawStatus
  const joinDate = String(row.joinDate || '')
  const joined = joinDate ? new Date(joinDate) : null
  const admission = extras?.admission
  const dress = extras?.dress
  const eventDues = (extras?.eventDues || []).map((due) => ({
    id: String(due.id || ''),
    eventId: String(due.sourceId || ''),
    label: String(due.sourceLabel || ledgerCategoryLabel(due.feeType)),
    feeType: String(due.feeType || 'event'),
    amount: readAmount(due.amount),
    status: String(due.status || 'due'),
    receiptId: due.receiptId || null,
    dueDate: String(due.dueDate || ''),
    month: due.month || '',
    year: due.year || 0,
    proofId: String(due.metadata?.latestProofId || '') || null,
  }))
  const monthStatus = statusToMonthStatus(status)
  const pendingFees: Array<Record<string, unknown>> = []

  if (row.feeRecordId && isReminderPayableStatus(status) && period) {
    const label = String(row.sourceLabel || '') || ledgerCategoryLabel('monthly')
    pendingFees.push({
      id: String(row.feeRecordId),
      feeRecordId: String(row.feeRecordId),
      feeType: 'monthly',
      label: pendingFeeLabel({ feeType: 'monthly', sourceLabel: label, month: period.month, year: period.year }),
      amount: readAmount(row.amount),
      status,
      month: period.month,
      monthIndex: monthIndex(period.month),
      year: period.year,
    })
  }

  if (admission && isReminderPayableStatus(admission.status)) {
    pendingFees.push({
      id: String(admission.id || ''),
      feeRecordId: String(admission.id || ''),
      feeType: 'admission',
      label: pendingFeeLabel({ feeType: 'admission', sourceLabel: admission.sourceLabel, month: admission.month, year: admission.year }),
      amount: readAmount(admission.amount),
      status: admission.status,
      month: admission.month || '',
      monthIndex: admission.month ? monthIndex(admission.month) : null,
      year: admission.year || 0,
    })
  }

  if (dress && isReminderPayableStatus(dress.status)) {
    pendingFees.push({
      id: String(dress.id || ''),
      feeRecordId: String(dress.id || ''),
      feeType: 'dress',
      label: pendingFeeLabel({ feeType: 'dress', sourceLabel: dress.sourceLabel, month: dress.month, year: dress.year }),
      amount: readAmount(dress.amount),
      status: dress.status,
      month: dress.month || '',
      monthIndex: dress.month ? monthIndex(dress.month) : null,
      year: dress.year || 0,
    })
  }

  for (const due of eventDues) {
    if (!isReminderPayableStatus(due.status)) continue
    pendingFees.push({
      id: due.id,
      feeRecordId: due.id,
      feeType: due.feeType,
      label: pendingFeeLabel({ feeType: due.feeType, sourceLabel: due.label, month: due.month, year: due.year }),
      amount: due.amount,
      status: due.status,
      month: due.month,
      monthIndex: due.month ? monthIndex(due.month) : null,
      year: due.year,
      eventId: due.eventId,
      dueDate: due.dueDate,
    })
  }

  return {
    id: row.skfId,
    name: row.name,
    parentName: row.parentName || '',
    status: monthStatus === 'Discontinued'
      ? 'Discontinued'
      : monthStatus === 'Break'
        ? 'Break'
        : 'Active',
    fee: readAmount(row.amount),
    feeEdited: Boolean((row.metadata as Record<string, unknown> | undefined)?.manualFeeEdit),
    phone: row.phone || '',
    whatsapp: row.phone || '',
    dateOfBirth: row.dateOfBirth || '',
    email: row.email || '',
    gender: row.gender || '',
    photoUrl: row.photoUrl || '',
    hasProfilePhoto: Boolean(row.hasProfilePhoto),
    paid: status === 'paid',
    monthStatus,
    joinMonth: joined && Number.isFinite(joined.getTime()) ? joined.getMonth() : 0,
    originalFee: readAmount(row.originalAmount),
    baseMonthlyFee: readAmount(row.baseMonthlyFee),
    creditApplied: readAmount(row.creditApplied),
    trainingMonths: readAmount(row.trainingMonths),
    trainingExperience: String(row.trainingExperience || ''),
    receiptId: row.receiptId || null,
    paidDate: row.paidDate || null,
    admissionFee: admission ? readAmount(admission.amount) : undefined,
    admissionStatus: admission?.status === 'paid' ? 'Paid' : admission ? 'Pending' : undefined,
    admissionReceiptId: admission?.receiptId || null,
    dressFee: dress ? readAmount(dress.amount) : undefined,
    dressCost: dress ? readAmount(dress.metadata?.dressCost) : undefined,
    dressStatus: dress?.status === 'paid' ? 'Paid' : dress ? 'Pending' : undefined,
    dressReceiptId: dress?.receiptId || null,
    eventDues,
    pendingFees,
    pendingFeeTotal: pendingFees.reduce((sum, fee) => sum + readAmount(fee.amount), 0),
  }
}

function mapCredit(row: Record<string, unknown>) {
  return {
    id: String(row.id || ''),
    studentId: String(row.skf_id || ''),
    studentName: String(row.athleteName || 'SKF Athlete'),
    amount: readAmount(row.amount),
    reason: String(row.reason || ''),
    dateEarned: compactDate(row.earned_at || row.created_at),
    usedInMonth: row.used_month ? monthIndex(row.used_month) : null,
    usedDate: compactDate(row.used_at),
    isUsed: String(row.status || '') === 'used',
    description: String(row.description || ''),
  }
}

function mapExpense(row: Record<string, unknown>) {
  return {
    id: String(row.id || row.expense_code || ''),
    month: monthIndex(row.month),
    year: String(row.year || new Date().getFullYear()),
    title: String(row.title || ''),
    description: String(row.description || ''),
    scope: feeTrackScope(row.scope),
    amount: readAmount(row.amount),
    dateAdded: compactDate(row.created_at),
  }
}

function mapPaymentProof(row: Record<string, unknown>) {
  const metadata = (row.metadata && typeof row.metadata === 'object')
    ? row.metadata as Record<string, unknown>
    : {}
  const proofMonth = metadata.month || row.month
  const proofYear = metadata.year || row.year

  return {
    id: String(row.id || ''),
    studentId: String(row.skf_id || ''),
    studentName: String(row.athleteName || 'SKF Athlete'),
    branch: feeTrackScope(row.branch),
    amount: readAmount(row.amount),
    submittedAt: String(row.submitted_at || ''),
    paymentReference: String(row.payment_reference || ''),
    proofUrl: String(row.signedUrl || ''),
    proofFilename: String(row.proof_filename || ''),
    feeType: String(metadata.feeType || 'monthly'),
    sourceLabel: String(metadata.sourceLabel || ''),
    month: optionalMonthIndex(proofMonth),
    monthName: proofMonth ? monthName(proofMonth) : '',
    year: proofYear ? targetYear(proofYear) : new Date().getFullYear(),
    status: String(row.status || 'submitted'),
  }
}

function mapDevelopmentFund(data: Record<string, unknown>) {
  const monthlyBreakdown = ((data.monthlyBreakdown as Record<string, unknown>[]) || []).map((row) => ({
    month: monthIndex(row.month),
    year: String(row.year || data.year || new Date().getFullYear()),
    collected: readAmount(row.collected),
    devFund: readAmount(row.devFund),
    spent: readAmount(row.spent),
    carryForward: readSignedAmount(row.carryForward),
  }))

  const expenses = ((data.expenses as Record<string, unknown>[]) || []).map(mapExpense)

  return {
    branch: 'All',
    monthlyBreakdown,
    expenses,
    totalContributions: readAmount(data.totalContributions),
    totalSpent: readAmount(data.totalSpent),
    availableBalance: readSignedAmount(data.availableBalance),
    reserveUsed: 0,
  }
}

async function login(body: ActionBody) {
  const username = String(body.username || '')
  const password = String(body.password || '')
  const staff = await authorizeStaffCredentials(username, password)
  if (!staff || !FEE_TRACK_ROLES.has(staff.role)) {
    throw new AuthenticationError('Invalid FeeTrack credentials.')
  }

  if (!isFeeTrackTokenSigningConfigured()) {
    throw new AppError(
      'FEETRACK_NOT_CONFIGURED',
      'FeeTrack staff token signing is not configured. Set FEETRACK_STAFF_TOKEN_SECRET.',
      503
    )
  }

  return {
    success: true,
    staff: {
      id: staff.id,
      name: staff.name || staff.id,
      role: staff.role,
      // Preserve explicit scope only; missing/blank scope must not become global.
      branchScope: staff.branchScope ?? '',
      sessionToken: issueFeeTrackStaffToken(staff.id),
    },
  }
}

async function getStudents(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch)
  const year = targetYear(body.year)
  const month = monthName(body.month)
  const [studentData, breakData, waivedData, nonRecurring] = await Promise.all([
    FeeOperationsService.getStudents(session, {
      year,
      month,
      city: 'bangalore',
      branch,
    }),
    FeeOperationsService.getStudents(session, {
      year,
      month,
      city: 'bangalore',
      branch,
      status: 'break',
    }),
    FeeOperationsService.getStudents(session, {
      year,
      month,
      city: 'bangalore',
      branch,
      status: 'waived',
    }),
    getNonRecurringRows(session, year, branch),
  ])
  const billableStudents = studentData.students as Record<string, unknown>[]
  const breakStudents = (breakData.students as Record<string, unknown>[]) || []
  const discontinuedStudents = ((waivedData.students as Record<string, unknown>[]) || [])
    .filter((student) => normalizeKey(student.billingStatus) === 'discontinued')

  const bySkfId = new Map<string, Record<string, unknown>>()
  for (const student of [...billableStudents, ...breakStudents, ...discontinuedStudents]) {
    bySkfId.set(String(student.skfId || ''), student)
  }

  return {
    success: true,
    students: Array.from(bySkfId.values()).map((student: Record<string, unknown>) =>
      mapStudent(student, nonRecurring.get(String(student.skfId || '')), { month, year })
    ),
  }
}

/**
 * Resolve one student by SKF ID without a client-supplied branch.
 *
 * Resolution is anchored on the permanent athlete identity, so it works for a
 * new joiner, a student on a break, a discontinued student, or any student
 * without a current-month fee row. The fee summary is best-effort and never
 * fabricates a zero balance when the financial read is unavailable.
 */
async function findStudent(session: FeeTrackSession, body: ActionBody) {
  const skfId = String(body.skfId || '').trim().toUpperCase()
  if (!skfId) throw new ValidationError({ skfId: ['Student SKF ID is required.'] })

  let profile
  try {
    profile = await getStudentProfile(session, { skfId })
  } catch (error) {
    // Unknown and out-of-scope students fail closed identically.
    if (error instanceof NotFoundError || error instanceof AuthorizationError) {
      return { success: true, student: null }
    }
    throw error
  }

  const year = targetYear(body.year)
  const month = monthName(body.month)
  let feeEntry: Record<string, unknown> | null = null
  let financeAvailable = true
  try {
    const data = await FeeOperationsService.getStudent(session, skfId, year)
    const entries = (data.entries || []) as Array<Record<string, unknown>>
    feeEntry =
      entries.find(
        (entry) =>
          entry.feeType === 'monthly' &&
          normalizeKey(entry.month) === normalizeKey(month) &&
          Number(entry.year) === year,
      ) || null
  } catch (error) {
    financeAvailable = false
    logger.warn('feetrack.find_student_finance_unavailable', { skfId, error })
  }

  const student = {
    id: profile.skfId,
    name: profile.name,
    parentName: profile.parentName,
    status: profile.status,
    fee: feeEntry ? Number(feeEntry.amount || 0) : undefined,
    phone: profile.phone,
    whatsapp: profile.phone,
    dateOfBirth: profile.dateOfBirth,
    email: profile.email,
    gender: profile.gender,
    branch: profile.branch,
    belt: profile.belt,
    paid: feeEntry ? String(feeEntry.status || '') === 'paid' : undefined,
    monthStatus: feeEntry ? String(feeEntry.status || '') : undefined,
    joinMonth: 0,
    financeAvailable,
  }

  return { success: true, student }
}

/**
 * Update ordinary, non-authoritative student profile fields.
 *
 * Deliberately excluded: SKF ID, belt, branch, status, monthly fee and every
 * sporting or financial value. Those keep their existing authorized workflows
 * so ordinary profile editing can never rewrite an earned qualification,
 * ranking contribution or fee history. The write is column-scoped and guarded
 * by an optimistic concurrency check, so a concurrent tournament publication
 * is never overwritten and two administrators cannot silently clobber each
 * other's correction.
 */
async function updateStudentProfile(session: FeeTrackSession, body: ActionBody) {
  const result = await updateStudentProfileAuthoritative(session, body as Record<string, unknown>)
  return { success: true, data: result }
}

async function markPaid(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch)
  const month = monthName(body.month)
  const year = targetYear(body.year)
  const feeType = feeTypeSchema.parse(body.feeType || 'monthly')
  const feeRecordId = body.feeRecordId ? String(body.feeRecordId) : undefined

  const result = await FeeOperationsService.runLedgerAction(session, {
    action: 'mark_paid',
    skfId: String(body.id || body.skfId || ''),
    month,
    year,
    feeType,
    feeRecordId,
    paymentMethod: 'manual',
    paymentReference: 'FeeTrack',
  })
  return { success: true, branch, data: result }
}

async function markPaidWithCredit(session: FeeTrackSession, body: ActionBody) {
  const month = monthName(body.month)
  const year = targetYear(body.year)
  const skfId = String(body.id || body.skfId || '')
  const creditResult = await FeeOperationsService.runLedgerAction(session, {
    action: 'apply_credit',
    creditId: String(body.creditId || ''),
    skfId,
    month,
    year,
    feeType: 'monthly',
  })

  const target = (creditResult as { target?: { status?: string; amount?: number } }).target
  let paidResult: unknown = creditResult
  if (target?.status !== 'paid') {
    paidResult = await FeeOperationsService.runLedgerAction(session, {
      action: 'mark_paid',
      skfId,
      month,
      year,
      feeType: 'monthly',
      amount: target?.amount,
      paymentMethod: 'manual',
      paymentReference: 'FeeTrack credit settlement',
    })
  }

  return { success: true, data: paidResult, credit: creditResult }
}

async function allocateExamFee(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch)
  const month = monthName(body.month)
  const year = targetYear(body.year)
  const amount = Number(body.amount) || 1500

  const result = await FeeOperationsService.runLedgerAction(session, {
    action: 'mark_due',
    skfId: String(body.id || body.skfId || ''),
    month,
    year,
    feeType: 'belt_exam',
    amount,
    reason: 'Allocated for Belt Examination',
  })

  return { success: true, branch, data: result }
}

async function createManualStudentFee(session: FeeTrackSession, body: ActionBody) {
  const input = manualStudentFeeSchema.parse({
    requestId: body.requestId,
    skfId: String(body.id || body.skfId || ''),
    month: monthName(body.month),
    year: targetYear(body.year),
    title: body.title,
    description: body.description,
    amount: body.amount,
    dueDate: body.dueDate,
  })

  const result = await FeeOperationsService.createManualStudentFee(session, input)
  return { success: true, data: result }
}

async function editMonthlyFee(session: FeeTrackSession, body: ActionBody) {
  const input = editMonthlyFeeSchema.parse({
    skfId: String(body.id || body.skfId || ''),
    month: requireMonthName(body.month),
    year: targetYear(body.year),
    amount: body.amount,
    reason: body.reason,
  })

  const result = await FeeOperationsService.editMonthlyFee(session, input)
  return { success: true, data: result }
}

async function runStatusAction(session: FeeTrackSession, body: ActionBody, action: 'mark_break' | 'mark_discontinued') {
  const result = await FeeOperationsService.runLedgerAction(session, {
    action,
    skfId: String(body.id || body.skfId || ''),
    month: monthName(body.month),
    year: targetYear(body.year),
    feeType: 'monthly',
    reason: action === 'mark_break' ? 'Marked break from FeeTrack.' : 'Marked discontinued from FeeTrack.',
  })
  return { success: true, data: result }
}

async function resumeStudent(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.runLedgerAction(session, {
    action: 'resume_billing',
    skfId: String(body.id || body.skfId || ''),
    month: monthName(body.month),
    year: targetYear(body.year),
    monthlyFee: hasAmount(body.monthlyFee) ? readAmount(body.monthlyFee) : undefined,
    reason: String(body.reason || 'Student resumed from FeeTrack.'),
  })
  return { success: true, data: result }
}

async function markNonRecurringPaid(session: FeeTrackSession, body: ActionBody) {
  const feeType = String(body.feeType || '').toLowerCase() === 'dress' ? 'dress' : 'admission'
  const result = await FeeOperationsService.runLedgerAction(session, {
    action: 'mark_paid',
    skfId: String(body.studentId || body.id || body.skfId || ''),
    month: monthName(body.month),
    year: targetYear(body.year),
    feeType,
    paymentMethod: 'manual',
    paymentReference: 'FeeTrack',
  })
  return { success: true, data: result }
}

function normalizeReminderTarget(target: Record<string, unknown>, fallback: ActionBody) {
  const feeRecordIds = [
    ...stringArray(target.feeRecordIds),
    ...stringArray(target.selectedFeeRecordIds),
    ...stringArray(target.pendingFeeIds),
  ]
  const singleFeeRecordId = String(target.feeRecordId || '').trim()
  const hasSelectedRows = feeRecordIds.length > 0 || Boolean(singleFeeRecordId)

  return {
    skfId: String(target.skfId || target.studentId || target.id || fallback.skfId || fallback.studentId || fallback.id || ''),
    feeRecordId: singleFeeRecordId || undefined,
    feeRecordIds: feeRecordIds.length ? feeRecordIds : undefined,
    feeType: target.feeType ? String(target.feeType) : fallback.feeType ? String(fallback.feeType) : undefined,
    month: target.month
      ? monthName(target.month)
      : !hasSelectedRows
        ? monthName(fallback.month)
        : undefined,
    year: target.year
      ? targetYear(target.year)
      : !hasSelectedRows
        ? targetYear(fallback.year)
        : undefined,
    amount: hasAmount(target.amount) ? readAmount(target.amount) : undefined,
  }
}

async function sendWhatsappReminder(session: FeeTrackSession, body: ActionBody, previewOnly = false) {
  const rawTargets = Array.isArray(body.targets)
    ? body.targets as Array<Record<string, unknown>>
    : [body]
  const targets = rawTargets.map((target) => normalizeReminderTarget(target, body))
  const parsed = feeReminderSendSchema.parse({
    channel: body.channel || 'whatsapp',
    templateKey: body.templateKey || (targets.some((target) => (target.feeRecordIds || []).length > 1) ? 'selected_pending_fees' : 'fee_due'),
    targets,
    note: body.note ? String(body.note) : undefined,
    markFollowup: previewOnly ? false : body.markFollowup === undefined ? true : Boolean(body.markFollowup),
    previewOnly,
  })
  const result = await FeeOperationsService.sendReminders(session, parsed)

  return {
    success: true,
    data: result,
    messages: result.results
      .filter((entry: Record<string, unknown>) => entry.success)
      .map((entry: Record<string, unknown>) => ({
        studentId: String(entry.skfId || ''),
        status: String(entry.status || ''),
        message: String(entry.message || ''),
        messageUrl: String(entry.messageUrl || ''),
        selectedFees: entry.selectedFees || [],
      })),
  }
}

async function getBranchCounts(session: FeeTrackSession) {
  const [herohalli, mp] = await Promise.all([
    FeeOperationsService.getStudents(session, {
      year: new Date().getFullYear(),
      month: MONTHS[new Date().getMonth()],
      city: 'bangalore',
      branch: 'Herohalli',
    }),
    FeeOperationsService.getStudents(session, {
      year: new Date().getFullYear(),
      month: MONTHS[new Date().getMonth()],
      city: 'bangalore',
      branch: 'M P Sports Club',
    }),
  ])

  return {
    success: true,
    data: {
      herohalli: herohalli.summary.students,
      mp: mp.summary.students,
    },
  }
}

async function getPaymentVerifications(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch, { allowOverall: true })
  const data = await FeeOperationsService.getPaymentProofs(session, {
    city: 'bangalore',
    branch,
    status: 'pending_verification',
    limit: 100,
  })

  return {
    success: true,
    data: {
      verifications: ((data.proofs as Record<string, unknown>[]) || []).map(mapPaymentProof),
      pagination: data.pagination,
    },
  }
}

async function approvePaymentVerification(session: FeeTrackSession, body: ActionBody) {
  const proofId = String(body.proofId || '').trim()
  if (!proofId) throw new ValidationError({ proofId: ['Payment proof ID is required.'] })
  const result = await FeeOperationsService.approvePaymentProof(session, proofId, String(body.note || ''))
  return { success: true, data: result }
}

async function rejectPaymentVerification(session: FeeTrackSession, body: ActionBody) {
  const proofId = String(body.proofId || '').trim()
  if (!proofId) throw new ValidationError({ proofId: ['Payment proof ID is required.'] })
  const result = await FeeOperationsService.rejectPaymentProof(session, proofId, String(body.note || ''))
  return { success: true, data: result }
}

async function getCredits(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch)
  const data = await FeeOperationsService.getCredits(session, {
    city: 'bangalore',
    branch,
    status: body.status ? String(body.status) as 'available' | 'used' | 'cancelled' : undefined,
  })
  const credits = data.credits.map(mapCredit)
  return {
    success: true,
    data: {
      credits,
      totalUnused: credits.filter((credit) => !credit.isUsed).reduce((sum, credit) => sum + credit.amount, 0),
      totalUsed: credits.filter((credit) => credit.isUsed).reduce((sum, credit) => sum + credit.amount, 0),
    },
  }
}

async function getStudentCredits(session: FeeTrackSession, body: ActionBody) {
  const data = await FeeOperationsService.getCredits(session, {
    city: 'bangalore',
    branch: normalizeBranch(body.branch),
    status: 'available',
  })
  const skfId = normaliseSkfId(String(body.studentId || body.id || body.skfId || ''))
  const credits = data.credits
    .filter((credit: Record<string, unknown>) => normaliseSkfId(String(credit.skf_id || '')) === skfId)
    .map((credit: Record<string, unknown>) => ({
      id: String(credit.id || ''),
      amount: readAmount(credit.amount),
      reason: String(credit.reason || ''),
      dateEarned: compactDate(credit.earned_at || credit.created_at),
    }))

  return {
    success: true,
    data: {
      credits,
      totalAvailable: credits.reduce((sum, credit) => sum + credit.amount, 0),
    },
  }
}

async function addReferralCredit(session: FeeTrackSession, body: ActionBody) {
  const created = await FeeOperationsService.createCredit(session, {
    skfId: String(body.studentId || ''),
    amount: readAmount(body.amount),
    reason: String(body.reason || 'Referral credit'),
    description: String(body.description || ''),
  })

  if (body.usedInMonth !== undefined && body.usedInMonth !== null && body.usedInMonth !== '') {
    await FeeOperationsService.runLedgerAction(session, {
      action: 'apply_credit',
      creditId: String((created as { id?: string }).id || ''),
      skfId: String(body.studentId || ''),
      month: monthName(body.usedInMonth),
      year: targetYear(body.year),
      feeType: 'monthly',
    })
  }

  return { success: true, data: created }
}

async function updateReferralCredit(session: FeeTrackSession, body: ActionBody) {
  const updated = await FeeOperationsService.updateCredit(session, String(body.creditId || ''), {
    amount: body.amount !== undefined ? readAmount(body.amount) : undefined,
    reason: body.reason !== undefined ? String(body.reason) : undefined,
    description: body.description !== undefined ? String(body.description) : undefined,
  })
  return { success: true, data: updated }
}

async function deleteReferralCredit(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.deleteCredit(session, String(body.creditId || ''))
  return { success: true, data: result }
}

async function getDevelopmentFund(session: FeeTrackSession, body: ActionBody) {
  const data = await FeeOperationsService.getDevelopmentFund(session, {
    city: 'bangalore',
    year: targetYear(body.year),
  })
  return { success: true, data: mapDevelopmentFund(data as Record<string, unknown>) }
}

async function addDevelopmentExpense(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.createDevelopmentExpense(session, {
    month: monthName(body.month),
    year: targetYear(body.year),
    title: String(body.title || ''),
    description: String(body.description || ''),
    scope: normalizeScope(body.scope),
    amount: readAmount(body.amount),
  })
  return { success: true, data: mapExpense(result as Record<string, unknown>) }
}

async function deleteDevelopmentExpense(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.deleteDevelopmentExpense(session, String(body.expenseId || ''))
  return { success: true, data: result }
}

async function addExtraIncome(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.createExtraIncome(session, {
    month: monthName(body.month),
    year: targetYear(body.year),
    title: String(body.title || ''),
    description: String(body.description || ''),
    scope: normalizeScope(body.scope),
    amount: readAmount(body.amount),
  })
  return { success: true, data: mapExtraIncome(result as Record<string, unknown>) }
}

async function deleteExtraIncome(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.deleteExtraIncome(session, String(body.incomeId || ''))
  return { success: true, data: result }
}

async function addRemoval(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.createRemoval(session, feeRemovalSchema.parse({
    requestId: body.requestId,
    month: monthName(body.month),
    year: targetYear(body.year),
    title: String(body.title || ''),
    description: String(body.description || ''),
    scope: normalizeScope(body.scope),
    amount: body.amount,
  }))
  return { success: true, data: mapRemoval(result as Record<string, unknown>) }
}

async function deleteRemoval(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.deleteRemoval(session, String(body.removalId || ''), typeof body.reason === 'string' ? body.reason : undefined)
  return { success: true, data: result }
}

async function getCustomOperations(session: FeeTrackSession, body: ActionBody) {
  const result = await FeeOperationsService.getCustomOperations(session, {
    year: targetYear(body.year),
  })
  return {
    success: true,
    data: {
      ...result,
      removals: (result.removals as Record<string, unknown>[]).map(mapRemoval),
      dues: (result.dues as Record<string, unknown>[]).map((due) => ({
        ...due,
        branch: feeTrackScope(due.branch),
      })),
    },
  }
}

function mapExtraIncome(row: Record<string, unknown>) {
  return {
    id: String(row.id || row.income_code || ''),
    month: monthIndex(row.month),
    year: String(row.year || new Date().getFullYear()),
    title: String(row.title || ''),
    description: String(row.description || ''),
    scope: feeTrackScope(row.scope),
    amount: readAmount(row.amount),
    dateAdded: compactDate(row.created_at),
  }
}

function mapRemoval(row: Record<string, unknown>) {
  return {
    id: String(row.id || row.removal_code || ''),
    month: monthIndex(row.month),
    year: String(row.year || new Date().getFullYear()),
    title: String(row.title || ''),
    description: String(row.description || ''),
    scope: feeTrackScope(row.scope),
    amount: readAmount(row.amount),
    dateAdded: compactDate(row.created_at),
    createdAt: row.created_at,
  }
}

function financeFormulae() {
  return {
    expected: 'Active monthly fee students only. Break and discontinued students are excluded.',
    collected: 'Verified monthly fees marked paid for the selected month.',
    monthlyFeeCash: 'Monthly fees collected minus referral credits applied.',
    grossIncome: 'Monthly fee cash + admission collected + dress profit + extra income + event income.',
    developmentFundContribution: '30% of monthly fee cash only. Admission, dress, extra income, and event income are excluded.',
    developmentFundBalance: 'Total development fund contributions minus development expenses.',
    availableBalance: 'Opening reserve + gross income - development expenses - event expenses - custom removals through the selected month.',
    pending: 'Monthly fees still due or rejected. Submitted proofs awaiting verification stay in the action inbox until approved.',
  }
}

function ledgerCategoryLabel(feeType: string) {
  if (feeType === 'monthly') return 'Monthly Fee'
  if (feeType === 'admission') return 'Admission'
  if (feeType === 'dress') return 'Dress'
  if (feeType === 'belt_exam') return 'Belt Exam'
  if (feeType === 'tournament') return 'Tournament'
  if (feeType === 'event') return 'Event'
  if (feeType === 'other') return 'Other Due'
  if (feeType === 'credit_adjustment') return 'Referral Credit'
  return 'Fee'
}

function ledgerFormulaKey(feeType: string) {
  if (feeType === 'monthly') return 'monthlyFeeCash'
  if (feeType === 'admission') return 'admissionCollected'
  if (feeType === 'dress') return 'dressProfit'
  if (['belt_exam', 'tournament', 'event', 'other'].includes(feeType)) return 'eventIncome'
  if (feeType === 'credit_adjustment') return 'creditsApplied'
  return 'grossIncome'
}

function isReminderPayableStatus(status: unknown) {
  return ['due', 'overdue', 'rejected'].includes(String(status || '').toLowerCase())
}

function pendingFeeLabel(input: { feeType: string; sourceLabel?: string | null; month?: string; year?: number }) {
  const base = input.sourceLabel || ledgerCategoryLabel(input.feeType)
  const period = input.month && input.year ? ` - ${input.month} ${input.year}` : ''
  return `${base}${period}`
}

async function getFinanceCommandCenter(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch, { allowOverall: true })
  const month = monthName(body.month)
  const selectedMonth = monthIndex(month)
  const year = targetYear(body.year)

  const [dashboard, finance, ledger] = await Promise.all([
    FeeOperationsService.getDashboard(session, {
      year,
      month,
      city: 'bangalore',
      branch,
    }),
    FeeOperationsService.getFinance(session, {
      year,
      month,
      city: 'bangalore',
      branch,
    }),
    FeeOperationsService.getLedger(session, {
      year,
      month,
      city: 'bangalore',
      branch,
      feeType: 'all',
    }),
  ])

  const financeRows = (finance.monthlyBreakdown as Record<string, unknown>[]) || []
  const monthRow = financeRows.find((row) => row.month === month) || {}
  const bankPosition = (finance.bankPosition as Record<string, unknown>) || {}
  const monthlyFeeCash = readAmount(monthRow.monthlyCash)
  const admissionCollected = readAmount(monthRow.admissionCollected)
  const dressProfit = readSignedAmount(monthRow.dressProfit)
  const extraIncome = readAmount(monthRow.extraIncome)
  const eventIncome = readAmount(monthRow.eventIncome)
  const eventExpenses = readAmount(monthRow.eventExpenses)
  const eventSurplus = readSignedAmount(monthRow.eventSurplus)
  const eventDeposits = readAmount(monthRow.eventDeposits)
  const grossIncome = hasAmount(monthRow.grossIncome)
    ? readSignedAmount(monthRow.grossIncome)
    : monthlyFeeCash + admissionCollected + dressProfit + extraIncome + eventIncome
  const developmentExpenses = readAmount(monthRow.developmentExpenses)
  const developmentFundContribution = readAmount(monthRow.developmentAllocation)
  const developmentFundBalance = readSignedAmount(bankPosition.developmentFundBalance)
  const availableBalance = readSignedAmount(bankPosition.actualBankBalance)
  const customRemovals = readAmount(monthRow.customRemovals) || 0
  const creditsApplied = readAmount(monthRow.creditsApplied)
  const expected = readAmount(dashboard.summary.expected)
  const collected = readAmount(dashboard.summary.collected)
  const pending = readAmount(dashboard.summary.pending)
  const warnings: { level: 'info' | 'warning' | 'danger'; message: string }[] = []

  if (pending > 0) {
    warnings.push({
      level: 'warning',
      message: `${dashboard.summary.pendingCount} student${dashboard.summary.pendingCount === 1 ? '' : 's'} still pending for ${month}.`,
    })
  }

  if (developmentFundBalance < 0) {
    warnings.push({
      level: 'danger',
      message: 'Development fund balance is negative after recorded expenses.',
    })
  }

  if (Math.abs(grossIncome - (monthlyFeeCash + admissionCollected + dressProfit + extraIncome + eventIncome)) > 1) {
    warnings.push({
      level: 'warning',
      message: 'Income formula mismatch detected. Review monthly fee, admission, dress, extra income, and event ledger rows.',
    })
  }

  const feeLedgerRows = ((ledger.entries as Record<string, unknown>[]) || []).map((entry) => {
    const feeType = String(entry.feeType || 'monthly')
    const amount = readAmount(entry.amount)
    const isCredit = feeType === 'credit_adjustment'
    const paid = String(entry.status || '') === 'paid'
    return {
      id: String(entry.id || entry.key || ''),
      date: compactDate(entry.paidDate) || `${year}-${String(selectedMonth + 1).padStart(2, '0')}-01`,
      month: monthIndex(entry.month),
      year: readAmount(entry.year) || year,
      branch: feeTrackScope(entry.branch),
      label: isCredit
        ? `Credit applied - ${entry.athleteName || 'SKF Athlete'}`
        : `${entry.sourceLabel || ledgerCategoryLabel(feeType)} - ${entry.athleteName || 'SKF Athlete'}`,
      category: feeType,
      type: isCredit ? 'credit' : paid ? 'income' : 'pending',
      amount: isCredit ? -amount : amount,
      studentId: String(entry.skfId || ''),
      studentName: String(entry.athleteName || ''),
      receiptId: String(entry.receiptId || ''),
      status: String(entry.status || ''),
      formulaKey: !paid && !isCredit ? 'pending' : ledgerFormulaKey(feeType),
    }
  })

  const expenseLedgerRows = (((finance.expenses as Record<string, unknown>[]) || [])
    .filter((expense) => monthName(expense.month) === month)
    .map((expense) => ({
      id: String(expense.id || expense.expense_code || ''),
      date: compactDate(expense.created_at),
      month: selectedMonth,
      year,
      branch: feeTrackScope(expense.scope),
      label: String(expense.title || expense.description || 'Development expense'),
      category: 'development_expense',
      type: 'expense',
      amount: -readAmount(expense.amount),
      studentId: '',
      studentName: '',
      receiptId: '',
      status: 'recorded',
      formulaKey: 'developmentExpenses',
    })))

  const extraIncomeLedgerRows = (((finance.extraIncomes as Record<string, unknown>[]) || [])
    .filter((income) => monthName(income.month) === month)
    .map((income) => ({
      id: String(income.id || income.income_code || ''),
      date: compactDate(income.created_at),
      month: selectedMonth,
      year,
      branch: feeTrackScope(income.scope),
      label: String(income.title || income.description || 'Extra income'),
      category: 'extra_income',
      type: 'income',
      amount: readAmount(income.amount),
      studentId: '',
      studentName: '',
      receiptId: '',
      status: 'recorded',
      formulaKey: 'extraIncome',
    })))

  const eventExpenseLedgerRows = (((finance.eventExpenses as Record<string, unknown>[]) || [])
    .filter((expense) => monthNameFromDateValue(expense.expense_date) === month)
    .map((expense) => ({
      id: String(expense.id || ''),
      date: compactDate(expense.expense_date || expense.created_at),
      month: selectedMonth,
      year,
      branch: feeTrackScope(expense.branch_scope),
      label: String(expense.title || 'Event expense'),
      category: 'event_expense',
      type: 'expense',
      amount: -readAmount(expense.amount),
      studentId: '',
      studentName: '',
      receiptId: '',
      status: 'recorded',
      formulaKey: 'eventExpenses',
    })))

  const eventDepositLedgerRows = (((finance.eventDeposits as Record<string, unknown>[]) || [])
    .filter((deposit) => monthNameFromDateValue(deposit.deposit_date) === month)
    .map((deposit) => ({
      id: String(deposit.id || ''),
      date: compactDate(deposit.deposit_date || deposit.created_at),
      month: selectedMonth,
      year,
      branch: feeTrackScope(deposit.branch_scope),
      label: String(deposit.reference || deposit.notes || 'Event bank deposit'),
      category: 'event_deposit',
      type: 'income',
      amount: readAmount(deposit.amount),
      studentId: '',
      studentName: '',
      receiptId: '',
      status: 'deposited',
      formulaKey: 'eventDeposits',
    })))

  const removalLedgerRows = (((finance.removals as Record<string, unknown>[]) || [])
    .filter((removal) => monthName(removal.month) === month)
    .map((removal) => ({
      id: String(removal.id || removal.removal_code || ''),
      date: compactDate(removal.created_at),
      month: selectedMonth,
      year,
      branch: feeTrackScope(removal.scope),
      label: String(removal.title || removal.description || 'Custom removal'),
      category: 'custom_removal',
      type: 'expense',
      amount: -readAmount(removal.amount),
      studentId: '',
      studentName: '',
      receiptId: '',
      status: 'recorded',
      formulaKey: 'customRemovals',
    })))

  return {
    success: true,
    data: {
      month: selectedMonth,
      year,
      periodLabel: `${month} ${year}`,
      branch: branch ? feeTrackScope(branch) : 'Overall',
      summary: {
        activeStudents: readAmount(dashboard.summary.students),
        paidStudents: readAmount(dashboard.summary.paidCount),
        pendingStudents: readAmount(dashboard.summary.pendingCount),
        expected,
        collected,
        pending,
        creditsApplied,
        monthlyFeeCash,
        admissionCollected,
        dressProfit,
        extraIncome,
        eventIncome,
        grossIncome,
        developmentFundContribution,
        developmentExpenses,
        eventExpenses,
        customRemovals,
        eventSurplus,
        eventDeposits,
        developmentFundBalance,
        availableBalance,
        collectionRate: readAmount(dashboard.summary.collectionRate),
      },
      incomeBreakdown: [
        {
          key: 'monthlyFeeCash',
          label: 'Monthly fee cash',
          amount: monthlyFeeCash,
          formula: financeFormulae().monthlyFeeCash,
        },
        {
          key: 'admissionCollected',
          label: 'Admission collected',
          amount: admissionCollected,
          formula: 'Admission fee rows marked paid.',
        },
        {
          key: 'dressProfit',
          label: 'Dress profit',
          amount: dressProfit,
          formula: 'Dress fee collected minus dress cost.',
        },
        {
          key: 'extraIncome',
          label: 'Extra income',
          amount: extraIncome,
          formula: 'Additional revenue like summer camps, events, etc.',
        },
        {
          key: 'eventIncome',
          label: 'Event income',
          amount: eventIncome,
          formula: 'Belt exam, tournament, and event fee rows marked paid.',
        },
      ],
      expenseBreakdown: [
        {
          key: 'developmentExpenses',
          label: 'Development expenses',
          amount: developmentExpenses,
          formula: 'Recorded development fund expenses for the selected month.',
        },
        {
          key: 'customRemovals',
          label: 'Custom removals',
          amount: customRemovals,
          formula: 'Recorded custom removals (withdrawals from master ledger) for the selected month.',
        },
        {
          key: 'eventExpenses',
          label: 'Event expenses',
          amount: eventExpenses,
          formula: 'Recorded expenses linked to paid events.',
        },
      ],
      cashFlowByMonth: financeRows.map((row) => {
        const income = hasAmount(row.grossIncome)
          ? readSignedAmount(row.grossIncome)
          : readAmount(row.monthlyCash) + readAmount(row.admissionCollected) + readSignedAmount(row.dressProfit) + readAmount(row.extraIncome) + readAmount(row.eventIncome)
        return {
          month: monthIndex(row.month),
          year: readAmount(row.year) || year,
          income,
          developmentFundContribution: readAmount(row.developmentAllocation),
          expenses: readAmount(row.developmentExpenses) + readAmount(row.eventExpenses) + readAmount(row.customRemovals),
          net: readSignedAmount(row.bankMovement),
          balance: readSignedAmount(row.cumulativeBank),
          developmentFundBalance: readSignedAmount(row.cumulativeDevelopmentFund),
        }
      }),
      ledgerRows: [...feeLedgerRows, ...expenseLedgerRows, ...extraIncomeLedgerRows, ...eventExpenseLedgerRows, ...eventDepositLedgerRows, ...removalLedgerRows].sort((a, b) =>
        b.date.localeCompare(a.date) || a.label.localeCompare(b.label)
      ),
      warnings,
      formulas: financeFormulae(),
    },
  }
}

async function getFinancialSummary(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch, { allowOverall: true })
  const month = monthName(body.month)
  const year = targetYear(body.year)
  const [dashboard, finance, ledger] = await Promise.all([
    FeeOperationsService.getDashboard(session, {
      year,
      month,
      city: 'bangalore',
      branch,
    }),
    FeeOperationsService.getFinance(session, {
      year,
      month,
      city: 'bangalore',
      branch,
    }),
    FeeOperationsService.getLedger(session, {
      year,
      month,
      city: 'bangalore',
      branch,
      feeType: 'all',
    }),
  ])
  const monthRow = finance.monthlyBreakdown.find((row: Record<string, unknown>) => row.month === month) || {} as Record<string, unknown>
  const isOverall = !branch
  const reserveAmount = isOverall ? readAmount(finance.bankPosition?.reserveAmount) : 0
  const actualBankBalance = readSignedAmount(finance.bankPosition?.actualBankBalance)
  const creditDetails = ledger.entries
    .filter((entry: Record<string, unknown>) => entry.feeType === 'credit_adjustment' && entry.status === 'paid')
    .map((entry: Record<string, unknown>) => ({
      studentName: String(entry.athleteName || ''),
      amount: readAmount(entry.amount),
      reason: 'Fee credit',
      description: String(entry.notes || ''),
      date: compactDate(entry.paidDate),
    }))

  return {
    success: true,
    data: {
      month: monthIndex(month),
      branch: branch || 'Overall',
      activeStudents: dashboard.summary.students,
      paidStudents: dashboard.summary.paidCount,
      pendingStudents: dashboard.summary.pendingCount,
      expected: dashboard.summary.expected,
      collected: dashboard.summary.collected,
      pending: dashboard.summary.pending,
      creditsApplied: readAmount(monthRow.creditsApplied),
      creditDetails,
      actualReceived: readSignedAmount(monthRow.bankMovement),
      actualBankBalance,
      devFundAllocation: readAmount(monthRow.developmentAllocation),
      devFundSpent: readAmount(monthRow.developmentExpenses),
      devFundBalance: readSignedAmount(finance.bankPosition?.developmentFundBalance),
      totalContributions: readAmount(finance.bankPosition?.developmentAllocation),
      availableBalance: readSignedAmount(finance.bankPosition?.developmentFundBalance),
      yearlyBreakdown: finance.monthlyBreakdown.map((row: Record<string, unknown>) => ({
        month: String(row.month || '').slice(0, 3),
        revenue: hasAmount(row.grossIncome)
          ? readSignedAmount(row.grossIncome)
          : readAmount(row.monthlyCash) + readAmount(row.admissionCollected) + readSignedAmount(row.dressProfit) + readAmount(row.extraIncome) + readAmount(row.eventIncome),
        devFund: readAmount(row.developmentAllocation),
        expenses: readAmount(row.developmentExpenses) + readAmount(row.eventExpenses) + readAmount(row.customRemovals),
        net: readSignedAmount(row.bankMovement),
        cumulativeRevenue: readSignedAmount(row.cumulativeBank),
        cumulativeBank: readSignedAmount(row.cumulativeBank),
      })),
      admissionCollected: readAmount(monthRow.admissionCollected),
      dressProfit: readSignedAmount(monthRow.dressProfit),
      grossIncome: hasAmount(monthRow.grossIncome)
        ? readSignedAmount(monthRow.grossIncome)
        : readAmount(monthRow.monthlyCash) + readAmount(monthRow.admissionCollected) + readSignedAmount(monthRow.dressProfit) + readAmount(monthRow.extraIncome) + readAmount(monthRow.eventIncome),
      eventIncome: readAmount(monthRow.eventIncome),
      eventExpenses: readAmount(monthRow.eventExpenses),
      eventSurplus: readSignedAmount(monthRow.eventSurplus),
      eventDeposits: readAmount(monthRow.eventDeposits),
      reserveUsed: reserveAmount,
    },
  }
}

function scopedAdmissionBranch(session: FeeTrackSession, requested: unknown) {
  const scope = sessionBranchScope(session)
  if (isExplicitGlobalScope(scope)) return String(requested || '')
  assertAdmissionScope(session, scope)
  const slug = canonicalBranchSlug(scope)
  if (!slug) throw new AuthorizationError('An authorized admission branch is required.')
  return slug
}

async function getAdmissionDashboard(session: FeeTrackSession, body: ActionBody) {
  const query = admissionListQuerySchema.parse({
    status: body.status || 'pending',
    branchSlug: scopedAdmissionBranch(session, body.branchSlug),
    search: body.search || '',
    limit: body.limit || 100,
  })
  const [applications, promoCodes, branchSettings] = await Promise.all([
    AdmissionService.listApplications(query),
    AdmissionService.listPromos(),
    AdmissionService.listBranchSettings(),
  ])

  return {
    success: true,
    data: {
      applications,
      promoCodes,
      branchSettings,
    },
  }
}

async function getAdmissionApplications(session: FeeTrackSession, body: ActionBody) {
  const query = admissionListQuerySchema.parse({
    status: body.status || 'pending',
    branchSlug: scopedAdmissionBranch(session, body.branchSlug),
    search: body.search || '',
    limit: body.limit || 100,
  })
  const applications = await AdmissionService.listApplications(query)
  return { success: true, data: { applications } }
}

async function getAdmissionApplication(session: FeeTrackSession, body: ActionBody) {
  const applicationId = String(body.applicationId || body.id || '').trim()
  if (!applicationId) throw new ValidationError({ applicationId: ['Admission application ID is required.'] })
  const application = await AdmissionService.getApplication(applicationId)
  assertAdmissionScope(session, application.branchName)
  return { success: true, data: { application } }
}

async function rejectAdmissionApplication(session: FeeTrackSession, body: ActionBody) {
  const parsed = admissionRejectSchema.parse({
    applicationId: body.applicationId || body.id,
    reason: body.reason,
  })
  const application = await AdmissionService.rejectApplication(session, parsed.applicationId, parsed.reason)
  return { success: true, data: { application } }
}

async function upsertAdmissionPromoCode(session: FeeTrackSession, body: ActionBody) {
  const source = (body.promoCode && typeof body.promoCode === 'object')
    ? body.promoCode as Record<string, unknown>
    : body
  const promoCode = await AdmissionService.upsertPromo(session, admissionPromoCodeSchema.parse(source))
  return { success: true, data: { promoCode } }
}

async function updateAdmissionBranchSettings(session: FeeTrackSession, body: ActionBody) {
  const source = (body.settings && typeof body.settings === 'object')
    ? body.settings as Record<string, unknown>
    : body
  const settings = await AdmissionService.updateBranchSettings(
    session,
    admissionBranchSettingsSchema.parse(source)
  )
  return { success: true, data: { settings } }
}

async function getFeeTrackEvent(session: FeeTrackSession, eventId: unknown) {
  const id = String(eventId || '').trim()
  if (!id) throw new ValidationError({ eventId: ['Event ID is required.'] })

  const event = await getEventByIdAdminLive(id) as FeeTrackEvent | null
  if (!event) throw new NotFoundError('Event')
  assertBranchAccess(session, event.hostingBranch)
  return event
}

async function createEventFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const source = (body.event && typeof body.event === 'object')
    ? body.event as Record<string, unknown>
    : body
  const hostingBranch = source.hostingBranch !== undefined || source.branch !== undefined
    ? normalizeBranch(source.hostingBranch ?? source.branch, { allowOverall: true })
    : defaultEventBranch(session)

  assertBranchAccess(session, hostingBranch)

  const eventType = slugify(source.type || 'seminar')
  const eventName = String(source.name || '').trim()
  if (!eventName) throw new ValidationError({ name: ['Event name is required.'] })
  const isPublished = Boolean(source.isPublished)
  const status = String(source.status || 'upcoming').trim() || 'upcoming'

  const payload = eventType === 'tournament'
    ? await withLegacyApiError(() => ({
        ...validateTournamentPayload({
          name: eventName,
          shortName: String(source.shortName || eventName).trim(),
          slug: slugify(source.slug || eventName),
          level: slugify(source.level || 'district') || 'district',
          status: isPublished && status === 'draft' ? 'upcoming' : status,
          date: source.date,
          endDate: source.endDate,
          venue: source.venue || hostingBranch || 'SKF Karate',
          city: source.city || 'Bengaluru',
          state: source.state || 'Karnataka',
          description: source.description || `${eventName} tournament`,
          coverImageUrl: source.coverImageUrl,
          totalParticipants: Number(source.totalParticipants || 1),
          skfParticipants: Number(source.skfParticipants || 0),
          affiliatedBody: source.affiliatedBody,
          isPublished,
          isFeatured: Boolean(source.isFeatured),
          showInJourney: Boolean(source.showInJourney),
          participants: [],
          results: [],
          winners: [],
        }),
        type: 'tournament',
      }))
    : await withLegacyApiError(() => validateEventPayload({
        name: eventName,
        shortName: String(source.shortName || eventName).trim(),
        slug: slugify(source.slug || eventName),
        type: eventType || 'seminar',
        status: isPublished && status === 'draft' ? 'upcoming' : status,
        date: source.date,
        endDate: source.endDate,
        venue: source.venue,
        city: source.city,
        state: source.state || 'Karnataka',
        description: source.description,
        coverImageUrl: source.coverImageUrl,
        affiliatedBody: source.affiliatedBody,
        certificateCategory: source.certificateCategory,
        qualificationTarget: source.qualificationTarget,
        hostingBranch,
        isPublished,
        isFeatured: Boolean(source.isFeatured),
        isResultsPublished: false,
        showInJourney: Boolean(source.showInJourney),
        participants: [],
        results: [],
      }))

  const event = await withLegacyApiError(() => createEventRecordLive(payload as Partial<TournamentRecord>)) as FeeTrackEvent
  if (event.type === 'tournament') {
    revalidateTournamentSitePaths(event)
  } else {
    revalidateEventSitePaths(event)
  }
  return { success: true, data: { event: mapEventForFeeTrack(event) } }
}

async function updateEventFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const source = (body.event && typeof body.event === 'object')
    ? body.event as Record<string, unknown>
    : body
  const event = await getFeeTrackEvent(session, source.id || body.eventId)

  const nextType = source.type === undefined
    ? String(event.type || 'seminar')
    : slugify(source.type || 'seminar')
  if (event.type !== nextType && (event.type === 'tournament' || nextType === 'tournament')) {
    throw new ValidationError({
      type: ['Create a new record when changing an event to or from a tournament.'],
    })
  }

  const hostingBranch = source.hostingBranch !== undefined || source.branch !== undefined
    ? normalizeBranch(source.hostingBranch ?? source.branch, { allowOverall: true })
    : String(event.hostingBranch || '')
  assertBranchAccess(session, hostingBranch)

  const name = String(source.name ?? event.name ?? '').trim()
  if (!name) throw new ValidationError({ name: ['Event name is required.'] })

  const isPublished = source.isPublished === undefined ? Boolean(event.isPublished) : Boolean(source.isPublished)
  const status = String(source.status ?? event.status ?? 'upcoming').trim() || 'upcoming'
  const payload = event.type === 'tournament'
    ? await withLegacyApiError(() => ({
        ...validateTournamentPayload({
          ...event,
          name,
          shortName: String(source.shortName ?? event.shortName ?? name).trim() || name,
          slug: source.slug === undefined ? String(event.slug || slugify(name)) : slugify(source.slug || name),
          level: slugify(source.level ?? event.level ?? 'district') || 'district',
          status: isPublished && status === 'draft' ? 'upcoming' : status,
          date: source.date ?? event.date,
          endDate: source.endDate ?? event.endDate,
          venue: source.venue ?? event.venue ?? 'SKF Karate',
          city: source.city ?? event.city ?? 'Bengaluru',
          state: source.state ?? event.state ?? 'Karnataka',
          description: source.description ?? event.description ?? `${name} tournament`,
          coverImageUrl: source.coverImageUrl ?? event.coverImageUrl,
          totalParticipants: Math.max(
            1,
            Number(source.totalParticipants ?? event.totalParticipants ?? (event.participants || []).length ?? 1)
          ),
          skfParticipants: Number(source.skfParticipants ?? event.skfParticipants ?? (event.participants || []).length ?? 0),
          affiliatedBody: source.affiliatedBody ?? event.affiliatedBody,
          isPublished,
          isFeatured: source.isFeatured === undefined ? Boolean(event.isFeatured) : Boolean(source.isFeatured),
          showInJourney: source.showInJourney === undefined ? Boolean(event.showInJourney) : Boolean(source.showInJourney),
          participants: event.participants || [],
          results: Array.isArray(event.results) ? event.results : [],
          winners: Array.isArray(event.winners) ? event.winners : [],
        }),
        type: 'tournament',
      }))
    : await withLegacyApiError(() => validateEventPayload({
        ...event,
        name,
        shortName: String(source.shortName ?? event.shortName ?? name).trim() || name,
        slug: source.slug === undefined ? String(event.slug || slugify(name)) : slugify(source.slug || name),
        type: nextType || 'seminar',
        status: isPublished && status === 'draft' ? 'upcoming' : status,
        date: source.date ?? event.date,
        endDate: source.endDate ?? event.endDate,
        venue: source.venue ?? event.venue,
        city: source.city ?? event.city,
        state: source.state ?? event.state ?? 'Karnataka',
        description: source.description ?? event.description,
        coverImageUrl: source.coverImageUrl ?? event.coverImageUrl,
        affiliatedBody: source.affiliatedBody ?? event.affiliatedBody,
        certificateCategory: source.certificateCategory === undefined ? event.certificateCategory : source.certificateCategory,
        qualificationTarget: source.qualificationTarget === undefined ? event.qualificationTarget : source.qualificationTarget,
        hostingBranch,
        isPublished,
        isFeatured: source.isFeatured === undefined ? Boolean(event.isFeatured) : Boolean(source.isFeatured),
        isResultsPublished: Boolean(event.isResultsPublished),
        showInJourney: source.showInJourney === undefined ? Boolean(event.showInJourney) : Boolean(source.showInJourney),
        participants: event.participants || [],
        results: Array.isArray(event.results) ? event.results : [],
      }))

  const updated = await withLegacyApiError(() => updateEventRecordLive(event.id, payload as Partial<TournamentRecord>)) as FeeTrackEvent | null
  if (!updated) throw new NotFoundError('Event')

  if (updated.type === 'tournament') {
    revalidateTournamentSitePaths(updated)
  } else {
    revalidateEventSitePaths(event)
    revalidateEventSitePaths(updated)
  }
  return { success: true, data: { event: mapEventForFeeTrack(updated) } }
}

async function assertEventCanBeDeletedFromFeeTrack(session: FeeTrackSession, event: FeeTrackEvent) {
  const data = await EventFeesService.list(session, {
    year: targetYear(event.date ? new Date(`${String(event.date).slice(0, 10)}T00:00:00.000Z`).getUTCFullYear() : undefined),
    branch: '',
  })
  const linked = data.events.find((item) => item.event.id === event.id)
  if (!linked) return

  const hasFinancialActivity = Boolean(linked.config) ||
    linked.collection.chargedCount > 0 ||
    linked.collection.expected > 0 ||
    linked.collection.collected > 0 ||
    linked.collection.pending > 0 ||
    linked.expenses.length > 0 ||
    linked.deposits.length > 0

  if (hasFinancialActivity) {
    throw new ValidationError({
      event: ['This event has FeeTrack fees, expenses, deposits, or configuration. Clear the financial activity before deleting the event.'],
    })
  }
}

async function deleteEventFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)

  await assertEventCanBeDeletedFromFeeTrack(session, event)
  await clearSyncedEventArtifactsFromAthletes(event.id)
  const deleted = await withLegacyApiError(() => deleteEventRecordLive(event.id))
  if (!deleted) throw new NotFoundError('Event')

  if (event.type === 'tournament') {
    revalidateTournamentSitePaths(event)
  } else {
    revalidateEventSitePaths(event)
  }
  for (const skfId of collectParticipantSkfIds(event)) {
    revalidateAthleteSitePaths(skfId)
  }

  return { success: true, data: { eventId: event.id } }
}

async function searchEventAthletes(session: FeeTrackSession, body: ActionBody) {
  const query = String(body.query || body.q || '').trim().toLowerCase()
  if (query.length < 2) {
    return { success: true, data: { athletes: [] } }
  }

  const athletes = (await getAllAthletesLive()) as FeeTrackAthlete[]
  const results = athletes
    .filter((athlete) => String(athlete.status || '').toLowerCase() !== 'inactive')
    .filter((athlete) => canAccessBranch(session, athlete.branchName))
    .filter((athlete) => {
      const haystack = [
        athlete.firstName,
        athlete.lastName,
        athlete.skfId,
        athlete.branchName,
        athlete.currentBelt,
      ].join(' ').toLowerCase()
      return haystack.includes(query)
    })
    .sort((a, b) => nameForAthlete(a).localeCompare(nameForAthlete(b)))
    .slice(0, 50)
    .map(mapAthleteForFeeTrack)

  return { success: true, data: { athletes: results } }
}

async function findAthleteForAssignment(session: FeeTrackSession, source: Record<string, unknown>) {
  const athleteId = String(source.athleteId || source.id || '').trim()
  const skfId = normaliseSkfId(String(source.skfId || ''))
  if (!athleteId && !skfId) {
    throw new ValidationError({ athlete: ['Student ID or SKF ID is required.'] })
  }

  const athletes = (await getAllAthletesLive()) as FeeTrackAthlete[]
  const athlete = athletes.find((entry) => (
    (athleteId && String(entry.id || '') === athleteId) ||
    (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId)
  )) || null

  if (!athlete) throw new NotFoundError('Student')
  if (String(athlete.status || '').toLowerCase() === 'inactive') {
    throw new ValidationError({ athlete: ['Inactive students cannot be assigned to events.'] })
  }
  assertBranchAccess(session, athlete.branchName)

  return athlete
}

/**
 * Authoritative student identity for a registration.
 *
 * Identity fields (name, SKF ID, branch, belt, photo) are resolved from the
 * authoritative athlete repository and NEVER taken from the request body: a
 * forged name, a substituted SKF ID or an invented branch cannot enter an
 * event record through this path. Registration *metadata* (categories, age
 * group, weight, confirmations, attendance) is operational data the
 * administrator records about the participation itself.
 *
 * Historical snapshots stay readable: an update to a participant whose student
 * no longer resolves keeps the stored identity instead of inventing a new one.
 */
type ResolvedRegistrationIdentity = {
  athleteId: string
  skfId: string
  athleteName: string
  branchName: string
  belt: string
  photoUrl: string
  /** Actual age in whole years at the event date, from verified DOB. */
  ageAtEvent: number | null
}

async function resolveRegistrationIdentity(
  session: FeeTrackSession,
  input: Record<string, unknown>,
  existing?: FeeTrackEventParticipant,
  eventDate?: string | null
): Promise<ResolvedRegistrationIdentity> {
  const skfId = normaliseSkfId(String(input.skfId || existing?.skfId || ''))
  const athleteId = String(input.athleteId || existing?.athleteId || '').trim()

  if (!skfId && !athleteId && !existing) {
    throw new ValidationError({ registration: ['Provide a student to register.'] })
  }

  const athletes = (await getAllAthletesLive()) as FeeTrackAthlete[]
  const athlete = athletes.find((entry) => (
    (athleteId && String(entry.id || '') === athleteId) ||
    (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId)
  )) || null

  if (athlete) {
    if (String(athlete.status || '').toLowerCase() === 'inactive') {
      throw new ValidationError({ athlete: ['Inactive students cannot be registered for events.'] })
    }
    assertBranchAccess(session, athlete.branchName)
    const dob = typeof athlete.dateOfBirth === 'string' ? athlete.dateOfBirth : null
    return {
      athleteId: String(athlete.id || ''),
      skfId: normaliseSkfId(String(athlete.skfId || skfId || '')),
      athleteName: nameForAthlete(athlete),
      branchName: String(athlete.branchName || ''),
      belt: String(athlete.currentBelt || ''),
      photoUrl: resolvedProfilePhoto(athlete),
      ageAtEvent: actualAgeAtDate(dob, eventDate),
    }
  }

  // The student no longer resolves. A brand-new registration fails closed; an
  // existing historical participant keeps its stored snapshot.
  if (!existing) {
    throw new NotFoundError('Student')
  }
  return {
    athleteId: String(existing.athleteId || ''),
    skfId: normaliseSkfId(String(existing.skfId || skfId || '')),
    athleteName: String(existing.athleteName || ''),
    branchName: String(existing.branchName || ''),
    belt: String(existing.belt || ''),
    photoUrl: String(existing.photoUrl || ''),
    ageAtEvent: actualAgeAtDate(
      typeof (existing as unknown as { dateOfBirth?: string }).dateOfBirth === 'string'
        ? ((existing as unknown as { dateOfBirth?: string }).dateOfBirth as string | null)
        : null,
      eventDate
    ),
  }
}

/**
 * Actual age in whole years at the event date. A missing or unparsable DOB
 * returns null and the workspace shows the age as unknown — an age is never
 * substituted from a category or invented.
 */
function actualAgeAtDate(dateOfBirth: string | null, eventDate?: string | null): number | null {
  if (!dateOfBirth) return null
  const dob = new Date(`${dateOfBirth.slice(0, 10)}T00:00:00.000Z`)
  if (!Number.isFinite(dob.getTime())) return null
  const rawEvent = String(eventDate || '').slice(0, 10)
  const event = rawEvent ? new Date(`${rawEvent}T00:00:00.000Z`) : new Date()
  if (!Number.isFinite(event.getTime())) return null
  let age = event.getUTCFullYear() - dob.getUTCFullYear()
  const monthDiff = event.getUTCMonth() - dob.getUTCMonth()
  if (monthDiff < 0 || (monthDiff === 0 && event.getUTCDate() < dob.getUTCDate())) {
    age -= 1
  }
  return age >= 0 && age < 130 ? age : null
}

/**
 * Registration metadata for one participant.
 *
 * Stored additively inside the event's existing `participants` JSON so existing
 * event records keep working. Payment status is deliberately NOT stored here:
 * participation, approval and sporting achievement are separate facts.
 */
async function normaliseRegistration(
  input: Record<string, unknown>,
  session: FeeTrackSession,
  event: FeeTrackEvent,
  existing?: FeeTrackEventParticipant
) {
  // Attendance and registration edits cannot transfer a roster place or its
  // intended qualification to another athlete, even with conflicting inputs.
  const identity = await resolveRegistrationIdentity(session, input, existing, event.date)
  if ((existing?.skfId && normaliseSkfId(existing.skfId) !== identity.skfId) ||
      (existing?.athleteId && existing.athleteId !== identity.athleteId) ||
      (input.skfId && normaliseSkfId(String(input.skfId)) !== identity.skfId) ||
      (input.athleteId && String(input.athleteId) !== identity.athleteId)) {
    throw new ValidationError({ registration: ['Student identifiers do not match. Reload the event roster.'] })
  }
  const categories = Array.isArray(input.categories)
    ? input.categories.map((value) => String(value || '').trim().toLowerCase()).filter(Boolean)
    : existing?.registrationCategories ?? []

  const bool = (value: unknown, fallback: boolean | null) => (
    value === undefined ? fallback : value === true || value === 'true'
  )
  const attendance = String(input.attendance || existing?.registrationAttendance || '').trim().toLowerCase()
  const weightCategory = String(input.weightCategory ?? existing?.registrationWeightCategory ?? '').trim()
  const weightVerified = input.registrationWeightVerified !== undefined || input.weightVerified !== undefined
    ? bool(input.registrationWeightVerified ?? input.weightVerified, null)
    : existing?.registrationWeightVerified ?? null
  // A measured weight that was never verified is shown as unverified; an
  // unverified weight is never treated as a verified one.
  const verifiedWeight = weightVerified === true ? weightCategory : weightCategory

  return {
    id: existing?.id || `p_${event.id}_${identity.athleteId || identity.skfId}`,
    participantId: existing?.id || `p_${event.id}_${identity.athleteId || identity.skfId}`,
    ...identity,
    qualificationTarget: existing?.qualificationTarget,
    // Sponsorship snapshot: the belt the student actually held on the day.
    beltAtEvent: identity.belt,
    // Persist the same registration-prefixed keys the read mappers expose, so
    // age group, measured weight and actual age survive a save/reload cycle.
    registrationAgeGroup: String(input.ageGroup || existing?.registrationAgeGroup || existing?.ageGroup || ''),
    registrationAgeAtEvent: identity.ageAtEvent,
    registrationWeightCategory: verifiedWeight,
    registrationCategories: categories,
    // Key names must match the persisted registration fields, otherwise the
    // values survive in memory but are lost on the next read.
    registrationWeightVerified: weightVerified,
    registrationParentConfirmed: bool(input.registrationParentConfirmed ?? input.parentConfirmed, existing?.registrationParentConfirmed ?? null),
    registrationApproved: bool(input.registrationApproved ?? input.approved, existing?.registrationApproved ?? null),
    registrationAttendance: attendance === 'present' || attendance === 'absent' ? attendance : null,
    registrationWithdrawn: bool(input.registrationWithdrawn, existing?.registrationWithdrawn ?? false),
    registrationFeeCategory: String(input.registrationFeeCategory || existing?.registrationFeeCategory || 'combined'),
    registrationNotes: String(input.registrationNotes || existing?.registrationNotes || ''),
  } as FeeTrackEventParticipant
}

async function upsertEventRegistration(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const registration = (body.registration && typeof body.registration === 'object')
    ? body.registration as Record<string, unknown>
    : body
  const skfId = normaliseSkfId(String(registration.skfId || ''))
  const participantId = String(registration.participantId || registration.id || '')
  let saved: FeeTrackEventParticipant | null = null

  // The write is merged onto a freshly-read event inside `saveEventParticipants`
  // and guarded by the read's `updated_at`. If another administrator saves
  // first, the save is retried against their copy instead of overwriting it.
  const { updated } = await saveEventParticipants(event, async (base) => {
    const participants = [...(base.participants || [])]
    const index = participants.findIndex((entry) => (
      (participantId && String(entry.id || '') === participantId) ||
      (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId) ||
      (registration.athleteId && String(entry.athleteId || '') === String(registration.athleteId))
    ))

    if (index === -1) {
      if (!skfId && !registration.athleteId) {
        throw new ValidationError({ registration: ['Provide a student to register.'] })
      }
      // A second registration for the same student is rejected: registration
      // is idempotent per student per event.
      const duplicate = participants.findIndex((entry) => (
        (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId) ||
        (registration.athleteId && String(entry.athleteId || '') === String(registration.athleteId))
      ))
      if (duplicate !== -1) {
        throw new ValidationError({ registration: ['This student is already registered for this event.'] })
      }
      saved = await normaliseRegistration(registration, session, base)
      participants.push(saved)
    } else {
      saved = await normaliseRegistration(registration, session, base, participants[index])
      participants[index] = saved
    }

    return participants
  })

  return { success: true, data: { event: mapEventForFeeTrack(updated), registration: saved } }
}

async function bulkUpdateEventRegistrations(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const updates = Array.isArray(body.updates) ? body.updates as Record<string, unknown>[] : []
  if (updates.length === 0) {
    throw new ValidationError({ updates: ['At least one registration update is required.'] })
  }

  // Every row is checked against the event and the authoritative student
  // repository BEFORE anything is written: an unregistered or unknown student
  // fails the whole operation closed rather than silently skipping a row.
  // Registration membership is checked first so a student who is not part of
  // this event is reported as a bad request, not as a missing student.
  const athletes = (await getAllAthletesLive()) as FeeTrackAthlete[]
  const currentParticipants = event.participants || []

  for (const update of updates) {
    const skfId = normaliseSkfId(String(update.skfId || ''))
    const athleteId = String(update.athleteId || '').trim()
    const registered = currentParticipants.some((entry) => (
      (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId) ||
      (athleteId && String(entry.athleteId || '') === athleteId)
    ))
    if (!registered) {
      throw new ValidationError({
        updates: [`Student ${skfId || athleteId || 'unknown'} is not registered for this event.`],
      })
    }
    const athlete = athletes.find((entry) => (
      (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId) ||
      (athleteId && String(entry.id || '') === athleteId)
    ))
    if (!athlete) {
      throw new NotFoundError(`Student ${skfId || athleteId || 'unknown'}`)
    }
    assertBranchAccess(session, athlete.branchName)
  }

  const { updated } = await saveEventParticipants(event, async (base) => {
    const participants = [...(base.participants || [])]
    for (const update of updates) {
      const skfId = normaliseSkfId(String(update.skfId || ''))
      const athleteId = String(update.athleteId || '').trim()
      const index = participants.findIndex((entry) => (
        (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId) ||
        (athleteId && String(entry.athleteId || '') === athleteId)
      ))
      if (index === -1) {
        throw new ValidationError({
          updates: [`Student ${skfId || athleteId || 'unknown'} is not registered for this event.`],
        })
      }
      participants[index] = await normaliseRegistration(update, session, base, participants[index])
    }
    return participants
  })

  return { success: true, data: { event: mapEventForFeeTrack(updated), updated: updates.length } }
}

async function saveEventParticipants(
  event: FeeTrackEvent,
  mutate: (base: FeeTrackEvent) => Promise<FeeTrackEventParticipant[]>
) {
  const MAX_ATTEMPTS = 3

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    // Re-read on every attempt. The mutation is applied to the copy that is
    // actually about to be written, so a change to a different participant made
    // between attempts is preserved.
    const base = (await getEventByIdAdminLive(event.id)) as FeeTrackEvent | null
    if (!base) throw new NotFoundError('Event')

    const participants = await mutate(base)
    const payload = await withLegacyApiError(() => (
      base.type === 'tournament'
        ? validateTournamentPayload({ ...base, participants })
        : validateEventPayload({ ...base, participants })
    ))

    let updated: FeeTrackEvent | null = null
    try {
      updated = await updateEventRecordLive(
        base.id,
        payload as Partial<TournamentRecord>,
        { expectedUpdatedAt: typeof base.updatedAt === 'string' ? base.updatedAt : null }
      ) as FeeTrackEvent | null
    } catch (error) {
      // A concurrent save invalidated the guard. Reload and reapply; anything
      // else (including a genuine slug conflict) keeps its normal mapping.
      if (error instanceof ConflictError && attempt < MAX_ATTEMPTS) continue
      return await withLegacyApiError(() => { throw error })
    }

    if (!updated) throw new NotFoundError('Event')

    if (updated.type === 'tournament') {
      revalidateTournamentSitePaths(updated)
    } else {
      revalidateEventSitePaths(updated)
    }

    return { updated, participants }
  }

  throw new ConflictError('This event changed while you were editing it. Reload and retry.')
}

async function assignEventStudent(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId)
  const source = (body.athlete && typeof body.athlete === 'object')
    ? body.athlete as Record<string, unknown>
    : body
  const athlete = await findAthleteForAssignment(session, source)
  const athleteSkfId = normaliseSkfId(String(athlete.skfId || ''))
  const existingParticipants = event.participants || []

  if (existingParticipants.some((participant) => (
    (athlete.id && participant.athleteId === athlete.id) ||
    normaliseSkfId(String(participant.skfId || '')) === athleteSkfId
  ))) {
    throw new ValidationError({ athlete: ['Student is already assigned to this event.'] })
  }

  const danTarget = event.certificateCategory === 'D'
    ? canonicalDanQualification(event.qualificationTarget || source.qualificationTarget)
    : null
  if (event.certificateCategory === 'D' && !danTarget) {
    throw new ValidationError({ qualificationTarget: ['Choose an explicit Dan target for this candidate.'] })
  }
  const nextParticipant = {
    ...(danTarget ? { qualificationTarget: danTarget } : {}),
    id: `p_${event.id}_${athlete.id || athleteSkfId}`,
    athleteId: String(athlete.id || ''),
    athleteName: nameForAthlete(athlete),
    skfId: athleteSkfId || String(athlete.skfId || ''),
    branchName: String(athlete.branchName || ''),
    belt: String(athlete.currentBelt || ''),
    photoUrl: resolvedProfilePhoto(athlete),
  }
  const { updated } = await saveEventParticipants(event, async (base) => {
    const participants = [...(base.participants || [])]
    const alreadyAssigned = participants.some((participant) => (
      (nextParticipant.id && String(participant.id || '') === nextParticipant.id) ||
      (athleteSkfId && normaliseSkfId(String(participant.skfId || '')) === athleteSkfId)
    ))
    return alreadyAssigned ? participants : [...participants, nextParticipant]
  })

  // Auto-generate fees for belt exam / grading events so fees appear without extra steps
  if (event.certificateCategory !== 'D' && (event.type === 'grading' || event.name?.toLowerCase().includes('examination'))) {
    try {
      await EventFeesService.generate(session, { eventId: event.id, overrides: [] })
    } catch {
      // Best-effort; fee generation may fail if no config exists yet
    }
  }

  revalidateAthleteSitePaths(nextParticipant.skfId)
  return { success: true, data: { event: mapEventForFeeTrack(updated) } }
}

async function removeEventStudent(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId)
  const participantId = String(body.participantId || body.id || '').trim()
  const skfId = normaliseSkfId(String(body.skfId || ''))
  if (!participantId && !skfId) {
    throw new ValidationError({ participant: ['Participant ID or SKF ID is required.'] })
  }

  const existingParticipants = event.participants || []
  const removed = existingParticipants.filter((participant) => (
    (participantId && String(participant.id || '') === participantId) ||
    (skfId && normaliseSkfId(String(participant.skfId || '')) === skfId)
  ))
  const { updated } = await saveEventParticipants(event, async (base) => (
    (base.participants || []).filter((participant) => !(
      (participantId && String(participant.id || '') === participantId) ||
      (skfId && normaliseSkfId(String(participant.skfId || '')) === skfId)
    ))
  ))

  for (const participant of removed) {
    revalidateAthleteSitePaths(String(participant.skfId || ''))
  }

  return { success: true, data: { event: mapEventForFeeTrack(updated) } }
}

/**
 * Grading-attempt history for one student.
 *
 * Read access follows the same branch scope as the rest of FeeTrack: a
 * branch-scoped staff member only reads students inside their branch.
 */
/**
 * Recognition actions on the main FeeTrack integration surface.
 *
 * These delegate to the same authoritative repository used by the dedicated
 * recognition route, so nomination, approval, rejection and withdrawal cannot
 * behave differently depending on which surface a client uses.
 */
async function listNominationsFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  const status = String(body.status || 'all')
  const { nominations, available } = await listRecognitionNominations({
    status: (['pending', 'approved', 'rejected', 'withdrawn', 'all'].includes(status)
      ? status
      : 'all') as 'pending',
    eventId: body.eventId ? String(body.eventId) : undefined,
  })
  const scoped = nominations.filter((nomination) => canAccessBranch(session, nomination.branchName))
  return { success: true, data: { nominations: scoped, durable: available } }
}

async function createNominationFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const canNominate = session.user.role !== 'fee_viewer'
  if (!canNominate) throw new AuthorizationError('Fee viewer access is read-only.')

  const eventId = String(body.eventId || '').trim()
  if (!eventId) throw new ValidationError({ eventId: ['An event is required for a recognition nomination.'] })

  const event = await getFeeTrackEvent(session, eventId)
  assertBranchAccess(session, event.hostingBranch)

  // Nominating a student is also a student-scoped action: an approver outside
  // the student's branch may not nominate them, even for an event they host.
  const nominateSkfId = normaliseSkfId(String(body.skfId || ''))
  if (nominateSkfId) {
    const nominee = (await getAllAthletesLive() as FeeTrackAthlete[]).find((athlete) => (
      normaliseSkfId(String(athlete.skfId || '')) === nominateSkfId
    ))
    if (nominee) assertBranchAccess(session, nominee.branchName)
  }

  const result = await createRecognitionNomination({
    nomination: {
      eventId,
      eventType: String(body.eventType || event.type || 'tournament'),
      participantId: body.participantId ? String(body.participantId) : null,
      skfId: body.skfId ? String(body.skfId) : null,
      athleteName: String(body.athleteName || ''),
      branchName: body.branchName ? String(body.branchName) : String(event.hostingBranch || ''),
      context: String(body.context || 'tournament'),
      category: String(body.category || 'other'),
      contextExamLevel: body.contextExamLevel ? String(body.contextExamLevel) : null,
      // The event classification and the occurrence date come from the stored
      // event, never from the request: a nomination must not be able to declare
      // its own difficulty band or invent a date for the recognised performance.
      eventLevel: String(event.level || '') || null,
      eventDifficultyBand: String(event.difficultyBand || event.difficulty_band || '') || null,
      recognitionKind: String(body.recognitionType || 'outstanding-performance') || null,
      occurredOn: String(event.date || '') || null,
      observedTechnicalExcellence: String(body.observedTechnicalExcellence || ''),
      challengeOrExpectation: String(body.challengeOrExpectation || ''),
      reason: String(body.reason || ''),
      evidence: body.evidence,
    },
    actor: { id: session.user.id, name: session.user.name, role: session.user.role, branchScope: session.user.branchScope },
  })

  if (result.nomination) {
    return { success: true, data: { nomination: result.nomination } }
  }
  if (result.reason === 'duplicate_recognition') {
    throw new AppError(
      'DUPLICATE_RECOGNITION',
      'An equivalent recognition already exists for this performance.',
      409
    )
  }
  throw new AppError(
    'RECOGNITION_NOT_DURABLE',
    'Recognition nominations require migration 058 to be applied.',
    503
  )
}

async function reviewNominationFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  const nominationId = String(body.nominationId || '').trim()
  if (!nominationId) throw new ValidationError({ nominationId: ['A nomination is required.'] })

  // The action is an explicit decision: approve or reject. A request body can
  // never imply an approval by omission.
  const rawAction = String(body.reviewAction ?? body.action ?? '').trim().toLowerCase()
  if (rawAction !== 'approve' && rawAction !== 'reject') {
    throw new ValidationError({
      reviewAction: ['reviewAction must be exactly "approve" or "reject".'],
    })
  }
  const action = rawAction as 'approve' | 'reject'

  const result = await reviewRecognitionNomination({
    nominationId,
    action,
    reason: body.reason ? String(body.reason) : undefined,
    actor: { id: session.user.id, name: session.user.name, role: session.user.role, branchScope: session.user.branchScope },
    // Self-approval is a server-side policy decision. The request body can never
    // authorize a staff member to approve their own nomination.
    allowSelfApproval: RECOGNITION_SELF_APPROVAL_POLICY === 'admin' && session.user.role === 'admin',
  })

  if (!result.decision.allowed) {
    const forbidden = result.decision.code === 'not_approver' || result.decision.code === 'self_approval'
    throw new AppError(
      forbidden ? 'FORBIDDEN' : 'INVALID_REVIEW',
      result.decision.reason,
      forbidden ? 403 : 400
    )
  }
  if (result.nomination) {
    return { success: true, data: { nomination: result.nomination } }
  }
  throw new AppError(
    'RECOGNITION_NOT_DURABLE',
    'Recognition nominations require migration 058 to be applied.',
    503
  )
}

async function withdrawNominationFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  const nominationId = String(body.nominationId || '').trim()
  if (!nominationId) throw new ValidationError({ nominationId: ['A nomination is required.'] })

  const result = await reviewRecognitionNomination({
    nominationId,
    action: 'withdraw',
    reason: body.reason ? String(body.reason) : undefined,
    actor: { id: session.user.id, name: session.user.name, role: session.user.role, branchScope: session.user.branchScope },
  })

  if (!result.decision.allowed) {
    throw new AppError('INVALID_REVIEW', result.decision.reason, 400)
  }
  return { success: true, data: { nomination: result.nomination ?? null } }
}

async function listGradingAttemptsFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  const skfId = normaliseSkfId(String(body.skfId || body.studentId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['A student is required.'] })

  const athlete = (await getAllAthletesLive() as FeeTrackAthlete[]).find((entry) => (
    normaliseSkfId(String(entry.skfId || '')) === skfId
  ))
  if (!athlete) throw new NotFoundError('Student')
  assertBranchAccess(session, athlete.branchName)

  const attempts = await listGradingAttempts(skfId)
  const qualification = await readQualification(skfId)
  // Promotion lifecycle per attempt: proposed → approved → awarded. These come
  // from persisted state, never from a frontend flag.
  const promotions = await Promise.all(attempts.map(async (attempt) => {
    const [approval, revision] = await Promise.all([
      readPromotionApproval(attempt.attemptKey),
      readAssessmentRevision(attempt.attemptKey),
    ])
    return {
      attemptKey: attempt.attemptKey,
      assessmentRevision: revision,
      promotionState: attempt.appliedToQualification
        ? 'awarded'
        : approval.valid
          ? 'approved'
          : 'proposed',
      approval: approval.approval,
      approvalReason: approval.reason,
      needsReview: attempt.needsReview,
    }
  }))
  return { success: true, data: { attempts, qualification, summary: summariseAttempts(attempts), promotions } }
}

/**
 * Record one grading attempt.
 *
 * Writing is an event-write permission inside the caller's branch scope. The
 * attempt identity is derived from the event and student, so a publication
 * retry appends nothing and applies the promotion exactly once.
 *
 * Recording is a PROPOSAL: the assessment is permanent history, but the
 * qualification it proposes is applied only after an independent authenticated
 * approval (approve_grading_promotion) and publication — never by saving.
 */
async function recordGradingAttemptFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)

  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const attempt = (body.attempt && typeof body.attempt === 'object')
    ? body.attempt as Record<string, unknown>
    : body
  const skfId = normaliseSkfId(String(attempt.skfId || body.skfId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['A student is required.'] })

  const athlete = (await getAllAthletesLive() as FeeTrackAthlete[]).find((entry) => (
    normaliseSkfId(String(entry.skfId || '')) === skfId
  ))
  if (!athlete) throw new NotFoundError('Student')
  assertBranchAccess(session, athlete.branchName)

  const candidate = event.participants?.find(person => person.skfId === skfId)
  const target = event.qualificationTarget || candidate?.qualificationTarget
  const attemptedBelt = String(attempt.attemptedBelt || (event.certificateCategory === 'D' ? target : athlete.currentBelt) || '').trim()
  if (event.certificateCategory === 'D' && (!candidate || candidate.registrationWithdrawn || !target ||
    canonicalDanQualification(attemptedBelt) !== target ||
    (attempt.awardedBelt && canonicalDanQualification(attempt.awardedBelt) !== target))) {
    throw new ValidationError({ attemptedBelt: ['Check the registered candidate and intended Dan grade.'] })
  }
  const awardedBelt = attempt.awardedBelt ? String(attempt.awardedBelt).trim() : ''
  const resultStatus = String(attempt.resultStatus || attempt.result || 'pending').trim().toLowerCase()
  const attemptNumber = Number(attempt.attemptNumber || 1) || 1

  const result = await recordGradingAttempt({
    attemptKey: attempt.attemptKey
      ? String(attempt.attemptKey)
      : buildAttemptKey({
          eventId: event.id,
          skfId,
          // Later attempts at the same event carry a higher attempt number so a
          // legitimate repeat is a distinct record.
          attemptNumber,
        }),
    skfId,
    eventId: event.id,
    eventName: event.name,
    examDate: String(attempt.examDate || event.date || new Date().toISOString().slice(0, 10)),
    previousBelt: attempt.previousBelt
      ? String(attempt.previousBelt)
      : String(athlete.currentBelt || ''),
    attemptedBelt,
    awardedBelt: resultStatus === 'pass' ? awardedBelt || attemptedBelt : awardedBelt || null,
    examinerName: attempt.examinerName ? String(attempt.examinerName) : null,
    assessmentScore: attempt.assessmentScore == null ? null : Number(attempt.assessmentScore),
    grade: attempt.grade ? String(attempt.grade) : null,
    remarks: attempt.remarks ? String(attempt.remarks) : null,
    resultStatus,
    promotionType: attempt.promotionType ? String(attempt.promotionType) : 'single',
    // A multi-grade promotion is proposed here and authorized later by the
    // authenticated approval action; a request-body approver string is never
    // proof of approval and is not accepted as one.
    multiGradeAuthorizedBy: null,
    needsReview: attempt.needsReview === true,
    recordedBy: session.user.id,
  })

  if (!result.applied) {
    return Response.json(
      {
        success: false,
        error: result.detail || 'The grading attempt could not be recorded.',
        code: 'grading_attempt_not_recorded',
      },
      { status: result.reason === 'unavailable' ? 503 : 400 }
    )
  }

  revalidateAthleteSitePaths(skfId)
  return {
    success: true,
    data: {
      attempt: result.attempt,
      alreadyRecorded: result.alreadyRecorded,
      // The attempt is a proposal: nothing is applied to the qualification yet.
      appliedToQualification: result.attempt.appliedToQualification,
      promotionState: result.attempt.appliedToQualification
        ? 'awarded'
        : 'proposed',
    },
  }
}

/**
 * Approve one proposed promotion.
 *
 * The approver is the authenticated session identity, validated against the
 * staff accounts by the database function. The recording administrator cannot
 * approve their own attempt, a forged staff identifier cannot approve
 * anything, and an approval is rejected once the assessment revision it was
 * bound to has changed.
 */
async function reviewPriorQualificationFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const skfId = normaliseSkfId(String(body.skfId || ''))
  const athlete = (await getAllAthletesLive() as FeeTrackAthlete[]).find((a) => normaliseSkfId(String(a.skfId || '')) === skfId)
  if (!athlete) throw new NotFoundError('Student')
  assertBranchAccess(session, athlete.branchName)
  const qualification = canonicalDanQualification(body.qualification) || (body.qualification === 'brown-i' ? 'brown-i' : null)
  const evidence = String(body.evidenceReference || '').trim()
  const qualifiedOn = String(body.qualifiedOn || '')
  if (!qualification || evidence.length < 10 || evidence.length > 1000 || !/^\d{4}-\d{2}-\d{2}$/.test(qualifiedOn)) {
    throw new ValidationError({ qualification: ['Explicit qualification, qualification date and reviewed source reference are required.'] })
  }
  const { data, error } = await supabaseAdmin.rpc('review_prior_grading_qualification', {
    p_skf_id: skfId, p_qualification: qualification, p_qualified_on: qualifiedOn,
    p_evidence_reference: evidence, p_actor: session.user.id,
  })
  if (error) throw new ApiError(error.code === '42883' || error.code === 'PGRST202' ? 503 : 400, 'Prior qualification review could not be recorded.')
  return { success: true, data: { reviewId: data, qualificationAwarded: false } }
}

async function approveGradingPromotionFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)

  const attemptKey = String(body.attemptKey || (body.attempt as { attemptKey?: unknown } | undefined)?.attemptKey || '').trim()
  if (!attemptKey) throw new ValidationError({ attemptKey: ['An attempt is required to approve.'] })

  // The approver must be a real, active staff account: an authenticated
  // identity, not a name typed into the request.
  const approver = await getActiveStaffById(session.user.id)
  if (!approver?.id) {
    throw new AuthorizationError('The approving staff account could not be verified.')
  }
  if (!FEE_TRACK_ROLES.has(approver.role)) {
    throw new AuthorizationError('This staff account cannot approve a promotion.')
  }

  const assessmentRevision = String(body.assessmentRevision || '').trim()
  if (!assessmentRevision) {
    throw new ValidationError({
      assessmentRevision: ['The reviewed assessment revision is required.'],
    })
  }

  const decision = await approveGradingPromotion({
    attemptKey,
    approvedBy: approver.id,
    promotionType: body.promotionType ? String(body.promotionType) : null,
    proposedBelt: body.proposedBelt ? String(body.proposedBelt) : null,
    assessmentRevision,
    reason: body.reason ? String(body.reason) : null,
  })

  if (!decision.approved) {
    const status = decision.reason === 'unavailable' ? 503 : 400
    return Response.json(
      {
        success: false,
        error: decision.reason === 'unavailable'
          ? 'Promotion approvals require migration 081 to be applied.'
          : decision.reason,
        code: 'grading_promotion_not_approved',
      },
      { status }
    )
  }

  const state = await readPromotionApproval(attemptKey)
  return {
    success: true,
    data: {
      approval: decision.approval,
      promotionState: state.valid ? 'approved' : 'awaiting_approval',
    },
  }
}

/** Current promotion state for one attempt (proposed / awaiting / approved / awarded). */
async function applyGradingPromotionsForEventFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const result = await applyGradingPromotionsForEvent(event.id)
  const failed = (result.results || []).filter((r) => !r.applied && r.reason !== 'already_applied')
  const qualificationApplyState = failed.length === 0 && result.available !== false ? 'complete' : 'pending_recovery'
  // best-effort: persist durable state on latest committed publication op for this event
  if (isSupabaseReady()) {
    const { data: op } = await supabaseAdmin
      .from('publication_operations')
      .select('id')
      .eq('event_id', event.id)
      .eq('status', 'committed')
      .order('committed_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (op?.id) {
      await setPublicationQualificationApplyState({
        operationId: String(op.id),
        state: qualificationApplyState,
        error: failed.length > 0 ? `promotion_application_incomplete:${failed.map((f) => `${f.attemptKey}:${f.reason}`).join(',')}` : null,
        result,
      }).catch(() => undefined)
    }
  }
  return {
    success: failed.length === 0 && result.available !== false,
    data: {
      eventId: event.id,
      available: result.available,
      results: result.results,
      failed,
      qualificationApplyState,
    },
  }
}

async function gradingPromotionStateFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  const attemptKey = String(body.attemptKey || '').trim()
  if (!attemptKey) throw new ValidationError({ attemptKey: ['An attempt is required.'] })

  const attempts = await listGradingAttempts(String(body.skfId || ''))
  const attempt = attempts.find((entry) => entry.attemptKey === attemptKey)
  if (!attempt) throw new NotFoundError('Attempt')

  const athlete = (await getAllAthletesLive() as FeeTrackAthlete[]).find((entry) => (
    normaliseSkfId(String(entry.skfId || '')) === normaliseSkfId(attempt.skfId)
  ))
  if (athlete) assertBranchAccess(session, athlete.branchName)

  const approval = await readPromotionApproval(attemptKey)
  const revision = await readAssessmentRevision(attemptKey)
  return {
    success: true,
    data: {
      attemptKey,
      assessmentRevision: revision,
      promotionState: attempt.appliedToQualification
        ? 'awarded'
        : approval.valid
          ? 'approved'
          : 'proposed',
      approval: approval.approval,
      approvalReason: approval.reason,
      needsReview: attempt.needsReview,
    },
  }
}

async function syncEligibleBeltExamParticipants(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId)
  if (event.certificateCategory === 'D') throw new ValidationError({ eventId: ['Select Dan candidates individually.'] })
  const eligibility = await EventFeesService.eligibleBeltExamRows(session, {
    eventId: event.id,
  })

  const eligibleSkfIds = new Set(
    eligibility.rows
      .filter((row) => row.status === 'ready' || row.status === 'waived')
      .map((row) => normaliseSkfId(String(row.skfId || '')))
      .filter(Boolean)
  )
  const existingParticipants = event.participants || []
  const existingSkfIds = collectParticipantSkfIds(event)
  const athletes = (await getAllAthletesLive()) as FeeTrackAthlete[]
  const athleteBySkfId = new Map(
    athletes.map((athlete) => [normaliseSkfId(String(athlete.skfId || '')), athlete])
  )

  const nextParticipants = [...existingParticipants]
  const addedSkfIds: string[] = []

  for (const skfId of eligibleSkfIds) {
    if (existingSkfIds.has(skfId)) continue
    const athlete = athleteBySkfId.get(skfId)
    if (!athlete) continue

    nextParticipants.push({
      id: `p_${event.id}_${String(athlete.id || skfId).replace(/[^a-z0-9_-]+/gi, '_')}`,
      athleteId: String(athlete.id || ''),
      athleteName: nameForAthlete(athlete),
      skfId,
      branchName: String(athlete.branchName || ''),
      belt: String(athlete.currentBelt || ''),
      photoUrl: resolvedProfilePhoto(athlete),
    })
    existingSkfIds.add(skfId)
    addedSkfIds.push(skfId)
  }

  let updated: FeeTrackEvent = event
  if (addedSkfIds.length) {
    const saved = await saveEventParticipants(event, async (base) => {
      const participants = [...(base.participants || [])]
      const knownIds = new Set(participants.map((participant) => String(participant.id || '')))
      // `nextParticipants` is the original list plus the new additions; only the
      // additions should be appended to the freshly-read base, so a concurrent
      // edit to an existing participant is preserved.
      for (const participant of nextParticipants.slice(existingParticipants.length)) {
        const id = String(participant.id || '')
        if (id && knownIds.has(id)) continue
        participants.push(participant)
        if (id) knownIds.add(id)
      }
      return participants
    })
    updated = saved.updated
  }

  if (addedSkfIds.length) {
    try {
      await EventFeesService.generate(session, { eventId: event.id, overrides: [] })
      // Re-fetch event so returned data includes any updates from fee generation
      updated = await getFeeTrackEvent(session, body.eventId)
    } catch {
      // Fee generation is best-effort during participant sync.
      // If fee config isn't set up yet, fees will be generated later via generate_event_fees.
    }
  }

  for (const skfId of addedSkfIds) {
    revalidateAthleteSitePaths(skfId)
  }

  return {
    success: true,
    data: {
      event: mapEventForFeeTrack(updated),
      summary: {
        added: addedSkfIds.length,
        eligible: eligibility.summary.eligible,
        alreadyAssigned: Math.max(0, eligibility.summary.eligible - addedSkfIds.length),
        needsReview: eligibility.summary.needsReview,
        excluded: eligibility.summary.excluded,
        feeRecordsCreated: addedSkfIds.length,
      },
    },
  }
}

function formatTournamentBelt(value: unknown) {
  const text = String(value || '').trim()
  if (!text) return 'White Belt'
  if (/\bbelt\b/i.test(text)) return text
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} Belt`
}

function resultWithParticipantDefaults(
  event: FeeTrackEvent,
  result: FeeTrackEventResult,
  index: number
) {
  const participantId = String(result.participantId || '')
  const skfId = normaliseSkfId(String(result.skfId || ''))
  const participant = (event.participants || []).find((entry) => {
    return (
      (participantId && String(entry.id || '') === participantId) ||
      (skfId && normaliseSkfId(String(entry.skfId || '')) === skfId)
    )
  })

  const resolvedSkfId = normaliseSkfId(String(result.skfId || participant?.skfId || ''))
  const id = String(result.id || `res_${event.id}_${resolvedSkfId || index + 1}`)

  return {
    ...result,
    id,
    participantId: participantId || String(participant?.id || ''),
    athleteId: String(result.athleteId || participant?.athleteId || ''),
    athleteName: String(result.athleteName || participant?.athleteName || resolvedSkfId || 'SKF Athlete'),
    skfId: resolvedSkfId,
    branchName: String(result.branchName || participant?.branchName || 'SKF Karate'),
    belt: String(result.belt || participant?.belt || ''),
    photoUrl: resolvedProfilePhoto({
      skfId: resolvedSkfId,
      photoUrl: String(result.photoUrl || participant?.photoUrl || ''),
    }),
  }
}

function deriveTournamentWinners(results: FeeTrackEventResult[]) {
  const positionMap: Record<string, number> = { gold: 1, silver: 2, bronze: 3 }
  return results
    .filter((result) => ['gold', 'silver', 'bronze'].includes(String(result.medal || result.result || '').toLowerCase()))
    .map((result, index) => {
      const medal = String(result.medal || result.result || 'bronze').toLowerCase()
      return {
        id: String(result.id || `winner_${index + 1}`),
        athleteId: String(result.athleteId || ''),
        athleteName: String(result.athleteName || result.skfId || 'SKF Athlete'),
        skfId: String(result.skfId || ''),
        branchName: String(result.branchName || 'SKF Karate'),
        belt: formatTournamentBelt(result.belt),
        category: String(result.category || 'kata-individual'),
        ageGroup: String(result.ageGroup || 'sub-junior'),
        weightCategory: String(result.weightCategory || ''),
        difficultyLevel: result.difficultyLevel,
        wins: result.wins,
        medal,
        position: Number(result.position || positionMap[medal] || index + 1),
        photoUrl: resolvedProfilePhoto({
          skfId: String(result.skfId || ''),
          photoUrl: String(result.photoUrl || ''),
        }),
      }
    })
}

function promotedBeltAssignmentsFromBody(body: ActionBody) {
  const source = body.promotions || body.beltAwards || body.promotedBelts || body.promotedTo
  const assignments = new Map<string, string>()

  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const skfId = normaliseSkfId(String(entry.skfId || entry.studentId || ''))
      const belt = String(entry.beltAwarded || entry.promotion || entry.promotedTo || entry.belt || '').trim()
      if (skfId && belt) assignments.set(skfId, belt)
    }
  } else if (source && typeof source === 'object') {
    for (const [skfId, belt] of Object.entries(source as Record<string, unknown>)) {
      const normalizedSkfId = normaliseSkfId(skfId)
      const beltValue = String(belt || '').trim()
      if (normalizedSkfId && beltValue) assignments.set(normalizedSkfId, beltValue)
    }
  }

  return assignments
}

function topPerformerAward(rank: number) {
  return `Top Performer #${rank}`
}

function topPerformerNotes(rank: number) {
  const labels: Record<number, string> = {
    1: 'First top performer in this belt examination.',
    2: 'Second top performer in this belt examination.',
    3: 'Third top performer in this belt examination.',
    4: 'Fourth top performer in this belt examination.',
    5: 'Fifth top performer in this belt examination.',
  }
  return labels[rank] || `Top performer rank ${rank} in this belt examination.`
}

function topPerformerAssignmentsFromBody(body: ActionBody) {
  const source = body.topPerformers || body.bestPerformers || body.performers
  const assignments = new Map<string, {
    rank: number
    award: string
    notes: string
    recognitionType: string
  }>()

  if (!Array.isArray(source)) return assignments

  source.forEach((item, index) => {
    const rankFallback = index + 1
    if (typeof item === 'string') {
      const skfId = normaliseSkfId(item)
      if (skfId) {
        assignments.set(skfId, {
          rank: rankFallback,
          award: topPerformerAward(rankFallback),
          notes: topPerformerNotes(rankFallback),
          recognitionType: 'outstanding-performance',
        })
      }
      return
    }

    if (!item || typeof item !== 'object') return
    const entry = item as Record<string, unknown>
    const skfId = normaliseSkfId(String(entry.skfId || entry.studentId || entry.id || ''))
    if (!skfId) return

    const rank = Math.max(1, Number(entry.rank || entry.position || entry.place || rankFallback) || rankFallback)
    assignments.set(skfId, {
      rank,
      award: String(entry.specialAward || entry.award || topPerformerAward(rank)),
      notes: String(entry.notes || topPerformerNotes(rank)),
      recognitionType: String(entry.recognitionType || 'outstanding-performance'),
    })
  })

  return assignments
}

function applyWorkflowAnnotationsToResults(results: FeeTrackEventResult[], body: ActionBody) {
  const topPerformers = topPerformerAssignmentsFromBody(body)
  const promotions = promotedBeltAssignmentsFromBody(body)

  return results.map((result) => {
    const skfId = normaliseSkfId(String(result.skfId || ''))
    const topPerformer = topPerformers.get(skfId)
    const promotion = promotions.get(skfId)
    const next: FeeTrackEventResult = {
      ...result,
      // Never invent an outcome. A result that was not recorded must stay
      // unrecorded; the achievement projection decides what (if anything) an
      // absent outcome means. Defaulting to `pass` silently granted a belt.
      result: result.result === undefined || result.result === null
        ? result.result
        : String(result.result),
    }

    if (promotion) {
      next.beltAwarded = String(result.beltAwarded || promotion)
      next.promotion = String(result.promotion || promotion)
    }

    if (topPerformer) {
      next.specialAward = topPerformer.award
      next.award = topPerformer.award
      next.awardRank = topPerformer.rank
      next.recognitionType = topPerformer.recognitionType
      next.notes = result.notes
        ? `${result.notes} • ${topPerformer.notes}`
        : topPerformer.notes
    }

    return next
  })
}

async function updateEventResultsRecord(
  event: FeeTrackEvent,
  results: FeeTrackEventResult[],
  extra: Record<string, unknown> = {}
) {
  const normalizedResults = results.map((result, index) => resultWithParticipantDefaults(event, result, index))

  const payload = event.type === 'tournament'
    ? await withLegacyApiError(() => ({
        ...validateTournamentPayload({
          ...event,
          status: extra.status || event.status || 'completed',
          totalParticipants: Math.max(
            1,
            Number(event.totalParticipants || 0),
            normalizedResults.length,
            (event.participants || []).length
          ),
          skfParticipants: Math.max(
            Number(event.skfParticipants || 0),
            normalizedResults.length,
            (event.participants || []).length
          ),
          venue: event.venue || 'SKF Karate',
          city: event.city || 'Bengaluru',
          state: event.state || 'Karnataka',
          description: event.description || `${event.name} tournament`,
          participants: event.participants || [],
          results: normalizedResults,
          winners: deriveTournamentWinners(normalizedResults),
          isPublished: extra.isPublished ?? event.isPublished,
          isResultsPublished: extra.isResultsPublished ?? event.isResultsPublished,
          showInJourney: extra.showInJourney ?? event.showInJourney,
          resultsAppliedAt: extra.resultsAppliedAt ?? event.resultsAppliedAt,
        }),
        type: 'tournament',
      }))
    : await withLegacyApiError(() => validateEventPayload({
        ...event,
        status: extra.status || event.status || 'completed',
        participants: event.participants || [],
        results: normalizedResults,
        isResultsPublished: extra.isResultsPublished ?? event.isResultsPublished,
        isPublished: extra.isPublished ?? event.isPublished,
        showInJourney: extra.showInJourney ?? event.showInJourney,
        resultsAppliedAt: extra.resultsAppliedAt ?? event.resultsAppliedAt,
      }))

  const updated = await withLegacyApiError(() => updateEventRecordLive(event.id, payload as Partial<TournamentRecord>)) as FeeTrackEvent | null
  if (!updated) throw new NotFoundError('Event')
  return updated
}

async function saveEventResultsFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const results = applyWorkflowAnnotationsToResults(
    Array.isArray(body.results) ? body.results as FeeTrackEventResult[] : [],
    body
  )
  const updated = await updateEventResultsRecord(event, results)

  if (updated.type === 'tournament') {
    revalidateTournamentSitePaths(updated)
  } else {
    revalidateEventSitePaths(updated)
  }

  return { success: true, data: { event: mapEventForFeeTrack(updated) } }
}

/**
 * A belt examination result may only claim a qualification that has an
 * independent, authenticated approval bound to this attempt. Publication is a
 * second writer of `athletes.current_belt` (through the result artifacts), so
 * without this gate a request body could award a belt that no approver signed
 * off on. Fail closed: an unapproved claim blocks publication instead of being
 * silently downgraded to a plain pass.
 */
async function assertExaminationPromotionsApproved(eventId: string, results: FeeTrackEventResult[]) {
  for (const result of results) {
    const claimed = String(result.beltAwarded || result.promotion || '').trim().toLowerCase()
    if (!claimed) continue

    const skfId = normaliseSkfId(String(result.skfId || '')).toUpperCase()
    const attemptKey = String(result.attemptKey || '').trim()
    const candidateKeys = attemptKey
      ? [attemptKey]
      : (await listGradingAttempts(skfId))
          .filter((attempt) => String(attempt.eventId || '') === eventId)
          .map((attempt) => attempt.attemptKey)

    let approved = false
    for (const key of candidateKeys) {
      const attempts = await listGradingAttempts(skfId)
      const attempt = attempts.find((entry) => entry.attemptKey === key)
      // Bind to exact student and exact event; never accept another context.
      if (!attempt) continue
      if (normaliseSkfId(String(attempt.skfId || '')).toUpperCase() !== skfId) continue
      if (String(attempt.eventId || '') !== String(eventId || '')) continue

      const state = await readPromotionApproval(key)
      const proposed = String(state.approval?.proposedBelt || '').trim().toLowerCase()
      const approvalEventId = String(state.approval?.eventId || attempt.eventId || '')
      const approvalSkfId = normaliseSkfId(String(state.approval?.skfId || attempt.skfId || '')).toUpperCase()
      const approvalRevision = String(state.approval?.assessmentRevision || '').trim()
      const currentRevision = await readAssessmentRevision(key)

      const revisionMatches = Boolean(approvalRevision) && Boolean(currentRevision) && approvalRevision === currentRevision
      const identityMatches = approvalSkfId === skfId && approvalEventId === String(eventId || '')

      if (state.valid && proposed === claimed && identityMatches && revisionMatches) {
        approved = true
        break
      }
    }

    if (!approved) {
      throw new ValidationError({
        results: [
          `${skfId || 'A student'} cannot be awarded ${claimed}: no independent, current promotion approval exists for this exact examination attempt.`,
        ],
      })
    }
  }
}

async function publishEventResultsFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const sourceResults = Array.isArray(body.results)
    ? body.results as FeeTrackEventResult[]
    : Array.isArray(event.results)
      ? event.results
      : []
  const annotatedResults = applyWorkflowAnnotationsToResults(sourceResults, body)
  if (annotatedResults.length === 0) {
    throw new ValidationError({ results: ['Record at least one outcome before publishing.'] })
  }

  const examinationType = String(event.type || '').toLowerCase()
  if (examinationType === 'grading' || examinationType === 'belt-exam') {
    await assertExaminationPromotionsApproved(event.id, annotatedResults)
  }

  // C2: acquire publication protection BEFORE mutating the event/results.
  // This prevents competing writers from entering the same publication window.
  const kind = event.type === 'tournament' ? 'tournament' : 'event'
  const resultsSignature = publicationResultsSignature(annotatedResults as unknown[])
  await sweepStalePublications().catch(() => undefined)
  const operation = await beginPublication({
    kind,
    eventId: event.id,
    actorStaffId: session.user.id,
    actorName: session.user.name,
    idempotencyKey: publicationIdempotencyKey({
      kind,
      eventId: event.id,
      resultsCount: annotatedResults.length,
      payload: { signature: resultsSignature },
    }),
  })
  if (!operation.available || !operation.operationId) {
    throw new AppError('PUBLICATION_UNAVAILABLE', 'Atomic publication is not available. Apply migrations 059 and 064 before publishing.', 503)
  }
  if (operation.blocked) {
    throw new AppError('CONFLICT', 'Another publication operation is already in progress for this event.', 409)
  }
  await bindPublicationSignature({ operationId: operation.operationId, resultsSignature })

  // Persist results only after the publication operation is claimed. The event
  // remains unpublished/hidden until the atomic commit below succeeds.
  const saved = await updateEventResultsRecord(event, annotatedResults, {
    status: 'completed',
    isResultsPublished: false,
    showInJourney: true,
    resultsAppliedAt: '',
  })

  // Build outcome artifacts without mutating athlete rows (source-scoped SQL
  // merge happens inside the atomic commit).
  const syncSummary = saved.type === 'tournament'
    ? await syncTournamentResultsToAthletes(saved as Parameters<typeof syncTournamentResultsToAthletes>[0])
    : await syncStandaloneEventResultsToAthletes(saved as Parameters<typeof syncStandaloneEventResultsToAthletes>[0])

  const stagedArtifacts = (syncSummary as { artifacts?: Array<{ skfId: string; achievements: unknown[]; currentBelt: string }> }).artifacts ?? []
  const artifacts = stagedArtifacts.map((artifact) => ({
    skf_id: artifact.skfId,
    current_belt: artifact.currentBelt,
    achievements: artifact.achievements.map((achievement) => ({
      ...(achievement as Record<string, unknown>),
      sourcePublicationState: 'published',
    })) as unknown[],
  }))

  const qualifyingOutcomes = sourceResults.filter((result) => {
    const value = String(result.result || result.medal || '').toLowerCase()
    return value.startsWith('pass') || Boolean(result.beltAwarded || result.promotion)
  }).length
  const isBeltExam = saved.type !== 'tournament'
  const zeroPromotion = isBeltExam && sourceResults.length > 0 && qualifyingOutcomes === 0

  if (artifacts.length === 0 && !zeroPromotion) {
    await abortPublication({ operationId: operation.operationId, reason: 'no athlete outcomes produced' }).catch(() => undefined)
    throw new AppError(
      'PUBLICATION_UNAVAILABLE',
      'No athlete outcomes were produced by the result sync. Publication was not applied.',
      503
    )
  }

  return publishSavedEventThroughClaimedOperation(saved, session, syncSummary, artifacts, {
    zeroPromotion,
    operationId: operation.operationId,
    resultsSignature,
  })
}

/**
 * Publication commit path (operation already claimed by caller).
 */
async function publishSavedEventThroughClaimedOperation(
  saved: FeeTrackEvent,
  session: FeeTrackSession,
  syncSummary: unknown,
  artifacts: Array<{ skf_id: string; achievements: unknown[]; current_belt: string }> = [],
  options: { zeroPromotion?: boolean; operationId: string; resultsSignature: string }
) {
  const kind = saved.type === 'tournament' ? 'tournament' : 'event'
  const committed = await publishEventResultsAtomically({
    operationId: options.operationId,
    kind,
    expectedUpdatedAt: typeof saved.updatedAt === 'string' ? saved.updatedAt : undefined,
    resultsSignature: options.resultsSignature,
    athleteUpdates: artifacts,
  })

  if (!committed.available) {
    await abortPublication({ operationId: options.operationId, reason: 'atomic publication unavailable' }).catch(() => undefined)
    throw new AppError('PUBLICATION_UNAVAILABLE', 'Atomic publication is not available. Apply migration 064 before publishing.', 503)
  }

  if (!committed.committed) {
    await abortPublication({ operationId: options.operationId, reason: committed.reason || 'commit refused' }).catch(() => undefined)
    throw new AppError('CONFLICT', committed.reason || 'Publication could not be committed atomically.', 409)
  }

  await completePublication({ operationId: options.operationId }).catch(() => undefined)

  const published = await getFeeTrackEvent(session, saved.id)
  revalidateFeeTrackEventPaths(published)
  for (const skfId of collectParticipantSkfIds(published)) {
    revalidateAthleteSitePaths(skfId)
  }

  // Post-commit qualification application is recoverable/idempotent.
  // The event+achievement publication is already atomically committed above.
  // Mark as pending_recovery BEFORE applying so a crash after commit cannot
  // leave an undiscoverable incomplete operation.
  let promotionApply: { available: boolean; results: Array<{ attemptKey: string; applied: boolean; reason: string }> } | null = null
  let promotionApplyError: string | null = null
  let qualificationApplyState: 'complete' | 'pending_recovery' | 'not_applicable' = 'not_applicable'
  if (published.type !== 'tournament') {
    await setPublicationQualificationApplyState({
      operationId: options.operationId,
      state: 'pending_recovery',
      error: 'qualification_apply_not_confirmed',
      result: null,
    }).catch(() => undefined)
    try {
      promotionApply = await applyGradingPromotionsForEvent(published.id)
      const failed = (promotionApply?.results || []).filter((r) => !r.applied && r.reason !== 'already_applied' && r.reason !== 'no_pending_promotions')
      if (promotionApply && promotionApply.available === false) {
        promotionApplyError = 'promotion_application_unavailable'
      } else if (failed.length > 0) {
        promotionApplyError = `promotion_application_incomplete:${failed.map((f) => `${f.attemptKey}:${f.reason}`).join(',')}`
      }
    } catch (error) {
      promotionApplyError = error instanceof Error ? error.message : 'promotion_application_failed'
    }
    qualificationApplyState = promotionApplyError ? 'pending_recovery' : 'complete'
    await setPublicationQualificationApplyState({
      operationId: options.operationId,
      state: qualificationApplyState,
      error: promotionApplyError,
      result: promotionApply,
    }).catch((error) => {
      logger.warn('publication.qualification_state_persist_failed', { operationId: options.operationId, error: error instanceof Error ? error.message : String(error) })
    })
  } else {
    await setPublicationQualificationApplyState({ operationId: options.operationId, state: 'not_applicable', error: null, result: null }).catch(() => undefined)
  }

  return {
    success: true,
    data: {
      event: mapEventForFeeTrack(published),
      syncSummary,
      publicationMode: 'atomic' as const,
      zeroPromotion: options.zeroPromotion === true,
      publicationOperationId: options.operationId,
      promotionApply,
      promotionApplyError,
      qualificationApplyState,
      recoveryAction: promotionApplyError ? 'apply_grading_promotions_for_event' : null,
    },
  }
}

/**
 * Retry-safe fallback used only when the publication operation table has not
 * been applied. The response states this explicitly: a multi-step sequence is
 * not an atomic publication.
 */
async function unpublishEventResultsFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const updated = await updateEventResultsRecord(
    event,
    Array.isArray(event.results) ? event.results : [],
    {
      isPublished: true,
      isResultsPublished: false,
      resultsAppliedAt: '',
    }
  )

  // Keep the achievements as history, but hide them from public routes until
  // the event is republished. This deliberately does not downgrade a belt or
  // delete any earned record.
  await unpublishSyncedEventArtifacts(event.id)
  revalidateFeeTrackEventPaths(updated)
  for (const skfId of collectParticipantSkfIds(updated)) {
    revalidateAthleteSitePaths(skfId)
  }

  return { success: true, data: { event: mapEventForFeeTrack(updated) } }
}

function revalidateFeeTrackEventPaths(event: FeeTrackEvent) {
  if (event.type === 'tournament') {
    revalidateTournamentSitePaths(event)
  } else {
    revalidateEventSitePaths(event)
  }
}

function participantCertificateResults(
  event: FeeTrackEvent,
  promotions = new Map<string, string>()
): FeeTrackEventResult[] {
  return (event.participants || []).map((participant, index) => {
    const skfId = normaliseSkfId(String(participant.skfId || ''))
    const promotedBelt = promotions.get(skfId) || ''
    return {
      id: `cert_res_${event.id}_${skfId || index + 1}`,
      participantId: String(participant.id || ''),
      athleteId: String(participant.athleteId || ''),
      athleteName: String(participant.athleteName || skfId || 'SKF Athlete'),
      skfId,
      branchName: String(participant.branchName || ''),
      belt: String(participant.belt || ''),
      photoUrl: resolvedProfilePhoto(participant),
      beltAwarded: promotedBelt,
      promotion: promotedBelt,
      // Participation alone is not a pass. A certificate may still be issued
      // for attendance, but it can never imply a qualification that was not
      // recorded and approved.
      result: 'participation',
      examiner: String(event.affiliatedBody || 'SKF Karate'),
    }
  })
}

async function prepareEventCertificateQrsFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  if (!isCertificatesEnabled()) throw new AppError('CERTIFICATES_DISABLED','Certificate document workflows are disabled.',503)
  if (body.publish === true || body.issue === true || body.publishNow === true) throw new ValidationError({ publish: ['QR reservation cannot issue or award a qualification. Use separate issuance review.'] })
  if (body.certificateNumbers || body.certificateNumberAssignments || body.certificateAssignments) throw new ValidationError({ certificateNumbers: ['Existing registration identities cannot be changed.'] })
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const selected = Array.isArray(body.selectedSkfIds) ? body.selectedSkfIds.map(String) : []
  const principal = { kind:'staff' as const,id:session.user.id,role:session.user.role,branchScope:session.user.branchScope||'' }
  const certificateSummary = await prepareEventCertificates(event,selected,principal,body.allocationApproved === true)
  return { success:true,data:{event:mapEventForFeeTrack(event),certificateSummary} }
}

async function getEventCertificatesFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const principal = { kind:'staff' as const,id:session.user.id,role:session.user.role,branchScope:session.user.branchScope||'' }
  return {success:true,data:{event:mapEventForFeeTrack(event),certificateSummary:await listEventCertificates(event,principal)}}
}

function isBeltExaminationEvent(event: FeeTrackEvent): boolean {
  return String(event.type || '').trim().toLowerCase() === 'grading'
    || String(event.type || '').trim().toLowerCase() === 'belt-exam'
}

function finalizationResultsForEvent(event: FeeTrackEvent, body: ActionBody) {
  if (Array.isArray(body.results) && body.results.length > 0) {
    return applyWorkflowAnnotationsToResults(body.results as FeeTrackEventResult[], body)
  }

  if (Array.isArray(event.results) && event.results.length > 0) {
    return applyWorkflowAnnotationsToResults(event.results, body)
  }

  if (body.fromParticipants === false) return []

  // A belt examination has no "participant-only" outcome: pass or fail must
  // be recorded explicitly. Synthesising participants here used to label every
  // unrecorded attempt as a pass and award a qualification. Refuse instead;
  // the caller receives the validation error below.
  if (isBeltExaminationEvent(event)) return []

  return applyWorkflowAnnotationsToResults(
    participantCertificateResults(event, promotedBeltAssignmentsFromBody(body)),
    body
  )
}

async function finalizeEventWorkflowFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertEventWrite(session)
  const event = await getFeeTrackEvent(session, body.eventId || body.id)
  const results = finalizationResultsForEvent(event, body)

  if (results.length === 0) {
    throw new ValidationError({
      results: ['Record results or keep event participants assigned before finalizing the event workflow.'],
    })
  }

  const examinationType = String(event.type || '').toLowerCase()
  if (examinationType === 'grading' || examinationType === 'belt-exam') {
    await assertExaminationPromotionsApproved(event.id, results)
  }

  // C2: claim publication protection before mutating the event/results.
  const kind = event.type === 'tournament' ? 'tournament' : 'event'
  const resultsSignature = publicationResultsSignature(results as unknown[])
  await sweepStalePublications().catch(() => undefined)
  const operation = await beginPublication({
    kind,
    eventId: event.id,
    actorStaffId: session.user.id,
    actorName: session.user.name,
    idempotencyKey: publicationIdempotencyKey({ kind, eventId: event.id, resultsCount: results.length, payload: { signature: resultsSignature } }),
  })
  if (!operation.available || !operation.operationId) {
    throw new AppError('PUBLICATION_UNAVAILABLE', 'Atomic publication is not available. Apply migrations 059 and 064 before publishing.', 503)
  }
  if (operation.blocked) {
    throw new AppError('CONFLICT', 'Another publication operation is already in progress for this event.', 409)
  }
  await bindPublicationSignature({ operationId: operation.operationId, resultsSignature })

  const saved = await updateEventResultsRecord(event, results, {
    status: 'completed',
    isResultsPublished: false,
    showInJourney: true,
    resultsAppliedAt: '',
  })

  const syncSummary = saved.type === 'tournament'
    ? await syncTournamentResultsToAthletes(saved as Parameters<typeof syncTournamentResultsToAthletes>[0])
    : await syncStandaloneEventResultsToAthletes(saved as Parameters<typeof syncStandaloneEventResultsToAthletes>[0])

  const stagedArtifacts = (syncSummary as { artifacts?: Array<{ skfId: string; achievements: unknown[]; currentBelt: string }> }).artifacts ?? []
  const artifacts = stagedArtifacts.map((artifact) => ({
    skf_id: artifact.skfId,
    current_belt: artifact.currentBelt,
    achievements: artifact.achievements.map((achievement) => ({
      ...(achievement as Record<string, unknown>),
      sourcePublicationState: 'published',
    })) as unknown[],
  }))

  const qualifyingOutcomes = results.filter((result) => {
    const value = String(result.result || result.medal || '').toLowerCase()
    return value.startsWith('pass') || Boolean(result.beltAwarded || result.promotion)
  }).length
  const isBeltExam = saved.type !== 'tournament'
  const zeroPromotion = isBeltExam && results.length > 0 && qualifyingOutcomes === 0

  if (artifacts.length === 0 && !zeroPromotion) {
    await abortPublication({ operationId: operation.operationId, reason: 'no athlete outcomes produced' }).catch(() => undefined)
    throw new AppError('PUBLICATION_UNAVAILABLE', 'No athlete outcomes were produced by the result sync. Publication was not applied.', 503)
  }

  return publishSavedEventThroughClaimedOperation(saved, session, syncSummary, artifacts, {
    zeroPromotion,
    operationId: operation.operationId,
    resultsSignature,
  })
}

async function publishEventCertificatesFromFeeTrack(_session: FeeTrackSession, _body: ActionBody) {
  throw new AppError('ISSUANCE_REVIEW_REQUIRED','Use the certificate review and finalize workflow. Bulk publication without frozen evidence is disabled.',409)
}

async function getEventCollections(session: FeeTrackSession, body: ActionBody) {
  const branch = normalizeBranch(body.branch, { allowOverall: true })
  const data = await EventFeesService.list(session, {
    year: targetYear(body.year),
    branch,
  })
  return { success: true, data }
}

async function upsertEventFeeConfig(session: FeeTrackSession, body: ActionBody) {
  const source = (body.config && typeof body.config === 'object')
    ? body.config as Record<string, unknown>
    : body
  const result = await EventFeesService.upsertConfig(session, eventFeeConfigSchema.parse(source))
  return { success: true, data: result }
}

async function previewEventFees(session: FeeTrackSession, body: ActionBody) {
  const source = {
    eventId: body.eventId,
    config: body.config,
  }
  const result = await EventFeesService.preview(session, eventFeePreviewSchema.parse(source))
  return { success: true, data: result }
}

async function generateEventFees(session: FeeTrackSession, body: ActionBody) {
  const result = await EventFeesService.generate(session, eventFeeGenerateSchema.parse({
    eventId: body.eventId,
    overrides: body.overrides || [],
  }))
  return { success: true, data: result }
}

async function addEventExpense(session: FeeTrackSession, body: ActionBody) {
  const result = await EventFeesService.createExpense(session, eventFeeExpenseSchema.parse(body))
  return { success: true, data: result }
}

async function addEventDeposit(session: FeeTrackSession, body: ActionBody) {
  const result = await EventFeesService.createDeposit(session, eventFeeDepositSchema.parse(body))
  return { success: true, data: result }
}

function assertPortalContentWrite(session: FeeTrackSession) {
  if (!FEE_TRACK_EVENT_WRITE_ROLES.has(session.user.role)) {
    throw new AuthorizationError('Fee viewer access is read-only.')
  }
}

async function getPortalVideos(session: FeeTrackSession) {
  assertPortalContentWrite(session)
  const videos = await getAllPortalVideosAdmin()
  const folders = await getAllPracticeFoldersAdmin()
  const photos = await getAllPracticePhotosAdmin()
  return { success: true, data: { videos, folders, photos } }
}

async function getHomePracticeAnalyticsForFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const rangeDays = Math.max(1, Math.min(365, Number(body.rangeDays || 90)))
  const analytics = await getHomePracticeAnalytics(rangeDays)
  return { success: true, data: analytics }
}

async function upsertPracticeFolder(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const source = (body.folder && typeof body.folder === 'object')
    ? body.folder as Record<string, unknown>
    : body
  const id = String(body.folderId || source.id || '').trim()
  const folder = id
    ? await updatePracticeFolder(id, { ...source, id })
    : await createPracticeFolder(source)
  revalidatePortalSitePaths()
  return { success: true, data: { folder } }
}

async function deletePracticeFolderFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const folderId = String(body.folderId || body.id || '').trim()
  if (!folderId) throw new ValidationError({ folder: ['Folder ID is required.'] })
  await deletePracticeFolder(folderId)
  revalidatePortalSitePaths()
  return { success: true, data: { folderId } }
}

async function deletePracticePhotoFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const photoId = String(body.photoId || body.id || '').trim()
  if (!photoId) throw new ValidationError({ photo: ['Photo ID is required.'] })
  await deletePracticePhoto(photoId)
  revalidatePortalSitePaths()
  return { success: true, data: { photoId } }
}

async function upsertPortalVideo(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const source = (body.video && typeof body.video === 'object')
    ? body.video as Record<string, unknown>
    : body
  const id = String(body.videoId || source.id || '').trim()
  const video = id
    ? await updatePortalVideo(id, { ...source, id })
    : await createPortalVideo(source)
  revalidatePortalSitePaths()
  return { success: true, data: { video } }
}

async function deletePortalVideoFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const videoId = String(body.videoId || body.id || '').trim()
  if (!videoId) throw new ValidationError({ video: ['Video ID is required.'] })
  await deletePortalVideo(videoId)
  revalidatePortalSitePaths()
  return { success: true, data: { videoId } }
}

type PracticeReorderScope = 'folders' | 'videos' | 'photos'

async function reorderPracticeContentForFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const scope = String(body.scope || body.type || '').trim() as PracticeReorderScope
  if (!['folders', 'videos', 'photos'].includes(scope)) {
    throw new ValidationError({ scope: ['Scope must be one of: folders, videos, photos.'] })
  }
  const orderedIds = Array.isArray(body.orderedIds)
    ? body.orderedIds.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0)
    : []
  if (!orderedIds.length) {
    throw new ValidationError({ orderedIds: ['orderedIds must contain at least one content ID.'] })
  }
  const result = await reorderPracticeContent(scope, orderedIds)
  revalidatePortalSitePaths()
  return { success: true, data: result }
}

async function getBranchTimetables(session: FeeTrackSession) {
  assertPortalContentWrite(session)
  const timetables = await getAllBranchTimetablesAdmin()
  return { success: true, data: { timetables } }
}

async function getGalleryPhotos(session: FeeTrackSession) {
  assertPortalContentWrite(session)
  const photos = await getAllGalleryPhotosAdmin()
  return { success: true, data: { photos, categories: GALLERY_CATEGORY_OPTIONS } }
}

async function getEventGalleryPhotos(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const eventId = String(body.eventId || body.id || '').trim()
  if (!eventId) throw new ValidationError({ eventId: ['Event ID is required.'] })
  const photos = await getEventGalleryPhotosAdmin(eventId)
  return { success: true, data: { photos, categories: GALLERY_CATEGORY_OPTIONS } }
}

async function upsertGalleryPhoto(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const source = (body.photo && typeof body.photo === 'object')
    ? body.photo as Record<string, unknown>
    : body
  const photoId = String(body.photoId || source.id || '').trim()
  const photo = photoId
    ? await updateGalleryPhoto(photoId, { ...source, id: photoId })
    : await createGalleryPhoto(source)
  revalidatePath('/gallery')
  return { success: true, data: { photo } }
}

async function deleteGalleryPhotoFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertPortalContentWrite(session)
  const photoId = String(body.photoId || body.id || '').trim()
  if (!photoId) throw new ValidationError({ photoId: ['Gallery photo ID is required.'] })
  const photo = await deleteGalleryPhoto(photoId)
  revalidatePath('/gallery')
  return { success: true, data: { photoId, photo } }
}

function assertShopWrite(session: FeeTrackSession) {
  if (!FEE_TRACK_EVENT_WRITE_ROLES.has(session.user.role)) {
    throw new AuthorizationError('Fee viewer access is read-only.')
  }
}

function assertReportAccess(session: FeeTrackSession) {
  if (!FEE_TRACK_EVENT_WRITE_ROLES.has(session.user.role)) {
    throw new AuthorizationError('Website analytics access is restricted.')
  }
}

function revalidateShopPaths(productId?: string) {
  revalidatePath('/shop')
  revalidatePath('/shop/orders')
  if (productId) {
    revalidatePath(`/shop/${productId}`)
  }
  revalidateTag(SHOP_PRODUCTS_CACHE_TAG, 'max')
}

async function getShopProducts() {
  const products = await getProducts()
  return { success: true, data: { products } }
}

async function upsertShopProduct(session: FeeTrackSession, body: ActionBody) {
  assertShopWrite(session)
  const source = (body.product && typeof body.product === 'object')
    ? body.product as SaveShopProductInput
    : body as SaveShopProductInput
  const product = await upsertProduct(source)
  revalidateShopPaths(product.id)
  return { success: true, data: { product } }
}

async function getShopOrders() {
  const orders = await getAllShopOrders()
  return { success: true, data: { orders } }
}

async function updateShopOrderStatusFromFeeTrack(session: FeeTrackSession, body: ActionBody) {
  assertShopWrite(session)
  const orderId = String(body.orderId || '').trim()
  const status = String(body.status || '').trim()
  if (!orderId) throw new ValidationError({ orderId: ['Order ID is required.'] })
  if (!status) throw new ValidationError({ status: ['Order status is required.'] })

  // Cancellation is a financial event, not a status label. It must restore the
  // reserved stock and any redeemed reward points exactly once, and write
  // durable evidence. Calling the cancel transaction first means a failure can
  // never leave an order marked cancelled while the customer's points or stock
  // are still held.
  if (status.toLowerCase() === 'cancelled' || status.toLowerCase() === 'canceled') {
    const cancellation = await cancelShopOrder(orderId, {
      reason: String(body.reason || '').trim() || 'Cancelled from FeeTrack',
      actorKey: `staff:${session.user.id || session.user.name || 'feetrack'}`,
    })

    if (!cancellation.available) {
      throw new ApiError(
        503,
        'Cancellation is temporarily unavailable because the reversal transaction is not deployed. The order was not changed.'
      )
    }

    if (!cancellation.cancelled) {
      if (cancellation.reason === 'unknown_order') throw new NotFoundError('Shop order')
      if (cancellation.terminalRefused) {
        throw new ApiError(
          409,
          'The order has already been delivered/completed and cannot be cancelled.'
        )
      }
      throw new ApiError(409, `The order could not be cancelled (${cancellation.reason || 'reversal_failed'}).`)
    }

    const order = await getShopOrderById(orderId)
    if (!order) throw new NotFoundError('Shop order')

    revalidateShopPaths()
    return {
      success: true,
      data: {
        order,
        cancellation: {
          pointsRestored: cancellation.pointsRestored,
          stockRestored: cancellation.stockRestored,
          debitEvidencePresent: cancellation.debitEvidencePresent,
          stockEvidencePresent: cancellation.stockEvidencePresent,
          unresolvedReason: cancellation.unresolvedReason ?? null,
          reason: cancellation.reason ?? null,
        },
      },
    }
  }

  const order = await updateShopOrderStatus(orderId, status)
  if (!order) throw new NotFoundError('Shop order')

  revalidateShopPaths()
  return { success: true, data: { order } }
}

async function getWebsiteAnalytics(session: FeeTrackSession, body: ActionBody) {
  assertReportAccess(session)
  const rangeDays = Number(body.rangeDays || 90)
  const result = await getWebsiteAnalyticsSummary({ rangeDays })
  return { success: true, data: result }
}

async function getWebsiteNotifications() {
  const notifications = await getPendingWebsiteSheetNotifications(50)
  return { success: true, data: { notifications } }
}

async function markWebsiteNotificationContacted(session: FeeTrackSession, body: ActionBody) {
  assertShopWrite(session)
  const kind = String(body.kind || '').trim()
  const rowNumber = Number(body.rowNumber || 0)

  if (kind !== 'free_trial' && kind !== 'callback') {
    throw new ValidationError({ kind: ['Website notification kind must be free_trial or callback.'] })
  }

  if (!Number.isInteger(rowNumber) || rowNumber < 2) {
    throw new ValidationError({ rowNumber: ['A valid sheet row number is required.'] })
  }

  const updated = await markWebsiteSheetNotificationContacted(kind, rowNumber)
  if (!updated) throw new NotFoundError('Website notification')

  return { success: true, data: { kind, rowNumber, status: 'Contacted' } }
}

function assertPushSubscription(value: unknown) {
  if (!value || typeof value !== 'object') {
    throw new ValidationError({ subscription: ['Push subscription is required.'] })
  }

  const endpoint = (value as { endpoint?: unknown }).endpoint
  const keys = (value as { keys?: unknown }).keys
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw new ValidationError({ subscription: ['Push subscription endpoint is required.'] })
  }

  if (!keys || typeof keys !== 'object') {
    throw new ValidationError({ subscription: ['Push subscription keys are required.'] })
  }

  return value as Parameters<typeof saveFeeTrackPushSubscription>[0]['subscription']
}

async function getPushConfig() {
  return {
    success: true,
    data: await getFeeTrackNotificationReadiness(),
  }
}

async function savePushSubscription(session: FeeTrackSession, body: ActionBody) {
  const subscription = assertPushSubscription(body.subscription)
  const result = await saveFeeTrackPushSubscription({
    staff: session.user,
    subscription,
    preferences: body.preferences,
  })

  return { success: true, data: result }
}

async function handleAction(body: ActionBody) {
  if (body.action === 'login') return login(body)

  const session = await assertStaff(body)
  assertFeeTrackActionAccess(body.action || '', session.user)

  switch (body.action) {
    case 'get_students':
      return getStudents(session, body)
    case 'find_student':
      return findStudent(session, body)
    case 'update_student_profile':
      return updateStudentProfile(session, body)
    case 'list_student_branches':
      return { success: true, data: { branches: authorizedBranches(session) } }
    case 'search_students':
      return { success: true, data: await searchStudents(session, body) }
    case 'get_student_profile':
      return { success: true, data: await getStudentProfile(session, body) }
    case 'get_student_finance':
      return { success: true, data: await getStudentFinance(session, body) }
    case 'get_student_sporting':
      return { success: true, data: await getStudentSporting(session, body) }

    case 'get_student_journey':
      return { success: true, data: await getStudentSporting(session, body) }
    case 'get_student_documents':
      return { success: true, data: await getStudentDocuments(session, body) }
    case 'mark_paid':
      return markPaid(session, body)
    case 'mark_paid_with_credit':
      return markPaidWithCredit(session, body)
    case 'mark_break':
      return runStatusAction(session, body, 'mark_break')
    case 'mark_discontinued':
      return runStatusAction(session, body, 'mark_discontinued')
    case 'resume_student':
      return resumeStudent(session, body)
    case 'mark_non_recurring_paid':
      return markNonRecurringPaid(session, body)
    case 'preview_whatsapp_reminder':
      return sendWhatsappReminder(session, body, true)
    case 'send_whatsapp_reminder':
      return sendWhatsappReminder(session, body)
    case 'allocate_exam_fee':
      return allocateExamFee(session, body)
    case 'create_manual_student_fee':
      return createManualStudentFee(session, body)
    case 'edit_monthly_fee':
      return editMonthlyFee(session, body)
    case 'list_nominations':
      return listNominationsFromFeeTrack(session, body)
    case 'create_nomination':
      return createNominationFromFeeTrack(session, body)
    case 'review_nomination':
      return reviewNominationFromFeeTrack(session, body)
    case 'withdraw_nomination':
      return withdrawNominationFromFeeTrack(session, body)
    case 'get_exam_months':
      return { success: true, data: await FeeOperationsService.getExamMonths(session) }
    case 'list_grading_attempts':
      return listGradingAttemptsFromFeeTrack(session, body)
    case 'record_grading_attempt':
      return recordGradingAttemptFromFeeTrack(session, body)
    case 'review_prior_qualification':
      return reviewPriorQualificationFromFeeTrack(session, body)
    case 'approve_grading_promotion':
      return approveGradingPromotionFromFeeTrack(session, body)
    case 'get_grading_promotion_state':
      return gradingPromotionStateFromFeeTrack(session, body)

    case 'apply_grading_promotions_for_event':
      return applyGradingPromotionsForEventFromFeeTrack(session, body)
    case 'list_qualification_recovery': {
      assertEventWrite(session)
      const queue = await getQualificationRecoveryQueue()
      const scope = sessionBranchScope(session)

      // Explicit global authority sees the whole durable queue.
      if (isExplicitGlobalScope(scope)) {
        return { success: true, data: queue }
      }

      // A missing, blank or malformed scope must never become global access.
      // Deny discovery outright rather than leaking or silently blanking rows.
      if (!normalizeKey(scope)) {
        throw new AuthorizationError(
          'A valid branch scope is required to view qualification recovery.'
        )
      }

      // Scoped staff see only events that resolve to their own branch. An
      // event with no resolvable branch is never visible to a scoped account.
      const rows = queue.rows.filter((row) => canAccessBranch(session, row.branch))
      return { success: true, data: { available: queue.available, rows, scoped: true } }
    }
    case 'set_exam_month':
      if (typeof body.year !== 'number' || typeof body.month !== 'string') {
        throw new ValidationError({ year: ['Year and month are required'] })
      }
      return { success: true, data: await FeeOperationsService.setExamMonth(session, body.year, body.month) }
    case 'add_student':
      throw new ValidationError({
        student: ['Enroll students by reviewing and approving an admission application.'],
      })
    case 'get_branch_counts':
      return getBranchCounts(session)
    case 'get_payment_verifications':
      return getPaymentVerifications(session, body)
    case 'approve_payment_verification':
      return approvePaymentVerification(session, body)
    case 'reject_payment_verification':
      return rejectPaymentVerification(session, body)
    case 'get_referral_credits':
      return getCredits(session, body)
    case 'add_referral_credit':
      return addReferralCredit(session, body)
    case 'update_referral_credit':
      return updateReferralCredit(session, body)
    case 'delete_referral_credit':
      return deleteReferralCredit(session, body)
    case 'get_student_credits':
      return getStudentCredits(session, body)
    case 'get_dev_fund':
      return getDevelopmentFund(session, body)
    case 'add_dev_expense':
      return addDevelopmentExpense(session, body)
    case 'delete_dev_expense':
      return deleteDevelopmentExpense(session, body)
    case 'add_extra_income':
      return addExtraIncome(session, body)
    case 'delete_extra_income':
      return deleteExtraIncome(session, body)
    case 'add_removal':
      return addRemoval(session, body)
    case 'delete_removal':
      return deleteRemoval(session, body)
    case 'get_custom_operations':
      return getCustomOperations(session, body)
    case 'get_finance_command_center':
      return getFinanceCommandCenter(session, body)
    case 'get_financial_summary':
      return getFinancialSummary(session, body)
    case 'get_admission_dashboard':
      return getAdmissionDashboard(session, body)
    case 'get_admission_applications':
      return getAdmissionApplications(session, body)
    case 'get_admission_application':
      return getAdmissionApplication(session, body)
    case 'reject_admission_application':
      return rejectAdmissionApplication(session, body)
    case 'upsert_admission_promo_code':
      return upsertAdmissionPromoCode(session, body)
    case 'update_admission_branch_settings':
      return updateAdmissionBranchSettings(session, body)
    case 'create_event':
      return createEventFromFeeTrack(session, body)
    case 'update_event':
      return updateEventFromFeeTrack(session, body)
    case 'delete_event':
      return deleteEventFromFeeTrack(session, body)
    case 'search_event_athletes':
      return searchEventAthletes(session, body)
    case 'assign_event_student':
      return assignEventStudent(session, body)
    case 'upsert_event_registration':
      return upsertEventRegistration(session, body)
    case 'bulk_update_event_registrations':
      return bulkUpdateEventRegistrations(session, body)
    case 'sync_belt_exam_participants':
      return syncEligibleBeltExamParticipants(session, body)
    case 'remove_event_student':
      return removeEventStudent(session, body)
    case 'save_event_results':
      return saveEventResultsFromFeeTrack(session, body)
    case 'publish_event_results':
      return publishEventResultsFromFeeTrack(session, body)
    case 'unpublish_event_results':
      return unpublishEventResultsFromFeeTrack(session, body)
    case 'finalize_event_workflow':
    case 'finalize_event_results':
    case 'publish_event_workflow':
      return finalizeEventWorkflowFromFeeTrack(session, body)
    case 'get_event_certificates':
      return getEventCertificatesFromFeeTrack(session, body)
    case 'prepare_event_certificates':
    case 'prepare_event_certificate_qrs':
    case 'generate_event_certificate_qrs':
      return prepareEventCertificateQrsFromFeeTrack(session, body)
    case 'publish_event_certificates':
      return publishEventCertificatesFromFeeTrack(session, body)
    case 'get_event_collections':
      return getEventCollections(session, body)
    case 'upsert_event_fee_config':
      return upsertEventFeeConfig(session, body)
    case 'preview_event_fees':
      return previewEventFees(session, body)
    case 'generate_event_fees':
      return generateEventFees(session, body)
    case 'add_event_expense':
      return addEventExpense(session, body)
    case 'add_event_deposit':
      return addEventDeposit(session, body)
    case 'get_portal_videos':
      return getPortalVideos(session)
    case 'get_home_practice_analytics':
      return getHomePracticeAnalyticsForFeeTrack(session, body)
    case 'upsert_practice_folder':
      return upsertPracticeFolder(session, body)
    case 'delete_practice_folder':
      return deletePracticeFolderFromFeeTrack(session, body)
    case 'delete_practice_photo':
      return deletePracticePhotoFromFeeTrack(session, body)
    case 'upsert_portal_video':
      return upsertPortalVideo(session, body)
    case 'delete_portal_video':
      return deletePortalVideoFromFeeTrack(session, body)
    case 'reorder_practice_content':
      return reorderPracticeContentForFeeTrack(session, body)
    case 'get_branch_timetables':
      return getBranchTimetables(session)
    case 'get_gallery_photos':
      return getGalleryPhotos(session)
    case 'get_event_gallery_photos':
      return getEventGalleryPhotos(session, body)
    case 'upsert_gallery_photo':
      return upsertGalleryPhoto(session, body)
    case 'delete_gallery_photo':
      return deleteGalleryPhotoFromFeeTrack(session, body)
    case 'get_shop_products':
      return getShopProducts()
    case 'upsert_shop_product':
      return upsertShopProduct(session, body)
    case 'get_shop_orders':
      return getShopOrders()
    case 'update_shop_order_status':
      return updateShopOrderStatusFromFeeTrack(session, body)
    case 'get_website_analytics':
      return getWebsiteAnalytics(session, body)
    case 'get_website_notifications':
      return getWebsiteNotifications()
    case 'mark_website_notification_contacted':
      return markWebsiteNotificationContacted(session, body)
    case 'get_staff_activity': {
      if (session.user.role !== 'admin' || !isExplicitGlobalScope(sessionBranchScope(session))) {
        throw new AuthorizationError('Financial activity requires global administrator access.')
      }
      const {data,error} = await supabaseAdmin.from('fee_audit_logs')
        .select('id,actor_name,action,skf_id,created_at').order('created_at',{ascending:false}).limit(100)
      if (error) throw new Error('Financial activity is unavailable.')
      return {success:true,data:data || []}
    }
    case 'read_notices':
      return {success:true,data:await readNoticeState(session.user,body.noticeKey)}
    case 'get_push_device':
    case 'disable_push_device':
    case 'test_push_device':
      return { success: true, data: await deviceAction(session.user, body.endpoint, body.action === 'get_push_device' ? 'status' : body.action === 'test_push_device' ? 'test' : 'disable') }
    case 'get_push_config':
      return getPushConfig()
    case 'save_push_subscription':
      return savePushSubscription(session, body)
    default:
      throw new ValidationError({ action: ['Unsupported FeeTrack action.'] })
  }
}

export async function POST(request: Request) {
  let body: ActionBody | null = null
  let rateLimitHeaders: HeadersInit = {}

  try {
    assertApiKey(request)
    rateLimitHeaders = await applyIntegrationRateLimit(request)
    body = await readActionBody(request)
    const result = await handleAction(body)
    // A handler may return a ready Response when it needs a specific status
    // (for example a rejected grading approval). Wrapping that Response in
    // `json()` would serialise it as `{}` with status 200, so pass it through
    // unchanged apart from the integration's cache/rate-limit headers.
    if (result instanceof Response) {
      for (const [name, value] of new Headers(rateLimitHeaders)) {
        if (!result.headers.has(name)) result.headers.set(name, value)
      }
      return result
    }
    return json(result, 200, rateLimitHeaders)
  } catch (error) {
    if (error instanceof AppError) {
      const payload = {
        ...integrationContext(body),
        code: error.code,
        status: error.statusCode,
        details: error.expose ? error.details : undefined,
        error,
      }

      if (error.statusCode >= 500) {
        logger.error('feetrack.integration_failed', payload)
      } else {
        logger.info('feetrack.integration_rejected', { ...payload, systemAlert: false })
      }

      return json({
        success: false,
        error: error.message,
        code: error.code,
        details: error.expose ? error.details : undefined,
      }, error.statusCode, error instanceof RateLimitError ? error.headers : rateLimitHeaders)
    }

    if (error instanceof ZodError) {
      const details = error.flatten().fieldErrors
      logger.info('feetrack.integration_rejected', {
        ...integrationContext(body),
        code: 'VALIDATION_ERROR',
        status: 400,
        details,
        error,
        systemAlert: false,
      })

      return json({
        success: false,
        error: 'Invalid input data',
        code: 'VALIDATION_ERROR',
        details,
      }, 400, rateLimitHeaders)
    }

    logger.error('feetrack.integration_failed', {
      ...integrationContext(body),
      error,
    })

    return json({
      success: false,
      error: 'FeeTrack integration failed.',
    }, 500, rateLimitHeaders)
  }
}

export async function GET() {
  return json({
    success: true,
    service: 'SKF-Karate FeeTrack integration',
    configured: Boolean(process.env.FEETRACK_API_KEY),
    features: {
      admissions: true,
      fees: true,
      finance: true,
      events: true,
      gallery: true,
      portal: true,
      shop: true,
    },
  })
}
