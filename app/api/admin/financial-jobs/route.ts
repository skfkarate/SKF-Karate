import { AuthenticationError, AuthorizationError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { listFailedFinancialJobs, processPendingFinancialJobs, recoverFinancialJobs } from '@/src/server/services/financial-jobs.service'

const ADMIN_ROLES = new Set(['admin', 'instructor'])

function assertApiKey(request: Request) {
  const expected = process.env.FEETRACK_API_KEY
  if (!expected) throw new AuthenticationError('Integration key is not configured.')
  const actual = request.headers.get('x-feetrack-api-key') || ''
  if (!timingSafeStringEqual(actual, expected)) throw new AuthenticationError('Invalid integration key.')
}

/**
 * Missing/blank/malformed scope must never imply global authority.
 * Only an explicit global scope may run the global financial recovery drain.
 *
 * The durable financial job ledger is not branch-partitioned (no branch or
 * skf_id column on `financial_processing_jobs`; branch attribution exists only
 * as untyped payload data that cannot be trusted for authorization). Branch
 * scoping of `recover`/`process`/`list_failed` therefore cannot be made safe by
 * filtering, so those global operations are restricted to explicitly authorized
 * global administrators (and the secured cron worker), and a scoped instructor
 * is refused instead of being granted cross-branch access.
 */
function isExplicitGlobalScope(value: unknown) {
  const scope = String(value ?? '').trim().toLowerCase()
  if (!scope) return false
  return scope === 'all' || scope === 'global' || scope === 'both'
}

async function readStaff(request: Request) {
  const staff = await resolveFeeTrackStaffToken(request.headers.get('x-feetrack-staff-token'))
  if (!staff?.id || !staff.role) throw new AuthenticationError('Staff session is required.')
  if (!ADMIN_ROLES.has(staff.role)) throw new AuthorizationError('This role cannot manage financial jobs.')
  if (!isExplicitGlobalScope((staff as { branchScope?: unknown }).branchScope)) {
    throw new AuthorizationError(
      'Global financial recovery requires an explicitly authorized global administrator.'
    )
  }
  return staff
}

export const POST = withRoute({ rateLimit: { tier: 'authed' } }, async ({ request }) => {
  assertApiKey(request)
  await readStaff(request)

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') throw new ValidationError({ body: ['A JSON object is required.'] })
  const action = String(body.action || '')
  const limit = Number(body.limit ?? 25)

  if (action === 'recover') {
    const result = await recoverFinancialJobs({ limit })
    return Response.json({ success: result.available, data: result })
  }
  if (action === 'process') {
    // Recovery + claim + execute + fenced completion; independent of checkout traffic.
    const result = await processPendingFinancialJobs({ limit, recover: true })
    return Response.json({ success: result.available, data: result })
  }
  if (action === 'list_failed') {
    const result = await listFailedFinancialJobs({ limit })
    return Response.json({ success: result.available, data: result })
  }

  throw new ValidationError({ action: ['action must be recover, process, or list_failed.'] })
})