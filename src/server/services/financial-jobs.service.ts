/**
 * Durable post-commit processor for shop checkout.
 *
 * Migration 090 writes notification and fee-reconciliation obligations into
 * `financial_processing_jobs` in the same transaction as the order. This service
 * drains that outbox with `SKIP LOCKED`, so:
 *
 *   - an order can never commit without its obligation being recorded;
 *   - a crash after commit leaves the job pending and it runs later;
 *   - two workers cannot process the same obligation concurrently;
 *   - a retry cannot duplicate the fee record (`sourceKey` is stable).
 *
 * Processing is at-least-once for notifications (a crash between send and
 * complete can re-send) and effectively-once for the fee ledger (the source
 * identity is idempotent).
 */

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { logger } from '@/src/server/lib/logger'
import { FeeOperationsService } from '@/src/server/services/fee-operations.service'
import { sendFeeTrackPushNotification } from '@/src/server/services/feetrack-push.service'
import { sendTelegramMessage } from '@/src/server/services/telegram.service'

export const CLAIM_FINANCIAL_JOBS_RPC = 'claim_financial_jobs'
export const COMPLETE_FINANCIAL_JOB_RPC = 'complete_financial_job'
export const RECOVER_FINANCIAL_JOBS_RPC = 'recover_financial_jobs'

export interface FinancialJob {
  id: string
  job_type: 'shop_notification' | 'shop_fee_reconciliation' | string
  processing_key: string
  source_type: string
  source_id: string
  attempts: number
  payload: Record<string, unknown>
}

export interface FinancialJobRunSummary {
  available: boolean
  claimed: number
  completed: number
  failed: number
  reason?: string
  recovered?: number
}

export interface FinancialJobFailure {
  id: string
  job_type: string
  processing_key: string
  source_type: string
  source_id: string
  attempts: number
  last_error: string | null
  status: string
  created_at: string
  updated_at: string
}

function isMissingFunction(error: unknown): boolean {
  const code = String((error as { code?: unknown })?.code || '')
  const message = String((error as { message?: unknown })?.message || '')
  return code === '42883' || code === 'PGRST202' || /function .*financial_job/i.test(message)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

function asNumber(value: unknown): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : 0
}

function buildShopFeeSourceLabel(orderId: string, items: unknown): string {
  const list = Array.isArray(items) ? items : []
  const summary = list
    .slice(0, 2)
    .map((item) => {
      const row = asRecord(item)
      const size = asString(row.size)
      return `${asNumber(row.quantity)}x ${asString(row.name)}${size ? ` (${size})` : ''}`
    })
    .join(', ')
  const remaining = list.length > 2 ? ` +${list.length - 2} more` : ''
  const label = `Shop Order ${orderId}${summary ? ` - ${summary}${remaining}` : ''}`
  return label.slice(0, 180)
}

async function handleShopNotification(job: FinancialJob): Promise<void> {
  const payload = job.payload
  const orderId = asString(payload.orderId) || job.source_id
  const customerName = asString(payload.customerName) || 'SKF Customer'
  const total = asNumber(payload.total)
  const itemCount = asNumber(payload.itemCount)

  const message = [
    '🔔 *New Shop Order in FeeTrack*',
    '',
    `*Customer:* ${customerName}`,
    `*Amount:* ₹${total.toLocaleString('en-IN')}`,
    `*Items:* ${itemCount} item${itemCount === 1 ? '' : 's'}`,
    '',
    'Open FeeTrack > Shop to fulfill',
  ].join('\n')

  const telegram = await sendTelegramMessage({ channel: 'orders', text: message, parseMode: 'Markdown' })
  if (!telegram.ok && !telegram.skipped) {
    logger.warn('shop.job.telegram_failed', { orderId, status: telegram.status, error: telegram.error })
    throw new Error(`telegram_failed:${telegram.status ?? 'unknown'}`)
  }

  await sendFeeTrackPushNotification({
    title: 'New Shop Order',
    body: `${customerName} • ₹${total.toLocaleString('en-IN')} • ${itemCount} item${itemCount === 1 ? '' : 's'}`,
    url: '/shop',
    tag: `shop-${orderId}`,
  })
}

async function handleFeeReconciliation(job: FinancialJob): Promise<void> {
  const payload = job.payload
  const orderId = asString(payload.orderId) || job.source_id
  const skfId = asString(payload.skfId)
  const total = asNumber(payload.total)

  if (!skfId) {
    // Guest orders have no fee obligation. Completing rather than retrying is
    // correct: there is nothing to reconcile.
    return
  }

  if (total <= 0) return

  await FeeOperationsService.recordPaidSourcePayment({
    skfId,
    feeType: 'other',
    month: asString(payload.month) || undefined,
    year: asNumber(payload.year) || undefined,
    amount: total,
    paymentMethod: 'upi_qr',
    paymentReference: orderId,
    notes: 'Recorded automatically from athlete shop checkout.',
    sourceKey: `shop:${orderId}`,
    sourceType: 'shop_order',
    sourceId: orderId,
    sourceLabel: buildShopFeeSourceLabel(orderId, payload.items),
    branchSnapshot: asString(payload.branch) || null,
    verifiedBy: 'Shop Checkout',
    paidAt: asString(payload.paidAt) || undefined,
    metadata: {
      orderId,
      orderStatus: asString(payload.status),
      fulfillmentMethod: 'dojo-pickup',
      subtotal: asNumber(payload.subtotal),
      shippingFee: asNumber(payload.shippingFee),
      discount: asNumber(payload.discount),
      pointsUsed: asNumber(payload.pointsUsed),
      promoCode: asString(payload.promoCode) || null,
      items: Array.isArray(payload.items) ? payload.items : [],
    },
  })
}

