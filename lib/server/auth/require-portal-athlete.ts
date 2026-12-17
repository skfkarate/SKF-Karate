import { cache } from 'react'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'

import { COOKIE_NAME, verifyJWT } from '@/lib/server/auth/portal'
import {
  buildCanonicalPortalSession,
  isEligiblePortalAthlete,
  isEligiblePortalCertificateOwner,
} from '@/lib/server/auth/portal-athlete'
import { buildPortalLoginUrl } from '@/lib/server/auth/portal-callback'
import { resolveServerAthleteProfilePhoto } from '@/lib/server/profile-photos'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'

export const getPortalAthleteFromCookies = cache(async function getPortalAthleteFromCookies(options: { allowCertificateOwner?: boolean } = {}) {
  const cookieStore = await cookies()
  const token = cookieStore.get(COOKIE_NAME)?.value
  const session = token ? verifyJWT(token) : null

  if (!session?.skfId) {
    return null
  }

  const athlete = await getAthleteBySkfIdLive(session.skfId)
  const isActive = isEligiblePortalAthlete(athlete)
  const isCertOwner = isEligiblePortalCertificateOwner(athlete)
  const eligible = options.allowCertificateOwner ? isCertOwner : isActive
  if (!athlete || !eligible) {
    return null
  }

  return {
    session: buildCanonicalPortalSession(session, athlete),
    athlete: {
      ...athlete,
      photoUrl: resolveServerAthleteProfilePhoto(athlete),
    },
    isActive,
    certificateOwnerOnly: !isActive && isCertOwner,
  }
})

export async function requirePortalAthlete(options: { redirectTo?: string; callbackUrl?: string; allowCertificateOwner?: boolean } = {}) {
  const result = await getPortalAthleteFromCookies({ allowCertificateOwner: options.allowCertificateOwner })
  if (!result) {
    redirect(options.redirectTo || (options.callbackUrl ? buildPortalLoginUrl(options.callbackUrl) : '/portal/login'))
  }
  return result
}
