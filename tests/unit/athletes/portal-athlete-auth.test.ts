import { describe, expect, it } from 'vitest'

import { isEligiblePortalAthlete, isEligiblePortalCertificateOwner } from '@/lib/server/auth/portal-athlete'

describe('portal athlete eligibility', () => {
  it('allows active athlete records', () => {
    expect(isEligiblePortalAthlete({ skfId: 'SKF26MP001', status: 'active' })).toBe(true)
  })

  it('rejects inactive, alumni, and missing athlete records', () => {
    expect(isEligiblePortalAthlete(null)).toBe(false)
    expect(isEligiblePortalAthlete({ skfId: 'SKF26MP001', status: 'inactive' })).toBe(false)
    expect(isEligiblePortalAthlete({ skfId: 'SKF26MP001', status: 'alumni' })).toBe(false)
  })

  it('grants former students certificate-owner access only to a real identity', () => {
    expect(isEligiblePortalCertificateOwner({ skfId: 'SKF26MP001', status: 'former' })).toBe(true)
    expect(isEligiblePortalCertificateOwner({ skfId: 'SKF26MP001', status: 'discontinued' })).toBe(true)
    expect(isEligiblePortalCertificateOwner({ skfId: 'SKF26MP001', status: 'inactive' })).toBe(true)
    expect(isEligiblePortalCertificateOwner({ skfId: 'SKF26MP001', status: 'active' })).toBe(true)
    // A missing identity or an unrelated status never becomes a certificate owner.
    expect(isEligiblePortalCertificateOwner(null)).toBe(false)
    expect(isEligiblePortalCertificateOwner({ skfId: null, status: 'former' })).toBe(false)
    expect(isEligiblePortalCertificateOwner({ skfId: 'SKF26MP001', status: 'applicant' })).toBe(false)
  })

  it('does not widen former-student certificate ownership into ordinary portal eligibility', () => {
    expect(isEligiblePortalAthlete({ skfId: 'SKF26MP001', status: 'former' })).toBe(false)
    expect(isEligiblePortalAthlete({ skfId: 'SKF26MP001', status: 'discontinued' })).toBe(false)
  })
})
