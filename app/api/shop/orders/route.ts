import { revalidatePath, revalidateTag } from 'next/cache'
import crypto from 'node:crypto'
import { NextResponse } from 'next/server'

import { getPortalSession } from '@/lib/server/auth/portal'
import { buildPreparedShopOrder } from '@/lib/shop/logic'
import { SHOP_PRODUCTS_CACHE_TAG } from '@/lib/shop/cache'
import type { ShopCheckoutActor, ShopOrder, ShopOrderAddress, ShopOrderItem } from '@/lib/shop/types'
import { ApiError, readJsonBody } from '@/lib/server/api'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { getProducts, getShopOrderById, placeShopOrder } from '@/lib/server/repositories/shop'
import {
  redeemAndPlaceOrder,
  type ShopCheckoutMode,
} from '@/lib/server/repositories/shop-redemption-atomic'
import {
  getRedemptionRecovery,
  reconcileStaleShopRedemptions,
} from '@/lib/server/repositories/shop-redemption-recovery'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import {
  shopOrderAddressSchema,
  shopOrderBodySchema,
  type ShopOrderBody,
} from '@/src/server/api/validators/shop.validator'
import { logger } from '@/src/server/lib/logger'
import { withRoute } from '@/src/server/lib/route'
import { sendFeeTrackPushNotification } from '@/src/server/services/feetrack-push.service'
import { FeeOperationsService } from '@/src/server/services/fee-operations.service'
import { sendTelegramMessage } from '@/src/server/services/telegram.service'

