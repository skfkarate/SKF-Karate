import { describe, expect, it } from 'vitest'

import {
  isPhotoConsentWithdrawn,
  isProfilePhotoPubliclyVisible,
  profilePhotoCacheHeaders,
} from '@/lib/server/profile-photo-access'

describe('profile photo public visibility', () => {
  it('requires explicit approval and consent, never training status', () => {
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active', photoConsent: true })).toBe(true)
    // Discontinuation must not hide an approved, consented photograph.
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'inactive', photoConsent: true })).toBe(true)
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'discontinued', photoConsent: true })).toBe(true)
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'active' })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: true, status: 'inactive', photoConsent: false })).toBe(false)
    expect(isProfilePhotoPubliclyVisible({ isPublic: false, status: 'active', photoConsent: true })).toBe(false)
  })

  it('treats missing athletes and missing flags as non-public', () => {
    expect(isProfilePhotoPubliclyVisible(null)).toBe(false)
    expect(isProfilePhotoPubliclyVisible(undefined)).toBe(false)
    expect(isProfilePhotoPubliclyVisible({})).toBe(false)
  })

  it('treats a withdrawn consent on an approved profile as withdrawn', () => {
    expect(isPhotoConsentWithdrawn({ isPublic: true, photoConsent: false })).toBe(true)
    expect(isPhotoConsentWithdrawn({ isPublic: true, status: 'inactive', photoConsent: null })).toBe(true)
    // A non-public profile is not a "withdrawal"; there is no public photo.
    expect(isPhotoConsentWithdrawn({ status: 'active', photoConsent: null })).toBe(false)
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
