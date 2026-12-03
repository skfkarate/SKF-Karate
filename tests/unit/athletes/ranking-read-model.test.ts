import { describe, expect, it } from 'vitest'

import { buildRankingOrderingComparison, toRankingReadModelEntry } from '@/lib/utils/ranking-read-model'

describe('ranking read model (preparation, no policy activation)', () => {
  it('maps legacy snapshot to canonical read-model fields without reward points', () => {
    const entry = toRankingReadModelEntry({
      athleteId: 'a1',
      skfId: 'SKF1',
      athleteName: 'A',
      branchName: 'B',
      currentBelt: 'brown-i',
      beltOrder: 9,
      totalPoints: 123.45,
      goldCount: 1,
      silverCount: 2,
      bronzeCount: 3,
      fightWinCount: 4,
      tournamentCount: 5,
      overallRank: 7,
      branchRank: 2,
      rankingCategory: { key: 'technical-ranking' },
      pointsBalance: 9999, // must not leak into ranking read model
    })

    expect(entry.rankingPoints).toBe(123.45)
    expect((entry as any).pointsBalance).toBeUndefined()
    expect(entry.source).toBe('legacy_live_snapshot')
  })

  it('builds synthetic comparison for belt-first vs points-only vs future placeholder', () => {
    const rows = buildRankingOrderingComparison([
      { athleteId: 'a', skfId: 'S1', athleteName: 'Black Zero', currentBelt: 'black', beltOrder: 11, totalPoints: 0 },
      { athleteId: 'b', skfId: 'S2', athleteName: 'Brown High', currentBelt: 'brown-i', beltOrder: 9, totalPoints: 2740 },
    ])

    const a = rows.find((r) => r.athleteId === 'a')!
    const b = rows.find((r) => r.athleteId === 'b')!
    expect(a.legacyBeltFirstRank).toBe(1)
    expect(b.legacyBeltFirstRank).toBe(2)
    expect(b.legacyPointsOnlyRank).toBe(1)
    expect(a.legacyPointsOnlyRank).toBe(2)
    // Placeholder uses existing points-only until future unified score is approved.
    expect(b.futureUnifiedScorePlaceholderRank).toBe(1)
  })
})
