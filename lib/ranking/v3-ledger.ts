/**
 * Permanent lifetime ranking accounting engine — local shadow implementation.
 *
 * This module is a pure, versioned ledger model. It defines how authoritative
 * credit and authorized reversal are recorded so that the *structure* can be
 * exercised, tested and stress-tested before any activation decision. The
 * durable tables are prepared in `database/migrations/057_lifetime_ranking_ledger.sql`
 * but this module performs no database I/O.
 *
 * ONE accounting convention is used everywhere:
 *   score = sum of every ledger entry that is still part of the athlete's record,
 *           including negative reversal entries.
 * A reversal NEVER also excludes the original positive entry from the sum:
 * excluding the positive entry AND summing the negative entry would
 * double-subtract and make the ledger unreconcilable.
 */

import {
  RANKING_POLICY_VERSION_V3,
  V3_ACTIVATION,
  lifetimeV3Score,
  type LifetimeRecord,
  type LifetimeScoreSummary,
  type V3ParameterOverrides,
} from './v3-policy'

export type ContributionType =
  | 'qualification'
  | 'competition'
  | 'examination'
  | 'recognition'
  | 'development'
  | 'reversal'

export type LedgerEntryStatus = 'active' | 'reversed'

export interface LedgerEntry {
  /** Ledger entry identity. */
  id: string
  athleteId: string
  /** Policy version that produced the points. A different version never
   * reuses an entry: it records a new version-scoped entry. */
  policyVersion: string
  contributionType: ContributionType
  /** Stable identity of the real-world fact (event + athlete + category). */
  stableSourceId: string
  /** Second-level category discriminator. */
  categoryKey: string
  /** Signed points. Reversals are negative and count exactly once. */
  points: number
  /** Stable identity of the external record, when one exists. */
  sourceEventId?: string
  sourceRecordId?: string
  /** When the achievement occurred (not when it was recorded). */
  occurredOn: string
  recordedAt: string
  recordedBy: string
  entryStatus: LedgerEntryStatus
  /** Reversal linkage, set when this entry is a reversal of `reversalOf`. */
  reversalOfEntryId?: string
  reversedByEntryId?: string
  /** Idempotency key supplied by the writer. */
  idempotencyKey?: string
  /** Human-readable explanation surfaced to administrators. */
  explanation: string
  metadata?: Record<string, unknown>
}

export interface LedgerState {
  policyVersion: string
  entries: LedgerEntry[] /** append-only, chronological */
  /** Authorized historical benchmark records. */
  benchmarks: BenchmarkRecord[]
}

export interface BenchmarkRecord {
  id: string
  policyVersion: string
  label: string
  capturedAt: string
  rows: Array<{ athleteId: string; totalPoints: number; rank: number }>
  note?: string
}

export type LedgerApplyResult =
  | { applied: true; state: LedgerState; entry: LedgerEntry }
  | { applied: false; state: LedgerState; code: LedgerRejectionCode; reason: string; existing?: LedgerEntry }

export type LedgerRejectionCode =
  | 'duplicate_source'
  | 'duplicate_idempotency_key'
  | 'wrong_policy_version'
  | 'non_scoring_source'
  | 'negative_original'
  | 'unknown_reversal_target'

export type LedgerReverseResult =
  | { applied: true; state: LedgerState; entry: LedgerEntry }
  | { applied: false; state: LedgerState; code: LedgerRejectionCode | 'duplicate_reversal' | 'not_reversible'; reason: string }

export const RANKING_FINANCIAL_SOURCES = new Set([
  'fee_payment',
  'fee_balance',
  'shop_redemption',
  'reward_redemption',
  'enrollment',
  'attendance',
  'registration',
])

/** Stable identity of a real-world sporting fact. */
export function buildStableSourceId(
  ...parts: Array<string | number | null | undefined>
): string {
  return parts
    .map((part) => String(part ?? '').trim().toLowerCase())
    .filter(Boolean)
    .join(':')
}

export function createLedgerState(policyVersion = RANKING_POLICY_VERSION_V3): LedgerState {
  return { policyVersion, entries: [], benchmarks: [] }
}

function isReversal(entry: { contributionType: ContributionType }): boolean {
  return entry.contributionType === 'reversal'
}

