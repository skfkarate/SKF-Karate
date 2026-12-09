import { revalidatePath, revalidateTag } from 'next/cache'
import crypto from 'node:crypto'
import { NextResponse } from 'next/server'

import { getPortalSession } from '@/lib/server/auth/portal'
import { ensureGuestActorKey } from '@/lib/server/auth/guest-session'
import { buildPreparedShopOrder } from '@/lib/shop/logic'
import { SHOP_PRODUCTS_CACHE_TAG } from '@/lib/shop/cache'
import type { ShopCheckoutActor, ShopOrder, ShopOrderAddress, ShopOrderItem } from '@/lib/shop/types'
import { ApiError, readJsonBody } from '@/lib/server/api'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { getProducts, getShopOrderById } from '@/lib/server/repositories/shop'
import {
  checkoutShopOrder,
  findCommittedCheckoutReplay,
  type ShopCheckoutMode,
} from '@/lib/server/repositories/shop-redemption-atomic'
import { reconcileStaleShopRedemptions } from '@/lib/server/repositories/shop-redemption-recovery'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import {
  shopOrderAddressSchema,
  shopOrderBodySchema,
  type ShopOrderBody,
} from '@/src/server/api/validators/shop.validator'
import { logger } from '@/src/server/lib/logger'
import { withRoute } from '@/src/server/lib/route'
import { processPendingFinancialJobs } from '@/src/server/services/financial-jobs.service'