async function runJob(job: FinancialJob): Promise<void> {
  switch (job.job_type) {
    case 'shop_notification':
      return handleShopNotification(job)
    case 'shop_fee_reconciliation':
      return handleFeeReconciliation(job)
    default:
      // Unknown job types are parked as failed rather than retried forever.
      throw new Error(`unknown_job_type:${job.job_type}`)
  }
}

async function completeJob(
  job: FinancialJob,
  succeeded: boolean,
  error?: string
): Promise<void> {
  // Migration 111 fences completion on the attempt number this worker claimed.
  // If the claim expired and another worker re-claimed the job, the attempts
  // value has advanced and this stale worker must not overwrite the outcome.
  const { data, error: completeError } = await supabaseAdmin.rpc(COMPLETE_FINANCIAL_JOB_RPC, {
    p_id: job.id,
    p_succeeded: succeeded,
    p_error: error ?? null,
    p_retry_seconds: 60,
    p_expected_attempts: job.attempts,
  })
  if (completeError) {
    logger.warn('shop.job.complete_failed', { id: job.id, succeeded, error: completeError })
    return
  }
  if (data === false) {
    logger.warn('shop.job.complete_fenced', {
      id: job.id,
      attempts: job.attempts,
      reason: 'claim_superseded_or_unknown',
    })
  }
}

/**
 * Claim and process up to `limit` due jobs. Safe to call on every checkout and
 * from a periodic drain; concurrent callers cannot claim the same row.
 */
export async function recoverFinancialJobs(options: { limit?: number } = {}): Promise<{ available: boolean; recovered: number; reason?: string }> {
  if (!isSupabaseReady()) {
    return { available: false, recovered: 0, reason: 'supabase_not_ready' }
  }
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100))
  const { data, error } = await supabaseAdmin.rpc(RECOVER_FINANCIAL_JOBS_RPC, { p_limit: limit })
  if (error) {
    if (isMissingFunction(error)) {
      return { available: false, recovered: 0, reason: 'missing_rpc' }
    }
    logger.warn('shop.job.recover_failed', { error })
    return { available: true, recovered: 0, reason: 'recover_failed' }
  }
  const recovered = typeof data === 'number' ? data : Number(data ?? 0)
  return { available: true, recovered: Number.isFinite(recovered) ? recovered : 0 }
}

export async function listFailedFinancialJobs(options: { limit?: number } = {}): Promise<{ available: boolean; jobs: FinancialJobFailure[]; reason?: string }> {
  if (!isSupabaseReady()) return { available: false, jobs: [], reason: 'supabase_not_ready' }
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200))
  const { data, error } = await supabaseAdmin
    .from('financial_processing_jobs')
    .select('id,job_type,processing_key,source_type,source_id,attempts,last_error,status,created_at,updated_at')
    .eq('status', 'failed')
    .order('updated_at', { ascending: false })
    .limit(limit)
  if (error) {
    logger.warn('shop.job.list_failed_failed', { error })
    return { available: true, jobs: [], reason: 'query_failed' }
  }
  return { available: true, jobs: (data || []) as FinancialJobFailure[] }
}

export async function processPendingFinancialJobs(options: { limit?: number; recover?: boolean } = {}): Promise<FinancialJobRunSummary> {
  if (!isSupabaseReady()) {
    return { available: false, claimed: 0, completed: 0, failed: 0, reason: 'supabase_not_ready' }
  }

  const limit = Math.max(1, Math.min(options.limit ?? 10, 50))
  let recovered = 0
  if (options.recover !== false) {
    const rec = await recoverFinancialJobs({ limit })
    recovered = rec.recovered
    if (!rec.available && rec.reason === 'missing_rpc') {
      // continue to claim path which will also report missing
    }
  }
  const { data, error } = await supabaseAdmin.rpc(CLAIM_FINANCIAL_JOBS_RPC, { p_limit: limit })

  if (error) {
    if (isMissingFunction(error)) {
      return { available: false, claimed: 0, completed: 0, failed: 0, reason: 'missing_rpc' }
    }
    logger.warn('shop.job.claim_failed', { error })
    return { available: true, claimed: 0, completed: 0, failed: 0, reason: 'claim_failed' }
  }

  const rows = (Array.isArray(data) ? data : data ? [data] : []) as Array<Record<string, unknown>>
  let completed = 0
  let failed = 0

  for (const row of rows) {
    const job: FinancialJob = {
      id: asString(row.id),
      job_type: asString(row.job_type),
      processing_key: asString(row.processing_key),
      source_type: asString(row.source_type),
      source_id: asString(row.source_id),
      attempts: asNumber(row.attempts),
      payload: asRecord(row.payload),
    }

    try {
      await runJob(job)
      await completeJob(job, true)
      completed += 1
    } catch (jobError) {
      failed += 1
      const message = jobError instanceof Error ? jobError.message : String(jobError)
      logger.warn('shop.job.failed', { id: job.id, type: job.job_type, attempts: job.attempts, error: message })
      await completeJob(job, false, message.slice(0, 500))
    }
  }

  return { available: true, claimed: rows.length, completed, failed, recovered }
}