/**
 * Append an authoritative entry. Idempotent by source identity and by
 * idempotency key; a duplicate positive credit can never be created twice for
 * the same fact under the same policy version.
 */
export type LedgerCandidate = Omit<LedgerEntry, 'entryStatus' | 'reversedByEntryId' | 'id'> & {
  id?: string
}

export function applyLedgerEntry(
  state: LedgerState,
  candidate: LedgerCandidate,
  options: { allowIdempotentReplay?: boolean } = {}
): LedgerApplyResult {
  if (candidate.policyVersion !== state.policyVersion) {
    return {
      applied: false,
      state,
      code: 'wrong_policy_version',
      reason: `Entry targets ${candidate.policyVersion}; ledger is ${state.policyVersion}.`,
    }
  }

  // The idempotency key is the strongest identity a writer can supply: check it
  // first so a retried request is recognised as a replay rather than as an
  // attempt to create a second credit.
  if (candidate.idempotencyKey) {
    const existingByKey = state.entries.find(
      (entry) => entry.idempotencyKey === candidate.idempotencyKey
        && entry.policyVersion === candidate.policyVersion
    )
    if (existingByKey) {
      const same = existingByKey.points === candidate.points
      if (same && (options.allowIdempotentReplay !== false)) {
        return {
          applied: false,
          state,
          code: 'duplicate_idempotency_key',
          reason: 'Identical request already recorded; idempotent replay accepted.',
          existing: existingByKey,
        }
      }
      return {
        applied: false,
        state,
        code: 'duplicate_source',
        reason: 'Idempotency key already used with different credit; use a correction or reversal.',
        existing: existingByKey,
      }
    }
  }

  const sourceKey = `${candidate.stableSourceId}::${candidate.categoryKey}`
  const existingBySource = state.entries.find(
    (entry) => entry.policyVersion === candidate.policyVersion
      && !isReversal(entry)
      && `${entry.stableSourceId}::${entry.categoryKey}` === sourceKey
  )
  if (existingBySource) {
    // An idempotent replay of the identical request is accepted as a no-op so
    // retries cannot double-credit, but a *different* credit for the same fact
    // is rejected: it must go through a correction or reversal.
    const same =
      existingBySource.points === candidate.points
      && existingBySource.contributionType === candidate.contributionType
      && existingBySource.sourceEventId === candidate.sourceEventId
    if (same && (options.allowIdempotentReplay !== false)) {
      return {
        applied: false,
        state,
        code: 'duplicate_source',
        reason: 'Identical credit already recorded; idempotent replay accepted.',
        existing: existingBySource,
      }
    }
    return {
      applied: false,
      state,
      code: 'duplicate_source',
      reason: 'A different credit already exists for this source identity; use a correction or reversal.',
      existing: existingBySource,
    }
  }

  if (
    RANKING_FINANCIAL_SOURCES.has(candidate.categoryKey)
    || RANKING_FINANCIAL_SOURCES.has(candidate.contributionType)
  ) {
    return {
      applied: false,
      state,
      code: 'non_scoring_source',
      reason: 'Financial, reward, enrollment and attendance sources never score.',
    }
  }

  if (!isReversal(candidate) && candidate.points < 0) {
    return {
      applied: false,
      state,
      code: 'negative_original',
      reason: 'Original entries are non-negative. Use an authorized reversal.',
    }
  }

  const entry: LedgerEntry = {
    ...candidate,
    id: candidate.id ?? `le_${candidate.athleteId}_${candidate.stableSourceId}_${candidate.categoryKey}`,
    entryStatus: 'active',
    reversedByEntryId: undefined,
  }

  return {
    applied: true,
    state: { ...state, entries: [...state.entries, entry] },
    entry,
  }
}

export interface ReverseRequest {
  /** Either the ledger entry id, or the source identity + category. */
  entryId?: string
  stableSourceId?: string
  categoryKey?: string
  /** Shorter of full amount or a partial amount > 0 and <= original points. */
  amount?: number
  reason: string
  authorizedBy: string
  occurredOn: string
  recordedAt?: string
  idempotencyKey?: string
  stableSourceIdOfReversal?: string
}

/**
 * Authorized reversal. Appends a NEGATIVE entry and marks the original
 * `reversed`. The positive entry stays in the ledger and stays in the sum, so
 * the two entries cancel exactly once. A repeated reversal of the same source
 * is rejected.
 */
