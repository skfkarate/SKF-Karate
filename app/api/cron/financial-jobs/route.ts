import { NextResponse } from 'next/server'

import { env } from '@/src/server/config/env'
import { logger } from '@/src/server/lib/logger'
import { withRoute } from '@/src/server/lib/route'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { processPendingFinancialJobs } from '@/src/server/services/financial-jobs.service'

export const maxDuration = 300

/**
 * Authorized, traffic-independent drain for the durable financial outbox.
 *
 * Checkout drains opportunistically after a successful order, but that is only
 * a convenience. If the worker is offline, a process crashes after commit, or
 * checkout traffic simply stops, this endpoint still recovers expired claims
 * and drains due obligations. It is safe to call repeatedly and uses the same
 * fenced claim/complete RPCs as the checkout drain.
 *
 * No provider is invoked unless the job is actually due; local acceptance uses
 * provider-free reconciliation jobs and notifications remain disabled.
 */
export const GET = withRoute(
  { rateLimit: { tier: 'sensitive', keySuffix: 'cron-financial-jobs' } },
  async ({ request }) => {
    // Fail closed: no configured secret, blank secret, or a non-matching bearer
    // token must never reach the worker drain.
    const secret = env.CRON_SECRET
    if (!secret || !secret.trim()) {
      return NextResponse.json({ error: 'Cron secret not configured' }, { status: 503 })
    }
    const presented = request.headers.get('authorization') || ''
    if (!timingSafeStringEqual(presented, `Bearer ${secret}`)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    try {
      const limit = Math.max(1, Math.min(Number(new URL(request.url).searchParams.get('limit') || 25), 100))
      const result = await processPendingFinancialJobs({ limit, recover: true })
      logger.info('cron.financial_jobs.drained', { ...result })
      return NextResponse.json({ success: result.available, data: result })
    } catch (error) {
      logger.error('cron.financial_jobs.failed', { error })
      return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 })
    }
  }
)
