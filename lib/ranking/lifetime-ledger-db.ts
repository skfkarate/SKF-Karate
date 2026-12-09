/**
 * Durable lifetime ranking ledger operations (shadow mode).
 *
 * Wraps the RPCs from migration 062. Nothing here activates a policy: every
 * write is scoped to `v3-shadow-candidate`, the API only exposes it to
 * authorized staff, and no live comparator reads these entries.
 *
 * Identity: `(athlete_id, stable_source_id, category_key)` — stable across
 * policy versions. A policy change re-scores through a CORRECTION (a delta
 * entry), never by awarding the same achievement a second time.
 */

import { randomUUID } from 'node:crypto'

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'
import { RANKING_POLICY_VERSION_V3, type V3Contribution } from './v3-policy'

export const LEDGER_RPC_MISSING = 'ledger_rpc_missing'

export type LedgerAvailability = { available: boolean; reason?: string }

function isMissingRpc(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code || '')
  const message = String((error as { message?: unknown })?.message || '')
  return code === '42883' || code === 'PGRST202' || /function .*ranking_entry/i.test(message)
}

function row(data: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(data)) return data[0] as Record<string, unknown> | undefined
  return (data as Record<string, unknown> | null) ?? undefined
}

function bool(value: unknown): boolean {
  return value === true || value === 't' || value === 'true'
}

function num(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Stable sporting source identity. Never derived from a timestamp or policy. */
export function buildLedgerSourceId(...parts: Array<string | number | null | undefined>): string {
  return parts
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(':')
}

export interface LedgerAwardInput {
  athleteId: string
  stableSourceId: string
  categoryKey: string
  points: number
  contributionType: 'qualification' | 'competition' | 'examination' | 'recognition' | 'development'
  sourceEventId?: string | null
  sourceRecordId?: string | null
  occurredOn: string
  recordedBy: string
  explanation?: string
  idempotencyKey?: string
  /** Approval reference for recognition credit; never client-supplied. */
  approvalReference?: string | null
  /** Revision of the authoritative source fact at scoring time. */
  sourceRevision?: string | null
}

export type LedgerAwardResult =
  | { applied: true; entryId: string; points: number }
  | { applied: false; reason: 'already_recorded' | 'already_reversed' | 'invalid' | 'unavailable'; entryId?: string; existingPoints?: number }

export async function awardLedgerEntry(input: LedgerAwardInput): Promise<LedgerAwardResult> {
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }

  const entryId = `le_${randomUUID().slice(0, 12)}`
  const { data, error } = await supabaseAdmin.rpc('award_ranking_entry', {
    p_entry_id: entryId,
    p_athlete_id: input.athleteId,
    p_stable_source_id: input.stableSourceId,
    p_category_key: input.categoryKey,
    p_points: input.points,
    p_contribution_type: input.contributionType,
    p_policy_version_id: RANKING_POLICY_VERSION_V3,
    p_source_event_id: input.sourceEventId ?? null,
    p_source_record_id: input.sourceRecordId ?? null,
    p_occurred_on: input.occurredOn,
    p_recorded_by: input.recordedBy,
    p_explanation: input.explanation ?? '',
    p_idempotency_key: input.idempotencyKey ?? null,
    p_approval_reference: input.approvalReference ?? null,
    p_source_revision: input.sourceRevision ?? null,
  })

  if (error) {
    if (isMissingRpc(error)) {
      logger.warn('ranking_ledger.rpc_missing', { migration: '062_ranking_ledger_durable' })
      return { applied: false, reason: 'unavailable' }
    }
    throw error
  }

  const result = row(data)
  if (bool(result?.awarded)) {
    return { applied: true, entryId: String(result?.entry_id ?? entryId), points: num(result?.points) }
  }

  const reason = String(result?.reason ?? '')
  return {
    applied: false,
    reason:
      reason === 'source_identity_already_recorded'
        ? 'already_recorded'
        : reason === 'source_identity_already_reversed'
          ? 'already_reversed'
          : 'invalid',
    entryId: result?.entry_id ? String(result.entry_id) : undefined,
    existingPoints: result?.points === undefined ? undefined : num(result.points),
  }
}

export interface LedgerBatchEntry {
  entryId?: string
  stableSourceId: string
  categoryKey: string
  points: number
  contributionType: string
  sourceEventId?: string | null
  sourceRecordId?: string | null
  occurredOn: string
  explanation?: string
  idempotencyKey?: string | null
  approvalReference?: string | null
  sourceRevision?: string | null
}

export interface LedgerBatchResult {
  stableSourceId: string
  categoryKey: string
  applied: boolean
  reason: string
  points: number
}

/**
 * Award a whole projection in one transaction.
 *
 * The per-athlete/per-event cap is allocated inside the database under an
 * advisory lock, so two concurrent publications for the same event cannot both
 * spend the same headroom. The application still decides WHAT is earned; this
 * only serializes the allocation and writes.
 */
