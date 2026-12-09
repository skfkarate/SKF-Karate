import { describe, expect, it } from 'vitest'

import {
  STALE_REDEMPTION_MS,
  isRedemptionStale,
  shouldReverseRedemption,
} from '@/lib/server/repositories/shop-redemption-recovery'

const now = Date.parse('2026-12-03T10:00:00.000Z')

describe('shop redemption recovery decisions', () => {
  it('only treats old pending rows as stale', () => {
    expect(
      isRedemptionStale(new Date(now - STALE_REDEMPTION_MS - 1).toISOString(), now)
    ).toBe(true)
    expect(
      isRedemptionStale(new Date(now - STALE_REDEMPTION_MS + 1).toISOString(), now)
    ).toBe(false)
    expect(isRedemptionStale('not-a-date', now)).toBe(false)
    expect(isRedemptionStale(null, now)).toBe(false)
  })

  it('reverses only a stale pending redemption with no order', () => {
    expect(
      shouldReverseRedemption({ status: 'pending', stale: true, orderExists: false })
    ).toBe(true)
    expect(
      shouldReverseRedemption({ status: 'pending', stale: false, orderExists: false })
    ).toBe(false)
    expect(
      shouldReverseRedemption({ status: 'pending', stale: true, orderExists: true })
    ).toBe(false)
    expect(
      shouldReverseRedemption({ status: 'reversing', stale: true, orderExists: false })
    ).toBe(false)
    expect(
      shouldReverseRedemption({ status: 'completed', stale: true, orderExists: false })
    ).toBe(false)
  })
})
