/**
 * Shop redemption safety guards.
 *
 * Wave-02 records redemption intent before points are deducted. A pending
 * record alone is NOT proof that a debit happened: a failed request, a
 * validation error or a crash before the points write all leave a pending row
 * with zero points taken. Restoring against such a row would mint points that
 * were never spent.
 *
 * These helpers define the rules that must hold before any restoration, and a
 * pure classification used by the manual review queue.
 */

import { createHash } from 'node:crypto'

export interface DebitEvidence {
  /** Set only after the points write was confirmed to have succeeded. */
  debitConfirmedAt?: string | null
  /** Points ledger position before the debit. */
  balanceBefore?: number | null
  /** Points ledger position after the debit. */
  balanceAfter?: number | null
  pointsDebited?: number | null
  /** External points transaction id, when the ledger produces one. */
  pointsTransactionId?: string | null
}

export interface RecoveryRow {
  orderId: string
  skfId: string
  points: number
  status: 'pending' | 'completed' | 'reversing' | 'reversed' | 'failed'
  createdAt: string
  debitEvidence?: DebitEvidence
}

export type RestorationDecision =
  | { allowed: true; pointsToRestore: number }
  | { allowed: false; code: 'no_debit_evidence' | 'no_actual_debit' | 'order_completed' | 'not_reversible'; reason: string; requiresReview: boolean }

/**
 * Restoration is impossible when no actual debit occurred. Without durable
 * transaction evidence the row is sent to manual review instead.
 */
export function restorationAllowed(row: RecoveryRow): RestorationDecision {
  if (row.status === 'reversed' || row.status === 'failed') {
    return {
      allowed: false,
      code: 'not_reversible',
      reason: `Row is already ${row.status}.`,
      // A closed row needs no automated action: a `failed` row is already an
      // operator's manual review record.
      requiresReview: false,
    }
  }

  if (row.status === 'completed') {
    return {
      allowed: false,
      code: 'order_completed',
      reason: 'The order completed, so compensation is not required.',
      requiresReview: false,
    }
  }

  const evidence = row.debitEvidence
  const confirmed = Boolean(evidence?.debitConfirmedAt)
  const debited = Number(evidence?.pointsDebited ?? 0)

  if (!confirmed) {
    return {
      allowed: false,
      code: 'no_debit_evidence',
      reason: 'No durable debit evidence. A pending intent is not proof of a debit.',
      requiresReview: true,
    }
  }

  if (!Number.isFinite(debited) || debited <= 0) {
    return {
      allowed: false,
      code: 'no_actual_debit',
      reason: 'No points were actually debited.',
      requiresReview: true,
    }
  }

  // Never restore more than was actually taken.
  const pointsToRestore = Math.min(debited, Math.max(0, row.points))
  if (pointsToRestore <= 0) {
    return {
      allowed: false,
      code: 'no_actual_debit',
      reason: 'Calculated restoration amount is zero.',
      requiresReview: false,
    }
  }

  // A ledger position contradicting the recorded debit blocks restoration.
  if (
    evidence?.balanceBefore !== null
    && evidence?.balanceBefore !== undefined
    && evidence?.balanceAfter !== null
    && evidence?.balanceAfter !== undefined
    && evidence.balanceAfter > evidence.balanceBefore
  ) {
    return {
      allowed: false,
      code: 'no_actual_debit',
      reason: 'Ledger positions contradict the recorded debit.',
      requiresReview: true,
    }
  }

  return { allowed: true, pointsToRestore }
}

/** Rows an operator must look at before any automated compensation runs. */
export function listRowsNeedingReview(rows: RecoveryRow[]): RecoveryRow[] {
  return rows.filter((row) => {
    const decision = restorationAllowed(row)
    return decision.allowed === false && (decision.requiresReview || row.status === 'reversing')
  })
}

/** Machine-readable classification used by the admin review screen. */
export function classifyRecoveryRow(row: RecoveryRow): {
  category: 'clean' | 'needs_review' | 'compensated' | 'completed'
  detail: string
} {
  const decision = restorationAllowed(row)
  if (decision.allowed) {
    return { category: row.status === 'pending' ? 'clean' : 'compensated', detail: 'Safe to compensate.' }
  }
  if (row.status === 'completed') return { category: 'completed', detail: decision.reason }
  if (row.status === 'reversed') return { category: 'compensated', detail: decision.reason }
  return { category: 'needs_review', detail: decision.reason }
}

/**
 * First-party clients must supply an idempotency key so a retried order cannot
 * deduct points twice. When a caller omits one, the server derives a stable key
 * from durable parts of the request, and the derived path is flagged so the gap
 * is visible instead of silent.
 */
export function ensureIdempotencyKey(input: {
  idempotencyKey?: string | null
  orderId?: string | null
  skfId?: string | null
  items?: unknown
}): { key: string; derived: boolean } {
  const supplied = String(input.idempotencyKey || '').trim()
  if (supplied) return { key: supplied, derived: false }

  const material = JSON.stringify({
    orderId: String(input.orderId || ''),
    skfId: String(input.skfId || ''),
    items: input.items ?? [],
  })
  const digest = createHash('sha256').update(material).digest('hex').slice(0, 32)
  // `legacy_no_idempotency_key` marks behaviour that a real client must replace.
  return { key: `legacy_no_idempotency_key_${digest}`, derived: true }
}

/**
 * Contract for the preferred atomic path: debit and order creation inside one
 * database transaction. No RPC exists yet, so this is advertised as unavailable
 * rather than simulated. Flipping it to `true` without a real RPC would silently
 * reintroduce an unsafe financial path.
 */
export const ATOMIC_REDEMPTION_RPC_NAME = 'redeem_points_and_create_order'

export function canUseAtomicRedemption(): boolean {
  // Deliberately false: the RPC does not exist in the schema yet. Adding it
  // requires migration work and a staging test, not a feature flag.
  return false
}

export function atomicRedemptionContract(): string {
  return [
    'Atomic redemption requires a single database function that',
    '(1) verifies the reward balance,',
    '(2) inserts the order rows,',
    '(3) writes the points ledger entries, and',
    '(4) commits — or rolls all three back. No RPC of that shape exists yet,',
    `so \`${ATOMIC_REDEMPTION_RPC_NAME}\` is intentionally not used.`,
  ].join(' ')
}