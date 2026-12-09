/**
 * Public-facing privacy of athlete achievements.
 *
 * The public profile must be built from an explicit allowlist, never from a
 * full athlete record with a few known private fields removed, and it must
 * never forward arbitrary stored free text.
 */

import { describe, expect, it } from 'vitest'

import {
  PUBLIC_ACHIEVEMENT_FIELDS,
  buildPublicAchievementDescription,
  isAchievementPubliclyVisible,
  publicBeltExaminationOutcome,
  sanitisePublicAchievement,
} from '@/lib/utils/athlete-achievements'
import {
  isDirectStoragePhotoUrl,
  profilePhotoStoragePath,
  resolveAthleteProfilePhoto,
} from '@/lib/profile-photos'

describe('public achievement DTO', () => {
  it('drops private assessment, nomination and staff notes', () => {
    const sanitised = sanitisePublicAchievement({
      type: 'belt-pass',
      date: '2026-02-08',
      beltEarned: 'black-1st-dan',
      remarks: 'Needs stronger kumite timing.',
      examinerNotes: 'Panel disagreed on timing.',
      observedTechnicalExcellence: 'poor',
      recognitionReason: 'internal nomination rationale',
      evidence: 'internal evidence link',
      nominationId: 'nom_1',
      assessedBy: 'staff_1',
      staffNotes: 'follow up with parent',
      sourceParticipantId: 'part_1',
      parentPhone: '9900011111',
      dateOfBirth: '2008-04-11',
      email: 'private@example.in',
    } as Record<string, unknown> as Parameters<typeof sanitisePublicAchievement>[0])

    expect(sanitised).not.toHaveProperty('remarks')
    expect(sanitised).not.toHaveProperty('examinerNotes')
    expect(sanitised).not.toHaveProperty('observedTechnicalExcellence')
    expect(sanitised).not.toHaveProperty('recognitionReason')
    expect(sanitised).not.toHaveProperty('evidence')
    expect(sanitised).not.toHaveProperty('nominationId')
    expect(sanitised).not.toHaveProperty('assessedBy')
    expect(sanitised).not.toHaveProperty('staffNotes')
    expect(sanitised).not.toHaveProperty('sourceParticipantId')
    expect(sanitised).not.toHaveProperty('parentPhone')
    expect(sanitised).not.toHaveProperty('dateOfBirth')
    expect(sanitised).not.toHaveProperty('email')

    // Sporting facts survive.
    expect(sanitised.type).toBe('belt-pass')
    expect(sanitised.beltEarned).toBe('black-1st-dan')
    expect(sanitised.date).toBe('2026-02-08')
  })

  it('only keeps allowlisted sporting fields', () => {
    const sanitised = sanitisePublicAchievement({ type: 'belt-pass', beltEarned: 'blue' })
    for (const key of Object.keys(sanitised)) {
      expect(PUBLIC_ACHIEVEMENT_FIELDS).toContain(key)
    }
  })

  it('replaces stored free text with a derived public summary', () => {
    const sanitised = sanitisePublicAchievement({
      type: 'special-award',
      date: '2026-05-01',
      description: 'Private examiner remark about the nomination.',
      awardReason: 'Internal rationale text.',
    } as Record<string, unknown> as Parameters<typeof sanitisePublicAchievement>[0])

    expect(sanitised.description).toBe('Recognition recorded by SKF Karate.')
    expect(sanitised.description).not.toContain('Private examiner remark')
    expect(sanitised).not.toHaveProperty('awardReason')
  })

  it('never leaks an unpublished or draft achievement', () => {
    expect(isAchievementPubliclyVisible({ sourcePublicationState: 'pending' })).toBe(false)
    expect(isAchievementPubliclyVisible({ sourcePublicationState: 'unpublished' })).toBe(false)
    expect(isAchievementPubliclyVisible({})).toBe(true)
  })
})

