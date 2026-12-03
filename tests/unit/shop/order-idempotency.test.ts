import { describe, expect, it } from 'vitest'

import { shopOrderBodySchema } from '@/src/server/api/validators/shop.validator'

const base = {
  paymentProofBase64: 'data:image/png;base64,AAAA',
  items: [{ productId: 'prd_1', variantId: 'var_1', quantity: 1 }],
}

describe('shop order idempotency key', () => {
  it('accepts an optional client key', () => {
    const parsed = shopOrderBodySchema.parse({ ...base, idempotencyKey: 'checkout-key-123' })
    expect(parsed.idempotencyKey).toBe('checkout-key-123')
  })

  it('still accepts orders without a key', () => {
    expect(shopOrderBodySchema.parse(base).idempotencyKey).toBeUndefined()
  })

  it('rejects a too-short key so replays are not ambiguous', () => {
    expect(() =>
      shopOrderBodySchema.parse({ ...base, idempotencyKey: 'short' })
    ).toThrow()
  })

  it('rejects unknown fields, preserving the strict contract', () => {
    expect(() =>
      shopOrderBodySchema.parse({ ...base, unexpected: true })
    ).toThrow()
  })
})
