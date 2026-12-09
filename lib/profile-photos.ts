import { normaliseSkfId } from '@/lib/utils/registration'

const PROFILE_PHOTO_ROUTE = '/api/profile-photos'
const PROFILE_PHOTO_SKF_ID_PATTERN = /^SKF\d{2}[A-Z]{2}\d{3,}$/

/**
 * Any Supabase Storage object URL. Such a URL is a *direct* reference to the
 * stored image and, when the bucket is public, it bypasses every application
 * access control (consent, active status, public-profile eligibility) and any
 * cache/revocation policy. It is therefore never used for rendering.
 */
const DIRECT_STORAGE_URL_PATTERN = /\/storage\/v1\/object\/(?:public|sign|authenticated)\//i

export type ProfilePhotoSource = {
  skfId?: string | null
  photoUrl?: string | null
  gender?: string | null
}

function normalizePhotoSkfId(skfId: string | null | undefined) {
  const normalized = normaliseSkfId(String(skfId || ''))
  return PROFILE_PHOTO_SKF_ID_PATTERN.test(normalized) ? normalized : ''
}

/**
 * Approved directories of genuinely bundled, same-origin image assets. Only
 * these may be emitted directly as a photo reference. Everything else — an
 * arbitrary app path, an API route, an external origin or an encoded traversal
 * — could bypass the consent-gated delivery route and must be refused.
 */
const LOCAL_ASSET_ROOTS = new Set(['gallery', 'no-profile'])
const LOCAL_ASSET_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif|avif)$/i

/**
 * Strict validator for a same-origin bundled image asset (e.g. `/gallery/...`
 * or `/no-profile/...`).
 *
 * This is deliberately not `startsWith('/')`. A leading slash also matches:
 *   - protocol-relative `//evil.example/x.png`
 *   - arbitrary application paths such as `/api/...` or `/shop/...`
 *   - backslash paths and encoded separators (`%2f`, `%5c`) that a proxy or
 *     filesystem may decode into a different location
 *   - dot-segment traversal (`/gallery/../../etc/passwd`)
 *   - ambiguous references carrying a query, fragment or scheme separator
 *
 * Only a rooted path with an approved asset directory, non-empty non-dot
 * segments and an image extension is accepted.
 */
export function isLocalPublicAssetPhotoUrl(value: string) {
  const raw = String(value || '').trim()
  if (!raw) return false

  // Exactly one leading slash: reject external schemes and protocol-relative.
  if (!raw.startsWith('/') || raw.startsWith('//')) return false

  // Backslashes, percent-encoding and control bytes are never part of an
  // approved bundled asset reference and can be decoded into a different path.
  if (raw.includes('\\') || raw.includes('%') || raw.includes('\0')) return false
  if (/[\u0000-\u001f\u007f]/.test(raw)) return false

  // A query, fragment or colon makes the target ambiguous or external.
  if (/[?#:]/.test(raw)) return false

  // A file reference has no trailing slash.
  if (raw.endsWith('/')) return false

  const segments = raw.slice(1).split('/')
  if (segments.length < 2) return false

  for (const segment of segments) {
    if (!segment) return false
    // Reject `.`/`..` traversal and hidden dot-files.
    if (segment.startsWith('.')) return false
  }

  const [root, ...rest] = segments
  if (!LOCAL_ASSET_ROOTS.has(root)) return false

  return LOCAL_ASSET_IMAGE_EXTENSION.test(rest[rest.length - 1])
}

export function getAthleteFallbackProfilePhoto(gender: string | null | undefined) {
  return String(gender || '').toLowerCase() === 'female'
    ? '/no-profile/no profile female.png'
    : '/no-profile/no profile male.png'
}

/**
 * True when a stored `photo_url` is a direct Supabase Storage object URL.
 * Those values must be resolved through the consent-aware application route
 * instead of being emitted into a page.
 */
export function isDirectStoragePhotoUrl(value: string | null | undefined): boolean {
  return DIRECT_STORAGE_URL_PATTERN.test(String(value || ''))
}

/**
 * Extract the storage object path from a stored profile-photo reference.
 * Accepts a full public object URL or a bare object path. Returns '' when the
 * reference is not a profile-photo object.
 */
export function profilePhotoStoragePath(value: string | null | undefined): string {
  const raw = String(value || '').trim()
  if (!raw) return ''

  if (!isDirectStoragePhotoUrl(raw)) {
    // Already a bare object path such as `SKF13MP001/SKF13MP001.webp`. A value
    // that starts with `/` or carries a scheme is a public asset path/URL, not
    // a storage object.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith('/')) return ''
    return /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/.test(raw) ? raw : ''
  }

  try {
    const url = new URL(raw)
    const marker = '/storage/v1/object/public/'
    const index = url.pathname.indexOf(marker)
    if (index === -1) return ''
    const remainder = url.pathname.slice(index + marker.length)
    const bucketAndPath = remainder.split('/')
    bucketAndPath.shift() // drop bucket name
    return bucketAndPath.join('/')
  } catch {
    return ''
  }
}

export function getLocalProfilePhotoUrl(
  skfId: string | null | undefined,
  gender?: string | null
) {
  const normalizedSkfId = normalizePhotoSkfId(skfId)
  if (!normalizedSkfId) return ''

  const normalizedGender = String(gender || '').toLowerCase()
  const query = normalizedGender ? `?gender=${encodeURIComponent(normalizedGender)}` : ''
  return `${PROFILE_PHOTO_ROUTE}/${encodeURIComponent(normalizedSkfId)}${query}`
}

/**
 * Resolve the photo reference a page should render.
 *
 * A direct public storage URL is deliberately ignored: it would bypass the
 * consent gate in `/api/profile-photos/[skfId]`. Every stored photo — local
 * file or private storage object — is served through that route, which checks
 * public eligibility, active status and explicit photo consent before sending
 * any bytes and applies the documented cache policy.
 */
export function resolveAthleteProfilePhoto(source: ProfilePhotoSource) {
  const explicitPhotoUrl = String(source.photoUrl || '').trim()
  const hasStoredPhoto = Boolean(explicitPhotoUrl) && !explicitPhotoUrl.includes('/no-profile/')

  // A stored photo is either a direct storage URL (legacy public-bucket value)
  // or a bare object path (current format). Both are served through the
  // consent-aware route. Anything else is a public asset reference.
  const isStoredPhotoObject = hasStoredPhoto
    && (isDirectStoragePhotoUrl(explicitPhotoUrl) || profilePhotoStoragePath(explicitPhotoUrl) !== '')

  if (hasStoredPhoto && !isStoredPhotoObject) {
    // Allow explicitly approved same-origin public assets (e.g. bundled
    // `/no-profile/` or `/gallery/` references). Arbitrary external and
    // protocol-relative URLs are rejected so they cannot bypass the
    // consent-gated delivery route.
    if (isLocalPublicAssetPhotoUrl(explicitPhotoUrl)) return explicitPhotoUrl
    return getAthleteFallbackProfilePhoto(source.gender)
  }

  return getLocalProfilePhotoUrl(source.skfId, source.gender) || getAthleteFallbackProfilePhoto(source.gender)
}