describe('public achievement description', () => {
  it('derives text from sporting facts only', () => {
    expect(buildPublicAchievementDescription({ type: 'belt-pass', beltEarned: 'brown-3rd-kyu' }))
      .toBe('Promoted to brown-3rd-kyu.')
    expect(buildPublicAchievementDescription({ type: 'grading-fail', beltEarned: 'black-2nd-dan' }))
      .toBe('Grading for black-2nd-dan not passed.')
    expect(buildPublicAchievementDescription({ type: 'special-award' }))
      .toBe('Recognition recorded by SKF Karate.')
  })

  it('does not echo arbitrary stored free text', () => {
    const description = buildPublicAchievementDescription({
      type: 'camp',
      location: 'Kunigal',
      description: 'Confidential note that must never appear publicly.',
    })
    expect(description).not.toContain('Confidential note')
  })
})

describe('public examination outcome', () => {
  it('preserves absent, failed, provisional and withheld states', () => {
    expect(publicBeltExaminationOutcome({ type: 'belt-pass' })).toBe('Pass')
    expect(publicBeltExaminationOutcome({ type: 'grading-fail' })).toBe('Not Promoted')
    expect(publicBeltExaminationOutcome({ type: 'belt-grading' })).toBe('Recorded')
    expect(publicBeltExaminationOutcome({ result: 'pending' })).toBe('Pending')
    expect(publicBeltExaminationOutcome({ result: 'withheld' })).toBe('Withheld')
  })

  it('does not collapse a failed attempt into a pass', () => {
    expect(publicBeltExaminationOutcome({ type: 'belt-grading', result: 'fail' })).toBe('Not Promoted')
  })
})

describe('profile photo references', () => {
  it('detects a direct Supabase storage object URL', () => {
    expect(isDirectStoragePhotoUrl('https://ref.supabase.co/storage/v1/object/public/athlete-profile-photos/SKF13MP001/SKF13MP001.webp')).toBe(true)
    expect(isDirectStoragePhotoUrl('https://ref.supabase.co/storage/v1/object/sign/athlete-profile-photos/x.webp?token=1')).toBe(true)
    expect(isDirectStoragePhotoUrl('/gallery/In Dojo.jpeg')).toBe(false)
    expect(isDirectStoragePhotoUrl('')).toBe(false)
  })

  it('extracts the object path from a stored reference', () => {
    expect(profilePhotoStoragePath('https://ref.supabase.co/storage/v1/object/public/athlete-profile-photos/SKF13MP001/SKF13MP001.webp'))
      .toBe('SKF13MP001/SKF13MP001.webp')
    expect(profilePhotoStoragePath('SKF13MP001/SKF13MP001.webp')).toBe('SKF13MP001/SKF13MP001.webp')
    expect(profilePhotoStoragePath('/no-profile/no profile male.png')).toBe('')
    expect(profilePhotoStoragePath('/gallery/In Dojo.jpeg')).toBe('')
  })

  it('never emits a public storage URL for rendering', () => {
    const publicBucketUrl = 'https://ref.supabase.co/storage/v1/object/public/athlete-profile-photos/SKF13MP001/SKF13MP001.webp'
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: publicBucketUrl }))
      .toBe('/api/profile-photos/SKF13MP001')
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: 'SKF13MP001/SKF13MP001.webp' }))
      .toBe('/api/profile-photos/SKF13MP001')
  })

  it('keeps genuinely public asset references untouched', () => {
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF13MP001', photoUrl: '/gallery/In Dojo.jpeg' }))
      .toBe('/gallery/In Dojo.jpeg')
  })

  it('routes a valid SKF id through the consent-aware endpoint', () => {
    // The endpoint itself serves the generic fallback after the consent check,
    // so a page never needs to decide between photo and fallback.
    expect(resolveAthleteProfilePhoto({ skfId: 'SKF99ZZ999', gender: 'female' }))
      .toBe('/api/profile-photos/SKF99ZZ999?gender=female')
  })
})