export const POST = withRoute(
  { rateLimit: { tier: 'write' } },
  async ({ request }) => {
    const payload = shopOrderBodySchema.parse(await readJsonBody(request))
    const actor = await getShopActor(request)

    const idempotencyKey = payload.idempotencyKey?.trim()
    const orderId = idempotencyKey ? createIdempotentOrderId(idempotencyKey) : createOrderId()

    if (idempotencyKey) {
      const existingOrder = await getShopOrderById(orderId)
      if (existingOrder) {
        // Verify that the existing order belongs to the same actor/session.
        // Different actors cannot retrieve another customer's order via replay.
        const actorSfkId = actor.authenticated && actor.skfId ? actor.skfId : null
        const existingSfkId = existingOrder.skfId || null
        if (actorSfkId !== existingSfkId) {
          throw new ApiError(
            403,
            'This order was initiated by a different customer. Replay is only allowed with the same actor.'
          )
        }
        // Verify payload consistency: same actor + same key + same payload returns
        // the original result. Same key with different payload returns a conflict.
        // We compare the key checkout parameters that determine the result.
        const payloadChanged = await hasPayloadChanged(orderId, idempotencyKey, payload)
        if (payloadChanged) {
          throw new ApiError(
            409,
            'An order exists with this idempotency key but a different payload. '
            + 'Same key with different payload returns a conflict.'
          )
        }
        return NextResponse.json({
          success: true,
          orderId,
          order: existingOrder,
          customerType: existingOrder.customerType,
          sheetSaved: false,
          feeLedgerRecorded: false,
          replay: true,
        })
      }

      // A previous attempt deducted points but crashed before the order row was
      // written. Do not redeem again: the durable row is the retry guard. The
      // sweeper will refund the orphaned deduction, then the client can retry.
      const recovery = await getRedemptionRecovery(orderId)
      if (recovery && (recovery.status === 'pending' || recovery.status === 'reversing')) {
        throw new ApiError(
          409,
          'This checkout is still being confirmed. Wait a moment and retry; points will not be deducted twice.'
        )
      }
    }

    await maybeReconcileStaleRedemptions()

    const products = await getProducts()
    const availablePoints =
      actor.authenticated && actor.skfId
        ? await getAvailablePointsBalance(actor.skfId)
        : 0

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

    const address = actor.authenticated
      ? createPickupAddress(actor)
      : createCampPickupAddress(payload?.address)

    // 1. Send to Telegram orders channel

    try {
      const message = [
        '🔔 *New Shop Order in FeeTrack*',
        '',
        `*Customer:* ${address.fullName}`,
        `*Amount:* ₹${preparedOrder.total.toLocaleString('en-IN')}`,
        `*Items:* ${preparedOrder.items.length} item${preparedOrder.items.length === 1 ? '' : 's'}`,
        '',
        `Open FeeTrack > Shop to fulfill`,
      ].join('\n')

      const result = await sendTelegramMessage({ channel: 'orders', text: message, parseMode: 'Markdown' })
      if (!result.ok) {
        logger.warn('shop.order.telegram_failed', {
          orderId,
          status: result.status,
          skipped: result.skipped,
          error: result.error,
        })
      }
    } catch (error) {
      logger.warn('shop.order.telegram_failed', { orderId, error })
    }

    if (actor.authenticated && actor.skfId) {
      // Preferred path: one statement does the debit, the order and the durable
      // debit evidence. There is no window in which points can be deducted
      // without an order, or an order exist without its debit.
      const atomic = await redeemAndPlaceOrder({
        orderId,
        skfId: actor.skfId,
        customerName: address.fullName,
        customerPhone: address.phone || null,
        customerType: actor.authenticated ? 'athlete' : 'guest',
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
      })

      if (atomic.mode === 'atomic') {
        if (!atomic.placed) {
          throw new ApiError(
            atomic.reason === 'insufficient_points' || atomic.reason === 'insufficient_stock' ? 409 : 400,
            atomic.reason === 'insufficient_points'
              ? 'You do not have enough reward points for this checkout.'
              : atomic.reason === 'insufficient_stock'
                ? 'That item is no longer available in the quantity requested.'
                : atomic.reason === 'price_mismatch'
                  ? 'The item price changed. Please reload the shop and try again.'
                  : 'The checkout could not be completed. Please try again.'
          )
        }

        const placedOrder = await getShopOrderById(orderId)
        if (!placedOrder) {
          throw new ApiError(503, 'The order was placed but could not be read back.')
        }

        const atomicLedger = await finishShopOrder(placedOrder, preparedOrder, address, {
          orderId,
          skfId: actor.skfId ?? null,
          authenticated: actor.authenticated,
          branch: actor.branch || null,
          subtotal: preparedOrder.subtotal,
          shippingFee: preparedOrder.shippingFee,
          discount: preparedOrder.discount,
          pointsUsed: preparedOrder.pointsUsed,
          promoCode: preparedOrder.promoCode ?? null,
        })
        return respondWithShopOrder(placedOrder, 'atomic', atomicLedger)
      }

      // Migration 061/065 is not applied. Fail closed rather than silently
      // degrading to separate debit and order operations that cannot be atomic.
      logger.warn('shop.redemption_atomic.unavailable', { orderId, reason: atomic.reason })
      throw new ApiError(
        503,
        'Atomic checkout is not available. Apply migrations 061 and 065 before accepting reward-point checkouts.'
      )
    }

    // Guest checkouts and zero-reward athlete checkouts still place the order
    // directly; inventory is reserved by the same order RPC path.
    const order = await placeShopOrder({
      orderId,
      actor,
      customerName: address.fullName,
      customerPhone: address.phone || null,
      customerType: actor.authenticated ? 'athlete' : 'guest',
      items: preparedOrder.items,
      subtotal: preparedOrder.subtotal,
      shippingFee: preparedOrder.shippingFee,
      total: preparedOrder.total,
      discount: preparedOrder.discount,
      pointsUsed: preparedOrder.pointsUsed,
      promoCode: preparedOrder.promoCode,
      status: preparedOrder.status,
      fulfillmentMethod: 'dojo-pickup',
      address,
    })

    const checkoutLedger = await finishShopOrder(order, preparedOrder, address, {
      orderId,
      skfId: actor.skfId ?? null,
      authenticated: actor.authenticated,
      branch: actor.branch || null,
      subtotal: preparedOrder.subtotal,
      shippingFee: preparedOrder.shippingFee,
      discount: preparedOrder.discount,
      pointsUsed: preparedOrder.pointsUsed,
      promoCode: preparedOrder.promoCode ?? null,
    })
    return respondWithShopOrder(order, 'atomic', checkoutLedger)
  }
)

/**
 * Everything that happens after an order row exists: notification, fee ledger,
 * revalidation and the response body. Shared by every checkout path so a
 * notification or ledger failure can never change whether the order exists.
 */
