/**
 * Atomic shop checkout wrapper.
 *
 * Wraps `checkout_shop_order` from migration 090. One database statement does,
 * for every actor (guest, zero-reward athlete, reward-redeeming athlete):
 *
 *   price + stock validation → stock reservation → reward debit → order insert
 *   → durable debit evidence → actor-bound idempotency commit → outbox enqueue
 *
 * There is no separate REST stock write and no separate order insert, so a
 * crash cannot leak stock or deduct points without an order. A replay of the
 * same idempotency key by the same actor returns the committed result; a
 * different actor is refused.
 *
 * This is a REWARD balance. Nothing here touches sporting credibility, ranking
 * or fee records.
 */

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'

export const CHECKOUT_ORDER_RPC = 'checkout_shop_order'
/** Legacy RPC name kept for callers that have not migrated. */
export const REDEEM_ORDER_RPC = 'redeem_points_and_create_order'
export const REVERSE_REDEMPTION_RPC = 'reverse_shop_redemption'
export const CANCEL_ORDER_RPC = 'cancel_shop_order'

export const SHOP_CHECKOUT_MODES = ['atomic', 'legacy_compensation'] as const
export type ShopCheckoutMode = (typeof SHOP_CHECKOUT_MODES)[number]

export interface AtomicOrderInput {
  orderId: string
  /** Stable actor identity: `athlete:<skfId>` or `guest:<signed-session>`. */
  actorKey?: string | null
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
  /** Canonical hash of the request fields that determine the result. */
  requestFingerprint?: string | null
}

export type AtomicOrderOutcome =
  | { mode: 'atomic'; placed: true; replayed: boolean; balanceAfter: number | null; reason?: string }
  | { mode: 'atomic'; placed: false; reason: string; replayed?: boolean }
  | { mode: 'unavailable'; reason: string }

function isMissingFunction(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code || '')
  const message = String((error as { message?: unknown })?.message || '')
  return code === '42883' || code === 'PGRST202' || /function .*checkout_shop_order/i.test(message)
}

function deriveActorKey(input: AtomicOrderInput): string | null {
  const explicit = String(input.actorKey || '').trim()
  if (explicit) return explicit
  const skfId = String(input.skfId || '').trim()
  return skfId ? `athlete:${skfId}` : null
}

