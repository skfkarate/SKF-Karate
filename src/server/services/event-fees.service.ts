import { canonicalDanQualification, DAN_QUALIFICATIONS } from '@/lib/grading/qualifications'
import type { Session } from 'next-auth'

import { BELTS } from '@/data/constants/belts'
import { getAllAthletesLive } from '@/lib/server/repositories/athletes-live'
import { getAllEventsAdminLive, getEventByIdAdminLive } from '@/lib/server/repositories/events-live'
import { resolveServerAthleteProfilePhoto } from '@/lib/server/profile-photos'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { normaliseSkfId } from '@/lib/utils/registration'
import type {
  EventFeeConfigInput,
  EventFeeDepositInput,
  EventFeeExpenseInput,
  EventFeeGenerateInput,
  EventFeePreviewInput,
} from '@/src/server/api/validators/fees.validator'
import { AuthorizationError, ExternalServiceError, NotFoundError, ValidationError } from '@/src/server/lib/errors'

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

const WRITE_ROLES = new Set(['admin', 'instructor', 'fee_manager'])
const BELT_EXAM_MIN_TRAINING_MONTHS = 5

type AthleteRecord = {
  skfId?: string | null
  firstName?: string | null
  lastName?: string | null
  branchName?: string | null
  currentBelt?: string | null
  joinDate?: string | null
  status?: string | null
}

type BillingProfileRow = {
  skf_id: string
  billing_status?: string | null
  billing_start_date?: string | null
  billing_end_date?: string | null
}

type MonthlyFeeStatusRow = {
  skf_id: string
  month: string
  year: number
  status: string
}

type EventParticipant = {
  qualificationTarget?: string | null
  id?: string | null
  athleteId?: string | null
  athleteName?: string | null
  skfId?: string | null
  branchName?: string | null
  belt?: string | null
  photoUrl?: string | null
  registrationCategories?: string[] | null
  registrationAgeGroup?: string | null
  registrationWeightCategory?: string | null
  registrationWeightVerified?: boolean | null
  registrationParentConfirmed?: boolean | null
  registrationApproved?: boolean | null
  registrationAttendance?: 'present' | 'absent' | null
  registrationWithdrawn?: boolean | null
  registrationFeeCategory?: string | null
  registrationNotes?: string | null
}

type EventLike = {
  certificateCategory?: 'C' | 'D' | null
  qualificationTarget?: string | null
  id: string
  name: string
  type?: string
  date?: string
  hostingBranch?: string
  status?: string
  isPublished?: boolean
  participants?: EventParticipant[]
}

type EventFeeConfig = EventFeeConfigInput & {
  eventName: string
  eventType: string
  eventDate: string
  status: string
}

/**
 * Authoritative per-participation prices (migration 080). Only keys that were
 * explicitly configured are present; every other key is undefined and falls
 * through to the next pricing dimension.
 */
export type ParticipationPrices = {
  kata?: number
  kumite?: number
  both?: number
  kataTeam?: number
  kumiteTeam?: number
}

export type ParticipationKind = 'kata' | 'kumite' | 'both' | 'kataTeam' | 'kumiteTeam'

type ExistingFeeRow = {
  id: string
  skf_id: string
  fee_type: string
  amount: number
  status: string
  receipt_id?: string | null
  branch_snapshot?: string | null
  source_id?: string | null
  month?: number | string | null
  year?: number | null
  metadata?: Record<string, unknown> | null
}

const BELT_SEQUENCE = BELTS.map((belt) => {
  const compact = belt.label
    .toLowerCase()
    .replace(/\bbelt\b/g, '')
    .trim()
  const key = belt.colour
  return {
    key,
    label: belt.label,
    kyu: belt.kyuOrDan,
    order: belt.order,
    aliases: new Set([
      key,
      key.replace(/-/g, ' '),
      key.replace(/-/g, ''),
      compact,
      compact.replace(/\s+/g, ''),
      compact.replace(/\s+/g, '-'),
      belt.label.toLowerCase(),
    ]),
  }
})

// Legacy seven-item vocabulary used the bare words "green" and "brown".
// These cannot be resolved safely to a specific intermediate grade.
const AMBIGUOUS_BELT_KEYS = new Set(['green', 'brown'])

function requireFeeDatabase() {
  if (!isSupabaseReady()) {
    throw new ExternalServiceError('Fee database is not configured.')
  }
}

function throwEventFeeDatabaseError(error: unknown): never {
  const details = error && typeof error === 'object' ? error as Record<string, unknown> : {}
  throw new ExternalServiceError(
    'Event fee database schema is not ready. Run database/migrations/023_event_fee_collections.sql in Supabase, then reload FeeTrack.',
    {
      code: details.code,
      message: details.message,
      hint: details.hint,
    }
  )
}

function actorRole(session: Session) {
  return String(session.user?.role || 'fee_viewer')
}

function actorName(session: Session) {
  return String(session.user?.name || session.user?.email || session.user?.id || 'FeeTrack Staff')
}

function assertWrite(session: Session) {
  if (!WRITE_ROLES.has(actorRole(session))) {
    throw new AuthorizationError('Fee viewer access is read-only.')
  }
}

function normalizeKey(value?: string | null) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isExplicitGlobalScope(value: unknown) {
  const key = normalizeKey(String(value ?? ''))
  return key === 'all' || key === 'global' || key === 'both'
}

function branchScope(session: Session) {
  // Preserve explicit scope only; missing/blank scope must not become global.
  const raw = (session.user as { branchScope?: string } | undefined)?.branchScope
  return raw === null || raw === undefined ? '' : String(raw).trim()
}

function canSeeBranch(session: Session, branch?: string | null) {
  const rawScope = branchScope(session)
  if (isExplicitGlobalScope(rawScope)) return true
  const scope = normalizeKey(rawScope)
  // Missing/blank/malformed scope must never grant unrestricted access.
  if (!scope) return false
  return normalizeKey(branch) === scope
}

function branchMatchesFilter(branch?: string | null, filter?: string | null) {
  const normalized = normalizeKey(filter)
  if (!normalized || normalized === 'overall' || normalized === 'all' || normalized === 'both') return true
  const branchKey = normalizeKey(branch)
  if (!branchKey) return true
  return branchKey === normalized
}

