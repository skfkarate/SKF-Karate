import { canonicalDanQualification } from '@/lib/grading/qualifications'
/**
 * Authoritative grading-attempt history.
 *
 * Backed by `grading_attempts` (migration 063). Every attempt is recorded
 * permanently and applied to the athlete's qualification exactly once, so a
 * publication retry can never duplicate a promotion.
 */

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'
import { normaliseSkfId } from '@/lib/utils/registration'

export const GRADING_RESULT_STATUSES = [
  'pass',
  'fail',
  'provisional',
  'absent',
  'withheld',
  'pending',
] as const

export type GradingResultStatus = (typeof GRADING_RESULT_STATUSES)[number]

export const GRADING_PROMOTION_TYPES = ['single', 'double', 'triple', 'multiple'] as const
export type GradingPromotionType = (typeof GRADING_PROMOTION_TYPES)[number]

export interface GradingAttempt {
  id: string
  attemptKey: string
  skfId: string
  eventId: string | null
  eventName: string
  examDate: string
  previousBelt: string | null
  attemptedBelt: string
  awardedBelt: string | null
  beltRankOrder: number | null
  examinerName: string | null
  assessmentScore: number | null
  grade: string | null
  remarks: string | null
  resultStatus: GradingResultStatus
  promotionType: GradingPromotionType
  multiGradeAuthorizedBy: string | null
  needsReview: boolean
  certificateNumber: string | null
  appliedToQualification: boolean
  recognitionType: string | null
  recordedBy: string | null
  createdAt: string
}

export type RecordAttemptDecision =
  | { allowed: true }
  | {
      allowed: false
      code: 'missing_attempt_key' | 'missing_belt' | 'missing_student' | 'invalid_status' | 'invalid_promotion' | 'self_approval'
      reason: string
    }

export interface RecordAttemptInput {
  attemptKey?: string
  skfId: string
  eventId?: string | null
  eventName?: string
  examDate: string
  previousBelt?: string | null
  attemptedBelt: string
  awardedBelt?: string | null
  examinerName?: string | null
  assessmentScore?: number | null
  grade?: string | null
  remarks?: string | null
  resultStatus: string
  promotionType?: string
  multiGradeAuthorizedBy?: string | null
  needsReview?: boolean
  recordedBy: string
}

function isMissingTable(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code || '')
  return code === '42P01' || code === 'PGRST205'
}

function isMissingRpc(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code || '')
  return code === '42883' || code === 'PGRST202'
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function rowToAttempt(row: Record<string, unknown>): GradingAttempt {
  return {
    id: String(row.id ?? ''),
    attemptKey: String(row.attempt_key ?? ''),
    skfId: String(row.skf_id ?? ''),
    eventId: row.event_id ? String(row.event_id) : null,
    eventName: String(row.event_name ?? ''),
    examDate: String(row.exam_date ?? ''),
    previousBelt: row.previous_belt ? String(row.previous_belt) : null,
    attemptedBelt: String(row.attempted_belt ?? ''),
    awardedBelt: row.awarded_belt ? String(row.awarded_belt) : null,
    beltRankOrder: toNumber(row.belt_rank_order),
    examinerName: row.examiner_name ? String(row.examiner_name) : null,
    assessmentScore: toNumber(row.assessment_score),
    grade: row.grade ? String(row.grade) : null,
    remarks: row.remarks ? String(row.remarks) : null,
    resultStatus: String(row.result_status ?? 'pending') as GradingResultStatus,
    promotionType: String(row.promotion_type ?? 'single') as GradingPromotionType,
    multiGradeAuthorizedBy: row.multi_grade_authorized_by ? String(row.multi_grade_authorized_by) : null,
    needsReview: row.needs_review === true,
    certificateNumber: row.certificate_number ? String(row.certificate_number) : null,
    appliedToQualification: row.applied_to_qualification === true,
    recognitionType: row.recognition_type ? String(row.recognition_type) : null,
    recordedBy: row.recorded_by ? String(row.recorded_by) : null,
    createdAt: String(row.created_at ?? ''),
  }
}