export async function redeemAndPlaceOrder(input: AtomicOrderInput): Promise<AtomicOrderOutcome> {
  if (!isSupabaseReady()) return { mode: 'unavailable', reason: 'supabase_not_ready' }

  const actorKey = deriveActorKey(input)
  if (!actorKey) {
    return { mode: 'atomic', placed: false, reason: 'actor_identity_required' }
  }

  const { data, error } = await supabaseAdmin.rpc(CHECKOUT_ORDER_RPC, {
    p_order_id: input.orderId,
    p_actor_key: actorKey,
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
    p_request_fingerprint: input.requestFingerprint ?? null,
  })

  if (error) {
    if (isMissingFunction(error)) {
      logger.warn('shop.checkout_atomic.missing_rpc', { migration: '090_shop_checkout_authoritative' })
      return { mode: 'unavailable', reason: 'missing_rpc' }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        placed?: boolean
        reason?: string
        result_balance_after?: number | null
        points_debited?: number | null
        replayed?: boolean | null
      }
    | undefined

  if (row?.placed !== true) {
    return {
      mode: 'atomic',
      placed: false,
      reason: String(row?.reason ?? 'order_rejected'),
      replayed: row?.replayed === true,
    }
  }

  return {
    mode: 'atomic',
    placed: true,
    replayed: row.replayed === true,
    balanceAfter: row.result_balance_after ?? null,
  }
}

/**
 * Public name for the authoritative checkout. `redeemAndPlaceOrder` is kept as
 * the historical name for existing callers/tests; both call the same RPC.
 */
export async function checkoutShopOrder(input: AtomicOrderInput): Promise<AtomicOrderOutcome> {
  return redeemAndPlaceOrder(input)
}

export type CheckoutReplayLookup =
  | { status: 'none' }
  | { status: 'pending' }
  | { status: 'actor_mismatch'; orderId: string | null }
  | { status: 'fingerprint_mismatch'; orderId: string | null }
  | {
      status: 'committed'
      orderId: string
      balanceAfter: number | null
      pointsDebited: number | null
    }

/**
 * Actor-authorized replay lookup for a committed checkout.
 *
 * The route must be able to return a committed order BEFORE it resolves the
 * catalogue, stock or reward balance: a legitimate retry of an identical
 * request must still replay after stock reached zero, a price changed, a
 * product was withdrawn or the reward balance was spent.
 *
 * Only a durable `checkout_operations` row bound to the same actor and the same
 * proven request fingerprint is proof of ownership. A matching actor alone is
 * insufficient. Any fingerprint mismatch — including a stored legacy/non-64-hex
 * fingerprint that cannot be proven to match the request — fails closed with a
 * conflict and no mutation. A pending row is not proof and is reported as
 * `pending`; it is never treated as a successful order. An unknown key is `none`.
 *
 * Deployment preflight (incompatible historical requests): before deploying a
 * build that contains this fail-closed rule, operators must confirm there are no
 * committed `checkout_operations` rows whose stored `request_fingerprint` is not a
 * 64-hex SHA-256 (or otherwise cannot be proven to equal the canonical request
 * fingerprint). Such rows are unverifiable and will be refused as conflicts; they
 * must be reconciled/cleared by an audited operator procedure, never by relaxing
 * this check.
 */
export async function findCommittedCheckoutReplay(input: {
  actorKey: string
  idempotencyKey: string
  requestFingerprint: string
}): Promise<CheckoutReplayLookup> {
  if (!isSupabaseReady()) return { status: 'none' }

  const { data, error } = await supabaseAdmin
    .from('checkout_operations')
    .select('actor_key, request_fingerprint, order_id, status, result')
    .eq('operation_type', 'shop_checkout')
    .eq('idempotency_key', input.idempotencyKey)
    .maybeSingle()

  if (error) {
    if (isMissingFunction(error) || /relation .*checkout_operations/i.test(String((error as { message?: unknown }).message || ''))) {
      return { status: 'none' }
    }
    throw error
  }
  if (!data) return { status: 'none' }

  const row = data as Record<string, unknown>
  const storedActor = String(row.actor_key ?? '')
  const orderId = row.order_id ? String(row.order_id) : null

  if (storedActor !== input.actorKey) {
    return { status: 'actor_mismatch', orderId }
  }
  const storedFingerprint = String(row.request_fingerprint ?? '')
  const requestFingerprint = String(input.requestFingerprint ?? '')
  if (storedFingerprint !== requestFingerprint) {
    // Fail closed. A matching actor is not proof of an identical request, and a
    // stored legacy/non-64-hex fingerprint cannot be proven to match the
    // canonical request fingerprint. Refuse with conflict and no mutation.
    return { status: 'fingerprint_mismatch', orderId }
  }
  if (String(row.status ?? '') !== 'committed' || !orderId) {
    return { status: 'pending' }
  }

  const result = (row.result && typeof row.result === 'object')
    ? (row.result as Record<string, unknown>)
    : {}
  return {
    status: 'committed',
    orderId,
    balanceAfter: result.balance_after === undefined ? null : Number(result.balance_after),
    pointsDebited: result.points_debited === undefined ? null : Number(result.points_debited),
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

export interface CancellationOutcome {
  available: boolean
  cancelled: boolean
  reason?: string
  pointsRestored: number
  stockRestored: number
  debitEvidencePresent: boolean
  /** True when durable deduction evidence was found for this order. */
  stockEvidencePresent: boolean
  /**
   * Set when the cancellation could not be completed with proof: no debit
   * evidence, an unproven debit transaction, or missing stock evidence. The
   * order stays cancelled, nothing is fabricated, and reconciliation can act.
   */
  unresolvedReason?: string
  /** True when this call refused a terminal (delivered/completed) order. */
  terminalRefused?: boolean
}

/**
 * Cancel an order and restore its reward points and reserved stock exactly once.
 *
 * Wraps `cancel_shop_order`. One contract covers a plain cancellation, a
 * reward reversal and the concurrent paths: the order is locked first, a
 * delivered/completed order is refused, points are restored only from durable
 * debit evidence, stock is restored only from verified deductions (in a
 * deterministic product order), and a missing-evidence case leaves a durable
 * unresolved outcome instead of a fabricated restoration. Unlike the old
 * status write, this never leaves a cancelled order holding the customer's
 * points or stock.
 */
export async function cancelShopOrder(
  orderId: string,
  options: { reason?: string; actorKey?: string } = {}
): Promise<CancellationOutcome> {
  if (!isSupabaseReady()) {
    return {
      available: false,
      cancelled: false,
      reason: 'supabase_not_ready',
      pointsRestored: 0,
      stockRestored: 0,
      debitEvidencePresent: false,
      stockEvidencePresent: false,
    }
  }

  const { data, error } = await supabaseAdmin.rpc(CANCEL_ORDER_RPC, {
    p_order_id: orderId,
    p_reason: options.reason ?? null,
    p_actor_key: options.actorKey ?? null,
  })

  if (error) {
    if (isMissingFunction(error)) {
      return {
        available: false,
        cancelled: false,
        reason: 'missing_rpc',
        pointsRestored: 0,
        stockRestored: 0,
        debitEvidencePresent: false,
        stockEvidencePresent: false,
      }
    }
    throw error
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        cancelled?: boolean
        reason?: string
        points_restored?: number
        stock_restored?: number
        debit_evidence_present?: boolean
        stock_evidence_present?: boolean
        unresolved_reason?: string | null
      }
    | undefined

  const reason = row?.reason ? String(row.reason) : undefined
  return {
    available: true,
    cancelled: row?.cancelled === true,
    reason,
    pointsRestored: Number(row?.points_restored ?? 0) || 0,
    stockRestored: Number(row?.stock_restored ?? 0) || 0,
    debitEvidencePresent: row?.debit_evidence_present === true,
    stockEvidencePresent: row?.stock_evidence_present === true,
    unresolvedReason: row?.unresolved_reason ? String(row.unresolved_reason) : undefined,
    terminalRefused: reason === 'unsupported_terminal_state',
  }
}