export async function awardLedgerEntriesBatch(input: {
  athleteId: string
  entries: LedgerBatchEntry[]
  eventCaps?: Record<string, number>
  recordedBy: string
}): Promise<{ available: boolean; results: LedgerBatchResult[] }> {
  if (!isSupabaseReady()) return { available: false, results: [] }

  const { data, error } = await supabaseAdmin.rpc('award_ranking_entries_batch', {
    p_athlete_id: input.athleteId,
    p_entries: input.entries.map((entry) => ({
      entryId: entry.entryId,
      stableSourceId: entry.stableSourceId,
      categoryKey: entry.categoryKey,
      points: entry.points,
      contributionType: entry.contributionType,
      sourceEventId: entry.sourceEventId ?? null,
      sourceRecordId: entry.sourceRecordId ?? null,
      occurredOn: entry.occurredOn,
      explanation: entry.explanation ?? 'shadow v3 projection',
      idempotencyKey: entry.idempotencyKey ?? null,
      approvalReference: entry.approvalReference ?? null,
      sourceRevision: entry.sourceRevision ?? null,
    })),
    p_event_caps: input.eventCaps ?? {},
    p_recorded_by: input.recordedBy,
  })

  if (error) {
    if (isMissingRpc(error)) {
      logger.warn('ranking_ledger.batch_rpc_missing', { migration: '093_ranking_event_cap_batch' })
      return { available: false, results: [] }
    }
    throw error
  }

  const rows = Array.isArray(data) ? data : data ? [data] : []
  return {
    available: true,
    results: rows.map((item) => {
      const record = item as Record<string, unknown>
      return {
        stableSourceId: String(record.stable_source_id ?? ''),
        categoryKey: String(record.category_key ?? ''),
        applied: bool(record.applied),
        reason: String(record.reason ?? ''),
        points: num(record.points),
      }
    }),
  }
}

export type LedgerWriteResult =
  | { applied: true; mode: 'correction' | 'reversal'; amount: number }
  | {
      applied: false
      reason: 'no_change' | 'already_reversed' | 'unknown_source' | 'nothing_to_reverse' | 'stale_revision' | 'unavailable'
    }

export async function reverseLedger(input: {
  athleteId: string
  stableSourceId: string
  categoryKey: string
  reason: string
  authorizedBy: string
}): Promise<LedgerWriteResult> {
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }

  const { data, error } = await supabaseAdmin.rpc('reverse_ranking_entry', {
    p_athlete_id: input.athleteId,
    p_stable_source_id: input.stableSourceId,
    p_category_key: input.categoryKey,
    p_reason: input.reason,
    p_authorized_by: input.authorizedBy,
  })

  if (error) {
    if (isMissingRpc(error)) return { applied: false, reason: 'unavailable' }
    throw error
  }

  const result = row(data)
  if (bool(result?.reversed)) return { applied: true, mode: 'reversal', amount: num(result?.points) }
  const reason = String(result?.reason ?? '')
  if (reason === 'already_reversed') return { applied: false, reason: 'already_reversed' }
  if (reason === 'nothing_to_reverse') return { applied: false, reason: 'nothing_to_reverse' }
  return { applied: false, reason: 'unknown_source' }
}

export async function correctLedger(input: {
  athleteId: string
  stableSourceId: string
  categoryKey: string
  newPoints: number
  reason: string
  authorizedBy: string
  expectedRevision?: number
  sourceRevision?: string | null
}): Promise<LedgerWriteResult> {
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }

  const { data, error } = await supabaseAdmin.rpc('replace_ranking_entry', {
    p_athlete_id: input.athleteId,
    p_stable_source_id: input.stableSourceId,
    p_category_key: input.categoryKey,
    p_new_points: input.newPoints,
    p_reason: input.reason,
    p_authorized_by: input.authorizedBy,
    p_expected_revision: input.expectedRevision ?? null,
    p_source_revision: input.sourceRevision ?? null,
  })

  if (error) {
    if (isMissingRpc(error)) return { applied: false, reason: 'unavailable' }
    throw error
  }

  const result = row(data)
  if (bool(result?.replaced)) {
    return { applied: true, mode: 'correction', amount: num(result?.delta) }
  }
  const reason = String(result?.reason ?? '')
  if (reason === 'no_change') return { applied: false, reason: 'no_change' }
  if (reason === 'already_reversed') return { applied: false, reason: 'already_reversed' }
  if (reason === 'stale_revision') return { applied: false, reason: 'stale_revision' }
  return { applied: false, reason: 'unknown_source' }
}

export interface DurableLedgerScore {
  available: boolean
  totalPoints: number
  byContributionType: Record<string, number>
}

const EMPTY_BREAKDOWN = {
  qualification: 0,
  competition: 0,
  examination: 0,
  recognition: 0,
  development: 0,
  reversal: 0,
}