export const POST = withRoute(
  { rateLimit: { tier: 'write' } },
  async ({ request }) => {
    const payload = shopOrderBodySchema.parse(await readJsonBody(request))
    const actor = await getShopActor(request)

    // One actor identity for every checkout. Athletes are keyed by SKF ID;
    // guests receive a durable, HttpOnly bearer token so two guests can never
    // share an idempotency namespace. The identity is required by the RPC.
    const authenticatedAthlete = Boolean(actor.authenticated && actor.skfId)
    const guest = authenticatedAthlete ? null : ensureGuestActorKey(request)
    const actorKey = authenticatedAthlete ? `athlete:${actor.skfId}` : guest!.actorKey
    const customerType: 'athlete' | 'guest' = authenticatedAthlete ? 'athlete' : 'guest'
    const skfId = authenticatedAthlete ? (actor.skfId as string) : null

    const idempotencyKey = payload.idempotencyKey?.trim() || null
    const orderId = idempotencyKey ? createIdempotentOrderId(idempotencyKey) : createOrderId()

    // A stable fingerprint of the request fields that determine the result.
    // It is computed from the raw request (never from the resolved price or the
    // mutable athlete profile), so an identical retry still replays after a
    // catalogue price change, a stock-out, a product withdrawal, a reward
    // depletion or a profile/contact edit.
    const requestFingerprint = idempotencyKey
      ? computeRequestFingerprint({ actorKey, customerType, payload })
      : null

    // Actor-authorized replay BEFORE catalogue/stock/reward validation.
    //
    // The checkout transaction proves ownership with a committed,
    // actor-bound, fingerprint-matching ledger row. A retry that satisfies that
    // proof must return the already-committed order rather than be rejected by
    // a re-validation that can no longer succeed (the stock or reward was
    // legitimately consumed by the original request).
    if (idempotencyKey && requestFingerprint) {
      const replay = await findCommittedCheckoutReplay({
        actorKey,
        idempotencyKey,
        requestFingerprint,
      })
      if (replay.status === 'actor_mismatch') {
        throw new ApiError(403, 'This checkout belongs to a different customer.')
      }
      if (replay.status === 'fingerprint_mismatch') {
        throw new ApiError(409, 'This checkout key was already used with a different request.')
      }
      if (replay.status === 'committed') {
        const replayedOrder = await getShopOrderById(replay.orderId)
        if (!replayedOrder) {
          // A committed ledger row without a readable order is not a success.
          // Fail closed instead of re-running validation and charging again.
          throw new ApiError(503, 'The previous order could not be read back.')
        }
        revalidateShopOrder(replayedOrder)
        return respondWithShopOrder(replayedOrder, true, guest?.setCookie ?? null)
      }
      // `none` and `pending` fall through: a new request, or a legacy pending
      // row whose ownership is not yet proven, is decided by the transaction.
    }

    await maybeReconcileStaleRedemptions()

    const products = await getProducts()
    const availablePoints = skfId ? await getAvailablePointsBalance(skfId) : 0

    let preparedOrder
    try {
      preparedOrder = buildPreparedShopOrder({
        catalog: products,
        items: Array.isArray(payload?.items) ? payload.items : [],
        actor,
        availablePoints,
        requestedPoints: Number(payload?.pointsUsed || 0),
        promoCode: payload?.promoCode,
      })
    } catch (error) {
      throw new ApiError(
        400,
        error instanceof Error ? error.message : 'Invalid cart payload.'
      )
    }

    const address = authenticatedAthlete
      ? createPickupAddress(actor)
      : createCampPickupAddress(payload?.address)

    // One statement for every actor: price/stock validation → stock reservation
    // → reward debit → order insert → debit evidence → idempotency commit →
    // outbox enqueue. There is no separate REST stock write and no fallback to
    // the non-atomic legacy path.
    const outcome = await checkoutShopOrder({
      orderId,
      actorKey,
      skfId,
      customerName: address.fullName,
      customerPhone: address.phone || null,
      customerType,
      items: preparedOrder.items as ShopOrderItem[],
      subtotal: preparedOrder.subtotal,
      shippingFee: preparedOrder.shippingFee,
      total: preparedOrder.total,
      discount: preparedOrder.discount,
      pointsUsed: preparedOrder.pointsUsed,
      promoCode: preparedOrder.promoCode ?? null,
      status: preparedOrder.status,
      fulfillmentMethod: 'dojo-pickup',
      address,
      idempotencyKey,
      requestFingerprint,
    })

    if (outcome.mode === 'unavailable') {
      logger.warn('shop.checkout_atomic.unavailable', { orderId, reason: outcome.reason })
      throw new ApiError(
        503,
        'Checkout is temporarily unavailable. Please try again in a moment; you have not been charged.'
      )
    }

    if (!outcome.placed) {
      throw checkoutFailure(outcome.reason)
    }

    const placedOrder = await getShopOrderById(orderId)
    if (!placedOrder) {
      throw new ApiError(503, 'The order was placed but could not be read back.')
    }

    revalidateShopOrder(placedOrder)

    // The durable obligation was written in the order transaction. Draining it
    // now is a convenience; if it fails the job remains pending for the next
    // drain and no obligation is lost.
    try {
      const drain = await processPendingFinancialJobs({ limit: 5 })
      if (!drain.available) {
        logger.warn('shop.job.drain_unavailable', { reason: drain.reason })
      }
    } catch (error) {
      logger.warn('shop.job.drain_failed', { error })
    }

    return respondWithShopOrder(placedOrder, outcome.replayed, guest?.setCookie ?? null)
  }
)

/**
 * Map a rejected checkout reason to a client error. Every branch means nothing
 * was written: the RPC returns these before or inside a rolled-back statement.
 */
function checkoutFailure(reason: string): ApiError {
  switch (reason) {
    case 'insufficient_points':
      return new ApiError(409, 'You do not have enough reward points for this checkout.')
    case 'insufficient_stock':
      return new ApiError(409, 'That item is no longer available in the quantity requested.')
    case 'price_mismatch':
      return new ApiError(409, 'The item price changed. Please reload the shop and try again.')
    case 'subtotal_mismatch':
    case 'total_mismatch':
      return new ApiError(409, 'The cart total changed. Please reload the shop and try again.')
    case 'unknown_product':
    case 'unknown_variant':
      return new ApiError(409, 'An item in your cart is no longer available. Please reload the shop.')
    case 'idempotency_actor_mismatch':
      return new ApiError(403, 'This checkout belongs to a different customer.')
    case 'idempotency_conflict':
    case 'order_identity_mismatch':
      return new ApiError(409, 'This checkout key was already used with a different request.')
    case 'reward_redemption_requires_student_identity':
    case 'actor_identity_required':
    case 'empty_cart':
    case 'invalid_quantity':
    case 'invalid_points':
      return new ApiError(400, 'The checkout could not be completed. Please review your cart.')
    default:
      return new ApiError(400, 'The checkout could not be completed. Please try again.')
  }
}

