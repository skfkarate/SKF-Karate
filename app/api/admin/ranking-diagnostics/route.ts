import { AuthenticationError, AuthorizationError, NotFoundError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { canAccessBranch } from '@/lib/server/auth/branch-scope'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { buildRankingDiagnostics } from '@/lib/ranking/diagnostics'

const DIAGNOSTIC_ROLES = new Set(['admin', 'instructor', 'fee_manager', 'fee_viewer'])

function assertApiKey(request: Request) {
  const expected = process.env.FEETRACK_API_KEY
  if (!expected) throw new AuthenticationError('Integration key is not configured.')
  const actual = request.headers.get('x-feetrack-api-key') || ''
  if (!timingSafeStringEqual(actual, expected)) {
    throw new AuthenticationError('Invalid integration key.')
  }
}

async function readStaff(request: Request) {
  const token = request.headers.get('x-feetrack-staff-token')
  const staff = await resolveFeeTrackStaffToken(token)
  if (!staff?.id || !staff.role) throw new AuthenticationError('Staff session is required.')
  if (!DIAGNOSTIC_ROLES.has(staff.role)) {
    throw new AuthorizationError('This role cannot read ranking diagnostics.')
  }
  return staff
}

/**
 * Read-only ranking diagnostics.
 *
 * Explains the achievement points that already exist on an athlete record.
 * It does not calculate, activate or persist a ranking policy, and it never
 * returns phone numbers, email addresses or fee balances.
 */
export const GET = withRoute(
  { rateLimit: { tier: 'authed' } },
  async ({ request }) => {
    assertApiKey(request)
    const staff = await readStaff(request)

    const skfId = String(new URL(request.url).searchParams.get('skfId') || '').trim()
    if (!skfId) {
      throw new ValidationError({ skfId: ['skfId is required.'] })
    }

    const athlete = await getAthleteBySkfIdLive(skfId)
    if (!athlete) throw new NotFoundError('Athlete not found.')

    // Branch scope is part of the diagnostic authority too: a scoped staff
    // member must not be able to read another branch's points by SKF ID.
    const scope = (staff as { branchScope?: string }).branchScope
    if (!canAccessBranch(scope, athlete.branchName)) {
      throw new AuthorizationError('This student is outside your branch scope.')
    }

    const diagnostics = buildRankingDiagnostics({
      skfId: athlete.skfId,
      athleteName: `${athlete.firstName} ${athlete.lastName}`.trim(),
      branchName: athlete.branchName,
      currentBelt: athlete.currentBelt,
      achievements: (athlete.achievements || []) as Parameters<
        typeof buildRankingDiagnostics
      >[0]['achievements'],
      // Reward points are surfaced only as an excluded total, never mixed into
      // a sporting score.
      rewardPointsBalance: athlete.pointsBalance,
    })

    return Response.json({
      success: true,
      data: diagnostics,
    })
  }
)
