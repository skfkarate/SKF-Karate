import { describe, expect, it } from 'vitest'

import { aggregateCartItems } from '@/lib/shop/logic'

describe('aggregateCartItems (R06)', () => {
  it('groups by productId+variantId, not variantId alone', () => {
    // Two different products may legitimately share a variant id (e.g. "M").
    // Aggregating by variantId alone would merge them into one line and charge
    // stock/price against the wrong product.
    const aggregated = aggregateCartItems([
      { productId: 'product-a', variantId: 'shared-v1', quantity: 1 },
      { productId: 'product-b', variantId: 'shared-v1', quantity: 2 },
      { productId: 'product-a', variantId: 'shared-v1', quantity: 1 },
    ])

    expect(aggregated).toHaveLength(2)
    expect(aggregated).toEqual(
      expect.arrayContaining([
        { productId: 'product-a', variantId: 'shared-v1', quantity: 2 },
        { productId: 'product-b', variantId: 'shared-v1', quantity: 2 },
      ]),
    )
  })

  it('still aggregates split lines of the same product+variant', () => {
    const aggregated = aggregateCartItems([
      { productId: 'p1', variantId: 'v1', quantity: 1 },
      { productId: 'p1', variantId: 'v1', quantity: 3 },
    ])
    expect(aggregated).toEqual([{ productId: 'p1', variantId: 'v1', quantity: 4 }])
  })

  it('drops invalid lines', () => {
    const aggregated = aggregateCartItems([
      { productId: '', variantId: 'v1', quantity: 1 },
      { productId: 'p1', variantId: '', quantity: 1 },
      { productId: 'p1', variantId: 'v1', quantity: 0 },
      { productId: 'p1', variantId: 'v1', quantity: -2 },
      { productId: 'p1', variantId: 'v1', quantity: 2.9 },
    ])
    expect(aggregated).toEqual([{ productId: 'p1', variantId: 'v1', quantity: 2 }])
  })
})