export async function readActiveEventCompetitionTotal(athleteId: string, eventId: string): Promise<{ total: number; sourceIds: string[] }> {
  if (!isSupabaseReady()) return { total: 0, sourceIds: [] }
  const { data, error } = await supabaseAdmin
    .from('ranking_ledger_entries')
    .select('points, stable_source_id')
    .eq('athlete_id', athleteId)
    .eq('source_event_id', eventId)
    .eq('entry_status', 'active')
  if (error) {
    if (isMissingRpc(error)) return { total: 0, sourceIds: [] }
    throw error
  }
  let total = 0
  const sourceIds: string[] = []
  for (const row of (data || []) as Array<{ points?: unknown; stable_source_id?: unknown }>) {
    total += Number(row.points ?? 0)
    const sid = String(row.stable_source_id ?? '').trim()
    if (sid) sourceIds.push(sid)
  }
  return { total, sourceIds }
}

export async function readDurableLedgerScore(athleteId: string): Promise<DurableLedgerScore> {
  if (!isSupabaseReady()) return { available: false, totalPoints: 0, byContributionType: { ...EMPTY_BREAKDOWN } }

  const [scoreResult, breakdownResult] = await Promise.all([
    supabaseAdmin.rpc('ranking_athlete_score', { p_athlete_id: athleteId }),
    supabaseAdmin.rpc('ranking_contribution_breakdown', { p_athlete_id: athleteId }),
  ])

  if (scoreResult.error) {
    if (isMissingRpc(scoreResult.error)) {
      return { available: false, totalPoints: 0, byContributionType: { ...EMPTY_BREAKDOWN } }
    }
    // Genuine durable-ledger retrieval failure must not fabricate a zero score.
    logger.warn('ranking_ledger.read_score_failed', { athleteId, error: scoreResult.error })
    return { available: false, totalPoints: 0, byContributionType: { ...EMPTY_BREAKDOWN } }
  }

  if (breakdownResult.error) {
    if (isMissingRpc(breakdownResult.error)) {
      return { available: false, totalPoints: 0, byContributionType: { ...EMPTY_BREAKDOWN } }
    }
    logger.warn('ranking_ledger.read_breakdown_failed', { athleteId, error: breakdownResult.error })
    return { available: false, totalPoints: 0, byContributionType: { ...EMPTY_BREAKDOWN } }
  }

  const byContributionType: Record<string, number> = { ...EMPTY_BREAKDOWN }
  const rows = (Array.isArray(breakdownResult.data) ? breakdownResult.data : []) as Record<string, unknown>[]
  for (const entry of rows) {
    byContributionType[String(entry.contribution_type ?? '')] = num(entry.points)
  }

  return {
    available: true,
    totalPoints: num(row(scoreResult.data)?.total_points),
    byContributionType,
  }
}

/** Shadow-mode projection of the exact contributions the preview computed. */
export interface ShadowLedgerProjection {
  stableSourceId: string
  categoryKey: string
  points: number
  contributionType: LedgerAwardInput['contributionType']
  occurredOn: string
  sourceEventId: string | null
  sourceRecordId: string | null
  approvalReference: string | null
  sourceRevision: string | null
}

export interface ApprovedRecognition {
  nominationId: string
  skfId: string
  eventId: string
  participantId: string | null
  category: string
  context: string
  approvedByStaffId: string | null
  /** Date the recognition was approved. Never fabricated, never inferred. */
  occurredOn?: string | null
  /** Approval instant recorded as the source revision. */
  approvedAt?: string | null
  /** Official level of the associated event, when known. */
  eventLevel?: string | null
  /** Approved difficulty band of the associated event, when known. */
  eventDifficultyBand?: string | null
  /** Examination level for an examination-context recognition. */
  contextExamLevel?: string | null
  /** Persisted recognition kind; never assumed to be outstanding. */
  recognitionKind?: string | null
}

/**
 * Project the preview's contributions into durable ledger rows.
 *
 * This function deliberately takes the SAME `V3Contribution[]` that the
 * preview returned. It does not re-derive totals from a family summary, so a
 * displayed contribution and its persisted ledger entry can never diverge.
 * Each competition result/category, examination, qualification increment,
 * recognition nomination and development event keeps its own stable source
 * identity.
 */
export function projectShadowAwards(input: {
  athleteId: string
  contributions: V3Contribution[]
}): ShadowLedgerProjection[] {
  const projections: ShadowLedgerProjection[] = []
  const seen = new Set<string>()

  for (const contribution of input.contributions) {
    const occurredOn = String(contribution.occurredOn ?? '').trim()
    // Never fabricate a date; an undated contribution is not persistable.
    if (!/^\d{4}-\d{2}-\d{2}/.test(occurredOn)) continue
    if (!(contribution.points > 0)) continue

    const sourceId = buildLedgerSourceId(input.athleteId, contribution.stableSourceId)
    const identity = `${sourceId}::${contribution.categoryKey}`
    if (seen.has(identity)) continue
    seen.add(identity)

    projections.push({
      stableSourceId: sourceId,
      categoryKey: contribution.categoryKey,
      points: contribution.points,
      contributionType: contribution.contributionType,
      occurredOn: occurredOn.slice(0, 10),
      sourceEventId: contribution.sourceEventId ?? null,
      sourceRecordId: contribution.sourceRecordId ?? null,
      approvalReference: contribution.approvalReference ?? null,
      sourceRevision: contribution.sourceRevision ?? null,
    })
  }

  return projections
}
