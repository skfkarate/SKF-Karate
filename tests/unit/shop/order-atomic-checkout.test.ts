/**
 * Application-route test for atomic shop checkout.
 *
 * Drives the real POST handler with the repository layer mocked, so the
 * checkout mode, the refusal paths and the legacy fallback are asserted on the
 * route rather than on a helper.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  redeemAndPlaceOrder: vi.fn(),
  reverseRedemption: vi.fn(),
  getShopOrderById: vi.fn(),
  placeShopOrder: vi.fn(),
  getProducts: vi.fn(),
  getAthleteBySkfIdLive: vi.fn(),
  redeemPoints: vi.fn(),
  restoreRedeemedPoints: vi.fn(),
  beginRedemptionRecovery: vi.fn(),
  completeRedemptionRecovery: vi.fn(),
  claimRedemptionReversal: vi.fn(),
  markRedemptionReversed: vi.fn(),
  markRedemptionFailed: vi.fn(),
  getRedemptionRecovery: vi.fn(),
  reconcileStaleShopRedemptions: vi.fn(),
}))

vi.mock('@/lib/server/repositories/shop-redemption-atomic', () => ({
  redeemAndPlaceOrder: mocks.redeemAndPlaceOrder,
  reverseRedemption: mocks.reverseRedemption,
}))

vi.mock('@/lib/server/repositories/shop-redemption-recovery', () => ({
  beginRedemptionRecovery: mocks.beginRedemptionRecovery,
  completeRedemptionRecovery: mocks.completeRedemptionRecovery,
  claimRedemptionReversal: mocks.claimRedemptionReversal,
  markRedemptionReversed: mocks.markRedemptionReversed,
  markRedemptionFailed: mocks.markRedemptionFailed,
  getRedemptionRecovery: mocks.getRedemptionRecovery,
  reconcileStaleShopRedemptions: mocks.reconcileStaleShopRedemptions,
  isRedemptionStale: vi.fn(() => false),
  shouldReverseRedemption: vi.fn(() => false),
}))

vi.mock('@/lib/points/pointsService', () => ({
  redeemPoints: mocks.redeemPoints,
  restoreRedeemedPoints: mocks.restoreRedeemedPoints,
  awardPoints: vi.fn(),
}))

vi.mock('@/lib/server/repositories/shop', () => ({
  getProducts: mocks.getProducts,
  getShopOrderById: mocks.getShopOrderById,
  placeShopOrder: mocks.placeShopOrder,
  updateShopOrderStatus: vi.fn(),
  upsertProduct: vi.fn(),
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: mocks.getAthleteBySkfIdLive,
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: {
    roles: ['admin', 'instructor', 'fee_manager'],
    recordPaidSourcePayment: vi.fn(async () => ({ skipped: false })),
  },
}))

vi.mock('@/src/server/services/telegram.service', () => ({
  sendTelegramMessage: vi.fn(async () => ({ ok: true })),
  hasTelegramChannel: vi.fn(() => false),
}))
vi.mock('@/src/server/services/feetrack-push.service', () => ({ sendFeeTrackPushNotification: vi.fn(async () => undefined) }))

vi.mock('@/lib/server/auth/portal', () => ({
  getPortalSession: vi.fn(() => ({ skfId: 'SKF24001' })),
  getPortalToken: vi.fn(() => 'signed-token'),
  COOKIE_NAME: 'skf_portal_token',
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}))

const ORDER_ID = 'SHOP-IDEMP-AAAA'

function athleteRequest(
  items: Array<{ productId: string; variantId: string; quantity: number }>,
  options: { pointsUsed?: number; idempotencyKey?: string } = {}
) {
  const signedToken = 'synthetic-portal-token'
  return new Request('http://localhost/api/shop/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `skf_portal_token=${signedToken}`,
    },
    body: JSON.stringify({
      paymentProofBase64: 'c3ludGhldGlj',
      items,
      pointsUsed: options.pointsUsed ?? 0,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  })
}

function productRows() {
  return [
    {
      id: 'p_1',
      name: 'Synthetic Gloves',
      category: 'gear',
      price: 400,
      stock: 10,
      is_public: true,
      variants: [{ id: 'v_default', size: 'M', stock: 10 }],
    },
  ]
}

describe('POST /api/shop/orders — atomic checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getProducts.mockResolvedValue(productRows())
    mocks.getAthleteBySkfIdLive.mockResolvedValue({
      id: 'ath_1',
      skfId: 'SKF24001',
      firstName: 'Test',
      lastName: 'Athlete',
      phone: '+919999999999',
      branchName: 'Herohalli',
      currentBelt: 'blue',
    })
    mocks.reconcileStaleShopRedemptions.mockResolvedValue({ scanned: 0 })
    mocks.getRedemptionRecovery.mockResolvedValue(null)
    mocks.beginRedemptionRecovery.mockResolvedValue(true)
    mocks.completeRedemptionRecovery.mockResolvedValue(undefined)
    mocks.claimRedemptionReversal.mockResolvedValue(true)
    mocks.markRedemptionReversed.mockResolvedValue(undefined)
    mocks.markRedemptionFailed.mockResolvedValue(undefined)
    mocks.redeemPoints.mockResolvedValue({ success: true, balance: 0 })
    mocks.restoreRedeemedPoints.mockResolvedValue({ success: true })
    mocks.getShopOrderById.mockResolvedValue({ orderId: ORDER_ID, customerType: 'athlete', status: 'processing' })
    mocks.placeShopOrder.mockResolvedValue({ orderId: ORDER_ID, customerType: 'athlete', status: 'processing' })
    mocks.reverseRedemption.mockResolvedValue({ available: true, reversed: true, pointsRestored: 200 })
  })

  it('places the order and the debit in one call and reports the atomic mode', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({
      mode: 'atomic',
      placed: true,
      replayed: false,
      balanceAfter: 300,
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 }))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.success).toBe(true)
    expect(payload.checkoutMode).toBe('atomic')
    // The debit and the order were one statement: no separate redemption call.
    expect(mocks.redeemAndPlaceOrder).toHaveBeenCalledTimes(1)
    expect(mocks.redeemPoints).not.toHaveBeenCalled()
    expect(mocks.placeShopOrder).not.toHaveBeenCalled()
    expect(mocks.beginRedemptionRecovery).not.toHaveBeenCalled()
  })

  it('refuses an insufficient balance without writing anything', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({ mode: 'atomic', placed: false, reason: 'insufficient_points' })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 }))
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.success).toBe(false)
    expect(mocks.placeShopOrder).not.toHaveBeenCalled()
    expect(mocks.redeemPoints).not.toHaveBeenCalled()
    expect(mocks.restoreRedeemedPoints).not.toHaveBeenCalled()
  })

  it('replays an existing idempotency key without a second debit', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({
      mode: 'atomic',
      placed: true,
      replayed: true,
      balanceAfter: 300,
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 }))

    expect(response.status).toBe(200)
    expect(mocks.redeemAndPlaceOrder).toHaveBeenCalledTimes(1)
    expect(mocks.redeemPoints).not.toHaveBeenCalled()
  })

  it('fails closed instead of falling back when the atomic RPC is missing', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({ mode: 'unavailable', reason: 'missing_rpc' })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 }))
    const payload = await response.json()

    // No silent multi-step fallback for a checkout that claims atomicity.
    expect(response.status).toBe(503)
    expect(payload.success).toBe(false)
    expect(mocks.placeShopOrder).not.toHaveBeenCalled()
    expect(mocks.redeemPoints).not.toHaveBeenCalled()
    expect(mocks.beginRedemptionRecovery).not.toHaveBeenCalled()
  })

  it('refuses an oversell without writing any order or debit', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({
      mode: 'atomic',
      placed: false,
      reason: 'insufficient_stock',
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 }))
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload.success).toBe(false)
    expect(mocks.placeShopOrder).not.toHaveBeenCalled()
    expect(mocks.redeemPoints).not.toHaveBeenCalled()
  })

  it('refuses a tampered client price instead of trusting it', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({
      mode: 'atomic',
      placed: false,
      reason: 'price_mismatch',
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 0 }))

    expect(response.status).toBe(400)
    expect(mocks.placeShopOrder).not.toHaveBeenCalled()
  })

  it('never restores points when no debit actually occurred', async () => {
    mocks.redeemAndPlaceOrder.mockResolvedValue({ mode: 'atomic', placed: false, reason: 'no_debit_evidence' })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 }))

    expect(response.status).toBe(400)
    expect(mocks.restoreRedeemedPoints).not.toHaveBeenCalled()
    expect(mocks.reverseRedemption).not.toHaveBeenCalled()
  })
})