function normalizeAmount(value: unknown) {
  const amount = Number(value || 0)
  return Number.isFinite(amount) ? Math.max(0, amount) : 0
}

function athleteName(athlete?: AthleteRecord | null) {
  return [athlete?.firstName, athlete?.lastName].filter(Boolean).join(' ').trim() || 'SKF Athlete'
}

function mapEventParticipant(participant: EventParticipant) {
  return {
    qualificationTarget: participant.qualificationTarget,
    id: String(participant.id || ''),
    athleteId: String(participant.athleteId || ''),
    athleteName: String(participant.athleteName || participant.skfId || 'SKF Athlete'),
    skfId: String(participant.skfId || ''),
    branchName: String(participant.branchName || ''),
    belt: String(participant.belt || ''),
    photoUrl: resolveServerAthleteProfilePhoto({
      skfId: String(participant.skfId || ''),
      photoUrl: String(participant.photoUrl || ''),
    }),
    // Registration metadata. Payment status is deliberately absent: paying a fee
    // is not participation, approval or sporting achievement.
    registrationCategories: participant.registrationCategories ?? [],
    registrationAgeGroup: String(participant.registrationAgeGroup || ''),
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

function mapEventResult(result: Record<string, unknown>) {
  return {
    ...result,
    photoUrl: resolveServerAthleteProfilePhoto({
      skfId: String(result.skfId || ''),
      photoUrl: String(result.photoUrl || ''),
    }),
  }
}

function monthNameFromDate(date?: string | null) {
  const parsed = date ? new Date(`${String(date).split('T')[0]}T00:00:00.000Z`) : null
  if (!parsed || !Number.isFinite(parsed.getTime())) return MONTHS[new Date().getMonth()]
  return MONTHS[parsed.getUTCMonth()]
}

function yearFromDate(date?: string | null) {
  const parsed = date ? new Date(`${String(date).split('T')[0]}T00:00:00.000Z`) : null
  if (!parsed || !Number.isFinite(parsed.getTime())) return new Date().getFullYear()
  return parsed.getUTCFullYear()
}

function dateOnly(value?: string | null, fallback?: string | null) {
  const raw = String(value || fallback || '').trim()
  if (!raw) return null
  const parsed = new Date(raw)
  if (!Number.isFinite(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 10)
}

function parseDateOnly(value?: string | null) {
  const raw = String(value || '').trim()
  if (!raw) return null
  const parsed = new Date(`${raw.split('T')[0]}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function formatShortDate(value?: string | null) {
  const parsed = parseDateOnly(value)
  if (!parsed) return ''
  return parsed.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })
}

function daysInUtcMonth(year: number, monthIndex: number) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

function subtractUtcMonths(date: Date, months: number) {
  const rawMonth = date.getUTCMonth() - months
  const year = date.getUTCFullYear() + Math.floor(rawMonth / 12)
  const month = ((rawMonth % 12) + 12) % 12
  const day = Math.min(date.getUTCDate(), daysInUtcMonth(year, month))
  return new Date(Date.UTC(year, month, day))
}

function periodValue(year?: number | string | null, month?: string | null) {
  const parsedYear = Number(year)
  const monthIndex = MONTHS.findIndex((candidate) => candidate.toLowerCase() === String(month || '').trim().toLowerCase())
  if (!Number.isFinite(parsedYear) || monthIndex < 0) return null
  return parsedYear * 12 + monthIndex
}

function monthPeriodValue(date: Date) {
  return date.getUTCFullYear() * 12 + date.getUTCMonth()
}

function feeCategoryForEvent(event: EventLike, explicit?: string): EventFeeConfig['feeCategory'] {
  if (explicit === 'belt_exam' || explicit === 'tournament' || explicit === 'event' || explicit === 'other') return explicit
  const type = normalizeKey(event.type)
  if (type.includes('grading') || type.includes('belt')) return 'belt_exam'
  if (type.includes('tournament')) return 'tournament'
  return 'event'
}

function eventFeeLabel(event: EventLike, config: EventFeeConfig) {
  if (config.feeCategory === 'belt_exam') {
    const name = String(event.name || 'Belt Examination').trim()
    return /\b(fee|fees)\b/i.test(name) ? name : `${name} Fee`
  }
  if (config.feeCategory === 'tournament') return `${event.name} Tournament Fee`
  return `${event.name} Fee`
}

function normalizeBelt(value?: string | null) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\bbelt\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!key) return null

  for (const belt of BELT_SEQUENCE) {
    if (belt.aliases.has(key) || belt.aliases.has(key.replace(/\s+/g, '-')) || belt.aliases.has(key.replace(/\s+/g, ''))) {
      return belt
    }
  }

  // Never guess between Green II/I or Brown III/II/I. Callers must surface an
  // explicit review state until a human resolves the legacy value.
  return null
}

function normalizeBeltKey(value?: string | null) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\bbelt\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return AMBIGUOUS_BELT_KEYS.has(key) ? key : ''
}

function nextBelt(value?: string | null) {
  const current = normalizeBelt(value)
  if (!current) return null
  const index = BELT_SEQUENCE.findIndex((belt) => belt.key === current.key)
  return index >= 0 ? BELT_SEQUENCE[index + 1] || null : null
}

function scopeList(input?: string[]) {
  return (Array.isArray(input) ? input : [])
    .map((item) => String(item || '').trim())
    .filter(Boolean)
}

function priceLookup(prices: Record<string, unknown>, ...keys: Array<string | null | undefined>) {
  for (const key of keys) {
    if (!key) continue
    const direct = prices[key]
    if (direct !== undefined) return normalizeAmount(direct)
    const normalizedKey = normalizeKey(key)
    const foundKey = Object.keys(prices || {}).find((candidate) => normalizeKey(candidate) === normalizedKey)
    if (foundKey) return normalizeAmount(prices[foundKey])
  }
  return null
}

function readOverrideMap(overrides: EventFeeConfigInput['studentOverrides'] = []) {
  return new Map(overrides.map((override) => [normaliseSkfId(override.skfId), override]))
}

function readParticipationPrices(value: unknown): ParticipationPrices {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const source = value as Record<string, unknown>
  const read = (key: keyof ParticipationPrices) => (
    typeof source[key] === 'number' && Number.isFinite(source[key] as number)
      ? normalizeAmount(source[key])
      : undefined
  )
  const prices: ParticipationPrices = {}
  if (read('kata') !== undefined) prices.kata = read('kata')
  if (read('kumite') !== undefined) prices.kumite = read('kumite')
  if (read('both') !== undefined) prices.both = read('both')
  if (read('kataTeam') !== undefined) prices.kataTeam = read('kataTeam')
  if (read('kumiteTeam') !== undefined) prices.kumiteTeam = read('kumiteTeam')
  return prices
}

/**
 * The actual sporting participation a registration represents.
 *
 * Category identities are stable (`kata-individual`, `kumite-team`, ...); a
 * registration with no selected category returns null so the price falls
 * through to the ordinary dimensions instead of inventing a participation.
 */
export function resolveParticipationKind(categories?: readonly string[] | null): ParticipationKind | null {
  const list = Array.isArray(categories) ? categories.map((value) => String(value || '').trim().toLowerCase()) : []
  if (list.length === 0) return null
  const hasKata = list.some((value) => value === 'kata-individual' || value === 'kata-team')
  const hasKumite = list.some((value) => value === 'kumite-individual' || value === 'kumite-team')
  const hasTeam = list.some((value) => value === 'kata-team' || value === 'kumite-team')
  if (hasKata && hasKumite) return 'both'
  if (hasKata) return hasTeam ? 'kataTeam' : 'kata'
  if (hasKumite) return hasTeam ? 'kumiteTeam' : 'kumite'
  return null
}

/**
 * The configured price for one actual participation, or null when no
 * participation price applies (so the next dimension resolves the amount).
 */
export function participationPriceFor(
  prices: ParticipationPrices | undefined,
  kind: ParticipationKind | null
): number | null {
  if (!kind || !prices) return null
  const amount = prices[kind]
  return typeof amount === 'number' ? amount : null
}

function mapConfig(row: Record<string, unknown>, event?: EventLike | null): EventFeeConfig {
  return {
    eventId: String(row.event_id || event?.id || ''),
    eventName: String(row.event_name || event?.name || ''),
    eventType: String(row.event_type || event?.type || ''),
    eventDate: String(row.event_date || event?.date || ''),
    feeCategory: feeCategoryForEvent(event || { id: '', name: '' }, String(row.fee_category || 'event')),
    targetingMode: String(row.targeting_mode || 'branch_and_eligibility') as EventFeeConfig['targetingMode'],
    pricingMode: String(row.pricing_mode || 'fixed') as EventFeeConfig['pricingMode'],
    defaultAmount: normalizeAmount(row.default_amount),
    dueDate: String(row.due_date || ''),
    branchScope: scopeList(row.branch_scope as string[]),
    beltScope: scopeList(row.belt_scope as string[]),
    branchPrices: (row.branch_prices || {}) as Record<string, number>,
    beltPrices: (row.belt_prices || {}) as Record<string, number>,
    branchBeltPrices: (row.branch_belt_prices || {}) as Record<string, number>,
    participationPrices: readParticipationPrices(row.participation_prices),
    studentOverrides: Array.isArray(row.student_overrides) ? row.student_overrides as EventFeeConfigInput['studentOverrides'] : [],
    notes: String(row.notes || ''),
    status: (String(row.status || 'draft') as EventFeeConfig['status']),
  }
}

async function getStoredConfig(event: EventLike) {
  const { data, error } = await supabaseAdmin
    .from('event_fee_configs')
    .select('*')
    .eq('event_id', event.id)
    .maybeSingle()
  if (error) throwEventFeeDatabaseError(error)
  if (data) return mapConfig(data, event)

  return mapConfig({
    event_id: event.id,
    event_name: event.name,
    event_type: event.type || '',
    event_date: event.date || null,
    fee_category: feeCategoryForEvent(event),
    default_amount: 0,
    due_date: event.date || null,
    branch_scope: event.hostingBranch ? [event.hostingBranch] : [],
  }, event)
}

function mergeConfig(event: EventLike, base: EventFeeConfig, partial?: Partial<EventFeeConfigInput>): EventFeeConfig {
  const merged: EventFeeConfig = {
    ...base,
    ...partial,
    eventId: event.id,
    eventName: event.name,
    eventType: event.type || '',
    eventDate: event.date || '',
    feeCategory: feeCategoryForEvent(event, partial?.feeCategory || base.feeCategory),
    defaultAmount: normalizeAmount(partial?.defaultAmount ?? base.defaultAmount),
    dueDate: dateOnly(partial?.dueDate, base.dueDate || event.date) || '',
    branchScope: scopeList(partial?.branchScope ?? base.branchScope),
    beltScope: scopeList(partial?.beltScope ?? base.beltScope),
    branchPrices: partial?.branchPrices || base.branchPrices || {},
    beltPrices: partial?.beltPrices || base.beltPrices || {},
    branchBeltPrices: partial?.branchBeltPrices || base.branchBeltPrices || {},
    // Participation prices merge key-by-key: a partial save that provides only
    // `kata` keeps the stored `kumite`/`both` values.
    participationPrices: partial?.participationPrices
      ? { ...readParticipationPrices(base.participationPrices), ...readParticipationPrices(partial.participationPrices) }
      : readParticipationPrices(base.participationPrices),
    studentOverrides: partial?.studentOverrides || base.studentOverrides || [],
    status: partial?.status || base.status || 'draft',
  }
  return merged
}

async function eventById(eventId: string) {
  const event = await getEventByIdAdminLive(eventId) as EventLike | null
  if (!event) throw new NotFoundError('Event')
  return event
}

async function existingEventFeeRows(eventId: string) {
  const { data, error } = await supabaseAdmin
    .from('fee_records')
    .select('id, skf_id, fee_type, amount, status, receipt_id, branch_snapshot, source_id, month, year, metadata')
    .eq('source_type', 'event')
    .eq('source_id', eventId)
  if (error) throwEventFeeDatabaseError(error)
  // Migration 118 preserves historical duplicate rows for evidence and marks
  // all but one with duplicate_event_obligation. Generation must operate on the
  // canonical row only, never on an arbitrary duplicate.
  return ((data || []) as ExistingFeeRow[]).filter(
    (row) => !(row.metadata && row.metadata.duplicate_event_obligation === true)
  )
}

/**
 * Deterministic obligation amount for one student at one event.
 *
 * Precedence (documented in migration 080):
 *   1. Individual student exception (studentOverrides)
 *   2. Participation price for the actual registered categories
 *   3. Branch + belt combination
 *   4. Branch
 *   5. Belt
 *   6. Default amount
 * The same function feeds preview AND generation, so a previewed obligation
 * and a generated obligation can never disagree.
 */
function calculateAmount(
  config: EventFeeConfig,
  athlete: AthleteRecord,
  target: ReturnType<typeof nextBelt>,
  override?: EventFeeConfigInput['studentOverrides'][number],
  categories?: readonly string[] | null
) {
  if (override?.amount !== undefined) return normalizeAmount(override.amount)
  const participation = participationPriceFor(
    config.participationPrices,
    resolveParticipationKind(categories)
  )
  if (participation !== null) return participation
  const branch = String(athlete.branchName || '').trim()
  const targetKey = target?.key || ''
  const targetLabel = target?.label || ''
  const branchBelt = priceLookup(
    config.branchBeltPrices || {},
    `${branch}::${targetKey}`,
    `${branch}::${targetLabel}`,
    `${normalizeKey(branch)}::${targetKey}`
  )
  if (branchBelt !== null) return branchBelt
  const branchPrice = priceLookup(config.branchPrices || {}, branch, normalizeKey(branch))
  if (branchPrice !== null) return branchPrice
  const beltPrice = priceLookup(config.beltPrices || {}, targetKey, targetLabel)
  if (beltPrice !== null) return beltPrice
  return normalizeAmount(config.defaultAmount)
}

function looksLikeBlackBelt(value?: string | null) {
  const normalized = normalizeKey(value)
  return [
    'black',
    'dan',
    'shodan',
    'nidan',
    'sandan',
    'yodan',
    'yondan',
    'godan',
  ].some((token) => normalized.includes(token))
}

async function getBillingProfiles(skfIds: string[]) {
  if (!skfIds.length) return new Map<string, BillingProfileRow>()
  const { data, error } = await supabaseAdmin
    .from('student_billing_profiles')
    .select('skf_id, billing_status, billing_start_date, billing_end_date')
    .in('skf_id', skfIds)
  if (error) throwEventFeeDatabaseError(error)

  return new Map((data || []).map((profile) => [
    normaliseSkfId(String(profile.skf_id || '')),
    profile as BillingProfileRow,
  ]))
}

async function getMonthlyBreakSkfIds(skfIds: string[], fromDate: Date, throughDate: Date) {
  if (!skfIds.length) return new Set<string>()
  const { data, error } = await supabaseAdmin
    .from('fee_records')
    .select('skf_id, month, year, status')
    .eq('fee_type', 'monthly')
    .eq('status', 'break')
    .in('skf_id', skfIds)
  if (error) throwEventFeeDatabaseError(error)

  const fromPeriod = monthPeriodValue(fromDate)
  const throughPeriod = monthPeriodValue(throughDate)
  const skfIdsWithBreak = new Set<string>()
  for (const row of (data || []) as MonthlyFeeStatusRow[]) {
    const rowPeriod = periodValue(row.year, row.month)
    if (rowPeriod === null) continue
    if (rowPeriod >= fromPeriod && rowPeriod <= throughPeriod) {
      skfIdsWithBreak.add(normaliseSkfId(String(row.skf_id || '')))
    }
  }
  return skfIdsWithBreak
}

function beltExamEligibilityReason(input: {
  athlete: AthleteRecord
  billingProfile?: BillingProfileRow | null
  hasMonthlyBreak: boolean
  eventDate: Date
  cutoffDate: Date
  current: ReturnType<typeof normalizeBelt>
  target: ReturnType<typeof nextBelt>
}) {
  if (looksLikeBlackBelt(input.athlete.currentBelt)) {
    return 'Black belt and Dan grades are handled through event-specific Dan grading records, not this Kyu examination fee.'
  }

  const ambiguous = normalizeBeltKey(input.athlete.currentBelt)
  if (ambiguous) {
    return `Current belt "${ambiguous}" is ambiguous. Resolve it to a specific grade (for example Green II, Green I, Brown III, Brown II, or Brown I) before charging this examination.`
  }

  if (!input.current || !input.target) {
    return 'Current belt needs review before this student can be charged.'
  }

  if (input.target.key === 'black') {
    return 'Brown I to Black Belt promotion requires an explicit Dan grade examination record; this Kyu examination fee does not apply.'
  }

  const billingStatus = normalizeKey(input.billingProfile?.billing_status || 'active')
  if (billingStatus === 'paused') return 'Billing profile is paused; student is not regular for this examination.'
  if (billingStatus === 'discontinued') return 'Billing profile is discontinued; student is not eligible for this examination.'

  if (input.hasMonthlyBreak) {
    return `A monthly fee break is recorded between ${formatShortDate(input.cutoffDate.toISOString())} and ${formatShortDate(input.eventDate.toISOString())}.`
  }

  const joinDate = parseDateOnly(input.billingProfile?.billing_start_date || input.athlete.joinDate)
  if (!joinDate) return `Joining date is missing; ${BELT_EXAM_MIN_TRAINING_MONTHS}-month eligibility cannot be confirmed.`

  if (joinDate.getTime() > input.cutoffDate.getTime()) {
    const eligibleFrom = subtractUtcMonths(joinDate, -BELT_EXAM_MIN_TRAINING_MONTHS)
    return `Student has not completed ${BELT_EXAM_MIN_TRAINING_MONTHS} months by ${formatShortDate(input.eventDate.toISOString())}. Joined ${formatShortDate(joinDate.toISOString())}; eligible from ${formatShortDate(eligibleFrom.toISOString())}.`
  }

  return ''
}

async function buildPreview(session: Session, event: EventLike, config: EventFeeConfig, options: { requireAmount?: boolean } = {}) {
  const [athletes, existingRows] = await Promise.all([
    getAllAthletesLive() as Promise<AthleteRecord[]>,
    existingEventFeeRows(event.id),
  ])
  const existingBySkfId = new Map(existingRows.map((row) => [normaliseSkfId(row.skf_id), row]))
  const participantSkfIds = new Set((event.participants || []).map((p) => normaliseSkfId(String(p.skfId || ''))).filter(Boolean))
  const branchScopeValues = config.branchScope.length ? config.branchScope : event.hostingBranch ? [event.hostingBranch] : []
  const branchScopeKeys = new Set(branchScopeValues.map(normalizeKey))
  const beltScopeKeys = new Set(config.beltScope.map((belt) => normalizeKey(belt)))
  const overrideBySkfId = readOverrideMap(config.studentOverrides)
  const eventDate = parseDateOnly(config.eventDate || event.date) || new Date()
  const cutoffDate = subtractUtcMonths(eventDate, BELT_EXAM_MIN_TRAINING_MONTHS)
  // Actual registered participation per student, from the event's registration
  // records. A student with no registration resolves no participation price.
  const participantCategoriesBySkfId = new Map<string, string[]>()
  for (const participant of (event.participants || []) as EventParticipant[]) {
    const participantSkfId = normaliseSkfId(String(participant.skfId || ''))
    if (!participantSkfId) continue
    participantCategoriesBySkfId.set(
      participantSkfId,
      Array.isArray(participant.registrationCategories) ? participant.registrationCategories : []
    )
  }

  const withdrawnParticipantSkfIds = new Set(
    (event.participants || [])
      .filter((p) => {
        const status = String((p as { registrationStatus?: string; registrationWithdrawn?: boolean }).registrationStatus || '').toLowerCase()
        const withdrawn = (p as { registrationWithdrawn?: boolean }).registrationWithdrawn === true
        return withdrawn || status === 'withdrawn'
      })
      .map((p) => normaliseSkfId(String(p.skfId || '')))
      .filter(Boolean)
  )

  const candidates = athletes
    .filter((athlete) => String(athlete.status || 'active').toLowerCase() === 'active')
    .filter((athlete) => canSeeBranch(session, athlete.branchName))
    .filter((athlete) => {
      const skfId = normaliseSkfId(String(athlete.skfId || ''))
      const override = overrideBySkfId.get(skfId)
      if (event.certificateCategory === 'D' && (!participantSkfIds.has(skfId) || withdrawnParticipantSkfIds.has(skfId))) return false
      // Withdrawn students must not receive new ordinary event charges.
      if (withdrawnParticipantSkfIds.has(skfId) && !(override && override.included === true && override.excluded !== true)) return false
      if (override && !override.excluded) return true
      if (config.targetingMode === 'manual_selection') return false
      if (config.targetingMode === 'participants_only') return participantSkfIds.has(skfId)
      if (!branchScopeKeys.size) return true
      return branchScopeKeys.has(normalizeKey(athlete.branchName))
    })
  const candidateSkfIds = candidates.map((athlete) => normaliseSkfId(String(athlete.skfId || ''))).filter(Boolean)
  const [billingBySkfId, monthlyBreakSkfIds] = config.feeCategory === 'belt_exam'
    ? await Promise.all([
        getBillingProfiles(candidateSkfIds),
        getMonthlyBreakSkfIds(candidateSkfIds, cutoffDate, eventDate),
      ])
    : [new Map<string, BillingProfileRow>(), new Set<string>()]

  return candidates.map((athlete) => {
    const skfId = normaliseSkfId(String(athlete.skfId || ''))
    const override = overrideBySkfId.get(skfId)
    const excluded = Boolean(override?.excluded)
    const included = Boolean(override?.included)
    const waived = Boolean(override?.waived)
    const current = normalizeBelt(athlete.currentBelt)
    const dan = event.certificateCategory === 'D'
    const danGrade = DAN_QUALIFICATIONS.find((g) => g.key === canonicalDanQualification(event.qualificationTarget || event.participants?.find(p => p.skfId === skfId)?.qualificationTarget))
    const target = config.feeCategory === 'belt_exam'
      ? dan ? (danGrade ? { key: danGrade.key, label: danGrade.label, kyu: danGrade.kyuOrDan, order: danGrade.order, aliases: new Set<string>() } : null) : nextBelt(athlete.currentBelt)
      : null
    const existing = existingBySkfId.get(skfId)
    const branch = String(athlete.branchName || 'Unknown').trim()
    const registeredCategories = participantCategoriesBySkfId.get(skfId) ?? null
    const amount = calculateAmount(config, athlete, target, override, registeredCategories)
    const beltAllowed = !beltScopeKeys.size || (
      target && (beltScopeKeys.has(normalizeKey(target.key)) || beltScopeKeys.has(normalizeKey(target.label)))
    )
    const billingProfile = billingBySkfId.get(skfId) || null
    const eligibilityReason = config.feeCategory === 'belt_exam'
      ? dan ? 'Dan qualification eligibility requires independent review; registration does not award a grade.' : beltExamEligibilityReason({
          athlete,
          billingProfile,
          hasMonthlyBreak: monthlyBreakSkfIds.has(skfId),
          eventDate,
          cutoffDate,
          current,
          target,
        })
      : ''
    const autoExcluded = !dan && !included && config.feeCategory === 'belt_exam' && (
      looksLikeBlackBelt(athlete.currentBelt) ||
      target?.key === 'black'
    )
    const missingAmount = options.requireAmount !== false && config.feeCategory === 'belt_exam' && !waived && amount <= 0
    const needsReview = !included && config.feeCategory === 'belt_exam' && Boolean(eligibilityReason || missingAmount)

    return {
      skfId,
      studentName: athleteName(athlete),
      branch,
      currentBelt: current?.label || String(athlete.currentBelt || ''),
      currentBeltKey: current?.key || '',
      targetBelt: target?.label || '',
      targetBeltKey: target?.key || '',
      participationKind: resolveParticipationKind(registeredCategories),
      participationPrice: participationPriceFor(config.participationPrices, resolveParticipationKind(registeredCategories)),
      amount,
      finalAmount: waived ? 0 : amount,
      status: excluded || autoExcluded
        ? 'excluded'
        : needsReview || !beltAllowed
          ? 'needs_review'
          : waived
            ? 'waived'
            : 'ready',
      reason: override?.reason || (
        autoExcluded
          ? eligibilityReason
          : eligibilityReason
            ? eligibilityReason
            : missingAmount
              ? 'Belt examination fee amount is not configured for this student.'
              : !beltAllowed
                ? 'Target belt is outside this event scope.'
                : ''
      ),
      eligibilityCutoffDate: cutoffDate.toISOString().slice(0, 10),
      joinedDate: dateOnly(billingProfile?.billing_start_date || athlete.joinDate) || '',
      receiptEligible: config.feeCategory !== 'belt_exam',
      existingFeeRecordId: existing?.id || null,
      existingStatus: existing?.status || null,
      receiptId: existing?.receipt_id || null,
    }
  })
}

function aggregateRows(rows: ExistingFeeRow[]) {
  const summary = {
    chargedCount: rows.length,
    expected: 0,
    collected: 0,
    pending: 0,
    waived: 0,
    proofSubmitted: 0,
    paidCount: 0,
    pendingCount: 0,
    waivedCount: 0,
    duplicateObligationCount: 0,
    duplicateObligationIds: [] as string[],
  }

  for (const row of rows) {
    if (row.metadata && row.metadata.duplicate_event_obligation === true) {
      summary.duplicateObligationCount += 1
      summary.duplicateObligationIds.push(row.id)
    }
    const amount = normalizeAmount(row.amount)
    if (row.status === 'paid') {
      summary.collected += amount
      summary.paidCount += 1
    } else if (row.status === 'waived') {
      summary.waived += amount
      summary.waivedCount += 1
    } else if (row.status === 'pending_verification') {
      summary.pending += amount
      summary.proofSubmitted += 1
    } else {
      summary.pending += amount
      summary.pendingCount += 1
    }
    if (row.status !== 'waived') summary.expected += amount
  }

  return summary
}

export class EventFeesService {
  static beltSequence = BELT_SEQUENCE
    .filter((belt) => belt.key !== 'black')
    .map((belt) => ({ key: belt.key, label: belt.label, kyu: belt.kyu }))
  static beltRegistry = BELT_SEQUENCE.map((belt) => ({
    key: belt.key,
    label: belt.label,
    kyuOrDan: belt.kyu,
    order: belt.order,
    isKyuExamGrade: belt.key !== 'black',
  }))

  static async list(session: Session, query: { year?: number; branch?: string } = {}) {
    requireFeeDatabase()
    const targetYear = Number(query.year || new Date().getFullYear())
    const events = (await getAllEventsAdminLive()) as EventLike[]
    const relevantEvents = events.filter((event) => !event.date || yearFromDate(event.date) === targetYear)
    const eventIds = relevantEvents.map((event) => event.id)

    const [{ data: configs, error: configError }, rows, { data: expenses, error: expenseError }, { data: deposits, error: depositError }] = await Promise.all([
      supabaseAdmin.from('event_fee_configs').select('*').in('event_id', eventIds.length ? eventIds : ['__none__']),
      eventIds.length
        ? supabaseAdmin
          .from('fee_records')
          .select('id, skf_id, fee_type, amount, status, receipt_id, branch_snapshot, source_id, month, year, metadata')
          .eq('source_type', 'event')
          .in('source_id', eventIds)
        : Promise.resolve({ data: [], error: null }),
      supabaseAdmin.from('event_fee_expenses').select('*').is('deleted_at', null),
      supabaseAdmin.from('event_fee_deposits').select('*').is('deleted_at', null),
    ])
    if (configError) throwEventFeeDatabaseError(configError)
    if (rows.error) throwEventFeeDatabaseError(rows.error)
    if (expenseError) throwEventFeeDatabaseError(expenseError)
    if (depositError) throwEventFeeDatabaseError(depositError)

    const configByEventId = new Map((configs || []).map((row) => [String(row.event_id), row]))
    const rowsByEventId = new Map<string, ExistingFeeRow[]>()
    for (const row of (rows.data || []) as ExistingFeeRow[]) {
      const eventId = String(row.source_id || '')
      const list = rowsByEventId.get(eventId) || []
      list.push(row)
      rowsByEventId.set(eventId, list)
    }

    const expenseByEventId = new Map<string, Record<string, unknown>[]>()
    for (const expense of expenses || []) {
      const eventId = String(expense.event_id || '')
      const list = expenseByEventId.get(eventId) || []
      list.push(expense)
      expenseByEventId.set(eventId, list)
    }

    const depositByEventId = new Map<string, Record<string, unknown>[]>()
    for (const deposit of deposits || []) {
      const eventId = String(deposit.event_id || '')
      const list = depositByEventId.get(eventId) || []
      list.push(deposit)
      depositByEventId.set(eventId, list)
    }

    const eventSummaries = relevantEvents
      .filter((event) => canSeeBranch(session, event.hostingBranch))
      .filter((event) => branchMatchesFilter(event.hostingBranch, query.branch) || (rowsByEventId.get(event.id) || []).some((row) => branchMatchesFilter(row.branch_snapshot, query.branch)))
      .map((event) => {
        const config = configByEventId.has(event.id)
          ? mapConfig(configByEventId.get(event.id) as Record<string, unknown>, event)
          : null
        const eventRows = rowsByEventId.get(event.id) || []
        const eventExpenses = expenseByEventId.get(event.id) || []
        const eventDeposits = depositByEventId.get(event.id) || []
        const collection = aggregateRows(eventRows)
        const spent = eventExpenses.reduce((sum, expense) => sum + normalizeAmount(expense.amount), 0)
        const deposited = eventDeposits.reduce((sum, deposit) => sum + normalizeAmount(deposit.amount), 0)
        const surplus = collection.collected - spent

        return {
          event: {
            id: event.id,
            name: event.name,
            slug: (event as Record<string, unknown>).slug || '',
            type: event.type || '',
            level: (event as Record<string, unknown>).level || '',
            date: event.date || '',
            endDate: (event as Record<string, unknown>).endDate || '',
            status: event.status || '',
            hostingBranch: event.hostingBranch || '',
            certificateCategory: event.certificateCategory ?? null,
            qualificationTarget: event.qualificationTarget ?? null,
            qualificationChoices: event.certificateCategory === 'D' ? DAN_QUALIFICATIONS : this.beltSequence,
            venue: (event as Record<string, unknown>).venue || '',
            city: (event as Record<string, unknown>).city || '',
            state: (event as Record<string, unknown>).state || '',
            description: (event as Record<string, unknown>).description || '',
            isPublished: Boolean(event.isPublished),
            isResultsPublished: Boolean((event as Record<string, unknown>).isResultsPublished),
            resultsAppliedAt: String((event as Record<string, unknown>).resultsAppliedAt || ''),
            totalParticipants: Number((event as Record<string, unknown>).totalParticipants || 0),
            skfParticipants: Number((event as Record<string, unknown>).skfParticipants || 0),
            results: Array.isArray((event as Record<string, unknown>).results)
              ? ((event as Record<string, unknown>).results as Record<string, unknown>[]).map(mapEventResult)
              : [],
            participants: (event.participants || []).map(mapEventParticipant),
          },
          config,
          collection,
          finance: {
            spent,
            surplus,
            savings: Math.max(0, normalizeAmount(config?.defaultAmount) * collection.chargedCount - spent),
            deposited,
            pendingDeposit: Math.max(0, surplus - deposited),
          },
          expenses: eventExpenses,
          deposits: eventDeposits,
        }
      })

    const totals = eventSummaries.reduce(
      (sum, item) => ({
        expected: sum.expected + item.collection.expected,
        collected: sum.collected + item.collection.collected,
        pending: sum.pending + item.collection.pending,
        spent: sum.spent + item.finance.spent,
        surplus: sum.surplus + item.finance.surplus,
        deposited: sum.deposited + item.finance.deposited,
        pendingDeposit: sum.pendingDeposit + item.finance.pendingDeposit,
      }),
      { expected: 0, collected: 0, pending: 0, spent: 0, surplus: 0, deposited: 0, pendingDeposit: 0 }
    )

    return {
      year: targetYear,
      beltSequence: this.beltSequence,
      events: eventSummaries,
      totals,
    }
  }

  static async upsertConfig(session: Session, input: EventFeeConfigInput) {
    assertWrite(session)
    requireFeeDatabase()
    const event = await eventById(input.eventId)
    if (!canSeeBranch(session, event.hostingBranch)) {
      throw new AuthorizationError('This event is outside your branch scope.')
    }
    const base = await getStoredConfig(event)
    const config = mergeConfig(event, base, input)
    const now = new Date().toISOString()

    const { data, error } = await supabaseAdmin
      .from('event_fee_configs')
      .upsert({
        event_id: event.id,
        event_name: event.name,
        event_type: event.type || '',
        event_date: dateOnly(event.date),
        fee_category: config.feeCategory,
        status: config.status || 'active',
        targeting_mode: config.targetingMode,
        pricing_mode: config.pricingMode,
        default_amount: config.defaultAmount,
        due_date: dateOnly(config.dueDate, event.date),
        branch_scope: config.branchScope,
        belt_scope: config.beltScope,
        branch_prices: config.branchPrices,
        belt_prices: config.beltPrices,
        branch_belt_prices: config.branchBeltPrices,
        participation_prices: config.participationPrices ?? {},
        student_overrides: config.studentOverrides,
        notes: config.notes || null,
        created_by: actorName(session),
        updated_by: actorName(session),
        updated_at: now,
      }, { onConflict: 'event_id' })
      .select('*')
      .single()
    if (error) throwEventFeeDatabaseError(error)

    return { success: true, config: mapConfig(data, event) }
  }

  static async preview(session: Session, input: EventFeePreviewInput) {
    requireFeeDatabase()
    const event = await eventById(input.eventId)
    if (!canSeeBranch(session, event.hostingBranch)) {
      throw new AuthorizationError('This event is outside your branch scope.')
    }
    const stored = await getStoredConfig(event)
    const config = mergeConfig(event, stored, input.config)
    const rows = await buildPreview(session, event, config)
    return {
      success: true,
      event: { id: event.id, name: event.name, type: event.type || '', date: event.date || '', hostingBranch: event.hostingBranch || '' },
      config,
      rows,
      summary: {
        ready: rows.filter((row) => row.status === 'ready').length,
        waived: rows.filter((row) => row.status === 'waived').length,
        excluded: rows.filter((row) => row.status === 'excluded').length,
        needsReview: rows.filter((row) => row.status === 'needs_review').length,
        totalAmount: rows.filter((row) => row.status === 'ready').reduce((sum, row) => sum + row.finalAmount, 0),
      },
    }
  }

  static async eligibleBeltExamRows(session: Session, input: EventFeePreviewInput) {
    requireFeeDatabase()
    const event = await eventById(input.eventId)
    if (!canSeeBranch(session, event.hostingBranch)) {
      throw new AuthorizationError('This event is outside your branch scope.')
    }

    const stored = await getStoredConfig(event)
    const inferredCategory = feeCategoryForEvent(event, input.config?.feeCategory || stored.feeCategory)
    if (inferredCategory !== 'belt_exam') {
      throw new ValidationError({ event: ['Eligible student sync is available only for belt examination or grading events.'] })
    }
    const config = mergeConfig(event, stored, {
      ...input.config,
      feeCategory: 'belt_exam',
    })

    const rows = await buildPreview(session, event, config, { requireAmount: false })
    return {
      success: true,
      event: { id: event.id, name: event.name, type: event.type || '', date: event.date || '', hostingBranch: event.hostingBranch || '' },
      config,
      rows,
      summary: {
        eligible: rows.filter((row) => row.status === 'ready' || row.status === 'waived').length,
        ready: rows.filter((row) => row.status === 'ready').length,
        waived: rows.filter((row) => row.status === 'waived').length,
        excluded: rows.filter((row) => row.status === 'excluded').length,
        needsReview: rows.filter((row) => row.status === 'needs_review').length,
      },
    }
  }

  static async generate(session: Session, input: EventFeeGenerateInput) {
    assertWrite(session)
    requireFeeDatabase()
    const event = await eventById(input.eventId)
    const stored = await getStoredConfig(event)
    const config = mergeConfig(event, stored, {
      studentOverrides: input.overrides.length ? input.overrides : stored.studentOverrides,
    })
    await this.upsertConfig(session, config)
    const preview = await buildPreview(session, event, config)
    const month = monthNameFromDate(config.dueDate || event.date)
    const year = yearFromDate(config.dueDate || event.date)
    const sourceKey = `event:${event.id}`
    const sourceLabel = eventFeeLabel(event, config)
    // Once obligations exist for an event, keep their fee_type: switching the
    // configuration category (for example event → tournament) must update the
    // existing obligation, not create a second one under a new fee_type.
    const existingRows = await existingEventFeeRows(event.id)
    // One obligation per student per event. The canonical fee_type, month and
    // year are pinned to whatever row already exists: regenerating after a
    // due-date or category change must update that obligation, not create a
    // second one under a new period that the same student is then billed for.
    const existingBySkfId = new Map(
      existingRows.map((row) => [normaliseSkfId(row.skf_id), row])
    )
    const canonicalFeeType =
      existingRows.find((row) => row.status === 'paid' || row.status === 'pending_verification')?.fee_type ||
      existingRows[0]?.fee_type ||
      config.feeCategory
    let createdOrUpdated = 0
    let waived = 0
    let skipped = 0
    const results = []

    for (const row of preview) {
      if (row.status === 'excluded' || row.status === 'needs_review') {
        skipped += 1
        continue
      }

      const existing = existingBySkfId.get(normaliseSkfId(row.skfId))
      const feeType = existing?.fee_type || canonicalFeeType
      const feeMonth = existing?.month ? String(existing.month) : month
      const feeYear = existing?.year ? Number(existing.year) : year

      const { data, error } = await supabaseAdmin.rpc('ensure_event_fee_obligation', {
        p_skf_id: row.skfId,
        p_fee_type: feeType,
        p_month: feeMonth,
        p_year: feeYear,
        p_amount: row.finalAmount,
        p_metadata: {
          eventId: event.id,
          eventName: event.name,
          eventDate: event.date || null,
          feeCategory: config.feeCategory,
          currentBelt: row.currentBelt,
          currentBeltKey: row.currentBeltKey,
          targetBelt: row.targetBelt,
          targetBeltKey: row.targetBeltKey,
          joinedDate: row.joinedDate,
          eligibilityCutoffDate: row.eligibilityCutoffDate,
          receiptEligible: row.receiptEligible,
          overrideReason: row.reason,
        },
        p_source_key: sourceKey,
        p_source_type: 'event',
        p_source_id: event.id,
        p_source_label: sourceLabel,
        p_due_date: dateOnly(config.dueDate, event.date),
        p_branch_snapshot: row.branch,
      })
      if (error) throwEventFeeDatabaseError(error)

      const feeRow = Array.isArray(data) ? data[0] : data
      if (row.status === 'waived') {
        const { error: waiveError } = await supabaseAdmin
          .from('fee_records')
          .update({
            status: 'waived',
            amount: 0,
            notes: row.reason || 'Waived during event fee generation.',
            updated_at: new Date().toISOString(),
          })
          .eq('id', feeRow.id)
          .not('status', 'in', '(paid,pending_verification)')
        if (waiveError) throwEventFeeDatabaseError(waiveError)
        waived += 1
      } else {
        createdOrUpdated += 1
      }
      results.push(feeRow)
    }

    await supabaseAdmin
      .from('event_fee_configs')
      .update({
        last_generated_at: new Date().toISOString(),
        last_generated_by: actorName(session),
        student_overrides: config.studentOverrides,
        updated_by: actorName(session),
        updated_at: new Date().toISOString(),
      })
      .eq('event_id', event.id)

    return {
      success: true,
      eventId: event.id,
      createdOrUpdated,
      waived,
      skipped,
      rows: results,
    }
  }

  static async createExpense(session: Session, input: EventFeeExpenseInput) {
    assertWrite(session)
    requireFeeDatabase()
    await eventById(input.eventId)
    const { data, error } = await supabaseAdmin
      .from('event_fee_expenses')
      .insert({
        event_id: input.eventId,
        title: input.title,
        category: input.category || 'event_expense',
        amount: input.amount,
        expense_date: dateOnly(input.expenseDate) || new Date().toISOString().slice(0, 10),
        branch_scope: input.branchScope || 'Both',
        allocation_method: input.allocationMethod || 'student_branch',
        allocations: input.allocations || {},
        payment_method: input.paymentMethod || null,
        vendor: input.vendor || null,
        notes: input.notes || null,
        proof_url: input.proofUrl || null,
        created_by: actorName(session),
      })
      .select('*')
      .single()
    if (error) throwEventFeeDatabaseError(error)
    return { success: true, expense: data }
  }

  static async createDeposit(session: Session, input: EventFeeDepositInput) {
    assertWrite(session)
    requireFeeDatabase()
    await eventById(input.eventId)
    const { data, error } = await supabaseAdmin
      .from('event_fee_deposits')
      .insert({
        event_id: input.eventId,
        amount: input.amount,
        deposit_date: dateOnly(input.depositDate) || new Date().toISOString().slice(0, 10),
        branch_scope: input.branchScope || 'Both',
        method: input.method || 'bank_deposit',
        reference: input.reference || null,
        notes: input.notes || null,
        created_by: actorName(session),
      })
      .select('*')
      .single()
    if (error) throwEventFeeDatabaseError(error)
    return { success: true, deposit: data }
  }
}
