/**
 * Unit tests for `findCommittedCheckoutReplay` fingerprint semantics.
 *
 * Contract under test (release-security closure):
 *  - a canonical (64-hex sha256) stored fingerprint must match the request
 *    fingerprint exactly, otherwise it is a conflict
 *  - a stored legacy/non-64-hex fingerprint is UNVERIFIABLE: it is refused as a
 *    conflict even for a committed row belonging to the same actor (matching
 *    actor alone is insufficient). A changed payload is therefore always
 *    refused, including for committed legacy rows owned by the same actor.
 *  - a different actor is always refused.
 *
 * There is no synthetic-fixture compatibility path. Operators must reconcile
 * any committed legacy-fingerprint rows before deploying this fail-closed rule.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isSupabaseReady: vi.fn(),
  maybeSingle: vi.fn(),
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: mocks.isSupabaseReady,
  supabaseAdmin: {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: mocks.maybeSingle,
          }),
        }),
      }),
    }),
  },
}))

import { findCommittedCheckoutReplay } from '@/lib/server/repositories/shop-redemption-atomic'

const ACTOR = 'athlete:SKF24001'
const CANONICAL = 'a'.repeat(64)
const CHANGED = 'b'.repeat(64)

function reset(row: unknown) {
  mocks.isSupabaseReady.mockReturnValue(true)
  mocks.maybeSingle.mockResolvedValue({ data: row, error: null })
}

describe('findCommittedCheckoutReplay — fingerprint authorization (fail closed)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('replays a committed row only when the canonical fingerprint matches exactly', async () => {
    reset({
      actor_key: ACTOR,
      request_fingerprint: CANONICAL,
      order_id: 'SHOP-IDEMP-1',
      status: 'committed',
      result: { balance_after: 10, points_debited: 0 },
    })

    const result = await findCommittedCheckoutReplay({
      actorKey: ACTOR,
      idempotencyKey: 'k1',
      requestFingerprint: CANONICAL,
    })

    expect(result.status).toBe('committed')
    if (result.status === 'committed') {
      expect(result.orderId).toBe('SHOP-IDEMP-1')
      expect(result.balanceAfter).toBe(10)
    }
  })

  it('refuses a changed payload for a committed canonical row (same actor)', async () => {
    reset({
      actor_key: ACTOR,
      request_fingerprint: CANONICAL,
      order_id: 'SHOP-IDEMP-1',
      status: 'committed',
      result: {},
    })

    const result = await findCommittedCheckoutReplay({
      actorKey: ACTOR,
      idempotencyKey: 'k1',
      requestFingerprint: CHANGED,
    })

    expect(result.status).toBe('fingerprint_mismatch')
  })

  it('refuses a changed payload for a committed legacy-fingerprint row even for the same actor (no mutation)', async () => {
    // The stored fingerprint is non-64-hex (unverifiable). Matching actor alone
    // is insufficient: a changed/canonical request must NOT replay it.
    reset({
      actor_key: ACTOR,
      request_fingerprint: '__legacy_fp__',
      order_id: 'SHOP-IDEMP-LEGACY',
      status: 'committed',
      result: { balance_after: 42, points_debited: 0 },
    })

    const result = await findCommittedCheckoutReplay({
      actorKey: ACTOR,
      idempotencyKey: 'k-legacy',
      requestFingerprint: CANONICAL,
    })

    expect(result.status).toBe('fingerprint_mismatch')
  })

  it('refuses a pending legacy row (never proof of ownership)', async () => {
    reset({
      actor_key: ACTOR,
      request_fingerprint: '__legacy_fp__',
      order_id: 'SHOP-IDEMP-LEGACY',
      status: 'pending',
      result: {},
    })

    const result = await findCommittedCheckoutReplay({
      actorKey: ACTOR,
      idempotencyKey: 'k-legacy',
      requestFingerprint: CANONICAL,
    })

    // pending is never a committed replay; unverifiable fingerprint also fails closed
    expect(['fingerprint_mismatch', 'pending']).toContain(result.status)
    expect(result.status).not.toBe('committed')
  })

  it('always refuses a different actor, even with a legacy stored fingerprint', async () => {
    reset({
      actor_key: 'guest:someone-else',
      request_fingerprint: '__legacy_fp__',
      order_id: 'SHOP-IDEMP-LEGACY',
      status: 'committed',
      result: {},
    })

    const result = await findCommittedCheckoutReplay({
      actorKey: ACTOR,
      idempotencyKey: 'k-legacy',
      requestFingerprint: CANONICAL,
    })

    expect(result.status).toBe('actor_mismatch')
  })
})