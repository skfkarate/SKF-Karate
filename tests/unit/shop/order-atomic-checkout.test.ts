/**
 * Application-route test for the authoritative shop checkout.
 *
 * The route must send EVERY actor (guest, zero-reward athlete, reward-redeeming
 * athlete) through the one `checkout_shop_order` transaction. It must fail
 * closed when that transaction is unavailable, bind idempotency to the actor,
 * and never fall back to the legacy REST reservation path.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  checkoutShopOrder: vi.fn(),
  cancelShopOrder: vi.fn(),
  getShopOrderById: vi.fn(),
  getProducts: vi.fn(),
  getAthleteBySkfIdLive: vi.fn(),
  reconcileStaleShopRedemptions: vi.fn(),
  processPendingFinancialJobs: vi.fn(),
  getPortalSession: vi.fn(),
}))

vi.mock('@/lib/server/repositories/shop-redemption-atomic', () => ({
  checkoutShopOrder: mocks.checkoutShopOrder,
  findCommittedCheckoutReplay: vi.fn().mockResolvedValue({ status: 'none' }),
  redeemAndPlaceOrder: mocks.checkoutShopOrder,
  cancelShopOrder: mocks.cancelShopOrder,
  reverseRedemption: vi.fn(),
}))

vi.mock('@/lib/server/repositories/shop-redemption-recovery', () => ({
  reconcileStaleShopRedemptions: mocks.reconcileStaleShopRedemptions,
}))

vi.mock('@/lib/server/repositories/shop', () => ({
  getProducts: mocks.getProducts,
  getShopOrderById: mocks.getShopOrderById,
  updateShopOrderStatus: vi.fn(),
  upsertProduct: vi.fn(),
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: mocks.getAthleteBySkfIdLive,
}))

// The route reads the athlete's reward balance before pricing the cart. Mock the
// durable balance so the checkout input reflects a real redemption request.
const supabaseMock = vi.hoisted(() => {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: { current_balance: 1000 }, error: null }),
  }
  return {
    isSupabaseReady: () => true,
    supabaseAdmin: { from: () => query },
  }
})

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: supabaseMock.isSupabaseReady,
  supabaseAdmin: supabaseMock.supabaseAdmin,
}))

vi.mock('@/src/server/services/financial-jobs.service', () => ({
  processPendingFinancialJobs: mocks.processPendingFinancialJobs,
}))

vi.mock('@/lib/server/auth/portal', () => ({
  getPortalSession: mocks.getPortalSession,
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
  return new Request('http://localhost/api/shop/orders', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: 'skf_portal_token=synthetic-portal-token',
    },
    body: JSON.stringify({
      paymentProofBase64: 'c3ludGhldGlj',
      items,
      pointsUsed: options.pointsUsed ?? 0,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  })
}

function guestRequest(items: Array<{ productId: string; variantId: string; quantity: number }>) {
  return new Request('http://localhost/api/shop/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      paymentProofBase64: 'c3ludGhldGlj',
      items,
      address: {
        fullName: 'Guest Customer',
        phone: '9999999999',
        addressLine1: 'SKF Free Training Camp',
        city: 'Bangalore',
        state: 'Karnataka',
        pincode: '560001',
      },
    }),
  })
}

function productRows() {
  return [
    {
      id: 'p_1',
      name: 'Synthetic Gloves',
      description: 'Test product',
      category: 'gear',
      price: 400,
      images: [],
      rating: 0,
      review_count: 0,
      is_public: true,
      variants: [{ id: 'v_default', size: 'M', stock: 10 }],
    },
  ]
}

describe('POST /api/shop/orders — authoritative checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getPortalSession.mockReturnValue({ skfId: 'SKF24001' })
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
    mocks.processPendingFinancialJobs.mockResolvedValue({
      available: true,
      claimed: 0,
      completed: 0,
      failed: 0,
    })
    mocks.getShopOrderById.mockResolvedValue({
      orderId: ORDER_ID,
      customerType: 'athlete',
      skfId: 'SKF24001',
      status: 'processing',
      items: [{ productId: 'p_1' }],
    })
    mocks.checkoutShopOrder.mockResolvedValue({
      mode: 'atomic',
      placed: true,
      replayed: false,
      balanceAfter: 300,
    })
  })

  it('places the order and the debit in one call for an athlete', async () => {
    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.success).toBe(true)
    expect(payload.checkoutMode).toBe('atomic')
    expect(mocks.checkoutShopOrder).toHaveBeenCalledTimes(1)

    const input = mocks.checkoutShopOrder.mock.calls[0][0]
    expect(input.actorKey).toBe('athlete:SKF24001')
    expect(input.skfId).toBe('SKF24001')
    expect(input.customerType).toBe('athlete')
    // 200 requested, but redemption is capped at 10% of the ₹400 subtotal = 100.
    expect(input.pointsUsed).toBe(100)
    expect(input.requestFingerprint).toBeNull()
  })

  it('fails closed instead of downgrading an athlete session when the profile lookup fails', async () => {
    mocks.getAthleteBySkfIdLive.mockResolvedValue(null)
    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }])
    )
    const payload = await response.json()

    // A valid portal session represents a student. Treating a failed lookup as
    // a guest would discard the reward balance and write the order under the
    // wrong identity.
    expect(response.status).toBe(503)
    expect(payload.success).toBe(false)
    expect(mocks.checkoutShopOrder).not.toHaveBeenCalled()
  })

  it('sends a guest through the same transaction with a durable guest identity', async () => {
    mocks.getPortalSession.mockReturnValue(null)
    mocks.getShopOrderById.mockResolvedValue({
      orderId: ORDER_ID,
      customerType: 'guest',
      skfId: null,
      status: 'processing',
      items: [{ productId: 'p_1' }],
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(guestRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }]))
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(mocks.checkoutShopOrder).toHaveBeenCalledTimes(1)
    const input = mocks.checkoutShopOrder.mock.calls[0][0]
    expect(input.actorKey).toMatch(/^guest:[a-f0-9]{64}$/)
    expect(input.skfId).toBeNull()
    expect(input.customerType).toBe('guest')
    // The guest identity is persisted so the next request is the same actor.
    const setCookie = response.headers.get('set-cookie') || ''
    expect(setCookie).toContain('skf_guest_token=')
    expect(setCookie.toLowerCase()).toContain('httponly')
    expect(payload.customerType).toBe('guest')
  })

  it('refuses an insufficient balance without writing anything', async () => {
    mocks.checkoutShopOrder.mockResolvedValue({ mode: 'atomic', placed: false, reason: 'insufficient_points' })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 })
    )

    expect(response.status).toBe(409)
    expect(mocks.getShopOrderById).not.toHaveBeenCalled()
    expect(mocks.processPendingFinancialJobs).not.toHaveBeenCalled()
  })

  it('refuses an idempotency key replayed by a different actor', async () => {
    mocks.checkoutShopOrder.mockResolvedValue({
      mode: 'atomic',
      placed: false,
      reason: 'idempotency_actor_mismatch',
      replayed: true,
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], {
        idempotencyKey: 'checkout-key-123',
      })
    )

    expect(response.status).toBe(403)
    // A mismatched replay must never read back another customer's order.
    expect(mocks.getShopOrderById).not.toHaveBeenCalled()
  })

  it('replays a committed key without a second write', async () => {
    mocks.checkoutShopOrder.mockResolvedValue({
      mode: 'atomic',
      placed: true,
      replayed: true,
      balanceAfter: 300,
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], {
        pointsUsed: 200,
        idempotencyKey: 'checkout-key-123',
      })
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.replay).toBe(true)
    expect(mocks.checkoutShopOrder).toHaveBeenCalledTimes(1)
    const input = mocks.checkoutShopOrder.mock.calls[0][0]
    expect(input.requestFingerprint).toMatch(/^[a-f0-9]{64}$/)
  })

  it('fails closed instead of falling back when the transaction is missing', async () => {
    mocks.checkoutShopOrder.mockResolvedValue({ mode: 'unavailable', reason: 'missing_rpc' })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 })
    )

    expect(response.status).toBe(503)
    expect(mocks.getShopOrderById).not.toHaveBeenCalled()
  })

  it('refuses an oversell without writing any order or debit', async () => {
    mocks.checkoutShopOrder.mockResolvedValue({
      mode: 'atomic',
      placed: false,
      reason: 'insufficient_stock',
    })

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 })
    )

    expect(response.status).toBe(409)
    expect(mocks.getShopOrderById).not.toHaveBeenCalled()
  })

  it('drains the durable outbox after commit and does not fail the order if it throws', async () => {
    mocks.processPendingFinancialJobs.mockRejectedValue(new Error('worker offline'))

    const { POST } = await import('@/app/api/shop/orders/route')
    const response = await POST(
      athleteRequest([{ productId: 'p_1', variantId: 'v_default', quantity: 1 }], { pointsUsed: 200 })
    )

    expect(response.status).toBe(200)
    expect(mocks.processPendingFinancialJobs).toHaveBeenCalledTimes(1)
  })
})
