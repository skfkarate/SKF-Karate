/**
 * Outstanding Performer nomination and approval repository.
 *
 * Pure decision helpers are exported so permission and evidence rules can be
 * tested without a database. Persistence is additive only: no existing
 * achievement, event or result record is rewritten here.
 */

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'

export const RECOGNITION_CONTEXTS = ['tournament', 'examination', 'other'] as const
export type RecognitionContext = (typeof RECOGNITION_CONTEXTS)[number]

/** Roles that may approve a recognition. Event write permission is deliberately
 * not enough: approving exceptional performance is a separate grant. */
export const RECOGNITION_APPROVER_ROLES = new Set(['admin', 'instructor'])
export type RecognitionStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn'

export interface RecognitionNomination {
  id: string
  eventId: string
  eventType: string
  participantId: string | null
  skfId: string | null
  athleteName: string
  branchName: string
  context: RecognitionContext
  category: string
  contextExamLevel: string | null
  eventLevel: string | null
  eventDifficultyBand: string | null
  recognitionKind: string | null
  /** Authoritative date of the recognised performance. */
  occurredOn: string | null
  observedTechnicalExcellence: string
  challengeOrExpectation: string
  reason: string
  evidence: string[]
  status: RecognitionStatus
  nominatedByStaffId: string
  nominatedByName: string
  approvedByStaffId: string | null
  approvedByName: string | null
  approvedAt: string | null
  rejectionReason: string | null
  createdAt: string
  updatedAt: string
}

export interface StaffActor {
  id: string
  name: string
  role: string
  branchScope?: string
}

export interface NominationInput {
  eventId: string
  eventType?: string
  participantId?: string | null
  skfId?: string | null
  athleteName?: string
  branchName?: string | null
  context: string
  category?: string
  contextExamLevel?: string | null
  eventLevel?: string | null
  eventDifficultyBand?: string | null
  recognitionKind?: string | null
  /** Authoritative occurrence date of the recognised performance. */
  occurredOn?: string | null
  observedTechnicalExcellence: string
  challengeOrExpectation: string
  reason: string
  evidence?: unknown
}

export type Decision =
  | { allowed: true }
  | { allowed: false; code: 'missing_evidence' | 'missing_reason' | 'duplicate' | 'not_approver' | 'self_approval' | 'outside_branch_scope' | 'invalid_transition' | 'gold_not_sufficient' | 'unknown_target'; reason: string }

export function normaliseContext(value: unknown): RecognitionContext | null {
  const key = String(value || '').trim().toLowerCase()
  return (RECOGNITION_CONTEXTS as readonly string[]).includes(key)
    ? (key as RecognitionContext)
    : null
}

export function normaliseEvidence(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item || '').trim()).filter(Boolean)
  }
  const single = String(value || '').trim()
  return single ? [single] : []
}

/**
 * A nomination must carry real evidence. Gold medals alone are insufficient:
 * an award with no observed excellence, no challenge and no reason is rejected
 * before any approval is possible.
 */
export function validateNomination(input: NominationInput): Decision {
  if (!normaliseContext(input.context)) {
    return { allowed: false, code: 'missing_evidence', reason: 'Recognition context is required.' }
  }
  if (!String(input.observedTechnicalExcellence || '').trim()) {
    return {
      allowed: false,
      code: 'missing_evidence',
      reason: 'Observed technical excellence is required. A medal result alone is not sufficient.',
    }
  }
  if (!String(input.challengeOrExpectation || '').trim()) {
    return {
      allowed: false,
      code: 'missing_reason',
      reason: 'The relevant challenge or prior expectation is required.',
    }
  }
  if (!String(input.reason || '').trim()) {
    return {
      allowed: false,
      code: 'missing_reason',
      reason: 'A reason for exceptional recognition is required.',
    }
  }
  if (normaliseEvidence(input.evidence).length === 0) {
    return {
      allowed: false,
      code: 'missing_evidence',
      reason: 'Supporting evidence is required.',
    }
  }
  return { allowed: true }
}

/** Event write permission lets a staff member NOMINATE. It never approves. */
export function canNominate(actor: StaffActor): Decision {
  if (actor.role === 'fee_viewer') {
    return { allowed: false, code: 'not_approver', reason: 'Fee viewer access is read-only.' }
  }
  return { allowed: true }
}

