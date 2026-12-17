import { getPortalSession } from '@/lib/server/auth/portal'
import { resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { canAccessBranch } from '@/lib/server/auth/branch-scope'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { AuthenticationError, AuthorizationError } from '@/src/server/lib/errors'

export type CertificatePrincipal =
  | { kind: 'student'; skfId: string }
  | { kind: 'staff'; id: string; role: string; branchScope: string }

export async function certificatePrincipal(request: Request): Promise<CertificatePrincipal> {
  const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1]
  if (bearer) {
    const staff = await resolveFeeTrackStaffToken(bearer)
    if (!staff) throw new AuthenticationError()
    return { kind: 'staff', id: staff.id, role: staff.role, branchScope: staff.branchScope || '' }
  }
  const session = getPortalSession(request)
  if (!session?.skfId) throw new AuthenticationError()
  // A valid signed athlete identity grants document access only, including
  // historical documents after discontinuation. It grants no membership rights.
  // Ownership is enforced per-certificate by assertStudentOwnsCertificate (403).
  const athlete = await getAthleteBySkfIdLive(session.skfId)
  if (!athlete || athlete.admissionPending) throw new AuthenticationError()
  // Document access is allowed for any real athlete identity record (including
  // discontinued/former). Status is not used to grant unrelated portal access.
  return { kind: 'student', skfId: athlete.skfId }
}

export async function assertCertificateAccess(principal: CertificatePrincipal, skfId: string) {
  if (principal.kind === 'student') {
    if (principal.skfId.toUpperCase() !== skfId.toUpperCase()) throw new AuthorizationError()
    return
  }
  if (!['admin', 'instructor'].includes(principal.role)) throw new AuthorizationError()
  const athlete = await getAthleteBySkfIdLive(skfId)
  if (!athlete || !canAccessBranch(principal.branchScope, athlete.branchName)) throw new AuthorizationError()
}
