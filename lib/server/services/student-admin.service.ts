/**
 * Authoritative student administration read model.
 *
 * This service is deliberately independent of the monthly fee matrix:
 * searching and opening a student resolves the permanent athlete identity
 * directly, so a new joiner, a student on a break, a discontinued student or a
 * student with no current-month fee row remains discoverable and readable.
 *
 * Reads never create, alter or delete a financial obligation. Financial
 * history is supplied by the existing fee service in a separate operation.
 */

import type { Session } from 'next-auth'

import { BRANCH_LABELS, BRANCH_SLUGS } from '@/data/constants/branches'
import {
  branchAccessKey,
  branchScopeKey,
  canAccessBranch as canAccessBranchAuthority,
} from '@/lib/server/auth/branch-scope'
import {
  getAthleteBySkfIdLive,
  updateAthleteProfileWithAuditLive,
} from '@/lib/server/repositories/athletes-live'
import { listGradingAttempts, readQualification } from '@/lib/server/repositories/grading-attempts'
import { listApprovedRecognitionsForSkfId } from '@/lib/server/repositories/recognition-reviews'
import { readDurableLedgerScore } from '@/lib/ranking/lifetime-ledger-db'
import { buildV3ShadowForAthlete, mapApprovedNominations } from '@/lib/ranking/v3-adapters'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { normaliseSkfId } from '@/lib/utils/registration'
import {
  AppError,
  AuthorizationError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '@/src/server/lib/errors'
import { logger } from '@/src/server/lib/logger'
import { FeeOperationsService } from '@/src/server/services/fee-operations.service'

type StudentSession = Session & {
  user: Session['user'] & {
    id: string
    name?: string | null
    role: string
    branchScope?: string
  }
}

type AthleteRecord = Awaited<ReturnType<typeof getAthleteBySkfIdLive>>

const READ_ROLES = new Set([
  'admin',
  'instructor',
  'fee_manager',
  'fee_viewer',
  'coach',
])
const PROFILE_WRITE_ROLES = new Set(['admin', 'instructor', 'fee_manager'])

const PROFILE_EDIT_KEYS = new Set([
  'action',
  'staffToken',
  'skfId',
  'name',
  'parentName',
  'phone',
  'email',
  'dateOfBirth',
  'gender',
  'expected',
])

const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 100

/**
 * Re-exported so existing callers and tests keep one shared authority. The
 * implementation lives in `lib/server/auth/branch-scope.ts` and is also used by
 * ranking reads that never pass through this service.
 */
export { branchAccessKey }

function canAccessBranch(session: StudentSession, branch?: string | null) {
  return canAccessBranchAuthority(session.user.branchScope, branch)
}

function assertReadRole(session: StudentSession) {
  if (!READ_ROLES.has(String(session.user.role || '').trim().toLowerCase())) {
    throw new AuthorizationError('This role cannot read student records.')
  }
}

function assertProfileWriteRole(session: StudentSession) {
  if (!PROFILE_WRITE_ROLES.has(String(session.user.role || '').trim().toLowerCase())) {
    throw new AuthorizationError('This role cannot edit student profiles.')
  }
}

function assertAthleteAccess(session: StudentSession, athlete: NonNullable<AthleteRecord>) {
  if (!canAccessBranch(session, athlete.branchName)) {
    throw new AuthorizationError('This student is outside your branch scope.')
  }
}

function fullName(athlete: NonNullable<AthleteRecord>) {
  return [athlete.firstName, athlete.lastName].filter(Boolean).join(' ').trim()
}

function boundedPage(input: unknown) {
  const parsed = Number(input)
  if (!Number.isFinite(parsed) || parsed < 1) return 1
  return Math.min(Math.trunc(parsed), 10_000)
}

function boundedPageSize(input: unknown) {
  const parsed = Number(input)
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_PAGE_SIZE
  return Math.min(Math.trunc(parsed), MAX_PAGE_SIZE)
}

function escapeFilterToken(value: string) {
  return value.replace(/[%,()*"\\]/g, '').trim()
}

function isMissingRelationError(error: unknown) {
  const maybe = error as { code?: string; message?: string }
  const message = String(maybe?.message || '').toLowerCase()
  return (
    maybe?.code === '42P01' ||
    maybe?.code === 'PGRST205' ||
    message.includes('does not exist') ||
    message.includes('could not find the table')
  )
}

function branchLabelForInput(value: unknown) {
  const key = branchAccessKey(value)
  if (!key) return ''
  const match = BRANCH_SLUGS.map((slug) => BRANCH_LABELS[slug]).find(
    (label) => branchAccessKey(label) === key,
  )
  return match || String(value || '').trim()
}

export function authorizedBranches(session: StudentSession) {
  const scope = branchScopeKey(session.user.branchScope)
  const configured = BRANCH_SLUGS.map((slug) => BRANCH_LABELS[slug])
  if (!scope || scope === 'all') {
    return configured.map((label) => ({ value: label, label }))
  }

  const scoped = configured.filter((label) => branchAccessKey(label) === scope)
  if (scoped.length > 0) {
    return scoped.map((label) => ({ value: label, label }))
  }

  // A scoped staff member may still belong to a training centre that is not in
  // the public branch list. Return their authoritative scope instead of
  // inventing a branch or exposing every branch.
  const raw = String(session.user.branchScope || '').trim()
  return raw ? [{ value: raw, label: raw }] : []
}

export async function searchStudents(
  session: StudentSession,
  input: Record<string, unknown>,
) {
  assertReadRole(session)
  if (!isSupabaseReady()) {
    throw new AppError('STUDENT_DB_UNAVAILABLE', 'Student records are unavailable right now.', 503)
  }

  const page = boundedPage(input.page)
  const pageSize = boundedPageSize(input.pageSize)
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1

  let query = supabaseAdmin
    .from('athletes')
    .select('skf_id, first_name, last_name, branch_name, current_belt, status, photo_url, is_public', {
      count: 'exact',
    })

  const scope = branchScopeKey(session.user.branchScope)
  if (scope && scope !== 'all') {
    const branchInput = String(input.branch || '').trim()
    if (branchInput && branchAccessKey(branchInput) !== scope) {
      throw new AuthorizationError('That branch is outside your scope.')
    }
    const scopeLabel =
      branchLabelForInput(session.user.branchScope) ||
      String(session.user.branchScope || '').trim()
    query = query.ilike('branch_name', scopeLabel)
  } else {
    const branch = branchLabelForInput(input.branch)
    if (branch) query = query.ilike('branch_name', branch)
  }

  const belt = String(input.belt || '').trim()
  if (belt) {
    const raw = belt.toLowerCase()
    const variants = Array.from(
      new Set([
        raw,
        raw.replace(/-/g, ' '),
        raw.replace(/-/g, '_'),
        raw.replace(/\s+/g, '-'),
      ]),
    )
    query = query.in('current_belt', variants)
  }

  const status = String(input.status || '').trim()
  if (status) query = query.eq('status', status.toLowerCase())

  const rawQuery = String(input.query || '').trim()
  const tokens = rawQuery
    .split(/\s+/)
    .map(escapeFilterToken)
    .filter(Boolean)
    .slice(0, 6)

  for (const token of tokens) {
    const pattern = `*${token}*`
    query = query.or(
      `skf_id.ilike.${pattern},first_name.ilike.${pattern},last_name.ilike.${pattern}`,
    )
  }

  const { data, error, count } = await query
    .order('first_name', { ascending: true })
    .order('last_name', { ascending: true })
    .range(from, to)

  if (error) {
    logger.error('student_admin.search_failed', { error })
    throw new AppError('STUDENT_SEARCH_FAILED', 'Student search failed.', 500)
  }

  const items = (data || []).map((row) => ({
    skfId: normaliseSkfId(String(row.skf_id || '')),
    name: [row.first_name, row.last_name].filter(Boolean).join(' ').trim(),
    branch: String(row.branch_name || ''),
    belt: String(row.current_belt || ''),
    status: String(row.status || ''),
    hasPhoto: Boolean(row.photo_url) && row.is_public !== false,
  }))

  const total = count ?? items.length
  return {
    items,
    total,
    page,
    pageSize,
    hasMore: to + 1 < total,
    branches: authorizedBranches(session),
  }
}

type StudentAthlete = NonNullable<AthleteRecord>

/**
 * The single authoritative profile DTO.
 *
 * Both the read action and the mutation response are built here so a client
 * that is handed a freshly saved profile receives exactly the same shape,
 * including `meta.expected`, `batch` and photograph fields, as it would receive
 * by re-reading the record. A mutation must never return a thinner object: the
 * editor's next compare-and-swap guard would then be built from missing data.
 */
export function buildStudentProfileDto(athlete: StudentAthlete) {
  return {
    skfId: athlete.skfId,
    name: fullName(athlete),
    firstName: athlete.firstName || '',
    lastName: athlete.lastName || '',
    parentName: athlete.parentName || '',
    phone: athlete.phone || '',
    email: athlete.email || '',
    dateOfBirth: athlete.dateOfBirth || '',
    gender: athlete.gender || '',
    branch: athlete.branchName,
    belt: athlete.currentBelt,
    status: athlete.status,
    joinDate: athlete.joinDate,
    batch: athlete.batch || '',
    // A private photograph must not be reachable through an open storage URL.
    // The authorized profile-photo proxy is used only when the athlete is
    // publicly visible; otherwise the interface shows initials.
    photoPath:
      athlete.photoUrl && athlete.isPublic
        ? `/api/feetrack/profile-photos/${encodeURIComponent(athlete.skfId)}?gender=${encodeURIComponent(athlete.gender || '')}`
        : null,
    hasPhoto: Boolean(athlete.photoUrl),
    updatedAt: athlete.updatedAt,
    meta: {
      rowVersion: athlete.updatedAt,
      // The editor uses these to detect a stale same-field correction. The
      // values are derived from the committed row, so they are correct after a
      // save as well as after a read.
      expected: {
        first_name: athlete.firstName || '',
        last_name: athlete.lastName || '',
        parent_name: athlete.parentName || '',
        phone: athlete.phone || '',
        email: athlete.email || '',
        date_of_birth: athlete.dateOfBirth || '',
        gender: athlete.gender || '',
      },
    },
  }
}

export async function getStudentProfile(
  session: StudentSession,
  input: Record<string, unknown>,
) {
  assertReadRole(session)
  const skfId = normaliseSkfId(String(input.skfId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['Student SKF ID is required.'] })

  const athlete = await getAthleteBySkfIdLive(skfId)
  if (!athlete) throw new NotFoundError('Student')
  assertAthleteAccess(session, athlete)

  return buildStudentProfileDto(athlete)
}

export async function getStudentFinance(
  session: StudentSession,
  input: Record<string, unknown>,
) {
  assertReadRole(session)
  const skfId = normaliseSkfId(String(input.skfId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['Student SKF ID is required.'] })
  const year = Number(input.year || new Date().getFullYear())
  const safeYear = Number.isFinite(year) ? Math.trunc(year) : new Date().getFullYear()

  // Existing authoritative fee read. It enforces branch scope itself and does
  // not generate obligations.
  const data = await FeeOperationsService.getStudent(session as Session, skfId, safeYear)
  const entries = (data.entries || []) as Array<Record<string, unknown>>

  const monthly = entries.filter((entry) => entry.feeType === 'monthly')
  const events = entries.filter((entry) => entry.feeType !== 'monthly')
  const statusOf = (entry: Record<string, unknown>) =>
    String(entry.status || '').trim().toLowerCase()
  // Outstanding means payable and not settled. A break/waived row is not a
  // debt, and a paid row is settled; both must stay out of the payable total.
  // Pending verification and rejected payments are still genuinely owed.
  const OUTSTANDING_STATUSES = new Set([
    'due',
    'overdue',
    'rejected',
    'pending_verification',
  ])
  const NON_PAYABLE_STATUSES = new Set(['break', 'waived'])
  const amountOf = (entry: Record<string, unknown>) => Number(entry.amount || 0)
  const sum = (rows: Array<Record<string, unknown>>) =>
    rows.reduce((total, entry) => total + amountOf(entry), 0)
  const isPaid = (entry: Record<string, unknown>) => statusOf(entry) === 'paid'
  const outstanding = entries.filter((entry) =>
    OUTSTANDING_STATUSES.has(statusOf(entry)),
  )
  const obligations = entries.filter(
    (entry) => !NON_PAYABLE_STATUSES.has(statusOf(entry)),
  )
  const outstandingByStatus = Array.from(OUTSTANDING_STATUSES).reduce<
    Record<string, { count: number; total: number }>
  >((acc, status) => {
    const rows = entries.filter((entry) => statusOf(entry) === status)
    acc[status] = { count: rows.length, total: sum(rows) }
    return acc
  }, {})

  const today = new Date()
  const currentMonthIndex = today.getMonth()
  const currentMonthName = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ][currentMonthIndex]
  const isCurrentYear = safeYear === today.getFullYear()
  // "Current month" only exists for the current calendar year. For a past or
  // future year this is reported as not applicable rather than as a zero.
  const currentMonthly = isCurrentYear
    ? monthly.find(
        (entry) =>
          Number(entry.year) === today.getFullYear() &&
          String(entry.month || '').toLowerCase() === currentMonthName.toLowerCase(),
      )
    : undefined

  return {
    available: true,
    year: safeYear,
    profile: data.profile,
    billingProfile: data.billingProfile,
    summary: {
      monthlyBilled: sum(monthly),
      eventBilled: sum(events),
      obligationsTotal: sum(obligations),
      paidTotal: sum(entries.filter(isPaid)),
      // Kept for existing callers; it is the payable outstanding figure.
      outstandingTotal: sum(outstanding),
      outstandingPayableTotal: sum(outstanding),
      outstandingCount: outstanding.length,
      outstandingByStatus,
      currentMonthApplicable: isCurrentYear,
      currentMonth: currentMonthly
        ? {
            month: currentMonthly.month,
            year: currentMonthly.year,
            amount: amountOf(currentMonthly),
            status: statusOf(currentMonthly),
            receiptId: currentMonthly.receiptId || null,
          }
        : null,
      // A missing current-month row is reported explicitly. It is never
      // converted into a genuine zero balance.
      currentMonthRecorded: Boolean(currentMonthly),
    },
    monthly: monthly.map(mapFinanceEntry),
    events: events.map(mapFinanceEntry),
    payments: entries.filter(isPaid).map(mapFinanceEntry),
    receipts: entries
      .filter((entry) => Boolean(entry.receiptId))
      .map((entry) => ({
        id: String(entry.receiptId || ''),
        label: `${entry.feeType === 'monthly' ? 'Monthly fee' : 'Fee'} · ${entry.month || ''} ${entry.year || ''}`.trim(),
        feeType: String(entry.feeType || ''),
        month: String(entry.month || ''),
        year: Number(entry.year || 0),
        paidDate: entry.paidDate || null,
        amount: amountOf(entry),
        href: `/api/feetrack/receipts/${encodeURIComponent(String(entry.receiptId || ''))}`,
      })),
    auditTrail: data.auditTrail || [],
  }
}

function mapFinanceEntry(entry: Record<string, unknown>) {
  return {
    id: String(entry.id || ''),
    feeType: String(entry.feeType || ''),
    month: String(entry.month || ''),
    monthIndex: typeof entry.monthIndex === 'number' ? entry.monthIndex : null,
    year: Number(entry.year || 0),
    amount: Number(entry.amount || 0),
    status: String(entry.status || ''),
    paidDate: entry.paidDate || null,
    receiptId: entry.receiptId || null,
    dueDate: entry.dueDate || null,
    sourceLabel: entry.sourceLabel || null,
    branch: String(entry.branch || ''),
    notes: entry.notes || null,
  }
}

function isSportingAchievement(achievement: Record<string, unknown>) {
  const type = String(achievement.type || '')
  return Boolean(achievement.sourceEventId) || type.length > 0
}

function mapAchievement(achievement: Record<string, unknown>) {
  return {
    id: String(achievement.id || ''),
    type: String(achievement.type || ''),
    date: String(achievement.date || ''),
    title: String(achievement.title || ''),
    description: String(achievement.description || ''),
    points: Number(achievement.pointsAwarded || 0),
    result: achievement.result ? String(achievement.result) : null,
    medal: achievement.medal ? String(achievement.medal) : null,
    beltEarned: achievement.beltEarned ? String(achievement.beltEarned) : null,
    eventCategory: achievement.eventCategory ? String(achievement.eventCategory) : null,
    ageGroup: achievement.ageGroup ? String(achievement.ageGroup) : null,
    recognitionType: achievement.recognitionType ? String(achievement.recognitionType) : null,
    sourceEventId: achievement.sourceEventId ? String(achievement.sourceEventId) : null,
    sourceEventSlug: achievement.sourceEventSlug ? String(achievement.sourceEventSlug) : null,
    publicationState: achievement.sourcePublicationState
      ? String(achievement.sourcePublicationState)
      : 'published',
    verified: achievement.verified === true,
  }
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? (value.filter((v) => v && typeof v === 'object') as Array<Record<string, unknown>>) : []
}

async function readAthleteEventJourney(skfId: string) {
  if (!isSupabaseReady()) {
    return { available: false, registrations: [], attendance: [], withdrawals: [], results: [] }
  }
  const { data, error } = await supabaseAdmin
    .from('events')
    .select('id,slug,name,type,date,status,is_published,is_results_published,participants,results')
    .order('date', { ascending: false })
    .limit(500)
  if (error) {
    logger.warn('student_admin.event_journey_read_failed', { skfId, error })
    return { available: false, registrations: [], attendance: [], withdrawals: [], results: [] }
  }
  const registrations: Array<Record<string, unknown>> = []
  const attendance: Array<Record<string, unknown>> = []
  const withdrawals: Array<Record<string, unknown>> = []
  const results: Array<Record<string, unknown>> = []
  const needle = skfId.toUpperCase()
  for (const row of (data || []) as Array<Record<string, unknown>>) {
    const event = { eventId: String(row.id || ''), eventSlug: row.slug || null, eventName: String(row.name || ''), eventType: String(row.type || ''), eventDate: row.date || null, eventStatus: String(row.status || '') }
    for (const p of asArray(row.participants)) {
      if (String(p.skfId || '').toUpperCase() !== needle) continue
      const base = { ...event, participantId: p.id || null, categories: Array.isArray(p.registrationCategories) ? p.registrationCategories : [], ageGroup: p.registrationAgeGroup || null, attendance: p.registrationAttendance || null, withdrawn: p.registrationWithdrawn === true }
      registrations.push(base)
      if (p.registrationAttendance === 'present' || p.registrationAttendance === 'absent') attendance.push({ ...base })
      if (p.registrationWithdrawn === true) withdrawals.push({ ...base, notes: p.registrationNotes || null })
    }
    for (const r of asArray(row.results)) {
      if (String(r.skfId || '').toUpperCase() !== needle) continue
      results.push({ ...event, result: r.result || r.medal || null, medal: r.medal || null, beltAwarded: r.beltAwarded || r.promotion || null, category: r.category || null, ageGroup: r.ageGroup || null, published: row.is_results_published === true })
    }
  }
  return { available: true, registrations, attendance, withdrawals, results }
}

async function readCanonicalLegacyRanking(skfId: string, athlete: NonNullable<AthleteRecord>) {
  // Canonical legacy ranking authority = existing ranking calculation used by rankings/boards.
  // Not diagnostic stored achievement totals.
  try {
    const { getAllAthletesLive } = await import('@/lib/server/repositories/athletes-live')
    const { getAthleteRankEntry } = await import('@/lib/utils/rankings')
    const athletes = await getAllAthletesLive()
    // AthleteRecord is the live DB shape; ranking utils accept the Athlete shape.
    const entry = getAthleteRankEntry(athlete.id, athletes as unknown as Parameters<typeof getAthleteRankEntry>[1])
    if (!entry) return { available: true, rank: null, points: null, category: null, skfId }
    const e = entry as unknown as Record<string, unknown>
    return {
      available: true,
      rank: (e.overallRank ?? e.rank ?? null) as number | null,
      points: Number(e.totalPoints || 0),
      category: (e.ageGroup ?? e.category ?? null) as string | null,
      skfId,
    }
  } catch (error) {
    logger.warn('student_admin.canonical_legacy_ranking_read_failed', { skfId, error })
    return { available: false, rank: null, points: null, category: null, skfId }
  }
}

/**
 * Clearly-labelled, non-active V3 shadow preview.
 *
 * This deliberately uses the existing `buildV3ShadowForAthlete` authority. It
 * does not activate V3, change any coefficient/policy, or mutate the legacy
 * ranking, stored points, durable signed ledger or either reward balance.
 *
 * If the authoritative inputs cannot be read or the calculation fails, the
 * preview reports `available:false` and `points:null`. It never substitutes a
 * fabricated zero for an unavailable score.
 */
async function readShadowV3RankingPreview(
  athlete: NonNullable<AthleteRecord>,
  qualification: { available: boolean; awardedBelt: string | null; examDate: string | null },
) {
  const label = 'V3 shadow preview (not active)'
  try {
    const approved = await listApprovedRecognitionsForSkfId(String(athlete.skfId || ''))
    if (!approved.available) {
      return { available: false, active: false, label, points: null, reason: 'recognition_source_unavailable' }
    }
    const approvedRecognitions = mapApprovedNominations(
      approved.nominations.map((nomination) => ({
        id: nomination.id,
        skfId: nomination.skfId,
        eventId: nomination.eventId,
        participantId: nomination.participantId,
        category: nomination.category,
        context: nomination.context,
        contextExamLevel: nomination.contextExamLevel,
        recognitionKind: nomination.recognitionKind,
        occurredOn: nomination.occurredOn,
        approvedAt: nomination.approvedAt,
        approvedByStaffId: nomination.approvedByStaffId,
        eventLevel: nomination.eventLevel,
        eventDifficultyBand: nomination.eventDifficultyBand,
      })),
    )

    // The qualification baseline is only the athlete's own verified current
    // qualification. Without a real exam date there is no baseline; the score
    // is still computed from the achievements, never from an invented date.
    const qualificationBaseline =
      qualification.available && qualification.awardedBelt && qualification.examDate
        ? { belt: qualification.awardedBelt, verifiedOn: qualification.examDate, source: 'baseline' as const }
        : null

    const shadow = buildV3ShadowForAthlete({
      id: athlete.id,
      skfId: athlete.skfId,
      firstName: athlete.firstName,
      lastName: athlete.lastName,
      currentBelt: athlete.currentBelt,
      branchName: athlete.branchName,
      achievements: Array.isArray(athlete.achievements) ? athlete.achievements : [],
      approvedRecognitions,
      qualificationBaseline,
    })

    return {
      available: true,
      active: false,
      label,
      points: shadow.summary.totalPoints,
      policyVersion: shadow.policyVersion,
      activation: shadow.activation,
      reviewRequired: shadow.reviewRequired,
      reviewReasons: shadow.reviewReasons,
      categories: {
        qualification: shadow.summary.qualificationPoints,
        competition: shadow.summary.competitionPoints,
        examination: shadow.summary.examinationPoints,
        outstandingMerit: shadow.summary.outstandingMeritPoints,
        development: shadow.summary.developmentPoints,
      },
    }
  } catch (error) {
    logger.warn('student_admin.shadow_v3_preview_failed', { skfId: athlete.skfId, error })
    return { available: false, active: false, label, points: null, reason: 'calculation_failed' }
  }
}

export async function getStudentSporting(
  session: StudentSession,
  input: Record<string, unknown>,
) {
  assertReadRole(session)
  const skfId = normaliseSkfId(String(input.skfId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['Student SKF ID is required.'] })

  const athlete = await getAthleteBySkfIdLive(skfId)
  if (!athlete) throw new NotFoundError('Student')
  assertAthleteAccess(session, athlete)

  const [attemptsResult, qualificationResult, journeyResult, canonicalResult] = await Promise.allSettled([
    listGradingAttempts(skfId),
    readQualification(skfId),
    readAthleteEventJourney(skfId),
    readCanonicalLegacyRanking(skfId, athlete),
  ])
  const attempts = attemptsResult.status === 'fulfilled' ? attemptsResult.value : []
  const qualification =
    qualificationResult.status === 'fulfilled'
      ? qualificationResult.value
      : { available: false, awardedBelt: null, beltRankOrder: null, attemptId: null, examDate: null }
  const journey = journeyResult.status === 'fulfilled' ? journeyResult.value : { available: false, registrations: [], attendance: [], withdrawals: [], results: [] }
  const canonicalLegacyRanking = canonicalResult.status === 'fulfilled' ? canonicalResult.value : { available: false, rank: null, points: null, category: null, skfId }

  const achievements = (Array.isArray(athlete.achievements) ? athlete.achievements : [])
    .filter(isSportingAchievement)
    .map(mapAchievement)

  const tournaments = achievements.filter((item) => item.type.startsWith('tournament'))
  const examinations = achievements.filter(
    (item) =>
      item.type.startsWith('belt') ||
      item.type.startsWith('grading') ||
      item.type === 'special-award',
  )
  const recognitions = achievements.filter(
    (item) => item.type === 'special-award' || Boolean(item.recognitionType),
  )
  const otherEvents = achievements.filter(
    (item) =>
      !item.type.startsWith('tournament') &&
      !item.type.startsWith('belt') &&
      !item.type.startsWith('grading') &&
      item.type !== 'special-award',
  )

  const canonicalStoredPoints = achievements.reduce(
    (total, item) => total + Number(item.points || 0),
    0,
  )

  let durableLedger: { available: boolean; points: number | null; reason?: string } = {
    available: false,
    points: null,
  }
  try {
    const ledger = await readDurableLedgerScore(athlete.id)
    durableLedger = ledger.available
      ? { available: true, points: Number(ledger.totalPoints || 0) }
      : { available: false, points: null, reason: (ledger as { reason?: string }).reason || 'unavailable' }
  } catch (error) {
    logger.warn('student_admin.durable_ledger_read_failed', { skfId, error })
    durableLedger = { available: false, points: null, reason: 'read_failed' }
  }

  const shadowV3Ranking = await readShadowV3RankingPreview(athlete, qualification)

  return {
    qualification,
    attempts,
    attemptsAvailable: attemptsResult.status === 'fulfilled',
    journey: {
      available: journey.available,
      registrations: journey.registrations,
      attendance: journey.attendance,
      withdrawals: journey.withdrawals,
      sportingResults: journey.results,
      recognitions,
      examinationAttempts: attempts,
      verifiedQualificationHistory: qualification,
    },
    tournaments,
    examinations,
    recognitions,
    otherEvents,
    // Each value is a different authority and must stay distinguishable.
    pointsAuthorities: {
      canonicalLegacyRanking, // actual existing canonical legacy ranking calculation
      storedAchievementPoints: { available: true, points: canonicalStoredPoints }, // diagnostic/stored row total
      // Clearly labelled, non-active V3 shadow preview. It is not the live
      // ranking and never changes the legacy ranking or either reward balance.
      shadowV3Ranking,
      durableSignedSportingLedger: durableLedger, // signed durable ledger
      spendableRewards: { available: true, points: Number(athlete.pointsBalance || 0) },
      lifetimeRewards: { available: true, points: Number(athlete.pointsLifetime || 0) },
    },
    storedAchievementPoints: canonicalStoredPoints,
    sportingHistoryScope: 'authoritative_event_records_plus_athlete_profile_achievements',
  }
}

export async function getStudentDocuments(
  session: StudentSession,
  input: Record<string, unknown>,
) {
  assertReadRole(session)
  const skfId = normaliseSkfId(String(input.skfId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['Student SKF ID is required.'] })

  const athlete = await getAthleteBySkfIdLive(skfId)
  if (!athlete) throw new NotFoundError('Student')
  assertAthleteAccess(session, athlete)

  if (!isSupabaseReady()) {
    return {
      available: false,
      partial: false,
      sources: { receipts: 'unavailable', certificates: 'unavailable' },
      receipts: [],
      certificates: [],
    }
  }

  const [receiptRows, certificateRows] = await Promise.all([
    supabaseAdmin
      .from('fee_records')
      .select('id, receipt_id, fee_type, month, year, amount, paid_date')
      .eq('skf_id', skfId)
      .not('receipt_id', 'is', null)
      .order('paid_date', { ascending: false }),
    supabaseAdmin
      .from('certificates')
      .select('enrollment_id, issued_at, verification_code, certificate_number, certificate_type, status, published_at')
      .eq('skf_id', skfId)
      .in('status', ['issued', 'reissued'])
      .order('issued_at', { ascending: false }),
  ])

  // Per-source status: a failed read is never presented as an empty success.
  const receiptSource = receiptRows.error ? 'error' : 'ok'
  const certificatesMissing = Boolean(
    certificateRows.error && isMissingRelationError(certificateRows.error),
  )
  const certificateSource = certificateRows.error
    ? certificatesMissing
      ? 'unavailable'
      : 'error'
    : 'ok'

  if (receiptRows.error) {
    logger.warn('student_admin.receipt_read_failed', { skfId, error: receiptRows.error })
  }
  if (certificateRows.error && !certificatesMissing) {
    logger.warn('student_admin.certificate_read_failed', { skfId, error: certificateRows.error })
  }

  const receipts = receiptRows.error
    ? []
    : (receiptRows.data || []).map((row) => ({
        id: String(row.receipt_id || ''),
        label: `${String(row.fee_type || 'Fee')} · ${String(row.month || '')} ${row.year || ''}`.trim(),
        feeType: String(row.fee_type || ''),
        month: String(row.month || ''),
        year: Number(row.year || 0),
        amount: Number(row.amount || 0),
        paidDate: row.paid_date || null,
        href: `/api/feetrack/receipts/${encodeURIComponent(String(row.receipt_id || ''))}`,
      }))

  const baseUrl = trustedSiteBaseUrl()
  const certificates = certificateRows.error
    ? []
    : (certificateRows.data || []).map((row) => {
        const code = row.verification_code ? String(row.verification_code) : null
        // Public verification is intentional; the private PDF storage path is
        // never returned to the browser. The absolute URL is built from the
        // trusted SKF-Karate base, never from a client-supplied origin.
        const verifyUrl = code
          ? new URL(`/verify/c/${encodeURIComponent(code)}`, baseUrl).toString()
          : null
        return {
          id: String(row.enrollment_id || ''),
          label: String(row.certificate_number || row.certificate_type || 'Certificate'),
          certificateType: String(row.certificate_type || ''),
          certificateNumber: row.certificate_number || null,
          issuedAt: row.issued_at || null,
          publishedAt: row.published_at || null,
          status: String(row.status || ''),
          verificationCode: code,
          verifyPath: code ? `/verify/c/${encodeURIComponent(code)}` : null,
          verifyUrl,
        }
      })

  const sources = { receipts: receiptSource, certificates: certificateSource } as const
  const okCount = [receiptSource, certificateSource].filter((status) => status === 'ok').length

  return {
    available: okCount > 0,
    partial: okCount > 0 && okCount < 2,
    sources,
    receipts,
    certificates,
  }
}

function trustedSiteBaseUrl() {
  const raw =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.NEXT_PUBLIC_SITE_URL ||
    'https://www.skfkarate.org'
  try {
    return new URL(raw).toString().replace(/\/$/, '')
  } catch {
    return 'https://www.skfkarate.org'
  }
}

// ── Profile mutation ────────────────────────────────────────────────────────

export function isValidCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (month < 1 || month > 12 || day < 1) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

function normaliseName(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}

function readOptionalText(value: unknown) {
  if (value === undefined) return undefined
  if (value === null) return ''
  if (typeof value !== 'string') {
    throw new ValidationError({ profile: ['Profile values must be text.'] })
  }
  return value.trim()
}

export function normaliseProfilePatch(body: Record<string, unknown>) {
  const name = readOptionalText(body.name)
  const parentName = readOptionalText(body.parentName)
  const phone = readOptionalText(body.phone)
  const email = readOptionalText(body.email)
  const dateOfBirth = readOptionalText(body.dateOfBirth)
  const gender = readOptionalText(body.gender)

  const patch: Record<string, string | null> = {}

  if (name !== undefined) {
    const cleaned = normaliseName(name)
    if (!cleaned) throw new ValidationError({ name: ['Student name is required.'] })
    if (cleaned.length > 120) {
      throw new ValidationError({ name: ['Student name is too long.'] })
    }
    if (!/^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\s.'’\-]*$/u.test(cleaned)) {
      throw new ValidationError({ name: ['Student name contains unsupported characters.'] })
    }
    const parts = cleaned.split(' ')
    // A single-word name is a complete name, not a request to keep a previous
    // surname. Indian names are not required to have two words. `last_name` is
    // NOT NULL in the real schema, so absence is stored as the empty string and
    // represented as the empty string everywhere (never null, never a stale
    // previous surname).
    patch.first_name = parts[0]
    patch.last_name = parts.length > 1 ? parts.slice(1).join(' ') : ''
  }

  if (parentName !== undefined) {
    if (parentName.length > 120) {
      throw new ValidationError({ parentName: ['Guardian name is too long.'] })
    }
    patch.parent_name = parentName || null
  }

  if (phone !== undefined) {
    if (phone && !/^[0-9+()\-\s.]{6,24}$/.test(phone)) {
      throw new ValidationError({ phone: ['Enter a valid phone number.'] })
    }
    patch.phone = phone || null
  }

  if (email !== undefined) {
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ValidationError({ email: ['Enter a valid email address.'] })
    }
    patch.email = email ? email.toLowerCase() : null
  }

  if (dateOfBirth !== undefined) {
    if (!dateOfBirth) {
      // `date_of_birth` is NOT NULL in the real schema. Clearing it is not a
      // supported edit; reject it accurately instead of writing null.
      throw new ValidationError({ dateOfBirth: ['Date of birth is required.'] })
    }
    if (!isValidCalendarDate(dateOfBirth)) {
      throw new ValidationError({ dateOfBirth: ['Enter a real calendar date in YYYY-MM-DD format.'] })
    }
    const today = new Date()
    const todayKey = [
      today.getUTCFullYear(),
      String(today.getUTCMonth() + 1).padStart(2, '0'),
      String(today.getUTCDate()).padStart(2, '0'),
    ].join('-')
    if (dateOfBirth > todayKey) {
      throw new ValidationError({ dateOfBirth: ['Date of birth cannot be in the future.'] })
    }
    patch.date_of_birth = dateOfBirth
  }

  if (gender !== undefined) {
    const normalized = gender.toLowerCase()
    if (!normalized) {
      // `gender` is NOT NULL in the real schema. Clearing it is not supported.
      throw new ValidationError({ gender: ['Gender is required.'] })
    }
    if (!['male', 'female', 'other'].includes(normalized)) {
      throw new ValidationError({ gender: ['Choose male, female or other.'] })
    }
    patch.gender = normalized
  }

  return patch
}

export async function updateStudentProfile(
  session: StudentSession,
  body: Record<string, unknown>,
) {
  assertProfileWriteRole(session)

  for (const key of Object.keys(body)) {
    if (!PROFILE_EDIT_KEYS.has(key)) {
      throw new ValidationError({
        profile: [`Field "${key}" cannot be changed through ordinary profile editing.`],
      })
    }
  }

  const skfId = normaliseSkfId(String(body.skfId || ''))
  if (!skfId) throw new ValidationError({ skfId: ['Student SKF ID is required.'] })

  const athlete = await getAthleteBySkfIdLive(skfId)
  if (!athlete) throw new NotFoundError('Student')
  assertAthleteAccess(session, athlete)

  const patch = normaliseProfilePatch(body)
  const fields = Object.keys(patch)
  if (fields.length === 0) {
    throw new ValidationError({ profile: ['No editable profile fields were supplied.'] })
  }

  const expectedInput =
    body.expected && typeof body.expected === 'object' && !Array.isArray(body.expected)
      ? (body.expected as Record<string, unknown>)
      : null

  // A profile edit is an optimistic compare-and-swap. The snapshot is
  // mandatory: without it, a caller that read the record long ago (or never
  // read it at all) could silently overwrite a colleague's correction. The
  // server's own read must not be used as the guard, because that only detects
  // a change during this one request, not a stale client.
  if (!expectedInput) {
    throw new ValidationError({
      expected: [
        'A concurrency snapshot is required. Reload the student and retry the edit.',
      ],
    })
  }

  // A caller must supply a complete guard for every column it is changing. A
  // partial snapshot would otherwise let the missing field go unguarded.
  const missing = fields.filter((field) => !(field in expectedInput))
  if (missing.length > 0) {
    throw new ValidationError({
      expected: [
        `A concurrency guard is required for every changed field. Missing: ${missing.join(', ')}.`,
      ],
    })
  }

  // Build a compare-and-swap guard only for the columns being written, using
  // only the snapshot values that belong to those columns. Extra keys are
  // ignored so they can never guard an unrelated field.
  const expected: Record<string, string | null> = {}
  for (const column of fields) {
    const value = expectedInput[column]
    expected[column] = value === null || value === undefined ? null : String(value)
  }

  // Re-check branch authorization at the mutation boundary. A branch transfer
  // between the initial read and this write must not let a scoped editor write
  // to a record that has moved outside their scope.
  const current = await getAthleteBySkfIdLive(skfId)
  if (!current) throw new NotFoundError('Student')
  assertAthleteAccess(session, current)

  const scope = branchScopeKey(session.user.branchScope)
  const expectedBranchName = scope && scope !== 'all' ? athlete.branchName : null

  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  for (const field of fields) {
    const recordKey = field.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
    before[recordKey] = (athlete as unknown as Record<string, unknown>)[recordKey] ?? null
    // A complete guard plus the atomic update means the committed value is the
    // patch value for every changed column.
    after[recordKey] = patch[field] ?? null
  }

  let updated
  try {
    updated = await updateAthleteProfileWithAuditLive(
      current.id,
      patch,
      expected,
      {
        actorId: session.user.id,
        actorName: session.user.name || session.user.id,
        actorRole: session.user.role,
        skfId,
        before,
        after,
        fields,
      },
      expectedBranchName,
    )
  } catch (error) {
    if (error instanceof Error && /changed since/i.test(error.message)) {
      throw new ConflictError(
        'This student profile changed while you were editing. Reload the record and re-apply your correction.',
      )
    }
    throw error
  }

  if (!updated) throw new NotFoundError('Student')

  logger.info('feetrack.student_profile_updated', {
    actor: session.user.id,
    skfId,
    fields,
  })

  return {
    // The same authoritative DTO the read action returns, built from the
    // freshly committed row so `meta.expected` is immediately usable for the
    // next consecutive save without a refresh.
    profile: buildStudentProfileDto(updated),
    changedFields: fields,
  }
}
