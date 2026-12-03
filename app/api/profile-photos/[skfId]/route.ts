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
import { getAthleteFallbackProfilePhoto } from '@/lib/profile-photos'
import { checkRateLimit } from '@/lib/server/rate-limit'

function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0].trim()
  return 'unknown'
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

    const photoFile = getLocalProfilePhotoFile(skfId)

    if (!photoFile) {
      const gender = new URL(request.url).searchParams.get('gender')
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
          'Content-Type': 'image/png',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    // A stored photo identifies a real athlete. Serve it only when the same
    // athlete would be visible on the public profile page AND has given explicit
    // photo consent. Hidden, inactive or consent-withdrawn athletes respond 404
    // (not the generic fallback) so the endpoint does not confirm that the
    // athlete exists, and the response is revalidated so a withdrawal takes
    // effect immediately.
    const athlete = await getAthleteBySkfIdLive(photoFile.skfId)
    const photoVisible = isProfilePhotoPubliclyVisible(athlete)
    if (!photoVisible) {
      return new NextResponse(null, {
        status: 404,
        headers: {
          'Cache-Control': isPhotoConsentWithdrawn(athlete)
            ? 'private, no-store, must-revalidate'
            : 'no-store',
        },
      })
    }

    const file = await readFile(photoFile.filePath)

    return new NextResponse(new Uint8Array(file), {
      headers: {
        ...profilePhotoCacheHeaders(true),
        'Content-Type': photoFile.contentType,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch {
    return new NextResponse(null, { status: 404 })
  }
}