/** Validation of the attempt itself; permissions are checked by the caller. */
export function validateAttempt(input: RecordAttemptInput): RecordAttemptDecision {
  if (!String(input.skfId || '').trim()) {
    return { allowed: false, code: 'missing_student', reason: 'A student is required to record an attempt.' }
  }
  if (!String(input.attemptedBelt || '').trim()) {
    return { allowed: false, code: 'missing_belt', reason: 'The attempted belt is required.' }
  }
  if (!GRADING_RESULT_STATUSES.includes(String(input.resultStatus) as GradingResultStatus)) {
    return { allowed: false, code: 'invalid_status', reason: 'Unsupported grading outcome.' }
  }
  const promotion = String(input.promotionType || 'single')
  if (!GRADING_PROMOTION_TYPES.includes(promotion as GradingPromotionType)) {
    return { allowed: false, code: 'invalid_promotion', reason: 'Unsupported promotion type.' }
  }
  // A multi-grade promotion is a PROPOSAL here. Authorization is a separate,
  // authenticated approval action (approveGradingPromotion) bound to the
  // attempt, belt transition, promotion type and assessment revision. A
  // client-supplied approver string is retained only as history and is never
  // treated as proof of approval.
  if (promotion === 'multiple') {
    return {
      allowed: false,
      code: 'invalid_promotion',
      reason: 'A multiple-grade promotion has no defined policy and stays unresolved until one is authorized.',
    }
  }
  return { allowed: true }
}

/** Stable attempt identity. A retry with the same key returns the same attempt. */
export function buildAttemptKey(input: {
  eventId?: string | null
  skfId: string
  attemptNumber?: number
}): string {
  const event = String(input.eventId ?? 'no-event').trim()
  const skfId = normaliseSkfId(String(input.skfId || '')).toUpperCase()
  const attempt = input.attemptNumber && input.attemptNumber > 0 ? input.attemptNumber : 1
  return `exam:${event}:${skfId}:${attempt}`
}

export type RecordAttemptResult =
  | { applied: true; attempt: GradingAttempt; alreadyRecorded: boolean }
  | { applied: false; reason: 'invalid' | 'unavailable'; detail?: string }

export async function recordGradingAttempt(input: RecordAttemptInput): Promise<RecordAttemptResult> {
  const validation = validateAttempt(input)
  if (!validation.allowed) return { applied: false, reason: 'invalid', detail: validation.reason }
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }

  const attemptKey = input.attemptKey?.trim()
    || buildAttemptKey({ eventId: input.eventId, skfId: input.skfId })

  const { data, error } = await supabaseAdmin.rpc('record_grading_attempt', {
    p_attempt_key: attemptKey,
    p_skf_id: normaliseSkfId(String(input.skfId)).toUpperCase(),
    p_attempted_belt: canonicalDanQualification(input.attemptedBelt) || String(input.attemptedBelt).trim(),
    p_result_status: String(input.resultStatus),
    p_event_id: input.eventId ?? null,
    p_event_name: input.eventName ?? '',
    p_exam_date: input.examDate,
    p_previous_belt: canonicalDanQualification(input.previousBelt) || input.previousBelt || null,
    p_awarded_belt: canonicalDanQualification(input.awardedBelt) || input.awardedBelt || null,
    p_examiner_name: input.examinerName ?? null,
    p_assessment_score: input.assessmentScore ?? null,
    p_grade: input.grade ?? null,
    p_remarks: input.remarks ?? null,
    p_promotion_type: input.promotionType ?? 'single',
    p_multi_grade_authorized_by: input.multiGradeAuthorizedBy ?? null,
    p_needs_review: input.needsReview ?? false,
    p_recorded_by: input.recordedBy,
  })

  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) {
      logger.warn('grading_attempts.rpc_missing', { migration: '063_grading_attempts' })
      return { applied: false, reason: 'unavailable' }
    }
    throw error
  }

  const result = (Array.isArray(data) ? data[0] : data) as
    | { recorded?: boolean; reason?: string; attempt_id?: string }
    | undefined
  if (result?.recorded !== true) {
    return { applied: false, reason: 'invalid', detail: String(result?.reason ?? 'not_recorded') }
  }

  const attempts = await listGradingAttempts(String(input.skfId))
  const saved = attempts.find((attempt) => attempt.id === String(result.attempt_id ?? ''))
  if (!saved) return { applied: false, reason: 'unavailable' }

  return {
    applied: true,
    attempt: saved,
    alreadyRecorded: String(result.reason ?? '') === 'already_recorded',
  }
}

export async function listGradingAttempts(skfId: string): Promise<GradingAttempt[]> {
  if (!isSupabaseReady()) return []
  const normalised = normaliseSkfId(String(skfId || '')).toUpperCase()
  if (!normalised) return []

  const { data, error } = await supabaseAdmin
    .from('grading_attempts')
    .select('*')
    .eq('skf_id', normalised)
    .order('exam_date', { ascending: false })
    .order('created_at', { ascending: false })

  if (error) {
    if (isMissingTable(error)) {
      logger.warn('grading_attempts.table_missing', { migration: '063_grading_attempts' })
      return []
    }
    throw error
  }

  return (data || []).map((row) => rowToAttempt(row as Record<string, unknown>))
}