export function canApproveRecognition(
  actor: StaffActor,
  nomination: Pick<RecognitionNomination, 'nominatedByStaffId' | 'branchName'>,
  options: { allowSelfApproval?: boolean } = {}
): Decision {
  if (!RECOGNITION_APPROVER_ROLES.has(actor.role)) {
    return {
      allowed: false,
      code: 'not_approver',
      reason: 'Only an administrator or instructor may approve a recognition.',
    }
  }

  const rawScope = actor.branchScope ?? ''
  const scope = String(rawScope).trim().toLowerCase()
  if (scope === 'all' || scope === 'global' || scope === 'both') {
    // explicit global scope
  } else {
    // Missing/blank/malformed scope must never grant unrestricted access.
    if (!scope) {
      return { allowed: false, code: 'outside_branch_scope', reason: 'This nomination is outside your branch scope.' }
    }
    if (nomination.branchName) {
      const branchKey = String(nomination.branchName).trim().toLowerCase()
      const scopeKey = scope.replace(/mpsc|mp sports club|m p sports club/, 'm p sports club')
      if (branchKey && branchKey !== scopeKey) {
        return { allowed: false, code: 'outside_branch_scope', reason: 'This nomination is outside your branch scope.' }
      }
    } else {
      return { allowed: false, code: 'outside_branch_scope', reason: 'This nomination is outside your branch scope.' }
    }
  }

  if (
    actor.id === nomination.nominatedByStaffId
    && !(actor.role === 'admin' && options.allowSelfApproval === true)
  ) {
    return {
      allowed: false,
      code: 'self_approval',
      reason: 'Self-approval is not permitted unless explicitly authorized by organizational policy.',
    }
  }

  return { allowed: true }
}

export type ReviewAction = 'approve' | 'reject' | 'withdraw'

export function reviewTransition(
  nomination: Pick<RecognitionNomination, 'status'>,
  action: ReviewAction
): Decision {
  if (action === 'withdraw') {
    if (nomination.status === 'withdrawn' || nomination.status === 'rejected') {
      return { allowed: false, code: 'invalid_transition', reason: 'This nomination is already closed.' }
    }
    return { allowed: true }
  }

  if (nomination.status !== 'pending') {
    return {
      allowed: false,
      code: 'invalid_transition',
      reason: `Only a pending nomination can be ${action === 'approve' ? 'approved' : 'rejected'}.`,
    }
  }

  if (action === 'reject') {
    return { allowed: true }
  }
  return { allowed: true }
}

/** True when an equivalent award already exists for the same performance. */
export function isDuplicateRecognition(
  existing: RecognitionNomination[],
  candidate: { eventId: string; skfId?: string | null; participantId?: string | null; context: string; category: string }
): boolean {
  return existing.some((nomination) =>
    nomination.status !== 'withdrawn'
    && nomination.eventId === candidate.eventId
    && (candidate.skfId
      ? nomination.skfId === candidate.skfId
      : nomination.participantId === (candidate.participantId ?? null))
    && nomination.context === candidate.context
    && nomination.category === (candidate.category || 'other'))
}

/* ────────────────────────────────────────────────────────────────────────────
 * Persistence (Supabase REST). Additive; tolerant of a missing table so the
 * integration keeps working until migration 058 is applied.
 * ──────────────────────────────────────────────────────────────────────────── */

function isMissingTable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === '42P01' || code === 'PGRST205'
}

function rowToNomination(row: Record<string, unknown>): RecognitionNomination {
  return {
    id: String(row.id ?? ''),
    eventId: String(row.event_id ?? ''),
    eventType: String(row.event_type ?? 'tournament'),
    participantId: row.participant_id === null || row.participant_id === undefined ? null : String(row.participant_id),
    skfId: row.skf_id === null || row.skf_id === undefined ? null : String(row.skf_id),
    athleteName: String(row.athlete_name ?? ''),
    branchName: String(row.branch_name ?? ''),
    context: (RECOGNITION_CONTEXTS as readonly string[]).includes(String(row.context))
      ? (row.context as RecognitionContext)
      : 'other',
    category: String(row.category ?? 'other'),
    contextExamLevel: row.context_exam_level ? String(row.context_exam_level) : null,
    eventLevel: row.event_level ? String(row.event_level) : null,
    eventDifficultyBand: row.event_difficulty_band ? String(row.event_difficulty_band) : null,
    recognitionKind: row.recognition_kind ? String(row.recognition_kind) : null,
    occurredOn: row.occurred_on ? String(row.occurred_on).slice(0, 10) : null,
    observedTechnicalExcellence: String(row.observed_technical_excellence ?? ''),
    challengeOrExpectation: String(row.challenge_or_expectation ?? ''),
    reason: String(row.reason ?? ''),
    evidence: Array.isArray(row.evidence) ? row.evidence.map(String) : [],
    status: String(row.status ?? 'pending') as RecognitionStatus,
    nominatedByStaffId: String(row.nominated_by_staff_id ?? ''),
    nominatedByName: String(row.nominated_by_name ?? ''),
    approvedByStaffId: row.approved_by_staff_id ? String(row.approved_by_staff_id) : null,
    approvedByName: row.approved_by_name ? String(row.approved_by_name) : null,
    approvedAt: row.approved_at ? String(row.approved_at) : null,
    rejectionReason: row.rejection_reason ? String(row.rejection_reason) : null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  }
}

