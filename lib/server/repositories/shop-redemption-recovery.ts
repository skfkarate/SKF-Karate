import { logger } from '@/src/server/lib/logger'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { getShopOrderById } from '@/lib/server/repositories/shop'
import { restoreRedeemedPoints } from '@/lib/points/pointsService'

const TABLE = 'shop_redemption_recovery'
export const STALE_REDEMPTION_MS = 10 * 60 * 1000

export type ShopRedemptionRecoveryStatus =
  | 'pending'
  | 'completed'
  | 'reversing'
  | 'reversed'
  | 'failed'

export type ShopRedemptionRecoveryRecord = {
  orderId: string
  skfId: string
  points: number
  status: ShopRedemptionRecoveryStatus
  createdAt: string
}

export function isRedemptionStale(
  createdAt: string | Date | null | undefined,
  now: number = Date.now(),
  thresholdMs: number = STALE_REDEMPTION_MS
) {
  const timestamp = createdAt instanceof Date ? createdAt.getTime() : new Date(createdAt || 0).getTime()
  if (!Number.isFinite(timestamp) || timestamp <= 0) return false
  return now - timestamp >= thresholdMs
}

export function shouldReverseRedemption({
  status,
  stale,
  orderExists,
}: {
  status: ShopRedemptionRecoveryStatus
  stale: boolean
  orderExists: boolean
}) {
  return status === 'pending' && stale && !orderExists
}

function tableMissing(error: unknown) {
  const code = String((error as { code?: unknown })?.code || '')
  const message = String((error as { message?: unknown })?.message || '')
  return code === 'PGRST205' || /shop_redemption_recovery.*(does not exist|missing)/i.test(message)
}

/**
 * Best-effort durable record. If the migration has not been applied yet, the
 * shop must keep working; the caller still has in-process compensation.
 */
export async function beginRedemptionRecovery(orderId: string, skfId: string, points: number) {
  if (!isSupabaseReady() || points <= 0 || !orderId || !skfId) return false

  try {
    const { error } = await supabaseAdmin.from(TABLE).upsert(
      {
        order_id: orderId,
        skf_id: skfId,
        points,
        status: 'pending',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'order_id', ignoreDuplicates: true }
    )
    if (error) {
      if (!tableMissing(error)) {
        logger.warn('shop.recovery.begin_failed', { orderId, error })
      }
      return false
    }
    return true
  } catch (error) {
    if (!tableMissing(error)) {
      logger.warn('shop.recovery.begin_failed', { orderId, error })
    }
    return false
  }
}

async function updateStatus(
  orderId: string,
  status: ShopRedemptionRecoveryStatus,
  extra: Record<string, unknown> = {},
  onlyFrom?: ShopRedemptionRecoveryStatus
) {
  if (!isSupabaseReady()) return false

  let query = supabaseAdmin
    .from(TABLE)
    .update({ status, updated_at: new Date().toISOString(), ...extra })
    .eq('order_id', orderId)
  if (onlyFrom) query = query.eq('status', onlyFrom)

  const { data, error } = await query.select('order_id').maybeSingle()
  if (error) {
    if (!tableMissing(error)) {
      logger.warn('shop.recovery.update_failed', { orderId, status, error })
    }
    return false
  }
  return Boolean(data)
}

export async function getRedemptionRecovery(
  orderId: string
): Promise<ShopRedemptionRecoveryRecord | null> {
  if (!isSupabaseReady()) return null

  try {
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .select('order_id, skf_id, points, status, created_at')
      .eq('order_id', orderId)
      .maybeSingle()
    if (error || !data) {
      if (error && !tableMissing(error)) {
        logger.warn('shop.recovery.get_failed', { orderId, error })
      }
      return null
    }
    return {
      orderId: String(data.order_id || ''),
      skfId: String(data.skf_id || ''),
      points: Number(data.points || 0),
      status: String(data.status || 'pending') as ShopRedemptionRecoveryStatus,
      createdAt: String(data.created_at || ''),
    }
  } catch (error) {
    if (!tableMissing(error)) {
      logger.warn('shop.recovery.get_failed', { orderId, error })
    }
    return null
  }
}

/**
 * Claim a pending recovery row before restoring points. The status transition
 * is the mutual-exclusion token: a row can only be reversed once. If the
 * process dies after restoring but before marking `reversed`, the row stays
 * `reversing` for manual review instead of being reversed a second time.
 */
export function claimRedemptionReversal(orderId: string) {
  return updateStatus(orderId, 'reversing', {}, 'pending')
}

export function completeRedemptionRecovery(orderId: string) {
  return updateStatus(orderId, 'completed', {}, 'pending')
}

export function markRedemptionReversed(orderId: string) {
  return updateStatus(orderId, 'reversed', {}, 'reversing')
}

export function markRedemptionFailed(orderId: string, error: unknown) {
  return updateStatus(orderId, 'failed', {
    last_error: String((error as { message?: unknown })?.message || error || 'unknown'),
  })
}

export async function listStalePendingRedemptions(
  now: number = Date.now(),
  limit = 50
): Promise<ShopRedemptionRecoveryRecord[]> {
  if (!isSupabaseReady()) return []

  try {
    const { data, error } = await supabaseAdmin
      .from(TABLE)
      .select('order_id, skf_id, points, status, created_at')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(limit)

    if (error) {
      if (!tableMissing(error)) {
        logger.warn('shop.recovery.list_failed', { error })
      }
      return []
    }

    return (data || [])
      .map((row) => ({
        orderId: String(row.order_id || ''),
        skfId: String(row.skf_id || ''),
        points: Number(row.points || 0),
        status: String(row.status || 'pending') as ShopRedemptionRecoveryStatus,
        createdAt: String(row.created_at || ''),
      }))
      .filter(
        (row) =>
          row.orderId &&
          row.skfId &&
          row.points > 0 &&
          isRedemptionStale(row.createdAt, now)
      )
  } catch (error) {
    if (!tableMissing(error)) {
      logger.warn('shop.recovery.list_failed', { error })
    }
    return []
  }
}

/**
 * Reverse redemptions whose order never landed. A row is claimed
 * (`pending -> reversing`) before points are restored, so two concurrent
 * reconcilers cannot both restore the same order. If the process dies between
 * restore and the final status write, the row stays `reversing` for manual
 * review rather than being restored twice.
 */
export async function reconcileStaleShopRedemptions(now: number = Date.now()) {
  const stale = await listStalePendingRedemptions(now)
  let reversed = 0
  let completed = 0
  let failed = 0

  for (const record of stale) {
    const order = await getShopOrderById(record.orderId)
    if (order) {
      await completeRedemptionRecovery(record.orderId)
      completed += 1
      continue
    }

    const claimed = await claimRedemptionReversal(record.orderId)
    if (!claimed) continue

    try {
      await restoreRedeemedPoints(record.skfId, record.points, {
        orderId: record.orderId,
        reason: 'shop_order_recovered',
      })
      await markRedemptionReversed(record.orderId)
      reversed += 1
    } catch (error) {
      await markRedemptionFailed(record.orderId, error)
      logger.error('shop.recovery.restore_failed', {
        orderId: record.orderId,
        skfId: record.skfId,
        points: record.points,
        error,
      })
      failed += 1
    }
  }

  return { scanned: stale.length, reversed, completed, failed }
}
