/**
 * R04 — strict bundled-asset photo references.
 *
 * A photo reference may point directly at a genuinely bundled same-origin
 * image (the gallery and the no-profile fallbacks). It may not point at an
 * arbitrary application path, an external origin, or any encoded traversal
 * that a proxy or filesystem could decode into a different file.
 */

import { describe, expect, it } from 'vitest'

import {
  getAthleteFallbackProfilePhoto,
  isLocalPublicAssetPhotoUrl,
  resolveAthleteProfilePhoto,
} from '@/lib/profile-photos'

describe('isLocalPublicAssetPhotoUrl', () => {
  it('accepts approved bundled gallery and fallback assets', () => {
    expect(isLocalPublicAssetPhotoUrl('/gallery/In Dojo 2 starred.jpeg')).toBe(true)
    expect(isLocalPublicAssetPhotoUrl('/gallery/IMG_1191.JPG.jpeg')).toBe(true)
    expect(isLocalPublicAssetPhotoUrl('/no-profile/no profile male.png')).toBe(true)
    expect(isLocalPublicAssetPhotoUrl('/no-profile/no profile female.png')).toBe(true)
  })

  it('rejects protocol-relative and external origins', () => {
    expect(isLocalPublicAssetPhotoUrl('//evil.example/photo.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('https://evil.example/photo.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('http://127.0.0.1:4401/gallery/x.png')).toBe(false)
  })

  it('rejects backslashes and encoded separators', () => {
    expect(isLocalPublicAssetPhotoUrl('/gallery\\..\\secret.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/%2e%2e/secret.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/x%2F..%2Fsecret.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/x%5csecret.png')).toBe(false)
  })

  it('rejects dot-segment traversal, including hidden segments', () => {
    expect(isLocalPublicAssetPhotoUrl('/gallery/../secret.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/../../etc/passwd.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/./x.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/.hidden/x.png')).toBe(false)
  })

  it('rejects arbitrary application paths and API routes', () => {
    expect(isLocalPublicAssetPhotoUrl('/api/profile-photos/SKF13MP001')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/shop/cart')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/secret.png')).toBe(false)
  })

  it('rejects ambiguous references and non-image files', () => {
    expect(isLocalPublicAssetPhotoUrl('/gallery/x.png?token=1')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/x.png#frag')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/x.png/extra')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/x.svg')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery/')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('/gallery//x.png')).toBe(false)
    expect(isLocalPublicAssetPhotoUrl('')).toBe(false)
  })
})

describe('resolveAthleteProfilePhoto with strict local assets', () => {
  it('renders an approved local gallery asset unchanged', () => {
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: '/gallery/In Dojo.jpeg' }))
      .toBe('/gallery/In Dojo.jpeg')
  })

  it('falls back instead of rendering an arbitrary local path or traversal', () => {
    const fallback = getAthleteFallbackProfilePhoto('male')
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: '/api/secrets' }))
      .toBe(fallback)
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: '/gallery/../../etc/passwd.png' }))
      .toBe(fallback)
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: '//evil.example/x.png' }))
      .toBe(fallback)
  })
})
