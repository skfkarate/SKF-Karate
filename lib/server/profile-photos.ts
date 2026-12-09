import { existsSync } from 'node:fs'
import path from 'node:path'

import {
  getAthleteFallbackProfilePhoto,
  isDirectStoragePhotoUrl,
  isLocalPublicAssetPhotoUrl,
  profilePhotoStoragePath,
  type ProfilePhotoSource,
} from '@/lib/profile-photos'
import { normaliseSkfId } from '@/lib/utils/registration'

const PROFILE_PHOTOS_DIR = path.resolve(process.cwd(), 'SKF Photos')
const PROFILE_PHOTO_SKF_ID_PATTERN = /^SKF\d{2}[A-Z]{2}\d{3,}$/
const PROFILE_PHOTO_EXTENSIONS = ['webp', 'jpg', 'jpeg', 'png'] as const

const PROFILE_PHOTO_CONTENT_TYPES: Record<(typeof PROFILE_PHOTO_EXTENSIONS)[number], string> = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
}

export type LocalProfilePhotoFile = {
  skfId: string
  filePath: string
  contentType: string
}

function normalizePhotoSkfId(skfId: string | null | undefined) {
  const normalized = normaliseSkfId(String(skfId || ''))
  return PROFILE_PHOTO_SKF_ID_PATTERN.test(normalized) ? normalized : ''
}

function buildProfilePhotoPath(skfId: string, extension: (typeof PROFILE_PHOTO_EXTENSIONS)[number]) {
  const filePath = path.resolve(PROFILE_PHOTOS_DIR, `${skfId}.${extension}`)
  if (!filePath.startsWith(`${PROFILE_PHOTOS_DIR}${path.sep}`)) return null
  return filePath
}

export function getLocalProfilePhotoFile(skfId: string | null | undefined): LocalProfilePhotoFile | null {
  const normalizedSkfId = normalizePhotoSkfId(skfId)
  if (!normalizedSkfId) return null

  for (const extension of PROFILE_PHOTO_EXTENSIONS) {
    const filePath = buildProfilePhotoPath(normalizedSkfId, extension)
    if (filePath && existsSync(filePath)) {
      return {
        skfId: normalizedSkfId,
        filePath,
        contentType: PROFILE_PHOTO_CONTENT_TYPES[extension],
      }
    }
  }

  return null
}

/**
 * Server-side equivalent of `resolveAthleteProfilePhoto`.
 *
 * A direct Supabase Storage object URL is never emitted into a page: it would
 * bypass the consent gate in `/api/profile-photos/[skfId]` and could not be
 * revoked when consent is withdrawn. Stored photos are resolved through that
 * route, which re-checks public eligibility, active status and photo consent on
 * every request.
 */
export function resolveServerAthleteProfilePhoto(source: ProfilePhotoSource) {
  const explicitPhotoUrl = String(source.photoUrl || '').trim()
  const hasStoredPhoto = Boolean(explicitPhotoUrl) && !explicitPhotoUrl.includes('/no-profile/')

  const isStoredPhotoObject = hasStoredPhoto
    && (isDirectStoragePhotoUrl(explicitPhotoUrl) || profilePhotoStoragePath(explicitPhotoUrl) !== '')

  if (hasStoredPhoto && !isStoredPhotoObject) {
    // Allow explicitly approved same-origin public assets. Arbitrary external
    // and protocol-relative URLs are not allowed for athlete photos.
    if (isLocalPublicAssetPhotoUrl(explicitPhotoUrl)) return explicitPhotoUrl
    return getAthleteFallbackProfilePhoto(source.gender)
  }

  const normalizedSkfId = normalizePhotoSkfId(source.skfId)

  // A stored photo is served through the consent-aware route. The route itself
  // decides between the local copy, private storage and the generic fallback.
  // Returning the fallback here just because no local file exists would
  // silently hide a perfectly valid private storage photo.
  const photoFile = getLocalProfilePhotoFile(source.skfId)
  const hasRenderableStoredPhoto = isStoredPhotoObject || Boolean(photoFile)

  if (normalizedSkfId && hasRenderableStoredPhoto) {
    return `/api/profile-photos/${encodeURIComponent(normalizedSkfId)}`
  }

  return photoFile
    ? `/api/profile-photos/${encodeURIComponent(photoFile.skfId)}`
    : getAthleteFallbackProfilePhoto(source.gender)
}