export async function listRecognitionNominations(filter: {
  status?: RecognitionStatus | 'all'
  eventId?: string
} = {}): Promise<{ nominations: RecognitionNomination[]; available: boolean }> {
  if (!isSupabaseReady()) return { nominations: [], available: false }

  let query = supabaseAdmin
    .from('recognition_nominations')
    .select('*')
    .order('created_at', { ascending: false })

  if (filter.status && filter.status !== 'all') {
    query = query.eq('status', filter.status)
  }
  if (filter.eventId) {
    query = query.eq('event_id', filter.eventId)
  }

  const { data, error } = await query
  if (error) {
    if (isMissingTable(error)) {
      logger.warn('recognition_nominations.table_missing', { migration: '058_recognition_nominations' })
      return { nominations: [], available: false }
    }
    throw error
  }

  return { nominations: (data || []).map(rowToNomination), available: true }
}

export interface CreateNominationResult {
  nomination?: RecognitionNomination
  available: boolean
  reason?: string
}

export async function createRecognitionNomination(input: {
  nomination: NominationInput
  actor: StaffActor
}): Promise<CreateNominationResult> {
  const validation = validateNomination(input.nomination)
  if (!validation.allowed) throw new Error(validation.reason)
  const permission = canNominate(input.actor)
  if (!permission.allowed) throw new Error(permission.reason)

  if (!isSupabaseReady()) return { available: false, reason: 'supabase_not_ready' }

  const existing = await listRecognitionNominations({ eventId: input.nomination.eventId })
  if (isDuplicateRecognition(existing.nominations, {
    eventId: input.nomination.eventId,
    skfId: input.nomination.skfId ?? null,
    participantId: input.nomination.participantId ?? null,
    context: input.nomination.context,
    category: input.nomination.category ?? 'other',
  })) {
    return { available: true, reason: 'duplicate_recognition' }
  }

  const context = normaliseContext(input.nomination.context) ?? 'other'
  const payload = {
    event_id: input.nomination.eventId,
    event_type: input.nomination.eventType ?? 'tournament',
    participant_id: input.nomination.participantId ?? null,
    skf_id: input.nomination.skfId ?? null,
    athlete_name: input.nomination.athleteName ?? '',
    branch_name: input.nomination.branchName ?? '',
    context,
    category: input.nomination.category ?? 'other',
    context_exam_level: input.nomination.contextExamLevel ?? null,
    event_level: input.nomination.eventLevel ?? null,
    event_difficulty_band: input.nomination.eventDifficultyBand ?? null,
    recognition_kind: input.nomination.recognitionKind ?? null,
    // The occurrence date must be an ISO calendar date, and it is the date of
    // the performance. NULL (unknown) is persisted so the ranking surface
    // reports review_required instead of substituting an approval stamp.
    occurred_on: /^\d{4}-\d{2}-\d{2}/.test(String(input.nomination.occurredOn ?? ''))
      ? String(input.nomination.occurredOn).slice(0, 10)
      : null,
    observed_technical_excellence: input.nomination.observedTechnicalExcellence.trim(),
    challenge_or_expectation: input.nomination.challengeOrExpectation.trim(),
    reason: input.nomination.reason.trim(),
    evidence: JSON.stringify(normaliseEvidence(input.nomination.evidence)),
    status: 'pending',
    nominated_by_staff_id: input.actor.id,
    nominated_by_name: input.actor.name,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }

  const { data, error } = await supabaseAdmin
    .from('recognition_nominations')
    .insert(payload as never)
    .select('*')
    .single()

  if (error) {
    if (isMissingTable(error)) {
      logger.warn('recognition_nominations.table_missing', { migration: '058_recognition_nominations' })
      return { available: false, reason: 'table_missing' }
    }
    throw error
  }

  const nomination = rowToNomination(data as Record<string, unknown>)
  await recordRecognitionApprovalEvent({
    nominationId: nomination.id,
    action: 'nominated',
    actor: input.actor,
    reason: 'nomination created',
  })

  return { nomination, available: true }
}