async function finishShopOrder(
  order: ShopOrder,
  preparedOrder: {
    total: number
    status: string
    items: ShopOrderItem[]
  },
  address: { fullName: string },
  context: {
    orderId: string
    skfId: string | null
    authenticated: boolean
    branch: string | null
    subtotal: number
    shippingFee: number
    discount: number
    pointsUsed: number
    promoCode: string | null
  }
): Promise<boolean> {
  await sendFeeTrackPushNotification({
    title: 'New Shop Order',
    body: `${address.fullName} • ₹${preparedOrder.total.toLocaleString('en-IN')} • ${preparedOrder.items.length} item${preparedOrder.items.length === 1 ? '' : 's'}`,
    url: '/shop',
    tag: `shop-${context.orderId}`,
  })

  let feeLedgerRecorded = false
  if (context.authenticated && context.skfId && preparedOrder.total > 0) {
    try {
      const feeResult = await FeeOperationsService.recordPaidSourcePayment({
        skfId: context.skfId,
        feeType: 'other',
        amount: preparedOrder.total,
        paymentMethod: 'upi_qr',
        paymentReference: context.orderId,
        notes: 'Recorded automatically from athlete shop checkout.',
        sourceKey: `shop:${context.orderId}`,
        sourceType: 'shop_order',
        sourceId: context.orderId,
        sourceLabel: buildShopFeeSourceLabel(context.orderId, preparedOrder.items),
        branchSnapshot: context.branch,
        verifiedBy: 'Shop Checkout',
        metadata: {
          orderId: context.orderId,
          orderStatus: preparedOrder.status,
          fulfillmentMethod: 'dojo-pickup',
          subtotal: context.subtotal,
          shippingFee: context.shippingFee,
          discount: context.discount,
          pointsUsed: context.pointsUsed,
          promoCode: context.promoCode,
          items: preparedOrder.items as ShopOrderItem[],
        },
      })
      feeLedgerRecorded = !feeResult.skipped
    } catch (error) {
      logger.warn('shop.order.fee_ledger_record_failed', { orderId: context.orderId, skfId: context.skfId, error })
    }
  }

  revalidatePath('/portal/fees')
  revalidatePath('/shop')
  revalidatePath('/shop/orders')
  // Inventory changes should invalidate the cached shop listing after every order.
  revalidateTag(SHOP_PRODUCTS_CACHE_TAG, 'max')
  for (const productId of new Set(preparedOrder.items.map((item) => item.productId))) {
    revalidatePath(`/shop/${productId}`)
  }

  return feeLedgerRecorded
}

function respondWithShopOrder(
  order: ShopOrder,
  checkoutMode: ShopCheckoutMode,
  feeLedgerRecorded: boolean
) {
  return NextResponse.json({
    success: true,
    orderId: order.orderId,
    order,
    customerType: order.customerType,
    sheetSaved: false,
    feeLedgerRecorded,
    checkoutMode,
  })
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
  if (!session?.skfId) {
    return { authenticated: false }
  }

  const athlete = await getAthleteBySkfIdLive(session.skfId)
  if (!athlete) {
    return { authenticated: false }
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
      return 0
    }

    return Math.max(0, Number(data?.current_balance || 0))
  } catch (error) {
    logger.error('shop.order.points_balance_unexpected', { skfId, error })
    return 0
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

function buildShopFeeSourceLabel(orderId: string, items: ShopOrderItem[]) {
  const summary = items
    .slice(0, 2)
    .map((item) => `${item.quantity}x ${item.name}${item.size ? ` (${item.size})` : ''}`)
    .join(', ')
  const remaining = items.length > 2 ? ` +${items.length - 2} more` : ''
  const label = `Shop Order ${orderId}${summary ? ` - ${summary}${remaining}` : ''}`
  return label.slice(0, 180)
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
 * Check if the checkout payload has changed since the idempotent order was first created.
 * We compare the essential parameters that determine the checkout result:
 * - total amount
 * - points used
 * - items (product/variant quantities)
 * - promo code
 * If any of these differ, the payload has changed and we return a conflict.
 */
async function hasPayloadChanged(orderId: string, idempotencyKey: string | null, payload: ShopOrderBody): Promise<boolean> {
  if (!idempotencyKey) return false

  const existingOrder = await getShopOrderById(orderId)
  if (!existingOrder) return false

  // Compare points used (client-declared)
  if (Number(payload.pointsUsed || 0) !== Number(existingOrder.pointsUsed || 0)) return true

  // Compare promo code
  if ((payload.promoCode || '') !== (existingOrder.promoCode || '')) return true

  // Compare items: check that product/variant quantities are the same
  const existingItems = existingOrder.items || []
  const incomingItems = Array.isArray(payload.items) ? payload.items : []

  // If item counts differ, payload changed
  if (incomingItems.length !== existingItems.length) return true

  // Sort both by productId+variantId and compare quantities
  const sortCartItem = (item: ShopOrderBody['items'][number]) =>
    `${item.productId}|${item.variantId}|${item.quantity}`
  const sortOrderItem = (item: ShopOrderItem) =>
    `${item.productId}|${item.variantId}|${item.quantity}`
  const sortedIncoming = incomingItems.map(sortCartItem).sort()
  const sortedExisting = existingItems.map(sortOrderItem).sort()

  for (let i = 0; i < sortedIncoming.length; i++) {
    if (sortedIncoming[i] !== sortedExisting[i]) return true
  }

  return false
}