function revalidateShopOrder(order: ShopOrder) {
  revalidatePath('/portal/fees')
  revalidatePath('/shop')
  revalidatePath('/shop/orders')
  // Inventory changes must invalidate the cached shop listing after every order.
  revalidateTag(SHOP_PRODUCTS_CACHE_TAG, 'max')
  for (const productId of new Set((order.items || []).map((item) => item.productId))) {
    revalidatePath(`/shop/${productId}`)
  }
}

function respondWithShopOrder(
  order: ShopOrder,
  replayed: boolean,
  guestCookie: string | null
) {
  const checkoutMode: ShopCheckoutMode = 'atomic'
  const response = NextResponse.json({
    success: true,
    orderId: order.orderId,
    order,
    customerType: order.customerType,
    sheetSaved: false,
    // The fee obligation is queued in the same transaction as the order. It is
    // not reported as "recorded" until the outbox worker confirms it.
    feeLedgerRecorded: false,
    postCommitQueued: true,
    replay: replayed,
    checkoutMode,
  })
  if (guestCookie) {
    response.headers.append('Set-Cookie', guestCookie)
  }
  return response
}

const RECONCILE_INTERVAL_MS = 5 * 60 * 1000
let lastReconcileAt = 0

async function maybeReconcileStaleRedemptions() {
  const now = Date.now()
  if (now - lastReconcileAt < RECONCILE_INTERVAL_MS) return
  lastReconcileAt = now

  try {
    const summary = await reconcileStaleShopRedemptions(now)
    if (summary.scanned > 0) {
      logger.info('shop.recovery.reconciled', summary)
    }
  } catch (error) {
    logger.warn('shop.recovery.reconcile_failed', { error })
  }
}

async function getShopActor(request: Request): Promise<ShopCheckoutActor> {
  const session = getPortalSession(request)
  if (!session) {
    // Distinguish a genuine guest (no portal session at all) from an invalid or
    // expired authenticated session. An invalid authenticated context must fail
    // closed rather than silently becoming a guest checkout.
    const cookie = request.headers.get('cookie') || ''
    const hasPortalCookie = /(?:^|;\s*)(?:__Secure-)?skf_portal_session=/.test(cookie)
    if (hasPortalCookie) {
      throw new ApiError(401, 'Your student session is invalid or expired. Please sign in again.')
    }
    return { authenticated: false }
  }
  if (!session.skfId) {
    throw new ApiError(401, 'Your student session is invalid. Please sign in again.')
  }

  const athlete = await getAthleteBySkfIdLive(session.skfId)
  if (!athlete) {
    // A valid portal session represents a real student. Silently downgrading it
    // to a guest would hide a lookup failure, discard the student's reward
    // balance and write an order under a guest identity. Fail closed instead.
    throw new ApiError(
      503,
      'We could not verify your student profile. Please try again in a moment.'
    )
  }

  return {
    authenticated: true,
    skfId: session.skfId,
    name: `${athlete.firstName || ''} ${athlete.lastName || ''}`.trim(),
    phone: athlete.phone || '+91',
    branch: athlete.branchName || 'SKF HQ',
    belt: athlete.currentBelt || 'White',
  }
}

async function getAvailablePointsBalance(skfId: string): Promise<number> {
  if (!isSupabaseReady()) {
    return 0
  }

  try {
    const { data, error } = await supabaseAdmin
      .from('student_points')
      .select('current_balance')
      .eq('skf_id', skfId)
      .maybeSingle()

    if (error) {
      logger.error('shop.order.points_balance_failed', { skfId, error })
      throw new ApiError(503, 'Reward balance is temporarily unavailable. Please try again.')
    }

    return Math.max(0, Number(data?.current_balance || 0))
  } catch (error) {
    logger.error('shop.order.points_balance_unexpected', { skfId, error })
    throw new ApiError(503, 'Reward balance is temporarily unavailable. Please try again.')
  }
}

