import { describe, expect, it } from 'vitest'

import {
  isPhotoConsentWithdrawn,
  isProfilePhotoPubliclyVisible,
  profilePhotoCacheHeaders,
} from '@/lib/server/profile-photo-access'

describe('profile photo public visibility', () => {
  it('is visible only for public, active athletes', () => {
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active' })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'inactive' })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: false, status: 'active' })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: false, status: 'inactive' })).toBe(false)
  })

  it('treats missing athletes and missing flags as non-public', () => {
    expect(isProfilePhotoPubliclyVisible(null)).toBe(false)
    expect(isProfilePhotoPubliclyVisible(undefined)).toBe(false)
    expect(isProfilePhotoPubliclyVisible({})).toBe(false)
  })

  it('publishes only with explicit consent', () => {
    expect(
      isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active', photoConsent: true })
    ).toBe(true)
    expect(
      isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active', photoConsent: false })
    ).toBe(false)
  })

  it('treats a withdrawn consent on a public/active profile as withdrawn', () => {
    expect(isPhotoConsentWithdrawn({ isPublic: true, photoConsent: false })).toBe(true)
    expect(isPhotoConsentWithdrawn({ status: 'active', photoConsent: null })).toBe(true)
    expect(isPhotoConsentWithdrawn({ isPublic: true, photoConsent: true })).toBe(false)
    expect(isPhotoConsentWithdrawn(null)).toBe(false)
  })

  it('never allows a real photo to be publicly cached, visible or not', () => {
    // A shared cache copy would outlive a consent withdrawal, so every real
    // photo response must be private and non-storable.
    expect(profilePhotoCacheHeaders(true)['Cache-Control']).toBe(
      'private, no-store, must-revalidate'
    )
    expect(profilePhotoCacheHeaders(false)['Cache-Control']).toBe(
      'private, no-store, must-revalidate'
    )
  })
})
