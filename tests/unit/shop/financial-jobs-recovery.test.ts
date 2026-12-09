/**
 * C7 application-level financial recovery and worker failure acceptance.
 *
 * These tests exercise the real service against a synthetic RPC/database
 * interface: recovery is invoked before claim, a provider failure completes the
 * claim with fencing, a successful reconciliation is completed once, and failed
 * jobs remain visible to an authorized operator.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  isSupabaseReady: vi.fn(() => true),
  recordPaidSourcePayment: vi.fn(),
  sendTelegramMessage: vi.fn(),
  sendPush: vi.fn(),
  failedRows: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: mocks.isSupabaseReady,
  supabaseAdmin: { rpc: mocks.rpc, from: mocks.from },
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: { recordPaidSourcePayment: mocks.recordPaidSourcePayment },
}))

vi.mock('@/src/server/services/feetrack-push.service', () => ({
  sendFeeTrackPushNotification: mocks.sendPush,
}))

vi.mock('@/src/server/services/telegram.service', () => ({
  sendTelegramMessage: mocks.sendTelegramMessage,
}))

vi.mock('@/src/server/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

const RECONCILIATION_JOB = {
  id: 'job-reconcile-1',
  job_type: 'shop_fee_reconciliation',
  processing_key: 'shop_fee_reconciliation:ORDER-1',
  source_type: 'shop_order',
  source_id: 'ORDER-1',
  attempts: 2,
  payload: {
    orderId: 'ORDER-1',
    skfId: 'SKF90REC001',
    total: 450,
    month: 'July',
    year: 2026,
    status: 'processing',
    items: [{ name: 'Gloves', quantity: 1, size: 'M' }],
  },
}

function installDbDouble() {
  mocks.from.mockImplementation((table: string) => {
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = () => chain
    chain.order = () => chain
    chain.limit = async () => ({ data: table === 'financial_processing_jobs' ? mocks.failedRows : [], error: null })
    return chain
  })
}

describe('C7 financial job recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isSupabaseReady.mockReturnValue(true)
    mocks.failedRows = [
      {
        id: 'job-permanent',
        job_type: 'shop_notification',
        processing_key: 'shop_notification:ORDER-PERM',
        source_type: 'shop_order',
        source_id: 'ORDER-PERM',
        attempts: 10,
        last_error: 'provider permanently rejected',
        status: 'failed',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:05:00Z',
      },
    ]
    mocks.recordPaidSourcePayment.mockResolvedValue(undefined)
    mocks.sendTelegramMessage.mockResolvedValue({ ok: true, skipped: false })
    mocks.sendPush.mockResolvedValue(undefined)
    installDbDouble()
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'recover_financial_jobs') return { data: 2, error: null }
      if (name === 'claim_financial_jobs') return { data: [RECONCILIATION_JOB], error: null }
      if (name === 'complete_financial_job') return { data: true, error: null }
      return { data: null, error: null }
    })
  })

  it('recovers before claim and reports recovery through the app service', async () => {
    const { processPendingFinancialJobs } = await import('@/src/server/services/financial-jobs.service')
    const summary = await processPendingFinancialJobs({ limit: 5 })

    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0, recovered: 2 })
    expect(mocks.rpc.mock.calls.map(([name]) => name).slice(0, 2)).toEqual([
      'recover_financial_jobs',
      'claim_financial_jobs',
    ])
    expect(mocks.recordPaidSourcePayment).toHaveBeenCalledTimes(1)
    expect(mocks.rpc).toHaveBeenCalledWith('complete_financial_job', expect.objectContaining({
      p_id: 'job-reconcile-1',
      p_succeeded: true,
      p_expected_attempts: 2,
    }))
  })

  it('completes a provider failure with the claimed attempt and leaves it retryable', async () => {
    mocks.recordPaidSourcePayment.mockRejectedValue(new Error('provider_down'))

    const { processPendingFinancialJobs } = await import('@/src/server/services/financial-jobs.service')
    const summary = await processPendingFinancialJobs({ limit: 5 })

    expect(summary).toMatchObject({ claimed: 1, completed: 0, failed: 1 })
    const completion = mocks.rpc.mock.calls.find(([name]) => name === 'complete_financial_job')
    expect(completion?.[1]).toMatchObject({
      p_id: 'job-reconcile-1',
      p_succeeded: false,
      p_error: 'provider_down',
      p_expected_attempts: 2,
    })
  })

  it('returns the permanent-failure queue for authorized operator visibility', async () => {
    const { listFailedFinancialJobs } = await import('@/src/server/services/financial-jobs.service')
    const result = await listFailedFinancialJobs({ limit: 10 })

    expect(result.available).toBe(true)
    expect(result.jobs).toHaveLength(1)
    expect(result.jobs[0]).toMatchObject({
      id: 'job-permanent',
      status: 'failed',
      attempts: 10,
      last_error: 'provider permanently rejected',
    })
  })

  it('fails closed when the recovery RPC is not deployed', async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'recover_financial_jobs') {
        return { data: null, error: { code: 'PGRST202', message: 'function not found' } }
      }
      return { data: null, error: null }
    })

    const { recoverFinancialJobs } = await import('@/src/server/services/financial-jobs.service')
    const result = await recoverFinancialJobs({ limit: 5 })

    expect(result).toEqual({ available: false, recovered: 0, reason: 'missing_rpc' })
  })
})
