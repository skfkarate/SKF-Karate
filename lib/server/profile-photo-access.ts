/**
 * Public visibility policy for athlete profile photos.
 *
 * Two independent conditions must ALL hold before a photo may be served
 * without authentication:
 *   1. the athlete profile is explicitly approved as public,
 *   2. the athlete has explicitly given photo consent.
 *
 * Training status is deliberately not a condition. Discontinuing training
 * must not hide an approved profile photograph or its history. A public
 * profile still does NOT imply consent to publish a photograph. When consent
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
  return Boolean(athlete && athlete.isPublic === true && athlete.photoConsent === true)
}

/**
 * True when consent was explicitly withdrawn: the profile may still be public
 * but the photograph may not be served. `no-store` is required so a previously
 * cached copy is not replayed.
 */
export function isPhotoConsentWithdrawn(
  athlete: ProfilePhotoVisibilityInput | null | undefined
): boolean {
  if (!athlete || athlete.isPublic !== true) return false
  return athlete.photoConsent !== true
}

/**
 * Cache policy for a served photograph.
 *
 * A consent-gated photograph is an identifying image whose permission can be
 * withdrawn at any time. It must never be stored in a shared/public cache,
 * because that copy would outlive the withdrawal. Every response is therefore
 * private and non-storable, so the next request re-checks consent and
 * eligibility. Only the generic fallback avatar may be cached publicly.
 */
export function profilePhotoCacheHeaders(visible: boolean): Record<string, string> {
  // `visible` is retained in the signature because the route and its callers
  // already pass it, but a visible photo is not public-cacheable either.
  return visible
    ? { 'Cache-Control': PHOTO_PRIVATE_NO_STORE_CACHE }
    : { 'Cache-Control': PHOTO_PRIVATE_NO_STORE_CACHE }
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

/**
 * A real athlete photograph is consent-gated and revocable. It is never
 * public-cacheable: a shared cache must revalidate on every request so a
 * withdrawal is honoured immediately.
 */
export const PHOTO_PRIVATE_NO_STORE_CACHE = 'private, no-store, must-revalidate'

/**
 * @deprecated Kept only so an older import does not break; it is no longer an
 * acceptable cache policy for an identifying photograph. Use
 * `PHOTO_PRIVATE_NO_STORE_CACHE`.
 */
export const PUBLIC_ATHLETE_PHOTO_CACHE = PHOTO_PRIVATE_NO_STORE_CACHE