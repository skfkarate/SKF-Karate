/**
 * Publication transaction wrapper.
 *
 * Wave-02's publication flow is retry-safe but multi-step. This module is the
 * typed wrapper around the atomic commit path prepared in migration 059.
 *
 * IMPORTANT: this file does NOT itself prove atomicity. The guarantee is the
 * `commit_publication` SQL function; proof requires the database tests in
 * `tests/unit/events/publication-atomicity.test.ts` and the local integration
 * run. Until the application route is switched to this path, publication
 * remains the multi-step sequence.
 */

import crypto from 'node:crypto'

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'

export type PublicationKind = 'tournament' | 'event'

export type PublicationOperationStatus =
  | 'in_progress'
  | 'committed'
  | 'aborted'
  | 'stale'

export interface BeginPublicationInput {
  kind: PublicationKind
  eventId: string
  actorStaffId: string
  actorName?: string
  idempotencyKey?: string
  payloadHash?: string
}

export interface BeginPublicationResult {
  available: boolean
  operationId?: string
  status?: PublicationOperationStatus
  reason?: string
  blocked?: boolean
}

export interface CommitPublicationResult {
  available: boolean
  committed: boolean
  reason?: string
}

export type PublicationReconciliationRow = {
  kind: PublicationKind
  eventId: string
  eventName: string
  isPublished: boolean
  isResultsPublished: boolean | null
  resultsCount: number
  updatedAt: string | null
  staleOperations: number
}

export function payloadDigest(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload ?? {})).digest('hex').slice(0, 32)
}

export function publicationIdempotencyKey(input: {
  kind: PublicationKind
  eventId: string
  resultsCount: number
  payload: unknown
}): string {
  const digest = payloadDigest(input.payload)
  return `${input.kind}:${input.eventId}:${input.resultsCount}:${digest}`
}

export const PUBLICATION_MODES = ['atomic', 'legacy_multi_step'] as const
export type PublicationMode = (typeof PUBLICATION_MODES)[number]

function isMissingTable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === '42P01' || code === 'PGRST205' || code === 'PGRST202'
}

/**
 * Claim the publication operation. A second live operation for the same event
 * is refused rather than queued.
 */