function createPickupAddress(actor: ShopCheckoutActor): ShopOrderAddress {
  return {
    fullName: actor.name || 'SKF Athlete',
    phone: actor.phone || '+91',
    addressLine1: 'CLASS PICKUP',
    addressLine2: actor.branch ? `Branch: ${actor.branch}` : undefined,
    city: 'Bangalore',
    state: 'Karnataka',
    pincode: '000000',
  }
}

function createCampPickupAddress(address: ShopOrderBody['address']): ShopOrderAddress {
  const parsedAddress = shopOrderAddressSchema.parse(address)
  const parentName = parsedAddress.parentName || parsedAddress.fullName || undefined
  const studentName = parsedAddress.studentName ?? undefined
  const age = parsedAddress.age
  const phone = parsedAddress.phone

  if (!phone) {
    throw new ApiError(400, 'Please enter a valid 10-digit mobile number.')
  }

  return {
    ...parsedAddress,
    fullName: parentName || 'SKF Guest',
    parentName,
    studentName,
    age: age ?? undefined,
    phone,
    addressLine1: 'SKF FREE TRAINING CAMP PICKUP',
    addressLine2: [
      studentName ? `Student: ${studentName}` : null,
      age ? `Age: ${age}` : null,
      'Delivery to training camp/class',
    ].filter(Boolean).join(' | '),
    city: 'Bangalore',
    state: 'Karnataka',
    pincode: '000000',
  }
}

function createOrderId() {
  const timePart = Date.now().toString(36).toUpperCase()
  const randomPart = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `SHOP-${timePart}-${randomPart}`
}

function createIdempotentOrderId(key: string) {
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24).toUpperCase()
  return `SHOP-IDEMP-${digest}`
}

/**
 * Canonical hash of the request fields that determine a checkout result.
 *
 * Canonicalizes equivalent carts by inventory identity (product+variant) and
 * aggregated quantity, independent of line order or duplicate line splits.
 *
 * The athlete delivery address is deliberately excluded: it is derived from
 * mutable profile/contact data. Editing a phone number or branch must not turn
 * an identical retry into a false idempotency conflict. A guest's delivery
 * details are part of their order identity, so they are canonicalized and
 * included.
 */
function computeRequestFingerprint(input: {
  actorKey: string
  customerType: 'athlete' | 'guest'
  payload: ShopOrderBody
}): string {
  const aggregated = new Map<string, { productId: string; variantId: string; quantity: number }>()
  for (const item of (Array.isArray(input.payload.items) ? input.payload.items : [])) {
    const productId = String(item.productId || '').trim()
    const variantId = String(item.variantId || '').trim()
    const quantity = Number(item.quantity)
    const key = `${productId}|${variantId}`
    const prev = aggregated.get(key)
    aggregated.set(key, {
      productId,
      variantId,
      quantity: (prev?.quantity || 0) + (Number.isFinite(quantity) ? quantity : 0),
    })
  }
  const items = Array.from(aggregated.values())
    .sort((a, b) => a.productId.localeCompare(b.productId) || a.variantId.localeCompare(b.variantId) || a.quantity - b.quantity)
    .map((item) => `${item.productId}|${item.variantId}|${item.quantity}`)

  const canonical = JSON.stringify({
    actor: input.actorKey,
    customerType: input.customerType,
    items,
    pointsUsed: Number(input.payload.pointsUsed || 0),
    promoCode: input.payload.promoCode || null,
    // Only a guest's own delivery details are stable order identity. The
    // athlete address is profile-derived and intentionally omitted.
    guestAddress: input.customerType === 'guest'
      ? canonicalGuestAddress(input.payload.address)
      : null,
  })

  return crypto.createHash('sha256').update(canonical).digest('hex')
}

function canonicalGuestAddress(address: ShopOrderBody['address']) {
  if (!address || typeof address !== 'object') return null
  const value = address as Record<string, unknown>
  const text = (key: string) => String(value[key] ?? '').trim()
  return {
    fullName: text('fullName'),
    parentName: text('parentName'),
    studentName: text('studentName'),
    age: value.age === undefined || value.age === null || value.age === '' ? null : Number(value.age),
    phone: text('phone'),
    addressLine1: text('addressLine1'),
    addressLine2: text('addressLine2'),
    city: text('city'),
    state: text('state'),
    pincode: text('pincode'),
  }
}