export interface QualificationState {
  available: boolean
  awardedBelt: string | null
  beltRankOrder: number | null
  attemptId: string | null
  examDate: string | null
}

export async function readQualification(skfId: string): Promise<QualificationState> {
  if (!isSupabaseReady()) return { available: false, awardedBelt: null, beltRankOrder: null, attemptId: null, examDate: null }
  const { data, error } = await supabaseAdmin.rpc('latest_qualification', {
    p_skf_id: normaliseSkfId(String(skfId || '')).toUpperCase(),
  })
  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) {
      return { available: false, awardedBelt: null, beltRankOrder: null, attemptId: null, examDate: null }
    }
    throw error
  }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined
  if (!row || !row.awarded_belt) {
    return { available: true, awardedBelt: null, beltRankOrder: null, attemptId: null, examDate: null }
  }
  return {
    available: true,
    awardedBelt: String(row.awarded_belt),
    beltRankOrder: toNumber(row.belt_rank_order),
    attemptId: String(row.attempt_id ?? ''),
    examDate: row.exam_date ? String(row.exam_date) : null,
  }
}

/** History view used by the administrative screens. */
export function summariseAttempts(attempts: GradingAttempt[]): {
  total: number
  passed: number
  failed: number
  outstanding: number
  applied: GradingAttempt[]
} {
  return {
    total: attempts.length,
    passed: attempts.filter((attempt) => attempt.resultStatus === 'pass').length,
    failed: attempts.filter((attempt) => attempt.resultStatus === 'fail').length,
    outstanding: attempts.filter((attempt) =>
      attempt.resultStatus === 'provisional' || attempt.resultStatus === 'withheld' || attempt.resultStatus === 'pending'
    ).length,
    applied: attempts.filter((attempt) => attempt.appliedToQualification),
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Authenticated promotion approvals (migration 081)
 *
 * A recorded attempt is a proposal. The qualification it proposes is applied
 * only after an independent, authenticated approval bound to the attempt, the
 * verified previous qualification, the proposed qualification, the promotion
 * type and the exact assessment revision. Self-approval, forged approvers and
 * stale revisions are rejected by the database function itself.
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * Canonical assessment revision digest for one attempt, computed by the
 * database (`grading_assessment_revision`, migration 081) so the server, the
 * approval action and the UI always agree. The server never invents or
 * recomputes this value.
 */
export async function readAssessmentRevision(attemptKey: string): Promise<string> {
  if (!isSupabaseReady()) return ''
  const { data, error } = await supabaseAdmin.rpc('grading_assessment_revision', {
    p_attempt_key: String(attemptKey || ''),
  })
  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) return ''
    throw error
  }
  return String((Array.isArray(data) ? data[0] : data) ?? '')
}

export interface PromotionApproval {
  id: string
  attemptKey: string
  skfId: string
  eventId: string | null
  previousBelt: string | null
  attemptedBelt: string
  proposedBelt: string
  promotionType: string
  assessmentRevision: string
  approvedBy: string
  approvedByName: string
  approvedByRole: string | null
  reason: string | null
  status: string
  approvedAt: string
}

function rowToApproval(row: Record<string, unknown>): PromotionApproval {
  return {
    id: String(row.id ?? ''),
    attemptKey: String(row.attempt_key ?? ''),
    skfId: String(row.skf_id ?? ''),
    eventId: row.event_id ? String(row.event_id) : null,
    previousBelt: row.previous_belt ? String(row.previous_belt) : null,
    attemptedBelt: String(row.attempted_belt ?? ''),
    proposedBelt: String(row.proposed_belt ?? ''),
    promotionType: String(row.promotion_type ?? 'single'),
    assessmentRevision: String(row.assessment_revision ?? ''),
    approvedBy: String(row.approved_by ?? ''),
    approvedByName: String(row.approved_by_name ?? ''),
    approvedByRole: row.approved_by_role ? String(row.approved_by_role) : null,
    reason: row.reason ? String(row.reason) : null,
    status: String(row.status ?? ''),
    approvedAt: String(row.approved_at ?? ''),
  }
}

export type ApprovePromotionDecision =
  | { approved: true; approval: PromotionApproval }
  | { approved: false; reason: string }

/**
 * Create the authenticated approval for one proposed promotion.
 *
 * The approving staff identity is the authenticated session identity, resolved
 * against the staff accounts by the database function. Self-approval, forged
 * approvers, stale assessment revisions and unsupported belt transitions are
 * rejected.
 */
