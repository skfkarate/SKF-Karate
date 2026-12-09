import { describe, expect, it } from 'vitest'

import {
  ATOMIC_REDEMPTION_RPC_NAME,
  atomicRedemptionContract,
  canUseAtomicRedemption,
  classifyRecoveryRow,
  ensureIdempotencyKey,
  listRowsNeedingReview,
  restorationAllowed,
  type RecoveryRow,
} from '@/lib/server/repositories/shop-redemption-guards'

function row(overrides: Partial<RecoveryRow> = {}): RecoveryRow {
  return {
    orderId: 'ord_1',
    skfId: 'SKF24001',
    points: 100,
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('redemption guard: no debit evidence', () => {
  it('refuses restoration when only a pending intent exists', () => {
    const decision = restorationAllowed(row())
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) {
      expect(decision.code).toBe('no_debit_evidence')
      expect(decision.reason).toContain('not proof of a debit')
      expect(decision.requiresReview).toBe(true)
    }
  })

  it('refuses restoration when evidence confirms but nothing was debited', () => {
    const decision = restorationAllowed(
      row({ debitEvidence: { debitConfirmedAt: '2026-01-01T00:00:01.000Z', pointsDebited: 0 } })
    )
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.code).toBe('no_actual_debit')
  })
})

describe('redemption guard: durable transaction evidence', () => {
  it('allows exactly one restoration with evidence', () => {
    const decision = restorationAllowed(
      row({
        debitEvidence: {
          debitConfirmedAt: '2026-01-01T00:00:01.000Z',
          pointsDebited: 100,
          balanceBefore: 400,
          balanceAfter: 300,
          pointsTransactionId: 'txn_1',
        },
      })
    )
    expect(decision.allowed).toBe(true)
    if (decision.allowed) expect(decision.pointsToRestore).toBe(100)
  })

  it('never restores more than was actually taken', () => {
    const decision = restorationAllowed(
      row({ points: 999, debitEvidence: { debitConfirmedAt: 'x', pointsDebited: 120 } })
    )
    if (decision.allowed) expect(decision.pointsToRestore).toBe(120)
  })

  it('blocks restoration when ledger positions contradict the debit', () => {
    const decision = restorationAllowed(
      row({
        debitEvidence: {
          debitConfirmedAt: 'x',
          pointsDebited: 100,
          balanceBefore: 300,
          balanceAfter: 500,
        },
      })
    )
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) expect(decision.code).toBe('no_actual_debit')
  })
})

describe('redemption guard: race with a late order completion', () => {
  it('does not compensate a completed order', () => {
    const decision = restorationAllowed(
      row({ status: 'completed', debitEvidence: { debitConfirmedAt: 'x', pointsDebited: 100 } })
    )
    expect(decision.allowed).toBe(false)
    if (!decision.allowed) {
      expect(decision.code).toBe('order_completed')
      expect(decision.requiresReview).toBe(false)
    }
  })

  it('does not compensate an already reversed row', () => {
    const decision = restorationAllowed(row({ status: 'reversed' }))
    expect(decision.allowed).toBe(false)
  })

  it('keeps a row stuck in reversing for manual review', () => {
    const rows = [row({ status: 'reversing' })]
    expect(listRowsNeedingReview(rows)).toHaveLength(1)
    expect(classifyRecoveryRow(rows[0])).toEqual({
      category: 'needs_review',
      detail: 'No durable debit evidence. A pending intent is not proof of a debit.',
    })
  })
})

describe('redemption guard: idempotency keys', () => {
  it('is deterministic from durable parts of the request', () => {
    const a = ensureIdempotencyKey({ orderId: 'ord_1', skfId: 'SKF1', items: [{ id: 'p1' }] })
    const b = ensureIdempotencyKey({ orderId: 'ord_1', skfId: 'SKF1', items: [{ id: 'p1' }] })
    const c = ensureIdempotencyKey({ orderId: 'ord_2', skfId: 'SKF1', items: [{ id: 'p1' }] })
    expect(a).toEqual(b)
    expect(a.key).not.toBe(c.key)
    expect(a.derived).toBe(true)
    expect(a.key.startsWith('legacy_no_idempotency_key_')).toBe(true)
  })

  it('prefers a client-supplied key', () => {
    const result = ensureIdempotencyKey({ idempotencyKey: 'client-key', orderId: 'ord_1' })
    expect(result).toEqual({ key: 'client-key', derived: false })
  })
})

describe('redemption guard: atomic path is advertised as unavailable', () => {
  it('does not claim an atomic RPC that does not exist', () => {
    expect(canUseAtomicRedemption()).toBe(false)
    expect(atomicRedemptionContract()).toContain(ATOMIC_REDEMPTION_RPC_NAME)
    expect(atomicRedemptionContract()).toContain('intentionally not used')
  })
})

describe('redemption guard: manual review queue', () => {
  it('collects rows without durable evidence and mid-reversal rows', () => {
    const rows: RecoveryRow[] = [
      row({ orderId: 'a' }),
      row({ orderId: 'b', status: 'reversing' }),
      row({ orderId: 'c', status: 'completed' }),
      row({ orderId: 'd', status: 'failed' }),
      row({
        orderId: 'e',
        status: 'pending',
        debitEvidence: { debitConfirmedAt: 'x', pointsDebited: 50, balanceBefore: 100, balanceAfter: 50 },
      }),
    ]
    const review = listRowsNeedingReview(rows)
    expect(review.map((row) => row.orderId)).toEqual(['a', 'b'])
  })
})