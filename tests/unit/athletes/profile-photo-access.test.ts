import { describe, expect, it } from 'vitest'

import { isProfilePhotoPubliclyVisible } from '@/lib/server/profile-photo-access'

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
})