export async function approveGradingPromotion(input: {
  attemptKey: string
  approvedBy: string
  promotionType?: string | null
  proposedBelt?: string | null
  assessmentRevision?: string | null
  reason?: string | null
}): Promise<ApprovePromotionDecision> {
  if (!isSupabaseReady()) return { approved: false, reason: 'unavailable' }

  const attemptKey = String(input.attemptKey || '').trim()
  const approvedBy = String(input.approvedBy || '').trim()
  if (!attemptKey) return { approved: false, reason: 'attempt_key_required' }
  if (!approvedBy) return { approved: false, reason: 'authenticated_approver_required' }

  const { data, error } = await supabaseAdmin.rpc('approve_grading_promotion', {
    p_attempt_key: attemptKey,
    p_approved_by: approvedBy,
    p_promotion_type: input.promotionType ?? null,
    p_proposed_belt: input.proposedBelt ?? null,
    p_assessment_revision: input.assessmentRevision ?? null,
    p_reason: input.reason ?? null,
  })

  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) {
      logger.warn('grading_approvals.rpc_missing', { migration: '081_grading_promotion_approvals' })
      return { approved: false, reason: 'unavailable' }
    }
    throw error
  }

  const result = (Array.isArray(data) ? data[0] : data) as
    | { approved?: boolean; reason?: string; approval_id?: string }
    | undefined
  if (result?.approved !== true) {
    return { approved: false, reason: String(result?.reason ?? 'not_approved') }
  }

  const { data: row, error: readError } = await supabaseAdmin
    .from('grading_promotion_approvals')
    .select('*')
    .eq('id', String(result.approval_id ?? ''))
    .maybeSingle()
  if (readError) {
    if (isMissingTable(readError)) return { approved: false, reason: 'unavailable' }
    throw readError
  }
  if (!row) return { approved: false, reason: 'approval_not_readable' }
  return { approved: true, approval: rowToApproval(row as Record<string, unknown>) }
}

/** Current approval state for one attempt. */
export async function readPromotionApproval(attemptKey: string): Promise<{
  available: boolean
  valid: boolean
  reason: string
  approval: PromotionApproval | null
}> {
  const empty = { available: false, valid: false, reason: 'unavailable', approval: null }
  if (!isSupabaseReady()) return empty
  const { data, error } = await supabaseAdmin.rpc('valid_grading_promotion_approval', {
    p_attempt_key: String(attemptKey || ''),
  })
  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) return empty
    throw error
  }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | undefined
  if (!row) return empty
  const approvalId = row.approval_id ? String(row.approval_id) : ''
  let approval: PromotionApproval | null = null
  if (approvalId) {
    const { data: approvalRow } = await supabaseAdmin
      .from('grading_promotion_approvals')
      .select('*')
      .eq('id', approvalId)
      .maybeSingle()
    approval = approvalRow ? rowToApproval(approvalRow as Record<string, unknown>) : null
  }
  return {
    available: true,
    valid: row.approved === true,
    reason: String(row.reason ?? ''),
    approval,
  }
}

/** Apply one approved promotion to the qualification. Idempotent. */
export async function applyGradingPromotion(attemptKey: string): Promise<{
  applied: boolean
  reason: string
}> {
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }
  const { data, error } = await supabaseAdmin.rpc('apply_grading_promotion', {
    p_attempt_key: String(attemptKey || ''),
  })
  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) {
      logger.warn('grading_apply.rpc_missing', { migration: '081_grading_promotion_approvals' })
      return { applied: false, reason: 'unavailable' }
    }
    throw error
  }
  const result = (Array.isArray(data) ? data[0] : data) as { applied?: boolean; reason?: string } | undefined
  return { applied: result?.applied === true, reason: String(result?.reason ?? '') }
}

/**
 * Recoverable post-publication sweep: apply every approved promotion of one
 * examination exactly once. Safe to re-run after any interruption.
 */
export async function applyGradingPromotionsForEvent(eventId: string): Promise<{
  available: boolean
  results: Array<{ attemptKey: string; applied: boolean; reason: string }>
}> {
  if (!isSupabaseReady()) return { available: false, results: [] }
  const { data, error } = await supabaseAdmin.rpc('apply_grading_promotions_for_event', {
    p_event_id: String(eventId || ''),
  })
  if (error) {
    if (isMissingRpc(error) || isMissingTable(error)) {
      logger.warn('grading_apply_event.rpc_missing', { migration: '081_grading_promotion_approvals' })
      return { available: false, results: [] }
    }
    throw error
  }
  const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>
  return {
    available: true,
    results: rows.map((row) => ({
      attemptKey: String(row.attempt_key ?? ''),
      applied: row.applied === true,
      reason: String(row.reason ?? ''),
    })),
  }
}