export async function beginPublication(
  input: BeginPublicationInput
): Promise<BeginPublicationResult> {
  if (!isSupabaseReady()) return { available: false, reason: 'supabase_not_ready' }

  const key = input.idempotencyKey
    || publicationIdempotencyKey({
      kind: input.kind,
      eventId: input.eventId,
      resultsCount: 0,
      payload: { actor: input.actorStaffId },
    })

  const { data, error } = await supabaseAdmin.rpc('begin_publication', {
    p_kind: input.kind,
    p_event_id: input.eventId,
    p_idempotency_key: key,
    p_payload_hash: input.payloadHash || payloadDigest({ kind: input.kind, eventId: input.eventId }),
    p_actor_staff_id: input.actorStaffId,
    p_actor_name: input.actorName ?? null,
  })

  if (error) {
    if (isMissingTable(error)) {
      logger.warn('publication_operations.table_missing', { migration: '059_publication_atomicity' })
      return { available: false, reason: 'table_missing' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { operation_id?: string; status?: string; reason?: string }
    | undefined
  const reason = String(row?.reason ?? '')
  return {
    available: true,
    operationId: row?.operation_id ? String(row.operation_id) : undefined,
    status: (row?.status as PublicationOperationStatus | undefined) ?? 'in_progress',
    reason: reason || undefined,
    blocked: Boolean(reason),
  }
}

/**
 * Stable signature of the exact result set being published.
 *
 * Bound to the operation so a commit can never expose a different result set
 * than the one the operation was opened for, and so a retry with unchanged
 * results reuses the same signature.
 */
export function publicationResultsSignature(results: unknown[]): string {
  const canonical = (results || []).map((result) => {
    const record = (result ?? {}) as Record<string, unknown>
    return {
      id: String(record.id ?? ''),
      participantId: String(record.participantId ?? ''),
      athleteId: String(record.athleteId ?? ''),
      skfId: String(record.skfId ?? ''),
      category: String(record.category ?? ''),
      ageGroup: String(record.ageGroup ?? ''),
      result: String(record.result ?? record.medal ?? ''),
      medal: String(record.medal ?? ''),
      position: String(record.position ?? ''),
      wins: record.wins === undefined || record.wins === null ? '' : String(record.wins),
      beltAwarded: String(record.beltAwarded ?? record.promotion ?? ''),
      promotionType: String(record.promotionType ?? ''),
      specialAward: String(record.specialAward ?? record.award ?? ''),
    }
  })
  return payloadDigest({ count: canonical.length, rows: canonical })
}

/**
 * Atomic, signature-bound commit. The event is only exposed if the operation
 * still owns a live lease, the event has not been revised by another writer,
 * and the result set still matches the signature the operation was opened for.
 */
export async function commitPublicationBound(input: {
  operationId: string
  expectedUpdatedAt?: string
  resultsSignature?: string
}): Promise<CommitPublicationResult> {
  if (!isSupabaseReady()) return { available: false, committed: false, reason: 'supabase_not_ready' }

  const { data, error } = await supabaseAdmin.rpc('commit_publication_v2', {
    p_operation_id: input.operationId,
    p_expected_updated_at: input.expectedUpdatedAt ?? null,
    p_results_signature: input.resultsSignature ?? null,
  })

  if (error) {
    if (isMissingTable(error)) {
      logger.warn('publication_operations.table_missing', { migration: '060_publication_runtime' })
      return { available: false, committed: false, reason: 'table_missing' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { committed?: boolean; reason?: string }
    | undefined
  return {
    available: true,
    committed: row?.committed === true,
    reason: row?.reason ? String(row.reason) : undefined,
  }
}

/** Binds the exact result signature to an operation before it is committed. */
export async function bindPublicationSignature(input: {
  operationId: string
  resultsSignature: string
}): Promise<{ available: boolean; bound: boolean }> {
  if (!isSupabaseReady()) return { available: false, bound: false }
  const { data, error } = await supabaseAdmin.rpc('bind_publication_signature', {
    p_operation_id: input.operationId,
    p_results_signature: input.resultsSignature,
  })
  if (error) {
    if (isMissingTable(error)) return { available: false, bound: false }
    throw error
  }
  return { available: true, bound: data === true }
}

/**
 * The publication statement reads snake_case fields, so the server-computed
 * artifacts (camelCase, as produced by the event sync) are adapted here.
 */
export interface AthletePublicationOutcome {
  skf_id: string
  achievements: unknown[]
  current_belt: string
}

/**
 * One statement publishes the event AND its athlete outcomes.
 *
 * `p_athlete_updates` is computed server-side from the stored results; the
 * operation's bound signature verifies the exact result revision so a stale or
 * mismatched payload cannot commit.
 */
export async function publishEventResultsAtomically(input: {
  operationId: string
  kind: PublicationKind
  expectedUpdatedAt?: string
  resultsSignature: string
  athleteUpdates: AthletePublicationOutcome[]
}): Promise<{
  available: boolean
  committed: boolean
  athletesUpdated: number
  reason?: string
}> {
  if (!isSupabaseReady()) {
    return { available: false, committed: false, athletesUpdated: 0, reason: 'supabase_not_ready' }
  }

  // v2 is required: it performs source-scoped SQL merge and recomputes belt in SQL.
  // Do not silently fall back to v1 (JS-computed belt / weaker merge guarantees).
  const payload = {
    p_operation_id: input.operationId,
    p_kind: input.kind,
    p_expected_updated_at: input.expectedUpdatedAt ?? null,
    p_results_signature: input.resultsSignature,
    // PostgREST serialises this value; passing a pre-stringified JSON string
    // would arrive as a JSON scalar and break jsonb_array_elements.
    p_athlete_updates: input.athleteUpdates.map((outcome) => ({
      skf_id: outcome.skf_id,
      achievements: outcome.achievements,
      current_belt: outcome.current_belt,
    })),
  }

  const { data, error } = await supabaseAdmin.rpc('publish_event_results_tx_v2', payload)

  if (error) {
    if (isMissingTable(error) || String((error as { code?: unknown }).code) === '42883') {
      logger.error('publication_results_tx_v2.missing_rpc', { migration: '114_c1_c2_publication_integrity' })
      return { available: false, committed: false, athletesUpdated: 0, reason: 'missing_v2_rpc' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { committed?: boolean; reason?: string; athletes_updated?: number }
    | undefined
  return {
    available: true,
    committed: row?.committed === true,
    athletesUpdated: Number(row?.athletes_updated ?? 0) || 0,
    reason: row?.reason ? String(row.reason) : undefined,
  }
}

/**
 * Stamps the applied timestamp once the achievements are publicly visible.
 * Idempotent: a repeated call does not move the timestamp.
 */
export async function setPublicationQualificationApplyState(input: {
  operationId: string
  state: 'complete' | 'pending_recovery' | 'not_applicable'
  error?: string | null
  result?: unknown
}): Promise<{ available: boolean }> {
  if (!isSupabaseReady()) return { available: false }
  const { error } = await supabaseAdmin.rpc('set_publication_qualification_apply_state', {
    p_operation_id: input.operationId,
    p_state: input.state,
    p_error: input.error ?? null,
    p_result: input.result ?? null,
  })
  if (error) {
    if (isMissingTable(error) || String((error as { code?: unknown }).code) === '42883') {
      return { available: false }
    }
    throw error
  }
  return { available: true }
}

export async function completePublication(input: {
  operationId: string
}): Promise<{ available: boolean; completed: boolean; appliedAt: string | null }> {
  if (!isSupabaseReady()) return { available: false, completed: false, appliedAt: null }
  const { data, error } = await supabaseAdmin.rpc('complete_publication_v2', {
    p_operation_id: input.operationId,
  })
  if (error) {
    if (isMissingTable(error)) return { available: false, completed: false, appliedAt: null }
    throw error
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | { completed?: boolean; applied_at?: string }
    | undefined
  if (row?.completed !== true) return { available: true, completed: false, appliedAt: null }
  return { available: true, completed: true, appliedAt: row.applied_at ? String(row.applied_at) : null }
}

/**
 * Atomic commit. The event is only exposed if the operation still owns a live
 * lease, so a stale writer cannot overwrite a newer edit.
 */
export async function commitPublication(input: {
  operationId: string
  expectedUpdatedAt?: string
}): Promise<CommitPublicationResult> {
  if (!isSupabaseReady()) return { available: false, committed: false, reason: 'supabase_not_ready' }

  const { data, error } = await supabaseAdmin.rpc('commit_publication', {
    p_operation_id: input.operationId,
    p_expected_updated_at: input.expectedUpdatedAt ?? null,
  })

  if (error) {
    if (isMissingTable(error)) {
      logger.warn('publication_operations.table_missing', { migration: '059_publication_atomicity' })
      return { available: false, committed: false, reason: 'table_missing' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { committed?: boolean; reason?: string }
    | undefined
  return {
    available: true,
    committed: row?.committed === true,
    reason: row?.reason ? String(row.reason) : undefined,
  }
}

/** Hides results without erasing any earned credit. */
export async function abortPublication(input: {
  operationId: string
  reason: string
}): Promise<{ available: boolean; aborted: boolean; reason?: string }> {
  if (!isSupabaseReady()) return { available: false, aborted: false, reason: 'supabase_not_ready' }

  const { data, error } = await supabaseAdmin.rpc('abort_publication', {
    p_operation_id: input.operationId,
    p_reason: input.reason,
  })

  if (error) {
    if (isMissingTable(error)) {
      return { available: false, aborted: false, reason: 'table_missing' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { aborted?: boolean; reason?: string }
    | undefined
  return {
    available: true,
    aborted: row?.aborted === true,
    reason: row?.reason ? String(row.reason) : undefined,
  }
}

/** Marks expired operations stale. Never publishes anything. */
export async function sweepStalePublications(): Promise<{ available: boolean; marked: number }> {
  if (!isSupabaseReady()) return { available: false, marked: 0 }
  const { data, error } = await supabaseAdmin.rpc('stale_publication_sweep')
  if (error) {
    if (isMissingTable(error)) return { available: false, marked: 0 }
    throw error
  }
  return { available: true, marked: Number(Array.isArray(data) ? data[0] : data ?? 0) || 0 }
}

/**
 * Read-only reconciliation queue. Historical `NULL` rows are listed for review;
 * nothing here ever publishes them.
 */
export async function getPublicationReconciliationQueue(): Promise<{
  available: boolean
  rows: PublicationReconciliationRow[]
}> {
  if (!isSupabaseReady()) return { available: false, rows: [] }
  const { data, error } = await supabaseAdmin.rpc('publication_reconciliation_queue')
  if (error) {
    if (isMissingTable(error)) return { available: false, rows: [] }
    throw error
  }

  const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[]
  return {
    available: true,
    rows: rows.map((row) => ({
      kind: (String(row.kind) === 'event' ? 'event' : 'tournament') as PublicationKind,
      eventId: String(row.event_id ?? ''),
      eventName: String(row.event_name ?? ''),
      isPublished: row.is_published === true,
      isResultsPublished:
        row.is_results_published === null || row.is_results_published === undefined
          ? null
          : row.is_results_published === true,
      resultsCount: Number(row.results_count ?? 0) || 0,
      updatedAt: row.updated_at ? String(row.updated_at) : null,
      staleOperations: Number(row.stale_operations ?? 0) || 0,
    })),
  }
}

export type QualificationRecoveryRow = {
  operationId: string
  kind: PublicationKind
  eventId: string
  eventName: string
  /** Hosting branch of the event. Null/blank is unresolvable to a branch. */
  branch: string | null
  state: 'pending_recovery' | 'complete' | 'not_applicable'
  error: string | null
  committedAt: string | null
  updatedAt: string | null
  actorStaffId: string | null
  actorName: string | null
}

/**
 * Durable discovery of committed publications whose qualification/achievement
 * recovery has not been confirmed. The recovery state is written in the same
 * transaction as the publication commit (migration 127), so a crashed request
 * cannot hide outstanding work.
 */
export async function getQualificationRecoveryQueue(): Promise<{
  available: boolean
  rows: QualificationRecoveryRow[]
}> {
  if (!isSupabaseReady()) return { available: false, rows: [] }
  const { data, error } = await supabaseAdmin.rpc('publication_qualification_recovery_queue')
  if (error) {
    if (isMissingTable(error) || String((error as { code?: unknown }).code) === '42883') {
      return { available: false, rows: [] }
    }
    throw error
  }
  const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[]
  return {
    available: true,
    rows: rows.map((row) => ({
      operationId: String(row.operation_id ?? ''),
      kind: (String(row.kind) === 'tournament' ? 'tournament' : 'event') as PublicationKind,
      eventId: String(row.event_id ?? ''),
      eventName: String(row.event_name ?? ''),
      branch: row.branch ? String(row.branch) : null,
      state: (String(row.qualification_apply_state ?? 'pending_recovery') as
        | 'pending_recovery'
        | 'complete'
        | 'not_applicable'),
      error: row.qualification_apply_error ? String(row.qualification_apply_error) : null,
      committedAt: row.committed_at ? String(row.committed_at) : null,
      updatedAt: row.updated_at ? String(row.updated_at) : null,
      actorStaffId: row.actor_staff_id ? String(row.actor_staff_id) : null,
      actorName: row.actor_name ? String(row.actor_name) : null,
    })),
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Publication state machine (pure)
 * ──────────────────────────────────────────────────────────────────────────── */

export type PublicationState =
  | 'draft'
  | 'in_progress'
  | 'committed'
  | 'aborted'
  | 'stale'

export type PublicationEvent =
  | { type: 'begin' }
  | { type: 'commit' }
  | { type: 'abort' }
  | { type: 'lease_expired' }
  | { type: 'begin_blocked' }
  | { type: 'begin_retry' }

export function publicationTransition(
  state: PublicationState,
  event: PublicationEvent
): PublicationState {
  switch (state) {
    case 'draft':
      return event.type === 'begin' ? 'in_progress' : 'draft'
    case 'in_progress':
      if (event.type === 'commit') return 'committed'
      if (event.type === 'abort') return 'aborted'
      if (event.type === 'lease_expired') return 'stale'
      return 'in_progress'
    case 'stale':
      // A stale operation can only be retried through a fresh begin.
      return event.type === 'begin_retry' ? 'in_progress' : 'stale'
    case 'committed':
    case 'aborted':
      return state
    default:
      return state
  }
}

/** A stale operation never exposes results on its own. */
export function isResultsVisible(state: PublicationState): boolean {
  return state === 'committed'
}