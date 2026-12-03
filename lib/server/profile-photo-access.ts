/**
 * Public visibility policy for athlete profile photos.
 *
 * Three independent conditions must ALL hold before a photo may be served
 * without authentication:
 *   1. the athlete profile is public,
 *   2. the athlete account is active,
 *   3. the athlete has explicitly given photo consent.
 *
 * A public profile does NOT imply consent to publish a photograph. When consent
 * is withdrawn, new access is refused immediately and the response is marked
 * non-cacheable so a browser or intermediary cannot keep serving an older copy.
 */

export type ProfilePhotoVisibilityInput = {
  isPublic?: boolean | null
  status?: string | null
  /** Explicit consent to publish a photograph. */
  photoConsent?: boolean | null
  consentGivenAt?: string | null
}

export function isProfilePhotoPubliclyVisible(
  athlete: ProfilePhotoVisibilityInput | null | undefined
): boolean {
  return Boolean(
    athlete
    && athlete.isPublic === true
    && athlete.status === 'active'
    && athlete.photoConsent === true
  )
}

/**
 * True when consent was explicitly withdrawn: the profile may still be public
 * but the photograph may not be served. `no-store` is required so a previously
 * cached copy is not replayed.
 */
export function isPhotoConsentWithdrawn(
  athlete: ProfilePhotoVisibilityInput | null | undefined
): boolean {
  if (!athlete) return false
  if (athlete.photoConsent === true) return false
  return Boolean(athlete.isPublic === true || athlete.status === 'active')
}

/**
 * Cache policy for a served photograph. Photos are only cached publicly while
 * every condition above holds; otherwise the response is private and
 * revalidated so withdrawal takes effect on the next request.
 */
export function profilePhotoCacheHeaders(visible: boolean): Record<string, string> {
  return visible
    ? { 'Cache-Control': PUBLIC_ATHLETE_PHOTO_CACHE }
    : { 'Cache-Control': 'private, no-store, must-revalidate' }
}

/**
 * Unavoidable limitation, documented rather than hidden: a copy already
 * downloaded or cached by a third party (browser cache, proxy, screenshot,
 * CDN edge that has not revalidated) cannot be recalled. Withdrawal prevents
 * new authorized access and any revalidation; CDN invalidation is a separate
 * operational step.
 */
export const PHOTO_WITHDRAWAL_LIMITATION =
  'Consent withdrawal prevents new authorised access and forces revalidation. Copies already downloaded, screenshotted, or cached by a third party cannot be recalled; purge the CDN edge cache separately.'

/** Fallback avatars are generic and never identify a person. */
export const PUBLIC_FALLBACK_PHOTO_CACHE = 'public, max-age=31536000, immutable'
export const PUBLIC_ATHLETE_PHOTO_CACHE = 'public, max-age=3600, stale-while-revalidate=86400'