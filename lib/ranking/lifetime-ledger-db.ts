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
import { RANKING_POLICY_VERSION_V3 } from './v3-policy'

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
}

export type LedgerAwardResult =
  | { applied: true; entryId: string; points: number }
  | { applied: false; reason: 'already_recorded' | 'invalid' | 'unavailable'; entryId?: string; existingPoints?: number }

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
    reason: reason === 'source_identity_already_recorded' ? 'already_recorded' : 'invalid',
    entryId: result?.entry_id ? String(result.entry_id) : undefined,
    existingPoints: result?.points === undefined ? undefined : num(result.points),
  }
}

export type LedgerWriteResult =
  | { applied: true; mode: 'correction' | 'reversal'; amount: number }
  | { applied: false; reason: 'no_change' | 'already_reversed' | 'unknown_source' | 'unavailable' }

export async function reverseLedger(input: {
  athleteId: string
  stableSourceId: string
  categoryKey: string
  reason: string
  authorizedBy: string
  amount?: number
}): Promise<LedgerWriteResult> {
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }

  const { data, error } = await supabaseAdmin.rpc('reverse_ranking_entry', {
    p_athlete_id: input.athleteId,
    p_stable_source_id: input.stableSourceId,
    p_category_key: input.categoryKey,
    p_reason: input.reason,
    p_authorized_by: input.authorizedBy,
    p_amount: input.amount ?? null,
  })

  if (error) {
    if (isMissingRpc(error)) return { applied: false, reason: 'unavailable' }
    throw error
  }

  const result = row(data)
  if (bool(result?.reversed)) return { applied: true, mode: 'reversal', amount: num(result?.points) }
  const reason = String(result?.reason ?? '')
  if (reason === 'already_reversed') return { applied: false, reason: 'already_reversed' }
  return { applied: false, reason: 'unknown_source' }
}

export async function correctLedger(input: {
  athleteId: string
  stableSourceId: string
  categoryKey: string
  newPoints: number
  reason: string
  authorizedBy: string
}): Promise<LedgerWriteResult> {
  if (!isSupabaseReady()) return { applied: false, reason: 'unavailable' }

  const { data, error } = await supabaseAdmin.rpc('replace_ranking_entry', {
    p_athlete_id: input.athleteId,
    p_stable_source_id: input.stableSourceId,
    p_category_key: input.categoryKey,
    p_new_points: input.newPoints,
    p_reason: input.reason,
    p_authorized_by: input.authorizedBy,
  })

  if (error) {
    if (isMissingRpc(error)) return { applied: false, reason: 'unavailable' }
    throw error
  }

  const result = row(data)
  if (bool(result?.replaced)) {
    return { applied: true, mode: 'correction', amount: num(result?.delta) }
  }
  return String(result?.reason ?? '') === 'no_change'
    ? { applied: false, reason: 'no_change' }
    : { applied: false, reason: 'unknown_source' }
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
    throw scoreResult.error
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

/** Shadow-mode projection of a v3 summary into durable ledger awards. */
export interface ShadowLedgerProjection {
  stableSourceId: string
  categoryKey: string
  points: number
  contributionType: LedgerAwardInput['contributionType']
  occurredOn: string
  sourceEventId: string | null
}

export interface ApprovedRecognition {
  nominationId: string
  skfId: string
  eventId: string
  participantId: string | null
  category: string
  context: string
  approvedByStaffId: string | null
}

/**
 * Multiple legitimate recipients each earn their own award, so the family's
 * merit is shared across the approved nominations rather than duplicated.
 */
function recognitionShare(totalOutstandingMerit: number, approvedCount: number): number {
  if (approvedCount <= 0) return 0
  return Math.round((totalOutstandingMerit / approvedCount) * 100) / 100
}

export function projectShadowAwards(input: {
  athleteId: string
  skfId?: string
  achievements: Array<Record<string, unknown>>
  /** Authoritative APPROVED nominations. Never a client-supplied status. */
  approvedRecognitions: ApprovedRecognition[]
  summary: {
    qualificationPoints: number
    competitionPoints: number
    examinationPoints: number
    outstandingMeritPoints: number
    developmentPoints: number
  }
}): ShadowLedgerProjection[] {
  const dateFor = (achievement: Record<string, unknown>) => String(achievement.date ?? '1970-01-01')
  const sourceEventId = (achievement: Record<string, unknown>) =>
    String(achievement.sourceEventId ?? '') || null

  const projections: ShadowLedgerProjection[] = []
  const families: Array<{
    key: 'qualificationPoints' | 'competitionPoints' | 'examinationPoints' | 'outstandingMeritPoints' | 'developmentPoints'
    contributionType: LedgerAwardInput['contributionType']
    categoryKey: string
    types: Array<(type: string) => boolean>
  }> = [
    {
      key: 'qualificationPoints',
      contributionType: 'qualification',
      categoryKey: 'qualification',
      types: [(type) => type.includes('belt')],
    },
    {
      key: 'competitionPoints',
      contributionType: 'competition',
      categoryKey: 'competition',
      types: [(type) => type.startsWith('tournament')],
    },
    {
      key: 'examinationPoints',
      contributionType: 'examination',
      categoryKey: 'examination',
      types: [(type) => type.includes('grading') || type.startsWith('exam')],
    },
    {
      key: 'outstandingMeritPoints',
      contributionType: 'recognition',
      categoryKey: 'outstanding',
      // Recognition credit comes only from persisted approved nominations.
      types: [],
    },
    {
      key: 'developmentPoints',
      contributionType: 'development',
      categoryKey: 'development',
      types: [(type) => type.startsWith('camp') || type.startsWith('seminar')],
    },
  ]

  for (const family of families) {
    const matching = input.achievements.filter((achievement) => {
      const type = String(achievement.type ?? '').toLowerCase()
      const state = String(achievement.sourcePublicationState ?? '')
      if (state === 'pending' || state === 'unpublished') return false
      return family.types.some((test) => test(type))
    })

    // Recognition is derived from authoritative approved nominations, so a
    // pending, rejected, duplicated or invalid nomination generates nothing.
    if (family.categoryKey === 'outstanding') {
      const approved = input.approvedRecognitions.filter((nomination) =>
        String(nomination.skfId).toUpperCase()
          === String((input as { skfId?: string }).skfId ?? '').toUpperCase()
      )
      const seenNominations = new Set<string>()
      for (const nomination of approved) {
        if (!nomination.nominationId || seenNominations.has(nomination.nominationId)) continue
        seenNominations.add(nomination.nominationId)
        projections.push({
          stableSourceId: buildLedgerSourceId(
            input.athleteId,
            'recognition',
            nomination.nominationId
          ),
          categoryKey: 'outstanding',
          points: recognitionShare(input.summary.outstandingMeritPoints, approved.length),
          contributionType: 'recognition',
          occurredOn: '1970-01-01',
          sourceEventId: nomination.eventId || null,
        })
      }
      continue
    }

    const points = input.summary[family.key]
    if (matching.length === 0 || points === 0) continue

    const earliest = [...matching].sort((a, b) => dateFor(a).localeCompare(dateFor(b)))[0]
    projections.push({
      stableSourceId: buildLedgerSourceId(input.athleteId, family.categoryKey),
      // Category is per-athlete per contribution family so the identity stays
      // stable and no event can produce a second credit.
      categoryKey: family.categoryKey,
      points,
      contributionType: family.contributionType,
      occurredOn: dateFor(earliest),
      sourceEventId: sourceEventId(earliest),
    })
  }

  return projections
}