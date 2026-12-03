import { describe, expect, it } from 'vitest'

import { buildAthleteProfileData } from '@/app/_components/athlete/profile/athleteProfileData'

const baseAthlete = {
  skfId: 'SKF26MP001',
  firstName: 'Asha',
  lastName: 'Kumar',
  gender: 'female',
  dateOfBirth: '2012-01-01',
  branchName: 'M P Sports Club',
  currentBelt: 'brown',
  status: 'active',
  joinDate: '2024-01-01',
  photoUrl: '',
  pointsBalance: 9999,
  achievements: [] as any[],
}

describe('athleteProfileData ranking/reward separation and win display', () => {
  it('does not fall back to reward pointsBalance for ranking credibility', () => {
    const profile = buildAthleteProfileData(
      { ...baseAthlete, pointsBalance: 5000 },
      { overallRank: 2, branchRank: 1, totalPoints: 120 },
      []
    )

    expect(profile.athlete.activePoints).toBe(120)
    expect(profile.primaryCategory.points).toBe(120)
  })

  it('keeps zero ranking points distinguishable from unavailable ranking information', () => {
    const zero = buildAthleteProfileData(
      { ...baseAthlete, pointsBalance: 5000, achievements: [] },
      { overallRank: null, branchRank: null, totalPoints: 0 },
      []
    )
    const unavailable = buildAthleteProfileData(
      { ...baseAthlete, pointsBalance: 5000, achievements: [] },
      null,
      []
    )

    expect(zero.athlete.activePoints).toBe(0)
    expect(unavailable.athlete.activePoints).toBeNull()
    expect(zero.athlete.activePoints).not.toBe(unavailable.athlete.activePoints)
    expect(unavailable.athlete.activePoints).not.toBe(5000)
  })

  it('unavailable rank cannot fall back to spendable points', () => {
    const profile = buildAthleteProfileData(
      { ...baseAthlete, pointsBalance: 777, achievements: [] },
      { overallRank: undefined, branchRank: undefined },
      []
    )

    expect(profile.athlete.activePoints).not.toBe(777)
  })

  it('reward redemption (pointsBalance change) does not change displayed ranking credibility', () => {
    const beforeRedeem = buildAthleteProfileData(
      { ...baseAthlete, pointsBalance: 1000 },
      { overallRank: 3, totalPoints: 250 },
      []
    )
    const afterRedeem = buildAthleteProfileData(
      { ...baseAthlete, pointsBalance: 200 },
      { overallRank: 3, totalPoints: 250 },
      []
    )

    expect(beforeRedeem.athlete.activePoints).toBe(250)
    expect(afterRedeem.athlete.activePoints).toBe(250)
  })

  it('does not fabricate wins when historical win count is unknown', () => {
    const profile = buildAthleteProfileData(
      {
        ...baseAthlete,
        achievements: [
          {
            id: 'a1',
            type: 'tournament-gold',
            date: '2026-01-01',
            tournamentLevel: 'state',
            eventCategory: 'kata-individual',
            // wins intentionally missing
          },
        ],
      },
      { overallRank: 1, totalPoints: 500 },
      []
    )

    const result = profile.categories[0].results[0]
    expect(result.wins).toBeNull()
    expect(result.winsKnown).toBe(false)
    expect(profile.athlete.totalBouts).toBeNull()
    expect(profile.athlete.totalBoutsKnown).toBe(false)
    expect(profile.athlete.winRate).toBe('—')
    expect(profile.athlete.winRateKnown).toBe(false)
  })

  it('preserves verified zero wins as zero (not unknown, not fabricated)', () => {
    const profile = buildAthleteProfileData(
      {
        ...baseAthlete,
        achievements: [
          {
            id: 'a1',
            type: 'tournament-silver',
            date: '2026-01-01',
            tournamentLevel: 'district',
            eventCategory: 'kata-individual',
            wins: 0,
          },
        ],
      },
      { overallRank: 1, totalPoints: 210 },
      []
    )

    const result = profile.categories[0].results[0]
    expect(result.wins).toBe(0)
    expect(result.winsKnown).toBe(true)
    expect(profile.athlete.totalBouts).toBeNull()
    expect(profile.athlete.totalBoutsKnown).toBe(false)
    expect(profile.athlete.winRate).toBe('—')
    expect(profile.athlete.winRateKnown).toBe(false)
  })

  it('preserves verified positive wins without inferring total bouts', () => {
    const profile = buildAthleteProfileData(
      {
        ...baseAthlete,
        achievements: [
          {
            id: 'a1',
            type: 'tournament-gold',
            date: '2026-01-01',
            tournamentLevel: 'state',
            eventCategory: 'kata-individual',
            wins: 4,
          },
        ],
      },
      { overallRank: 1, totalPoints: 500 },
      []
    )

    const result = profile.categories[0].results[0]
    expect(result.wins).toBe(4)
    expect(result.winsKnown).toBe(true)
    // Wins are known, but total bouts contested are not recorded. A win rate
    // must not be fabricated from medal placement or from win count alone.
    expect(profile.athlete.totalBouts).toBeNull()
    expect(profile.athlete.totalBoutsKnown).toBe(false)
    expect(profile.athlete.winRate).toBe('—')
    expect(profile.athlete.winRateKnown).toBe(false)
  })

  it('does not derive bouts from medal placement when wins are unknown', () => {
    const profile = buildAthleteProfileData(
      {
        ...baseAthlete,
        achievements: [
          { id: 'g', type: 'tournament-gold', date: '2026-01-01', tournamentLevel: 'state', eventCategory: 'kata-individual' },
          { id: 's', type: 'tournament-silver', date: '2026-02-01', tournamentLevel: 'state', eventCategory: 'kata-individual' },
          { id: 'b', type: 'tournament-bronze', date: '2026-03-01', tournamentLevel: 'state', eventCategory: 'kata-individual' },
        ],
      },
      { overallRank: 1, totalPoints: 900 },
      []
    )

    expect(profile.athlete.totalBouts).toBeNull()
    expect(profile.athlete.winRate).toBe('—')
  })
})
