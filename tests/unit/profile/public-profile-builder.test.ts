/**
 * The public athlete profile payload.
 *
 * Built for the public page (`/athlete/[skfId]`) — the payload must contain
 * only approved public fields, must not invent an examiner or a branch, and
 * must drop draft/pending results.
 */

import { describe, expect, it } from 'vitest'

import { buildRestoredAthleteProfileData } from '@/app/_components/athlete/profile/athleteProfileData'

const athlete = {
  skfId: 'SKF13MP001',
  firstName: 'Arjun',
  lastName: 'Raghavendra',
  dateOfBirth: '2008-04-11',
  gender: 'male',
  photoUrl: 'https://ref.supabase.co/storage/v1/object/public/athlete-profile-photos/SKF13MP001/SKF13MP001.webp',
  branchName: 'M P Sports Club',
  currentBelt: 'black-1st-dan',
  status: 'active',
  joinDate: '2013-06-01',
  pointsBalance: 2500,
  // Private record fields that must never reach the public payload.
  phone: '9900011111',
  email: 'private@example.in',
  parentName: 'Raghavendra S',
  address: '12 Some Street',
  achievements: [
    {
      id: 'ach-1',
      type: 'tournament-gold',
      date: '2025-08-17',
      tournamentName: 'Karnataka State Karate Championship',
      competitionResult: 'Gold',
      result: 'Gold',
      ageGroup: 'Under 17',
      weightCategory: '-67kg',
      pointsAwarded: 120,
      sourcePublicationState: 'published',
    },
    {
      id: 'ach-2',
      type: 'belt-pass',
      date: '2026-02-08',
      beltEarned: 'black-1st-dan',
      grade: '1st Dan',
      result: 'pass',
      location: 'M P Sports Club',
      examiner: 'Sensei Chief Examiner',
      awardedBy: 'SKF Examination Panel',
      pointsAwarded: 300,
      sourcePublicationState: 'published',
      description: 'First Dan grading — private examiner remark.',
    },
    {
      id: 'ach-3',
      type: 'tournament-silver',
      date: '2026-09-21',
      tournamentName: 'Bengaluru Open',
      competitionResult: 'Silver',
      pointsAwarded: 60,
      sourcePublicationState: 'pending',
    },
    {
      id: 'ach-4',
      type: 'grading-fail',
      date: '2026-11-15',
      beltEarned: 'black-2nd-dan',
      result: 'fail',
      remarks: 'Needs stronger kumite timing.',
      pointsAwarded: 0,
      sourcePublicationState: 'published',
    },
  ],
}

const serialise = (value: unknown) => JSON.stringify(value)

describe('public athlete profile payload', () => {
  const profile = buildRestoredAthleteProfileData(athlete as never, null, [], {})

  it('never exposes private contact or family fields', () => {
    const payload = serialise(profile)
    expect(payload).not.toContain('9900011111')
    expect(payload).not.toContain('private@example.in')
    expect(payload).not.toContain('Raghavendra S')
    expect(payload).not.toContain('12 Some Street')
  })

  it('never emits a direct public storage photo URL', () => {
    expect(profile.athleteInfo.photo).toBe('/api/profile-photos/SKF13MP001?gender=male')
  })

  it('excludes a draft/pending result from the public record', () => {
    const categories = serialise(profile.categories)
    expect(categories).not.toContain('Bengaluru Open')
    expect(categories).toContain('Karnataka State Karate Championship')
  })

  it('does not invent an examiner or an examination panel', () => {
    // Individual examiner names and panel attributions are not approved for
    // publication, so the public page shows "Not recorded".
    for (const entry of profile.beltExaminations) {
      expect(entry.examiner).toBe('')
    }
    expect(serialise(profile)).not.toContain('SKF Examination Panel')
    expect(serialise(profile)).not.toContain('Sensei Chief Examiner')
  })

  it('keeps a failed attempt visible as Not Promoted', () => {
    const failed = profile.beltExaminations.find((entry) => entry.belt.includes('2nd Dan'))
    expect(failed?.result).toBe('Not Promoted')
  })

  it('does not fall back to another branch identity', () => {
    expect(profile.athleteInfo.branchSlug).toBe('m-p-sports-club')
    expect(profile.athleteInfo.branchSlug).not.toBe('mp-sports-club')
  })

  it('never forwards private free text', () => {
    const payload = serialise(profile)
    expect(payload).not.toContain('private examiner remark')
    expect(payload).not.toContain('Needs stronger kumite timing')
  })

  it('omits the date of birth from the public payload', () => {
    expect(serialise(profile)).not.toContain('2008-04-11')
  })
})