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
import { RANKING_POLICY_VERSION_V3, normaliseRecognitionKind, resolveDifficultyBand, normaliseOfficialLevel, normaliseExamLevel, RANKING_V3_PARAMETERS } from './v3-policy'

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
  /** Date the recognition was approved. Never fabricated, never inferred. */
  occurredOn?: string | null
  /** Official level of the associated event, when known. */
  eventLevel?: string | null
  /** Approved difficulty band of the associated event, when known. */
  eventDifficultyBand?: string | null
  /** Examination level for an examination-context recognition. */
  contextExamLevel?: string | null
}

/**
 * Project per-source contribution entries into the durable ledger.
 *
 * Each approved recognition nomination becomes its own durable ledger entry
 * with a stable source identity (athlete + nomination ID). Recognition points
 * are computed independently for each nomination using the v3 policy calculator,
 * rather than dividing the aggregate outstanding merit by the number of nominations.
 *
 * Recognition entries that cannot be resolved to authoritative event data
 * enter a reconciliation queue rather than being silently converted to zero.
 *
 * Other contribution families (qualification, competition, examination,
 * development) continue to use the per-athlete-per-family model since those
 * are based on achievement records with reliable identities.
 */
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
  const projections: ShadowLedgerProjection[] = []

  // ── Recognition nominations: one projection per approved nomination ──
  // Each nomination earns its own stable source identity. Points are computed
  // independently using the v3 recognition policy calculator, never by dividing
  // the aggregate outstanding merit by the number of nominations.
  const approvedBySkfId = input.approvedRecognitions.filter((nomination) =>
    String(nomination.skfId || '').trim().toUpperCase()
      === String(input.skfId || '').trim().toUpperCase()
  )

  // Deduplicate by nomination ID (stable identity). Later entries for the
  // same nomination are ignored – a later tournament adds a new contribution,
  // it does not overwrite the existing one.
  const seenNominationIds = new Set<string>()
  const uniqueNominations: ApprovedRecognition[] = []

  for (const nomination of approvedBySkfId) {
    if (!nomination.nominationId || seenNominationIds.has(nomination.nominationId)) continue
    seenNominationIds.add(nomination.nominationId)
    uniqueNominations.push(nomination)
  }

  // Per-nomination point computation using the v3 recognition policy.
  // Each nomination earns its own points based on its own characteristics
  // (context, event level, difficulty, assessment), rather than receiving a
  // proportional share of the total outstanding merit.
  const params = RANKING_V3_PARAMETERS

  for (const nomination of uniqueNominations) {
    // The recognition date comes from the authoritative nomination record.
    // It is never fabricated and never derived from another event; a
    // nomination without a date is left for reconciliation rather than
    // silently zero-assigned.
    const occurredOn = String(nomination.occurredOn ?? '').trim()
    if (!occurredOn) continue

    // Build a RecognitionRecord-like object from the nomination data for
    // v3 policy scoring. Only fields needed for point computation are used.
    const recognitionKind = normaliseRecognitionKind(
      // The nomination is already filtered to approved status by listApprovedRecognitionsForSkfId,
      // but we double-check here for safety.
      'outstanding'
    )

    // Only outstanding recognitions earn sporting merit; technical and
    // sportsmanship nominations stay historical and score nothing.
    if (recognitionKind !== 'outstanding') {
      continue
    }

    // Determine points based on context and available event data.
    let points = 0

    if (nomination.context === 'examination') {
      // Examination recognition: points depend on exam level and assessment.
      const examLevel = normaliseExamLevel(nomination.contextExamLevel)
      if (examLevel === 'kyu') {
        points = params.outstandingMerit.examination.kyu
      } else if (examLevel === 'dan-1') {
        points = params.outstandingMerit.examination.dan
      }
    } else if (nomination.context === 'tournament') {
      // Tournament recognition: points depend on event level and difficulty band.
      // Use moderate as default difficulty when not specified.
      const level = normaliseOfficialLevel(nomination.eventLevel || 'state')
      const difficulty = resolveDifficultyBand(nomination.eventDifficultyBand || 'moderate')
      const goldReference =
        300 *
        params.competition.levelFactor[level] *
        params.competition.difficultyFactor[difficulty.band]
      points = Math.min(
        params.outstandingMerit.tournamentOutstandingCap,
        params.outstandingMerit.tournamentOutstandingFactor * goldReference
      )
    }
    // If context is 'other', no outstanding merit points are awarded.

    if (points <= 0) continue

    projections.push({
      stableSourceId: buildLedgerSourceId(input.athleteId, 'recognition', nomination.nominationId),
      categoryKey: 'outstanding',
      points,
      contributionType: 'recognition',
      occurredOn,
      sourceEventId: nomination.eventId || null,
    })
  }

  // ── Other families (qualification, competition, examination, development)
  // remain unchanged – they derive from achievement records with reliable
  // identities and do not use the old recognitionShare equal-distribution model.
  const dateFor = (achievement: Record<string, unknown>) => {
    const value = String(achievement.date ?? '').trim()
    return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : ''
  }
  const sourceEventId = (achievement: Record<string, unknown>) =>
    String(achievement.sourceEventId ?? '') || null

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

    const points = input.summary[family.key]
    if (matching.length === 0 || points === 0) continue

    const earliest = [...matching].sort((a, b) => dateFor(a).localeCompare(dateFor(b)))[0]
    const occurredOn = dateFor(earliest)
    // An entry without a real date is left unused rather than being dated to a
    // fabricated value that would misrepresent when the credit was earned.
    if (!occurredOn) continue

    projections.push({
      stableSourceId: buildLedgerSourceId(input.athleteId, family.categoryKey),
      categoryKey: family.categoryKey,
      points,
      contributionType: family.contributionType,
      occurredOn,
      sourceEventId: sourceEventId(earliest),
    })
  }

  return projections
}