export async function reviewRecognitionNomination(input: {
  nominationId: string
  action: ReviewAction
  reason?: string
  actor: StaffActor
  allowSelfApproval?: boolean
}): Promise<{ nomination?: RecognitionNomination; available: boolean; decision: Decision }> {
  const { nominations, available } = await listRecognitionNominations({ status: 'all' })
  const nomination = nominations.find((row) => row.id === input.nominationId)

  if (!nomination) {
    return { available, decision: { allowed: false, code: 'unknown_target', reason: 'Nomination not found.' } }
  }

  const transition = reviewTransition(nomination, input.action)
  if (!transition.allowed) return { available, decision: transition }

  if (input.action !== 'withdraw') {
    const permission = canApproveRecognition(input.actor, nomination, {
      allowSelfApproval: input.allowSelfApproval === true,
    })
    if (!permission.allowed) return { available, decision: permission }

    if (input.action === 'reject' && !String(input.reason || '').trim()) {
      return {
        available,
        decision: { allowed: false, code: 'missing_reason', reason: 'A rejection reason is required.' },
      }
    }
  }

  if (!isSupabaseReady()) return { available: false, decision: { allowed: false, code: 'unknown_target', reason: 'supabase_not_ready' } }

  const nextStatus: RecognitionStatus = input.action === 'approve'
    ? 'approved'
    : input.action === 'reject'
      ? 'rejected'
      : 'withdrawn'

  const patch: Record<string, unknown> = {
    status: nextStatus,
    updated_at: new Date().toISOString(),
  }
  if (input.action === 'approve') {
    patch.approved_by_staff_id = input.actor.id
    patch.approved_by_name = input.actor.name
    patch.approved_at = new Date().toISOString()
    patch.rejection_reason = null
  }
  if (input.action === 'reject') {
    patch.rejection_reason = String(input.reason || '').trim()
  }

  const { data, error } = await supabaseAdmin
    .from('recognition_nominations')
    .update(patch as never)
    .eq('id', input.nominationId)
    .select('*')
    .single()

  if (error) {
    if (isMissingTable(error)) return { available: false, decision: { allowed: false, code: 'unknown_target', reason: 'table_missing' } }
    throw error
  }

  const updated = rowToNomination(data as Record<string, unknown>)
  await recordRecognitionApprovalEvent({
    nominationId: updated.id,
    action: input.action === 'approve' ? 'approved' : input.action === 'reject' ? 'rejected' : 'withdrawn',
    actor: input.actor,
    reason: String(input.reason || ''),
  })

  return { nomination: updated, available: true, decision: { allowed: true } }
}

export async function recordRecognitionApprovalEvent(input: {
  nominationId: string
  action: 'nominated' | 'approved' | 'rejected' | 'withdrawn' | 'reviewed'
  actor: StaffActor
  reason?: string
}): Promise<void> {
  if (!isSupabaseReady()) return
  const { error } = await supabaseAdmin
    .from('recognition_approval_events')
    .insert({
      nomination_id: input.nominationId,
      action: input.action,
      actor_staff_id: input.actor.id,
      actor_name: input.actor.name,
      reason: input.reason ?? '',
    } as never)
  if (error && !isMissingTable(error)) throw error
}

/**
 * Authoritative approved recognitions for one student.
 *
 * This is the ONLY source the ranking projection trusts. A `recognitionStatus`
 * value copied from a result form is never accepted as approval evidence.
 */
export async function listApprovedRecognitionsForSkfId(
  skfId: string
): Promise<{ nominations: RecognitionNomination[]; available: boolean }> {
  const normalised = String(skfId || '').trim().toUpperCase()
  if (!normalised) return { nominations: [], available: true }

  const { nominations, available } = await listRecognitionNominations({ status: 'approved' })
  return { nominations: nominations.filter((nomination) => (
    String(nomination.skfId || '').toUpperCase() === normalised
  )), available }
}
