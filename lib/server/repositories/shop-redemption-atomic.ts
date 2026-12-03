/**
 * Atomic shop checkout wrapper.
 *
 * Wraps `redeem_points_and_create_order` from migration 061. The whole
 * debit + order + durable-evidence sequence is one database statement, so a
 * crash between the points write and the order write cannot happen, a replay
 * cannot debit twice, and an insufficient balance is refused before any row is
 * written.
 *
 * This is a REWARD balance. Nothing here touches sporting credibility, ranking
 * or fee records.
 */

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'

export const REDEEM_ORDER_RPC = 'redeem_points_and_create_order'
export const REVERSE_REDEMPTION_RPC = 'reverse_shop_redemption'

export const SHOP_CHECKOUT_MODES = ['atomic', 'legacy_compensation'] as const
export type ShopCheckoutMode = (typeof SHOP_CHECKOUT_MODES)[number]

export interface AtomicOrderInput {
  orderId: string
  skfId: string | null
  customerName: string
  customerPhone: string | null
  customerType: 'athlete' | 'guest'
  items: unknown[]
  subtotal: number
  shippingFee: number
  total: number
  discount: number
  pointsUsed: number
  promoCode: string | null
  status: string
  fulfillmentMethod: 'shipping' | 'dojo-pickup'
  address: unknown
  idempotencyKey?: string | null
}

export type AtomicOrderOutcome =
  | { mode: 'atomic'; placed: true; replayed: boolean; balanceAfter: number | null }
  | { mode: 'atomic'; placed: false; reason: string }
  | { mode: 'unavailable'; reason: string }

function isMissingFunction(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code || '')
  const message = String((error as { message?: unknown })?.message || '')
  return code === '42883' || code === 'PGRST202' || /function .*redeem_points_and_create_order/i.test(message)
}

export async function redeemAndPlaceOrder(input: AtomicOrderInput): Promise<AtomicOrderOutcome> {
  if (!isSupabaseReady()) return { mode: 'unavailable', reason: 'supabase_not_ready' }

  const { data, error } = await supabaseAdmin.rpc(REDEEM_ORDER_RPC, {
    p_order_id: input.orderId,
    p_skf_id: input.skfId,
    p_customer_name: input.customerName,
    p_customer_phone: input.customerPhone,
    p_customer_type: input.customerType,
    p_items: input.items,
    p_subtotal: input.subtotal,
    p_shipping_fee: input.shippingFee,
    p_total: input.total,
    p_discount: input.discount,
    p_points_used: input.pointsUsed,
    p_promo_code: input.promoCode,
    p_status: input.status,
    p_fulfillment_method: input.fulfillmentMethod,
    p_address: input.address,
    p_idempotency_key: input.idempotencyKey ?? null,
  })

  if (error) {
    if (isMissingFunction(error)) {
      logger.warn('shop.redemption_atomic.missing_rpc', { migration: '061_shop_redemption_atomic' })
      return { mode: 'unavailable', reason: 'missing_rpc' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { placed?: boolean; reason?: string; result_balance_after?: number | null }
    | undefined

  if (row?.placed !== true) {
    return { mode: 'atomic', placed: false, reason: String(row?.reason ?? 'order_rejected') }
  }

  return {
    mode: 'atomic',
    placed: true,
    replayed: row.result_balance_after !== null && row.result_balance_after !== undefined,
    balanceAfter: row.result_balance_after ?? null,
  }
}

export interface ReversalOutcome {
  available: boolean
  reversed: boolean
  reason?: string
  pointsRestored: number
}

export async function reverseRedemption(orderId: string): Promise<ReversalOutcome> {
  if (!isSupabaseReady()) return { available: false, reversed: false, reason: 'supabase_not_ready', pointsRestored: 0 }

  const { data, error } = await supabaseAdmin.rpc(REVERSE_REDEMPTION_RPC, { p_order_id: orderId })

  if (error) {
    if (isMissingFunction(error)) return { available: false, reversed: false, reason: 'missing_rpc', pointsRestored: 0 }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | { reversed?: boolean; reason?: string; points_restored?: number }
    | undefined
  return {
    available: true,
    reversed: row?.reversed === true,
    reason: row?.reason ? String(row.reason) : undefined,
    pointsRestored: Number(row?.points_restored ?? 0) || 0,
  }
}