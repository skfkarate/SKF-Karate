/**
 * Outbox completion fencing (migration 111 / INT finance defect closure).
 *
 * A worker claims a job with an attempt number. If its claim expires and another
 * worker re-claims the job, the first worker must not be able to write the
 * outcome. The service must therefore send the attempt number it claimed, and
 * the database refuses a stale completion.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  isSupabaseReady: vi.fn(() => true),
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: mocks.isSupabaseReady,
  supabaseAdmin: { rpc: mocks.rpc },
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: { recordPaidSourcePayment: vi.fn() },
}))
vi.mock('@/src/server/services/feetrack-push.service', () => ({
  sendFeeTrackPushNotification: vi.fn(),
}))
vi.mock('@/src/server/services/telegram.service', () => ({
  sendTelegramMessage: vi.fn(),
}))
vi.mock('@/src/server/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

const CLAIMED_JOB = {
  id: 'job-1',
  job_type: 'shop_fee_reconciliation',
  processing_key: 'shop_fee_reconciliation:ORDER-1',
  source_type: 'shop_order',
  source_id: 'ORDER-1',
  attempts: 3,
  // No student identity: a guest order has no fee obligation, so the handler
  // completes immediately without an external side effect.
  payload: {},
}

describe('processPendingFinancialJobs completion fencing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isSupabaseReady.mockReturnValue(true)
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'claim_financial_jobs') {
        return { data: [CLAIMED_JOB], error: null }
      }
      if (name === 'complete_financial_job') {
        return { data: true, error: null }
      }
      return { data: null, error: null }
    })
  })

  it('completes with the attempt number it claimed', async () => {
    const { processPendingFinancialJobs } = await import(
      '@/src/server/services/financial-jobs.service'
    )

    const summary = await processPendingFinancialJobs({ limit: 1 })

    const completeCall = mocks.rpc.mock.calls.find(
      ([name]) => name === 'complete_financial_job'
    )
    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0 })
    expect(completeCall?.[1]).toMatchObject({
      p_id: 'job-1',
      p_succeeded: true,
      p_expected_attempts: 3,
    })
  })

  it('treats a fenced (superseded) completion as a no-op, not a failure', async () => {
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'claim_financial_jobs') return { data: [CLAIMED_JOB], error: null }
      if (name === 'complete_financial_job') return { data: false, error: null }
      return { data: null, error: null }
    })
    const { processPendingFinancialJobs } = await import(
      '@/src/server/services/financial-jobs.service'
    )

    const summary = await processPendingFinancialJobs({ limit: 1 })

    expect(summary).toMatchObject({ claimed: 1, completed: 1, failed: 0 })
  })
})
