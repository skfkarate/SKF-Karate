/**
 * Photo-consent policy.
 *
 * A public, active profile does NOT imply consent to publish a photograph, and
 * withdrawal must take effect immediately rather than after a cache expiry.
 */

import { describe, expect, it } from 'vitest'

import {
  PHOTO_WITHDRAWAL_LIMITATION,
  PUBLIC_ATHLETE_PHOTO_CACHE,
  isPhotoConsentWithdrawn,
  isProfilePhotoPubliclyVisible,
  profilePhotoCacheHeaders,
} from '@/lib/server/profile-photo-access'
import { filterPublicAchievements } from '@/lib/utils/athlete-achievements'

describe('profile photo visibility', () => {
  it('requires explicit approval AND consent; discontinuation is not a gate', () => {
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active', photoConsent: true })).toBe(true)
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'discontinued', photoConsent: true })).toBe(true)
    // A public profile without consent is not sufficient.
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active', photoConsent: false })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'inactive' })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: false, status: 'active', photoConsent: true })).toBe(false)
  })

  it('treats a missing consent as withdrawn when the profile is otherwise public', () => {
    expect(isPhotoConsentWithdrawn({ isPublic: true, status: 'active', photoConsent: false })).toBe(true)
    expect(isPhotoConsentWithdrawn({ isPublic: true, status: 'discontinued' })).toBe(true)
    expect(isPhotoConsentWithdrawn({ isPublic: true, status: 'active', photoConsent: true })).toBe(false)
    expect(isPhotoConsentWithdrawn({ isPublic: false, status: 'active' })).toBe(false)
  })

  it('forces revalidation even for an approved, visible photo', () => {
    const visible = profilePhotoCacheHeaders(true)
    expect(visible['Cache-Control']).toBe(PUBLIC_ATHLETE_PHOTO_CACHE)
    expect(visible['Cache-Control']).toContain('no-store')
    expect(visible['Cache-Control']).toContain('private')

    const withdrawn = profilePhotoCacheHeaders(false)
    expect(withdrawn['Cache-Control']).toContain('no-store')
    expect(withdrawn['Cache-Control']).toContain('must-revalidate')
    expect(withdrawn['Cache-Control']).toContain('private')
  })

  it('documents the unavoidable limitation instead of claiming full recall', () => {
    expect(PHOTO_WITHDRAWAL_LIMITATION).toContain('cannot be recalled')
    expect(PHOTO_WITHDRAWAL_LIMITATION).toContain('CDN')
  })
})

describe('public achievement privacy', () => {
  it('never exposes assessment evidence or nomination detail publicly', () => {
    const achievements = filterPublicAchievements([
      {
        id: 'a1',
        type: 'tournament-gold',
        date: '2026-02-01',
        title: 'Gold — State Championship',
        pointsAwarded: 315,
      },
      {
        id: 'a2',
        type: 'special-award',
        date: '2026-02-01',
        title: 'Outstanding Performance',
        observedTechnicalExcellence: 'Private examiner evidence',
        evidence: ['private://clip-1'],
        recognitionStatus: 'approved',
      },
    ])

    expect(achievements).toHaveLength(2)
    // Sensitive evaluation detail is not carried into the public payload.
    expect(JSON.stringify(achievements)).not.toContain('Private examiner evidence')
    expect(JSON.stringify(achievements)).not.toContain('private://clip-1')
  })
})