export function reverseLedgerEntry(
  state: LedgerState,
  request: ReverseRequest
): LedgerReverseResult {
  const target = request.entryId
    ? state.entries.find((entry) => entry.id === request.entryId)
    : state.entries.find((entry) =>
        !isReversal(entry)
        && entry.stableSourceId === request.stableSourceId
        && entry.categoryKey === (request.categoryKey ?? ''))

  if (!target) {
    return {
      applied: false,
      state,
      code: 'unknown_reversal_target',
      reason: 'No active ledger entry matches the reversal target.',
    }
  }

  if (isReversal(target)) {
    return {
      applied: false,
      state,
      code: 'not_reversible',
      reason: 'A reversal entry cannot itself be reversed here; correct it directly with authorization.',
    }
  }

  const alreadyReversed = state.entries.some(
    (entry) => isReversal(entry) && entry.reversalOfEntryId === target.id
  )
  if (alreadyReversed) {
    return {
      applied: false,
      state,
      code: 'duplicate_reversal',
      reason: 'This source has already been reversed.',
    }
  }

  const amount = request.amount ?? target.points
  if (amount <= 0 || amount > target.points) {
    return {
      applied: false,
      state,
      code: 'unknown_reversal_target',
      reason: 'Reversal amount must be positive and no larger than the original credit.',
    }
  }

  const entry: LedgerEntry = {
    id: `rl_${target.id}_${request.occurredOn}`,
    athleteId: target.athleteId,
    policyVersion: target.policyVersion,
    contributionType: 'reversal',
    stableSourceId: request.stableSourceIdOfReversal ?? `reversal:${target.stableSourceId}`,
    categoryKey: target.categoryKey,
    points: -amount,
    sourceEventId: target.sourceEventId,
    sourceRecordId: target.id,
    occurredOn: request.occurredOn,
    recordedAt: request.recordedAt ?? new Date().toISOString(),
    recordedBy: request.authorizedBy,
    entryStatus: 'active',
    reversalOfEntryId: target.id,
    idempotencyKey: request.idempotencyKey,
    explanation: `Authorized reversal of ${target.stableSourceId}: ${request.reason}`,
  }

  const entries = state.entries.map((candidate) =>
    candidate.id === target.id
      ? { ...candidate, entryStatus: 'reversed' as LedgerEntryStatus, reversedByEntryId: entry.id }
      : candidate
  )
  entries.push(entry)

  return { applied: true, state: { ...state, entries }, entry }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Score reconstruction
 * ──────────────────────────────────────────────────────────────────────────── */

export interface LedgerScore {
  athleteId: string
  policyVersion: string
  totalPoints: number
  byContributionType: Record<ContributionType, number>
  activeEntryIds: string[]
  reversedEntryIds: string[]
  explanation: Array<{ id: string; sourceId: string; contributionType: ContributionType; points: number; reason: string }>
}

export function computeLedgerScore(state: LedgerState, athleteId: string): LedgerScore {
  const relevant = state.entries.filter((entry) => entry.athleteId === athleteId)
  const byContributionType: Record<ContributionType, number> = {
    qualification: 0,
    competition: 0,
    examination: 0,
    recognition: 0,
    development: 0,
    reversal: 0,
  }

  for (const entry of relevant) {
    byContributionType[entry.contributionType] += entry.points
  }

  const total = relevant.reduce((sum, entry) => sum + entry.points, 0)

  return {
    athleteId,
    policyVersion: state.policyVersion,
    totalPoints: Math.round(total * 100) / 100,
    byContributionType,
    activeEntryIds: relevant.filter((entry) => entry.entryStatus === 'active').map((entry) => entry.id).sort(),
    reversedEntryIds: relevant.filter((entry) => entry.entryStatus === 'reversed').map((entry) => entry.id).sort(),
    explanation: relevant.map((entry) => ({
      id: entry.id,
      sourceId: entry.stableSourceId,
      contributionType: entry.contributionType,
      points: entry.points,
      reason: entry.explanation,
    })),
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Shadow comparison against the legacy ranking
 * ──────────────────────────────────────────────────────────────────────────── */

export interface ShadowComparisonRow {
  athleteId: string
  skfId?: string
  athleteName?: string
  legacyTotalPoints: number
  shadowTotalPoints: number
  legacyRank: number
  shadowRank: number
  rankMovement: number
  divergence: number
  divergenceFlag: 'none' | 'notable' | 'major'
}

export interface ShadowComparison {
  policyVersion: string
  activation: typeof V3_ACTIVATION
  rows: ShadowComparisonRow[]
  topCorrelationNote: string
}

/**
 * Compare orderings, not the values themselves. Correlation with the old
 * ranking is NOT a success metric: the policy is designed to correct the old
 * ranking's known weaknesses, so a high correlation would be a warning.
 */
export function buildShadowComparison(input: {
  legacy: Array<{ athleteId: string; skfId?: string; athleteName?: string; totalPoints: number }>
  shadow: Array<{ athleteId: string; totalPoints: number }>
  policyVersion?: string
  divergenceThresholds?: { notable: number; major: number }
}): ShadowComparison {
  const thresholds = input.divergenceThresholds ?? { notable: 500, major: 2000 }
  const legacySorted = [...input.legacy].sort((a, b) => b.totalPoints - a.totalPoints)
  const shadowSorted = [...input.shadow].sort((a, b) => b.totalPoints - a.totalPoints)

  const legacyRank = new Map(legacySorted.map((row, index) => [row.athleteId, index + 1]))
  const shadowRank = new Map(shadowSorted.map((row, index) => [row.athleteId, index + 1]))
  const legacyPoints = new Map(legacySorted.map((row) => [row.athleteId, row.totalPoints]))
  const shadowPoints = new Map(shadowSorted.map((row) => [row.athleteId, row.totalPoints]))

  const athleteIds = [...new Set([...legacyRank.keys(), ...shadowRank.keys()])].sort()

  const rows = athleteIds.map((athleteId) => {
    const legacyTotalPoints = legacyPoints.get(athleteId) ?? 0
    const shadowTotalPoints = shadowPoints.get(athleteId) ?? 0
    const legacyRankValue = legacyRank.get(athleteId) ?? athleteIds.length
    const shadowRankValue = shadowRank.get(athleteId) ?? athleteIds.length
    const divergence = shadowTotalPoints - legacyTotalPoints
    const divergenceFlag: ShadowComparisonRow['divergenceFlag'] =
      Math.abs(divergence) >= thresholds.major
        ? 'major'
        : Math.abs(divergence) >= thresholds.notable
          ? 'notable'
          : 'none'

    return {
      athleteId,
      skfId: input.legacy.find((row) => row.athleteId === athleteId)?.skfId,
      athleteName: input.legacy.find((row) => row.athleteId === athleteId)?.athleteName,
      legacyTotalPoints,
      shadowTotalPoints,
      legacyRank: legacyRankValue,
      shadowRank: shadowRankValue,
      rankMovement: legacyRankValue - shadowRankValue,
      divergence,
      divergenceFlag,
    }
  })

  return {
    policyVersion: input.policyVersion ?? RANKING_POLICY_VERSION_V3,
    activation: V3_ACTIVATION,
    rows,
    topCorrelationNote:
      'Ordering movement is reported on purpose. Correlation with the legacy ranking is not the success metric.',
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Score derivation used by the ledger (single source of truth)
 * ──────────────────────────────────────────────────────────────────────────── */

export function computeLifetimeSummary(
  records: LifetimeRecord[],
  options: {
    overrides?: V3ParameterOverrides
    identity?: { athleteId?: string; athleteName?: string; skfId?: string }
  } = {}
): LifetimeScoreSummary {
  return lifetimeV3Score(records, options)
}

export function captureBenchmark(
  state: LedgerState,
  label: string,
  scores: Map<string, number>,
  note?: string
): LedgerState {
  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const record: BenchmarkRecord = {
    id: `bm_${state.policyVersion}_${state.benchmarks.length + 1}`,
    policyVersion: state.policyVersion,
    label,
    capturedAt: new Date().toISOString(),
    rows: sorted.map(([athleteId, totalPoints], index) => ({ athleteId, totalPoints, rank: index + 1 })),
    note,
  }
  return { ...state, benchmarks: [...state.benchmarks, record] }
}