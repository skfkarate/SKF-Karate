import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { NextResponse } from 'next/server'

import { getLocalProfilePhotoFile } from '@/lib/server/profile-photos'
import {
  PUBLIC_FALLBACK_PHOTO_CACHE,
  isPhotoConsentWithdrawn,
  isProfilePhotoPubliclyVisible,
  profilePhotoCacheHeaders,
} from '@/lib/server/profile-photo-access'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { getPortalAthleteFromCookies } from '@/lib/server/auth/require-portal-athlete'
import { getAthleteFallbackProfilePhoto, isDirectStoragePhotoUrl, profilePhotoStoragePath } from '@/lib/profile-photos'
import { checkRateLimit } from '@/lib/server/rate-limit'
import { supabaseAdmin } from '@/lib/server/supabase'

/** Bucket holding athlete profile photographs. */
const PROFILE_PHOTO_BUCKET = 'athlete-profile-photos'
const SAFE_STORAGE_PATH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/** Fallback avatars are generic and never identify a person. */
const FALLBACK_CONTENT_TYPE = 'image/png'

type StoredPhoto = {
  bytes: Uint8Array
  contentType: string
}

function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0].trim()
  return 'unknown'
}

/**
 * Read a stored profile photograph through the service-role client.
 *
 * Reading the object server-side (rather than emitting `getPublicUrl()`) keeps
 * delivery behind the application access-control check and makes it revocable:
 * once consent is withdrawn this function is never called again.
 */
function isSafeProfilePhotoStoragePath(skfId: string, storagePath: string): boolean {
  const normalized = String(storagePath || '').trim()
  if (!normalized) return false
  if (!SAFE_STORAGE_PATH.test(normalized)) return false
  if (normalized.includes('..') || normalized.startsWith('/') || normalized.includes('\\')) return false
  // Must belong to the same student namespace (historical validated refs may differ in extension).
  const prefix = `${skfId}/`
  if (!normalized.startsWith(prefix)) return false
  // Only image object paths.
  return /\.(webp|jpg|jpeg|png)$/i.test(normalized)
}

async function readStoredProfilePhoto(skfId: string, storagePath: string): Promise<StoredPhoto | null> {
  try {
    if (!isSafeProfilePhotoStoragePath(skfId, storagePath)) return null
    const { data, error } = await supabaseAdmin.storage
      .from(PROFILE_PHOTO_BUCKET)
      .download(storagePath)

    if (error || !data) return null

    const bytes = new Uint8Array(await data.arrayBuffer())
    return {
      bytes,
      contentType: data.type || 'image/webp',
    }
  } catch {
    return null
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ skfId: string }> }
) {
  try {
    const { skfId } = await params

    if (/[\\/]/.test(skfId)) {
      return new NextResponse(null, { status: 400 })
    }

    const ip = getClientIp(request)
    const rateLimitResult = checkRateLimit('profile-photos', ip, { limit: 60, windowMs: 60_000 })
    if (!rateLimitResult.allowed) {
      return new NextResponse(null, { status: 429 })
    }

    const athlete = await getAthleteBySkfIdLive(skfId)
    const photoVisible = isProfilePhotoPubliclyVisible(athlete)

    // Legitimate own-profile access: authenticated portal athlete may view own photo
    // even when public consent/visibility is off (still requires active authenticated identity).
    let ownProfileAccess = false
    if (!photoVisible && athlete) {
      try {
        const portal = await getPortalAthleteFromCookies()
        ownProfileAccess = Boolean(portal?.session?.skfId && portal.session.skfId === athlete.skfId)
      } catch {
        ownProfileAccess = false
      }
    }

    // A stored photo identifies a real athlete. Serve it publicly only when the same
    // athlete would be visible on the public profile page AND has given explicit
    // photo consent. Hidden, inactive or consent-withdrawn athletes respond 404
    // (not the generic fallback) so the endpoint does not confirm that the
    // athlete exists, and the response is revalidated so a withdrawal takes
    // effect immediately.
    if (!photoVisible && !ownProfileAccess) {
      return new NextResponse(null, {
        status: 404,
        headers: {
          'Cache-Control': isPhotoConsentWithdrawn(athlete)
            ? 'private, no-store, must-revalidate'
            : 'no-store',
        },
      })
    }

    const gender = athlete?.gender ?? null
    const rawPhotoRef = String(athlete?.photoUrl || '').trim()
    const storedPath = profilePhotoStoragePath(rawPhotoRef)
    // Reject arbitrary external/non-storage URLs for stored-photo resolution.
    const isAllowedStoredRef = !rawPhotoRef || rawPhotoRef.includes('/no-profile/') || isDirectStoragePhotoUrl(rawPhotoRef) || storedPath !== ''

    // 1. Local development/staging copy of the approved photograph.
    const photoFile = getLocalProfilePhotoFile(skfId)
    if (photoFile) {
      const file = await readFile(photoFile.filePath)
      return new NextResponse(new Uint8Array(file), {
        headers: {
          ...profilePhotoCacheHeaders(true),
          'Content-Type': photoFile.contentType,
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    // 2. The authoritative copy lives in private storage. It is read with the
    //    service-role client after the consent check above, so no public URL is
    //    ever produced for it.
    if (storedPath && isAllowedStoredRef) {
      const stored = await readStoredProfilePhoto(skfId, storedPath)
      if (stored) {
        return new NextResponse(stored.bytes.buffer as ArrayBuffer, {
          headers: {
            ...profilePhotoCacheHeaders(true),
            'Content-Type': stored.contentType,
            'X-Content-Type-Options': 'nosniff',
          },
        })
      }
    }

    // 3. No approved photograph is available. Serve the generic fallback, which
    //    never identifies a person.
    const fallbackPathname = getAthleteFallbackProfilePhoto(gender)
    const fallbackFilePath = path.join(
      process.cwd(),
      'public',
      fallbackPathname.replace(/^\/+/, '')
    )
    const fallbackFile = await readFile(fallbackFilePath)

    return new NextResponse(new Uint8Array(fallbackFile), {
      headers: {
        'Cache-Control': PUBLIC_FALLBACK_PHOTO_CACHE,
        'Content-Type': FALLBACK_CONTENT_TYPE,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch {
    return new NextResponse(null, { status: 404 })
  }
}