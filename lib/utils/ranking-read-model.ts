import { compareRankingEntries } from './rankings'

/**
 * Canonical ranking read-model contract (BATCH-01A preparation).
 *
 * Uses EXISTING calculation semantics only. This does not activate a new
 * comparator, scoring formula, or ranking policy.
 */

export type RankingCredibilityState = 'verified' | 'unavailable'

export type RankingReadModelEntry = {
  athleteId: string
  skfId: string
  athleteName: string
  branchName: string
  currentBelt: string
  beltOrder: number
  // Ranking points from existing tournament-only calculation.
  rankingPoints: number
  rankingPointsState: RankingCredibilityState
  // Reward points are intentionally excluded from this ranking read model.
  goldCount: number
  silverCount: number
  bronzeCount: number
  fightWinCount: number
  tournamentCount: number
  overallRank: number | null
  branchRank: number | null
  rankingCategoryKey: string
  source: 'legacy_live_snapshot'
}

export type RankingComparator = 'legacy_belt_first' | 'legacy_points_only' | 'future_unified_score_placeholder'

export type RankingOrderingComparison = {
  athleteId: string
  skfId: string
  athleteName: string
  legacyBeltFirstRank: number
  legacyPointsOnlyRank: number
  futureUnifiedScorePlaceholderRank: number
  rankingPoints: number
  beltOrder: number
}

function toNumber(value: unknown, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function toRankingReadModelEntry(snapshot: Record<string, unknown>): RankingReadModelEntry {
  const rankingPoints = toNumber(snapshot.totalPoints, 0)
  return {
    athleteId: String(snapshot.athleteId || ''),
    skfId: String(snapshot.skfId || ''),
    athleteName: String(snapshot.athleteName || ''),
    branchName: String(snapshot.branchName || ''),
    currentBelt: String(snapshot.currentBelt || 'white'),
    beltOrder: toNumber(snapshot.beltOrder, 0),
    rankingPoints,
    rankingPointsState: 'verified', // legacy snapshot value is computed; unavailable is represented by absence of rankInfo in UI
    goldCount: toNumber(snapshot.goldCount, 0),
    silverCount: toNumber(snapshot.silverCount, 0),
    bronzeCount: toNumber(snapshot.bronzeCount, 0),
    fightWinCount: toNumber(snapshot.fightWinCount, 0),
    tournamentCount: toNumber(snapshot.tournamentCount, 0),
    overallRank: snapshot.overallRank == null ? null : toNumber(snapshot.overallRank, 0),
    branchRank: snapshot.branchRank == null ? null : toNumber(snapshot.branchRank, 0),
    rankingCategoryKey: String(
      typeof snapshot.rankingCategory === 'object' &&
        snapshot.rankingCategory !== null &&
        'key' in snapshot.rankingCategory
        ? (snapshot.rankingCategory as { key?: unknown }).key || 'general'
        : 'general'
    ),
    source: 'legacy_live_snapshot',
  }
}

export function compareLegacyPointsOnly(a: RankingReadModelEntry, b: RankingReadModelEntry) {
  if (b.rankingPoints !== a.rankingPoints) return b.rankingPoints - a.rankingPoints
  if (b.goldCount !== a.goldCount) return b.goldCount - a.goldCount
  if (b.silverCount !== a.silverCount) return b.silverCount - a.silverCount
  if (b.bronzeCount !== a.bronzeCount) return b.bronzeCount - a.bronzeCount
  if (b.fightWinCount !== a.fightWinCount) return b.fightWinCount - a.fightWinCount
  if (b.tournamentCount !== a.tournamentCount) return b.tournamentCount - a.tournamentCount
  return a.athleteName.localeCompare(b.athleteName)
}

export function buildRankingOrderingComparison(
  snapshots: Array<Record<string, unknown>>
): RankingOrderingComparison[] {
  const entries = snapshots.map(toRankingReadModelEntry)

  const beltFirst = [...entries].sort((a, b) => compareRankingEntries(a, b))
  const pointsOnly = [...entries].sort(compareLegacyPointsOnly)

  // Placeholder only: uses existing points as proxy until future unified score is approved.
  // DO NOT activate. This is for comparison/reporting only.
  const futureUnifiedPlaceholder = [...entries].sort(compareLegacyPointsOnly)

  const rankBy = (arr: RankingReadModelEntry[]) => new Map(arr.map((e, i) => [e.athleteId, i + 1]))
  const beltRanks = rankBy(beltFirst)
  const pointRanks = rankBy(pointsOnly)
  const futureRanks = rankBy(futureUnifiedPlaceholder)

  return entries.map((e) => ({
    athleteId: e.athleteId,
    skfId: e.skfId,
    athleteName: e.athleteName,
    legacyBeltFirstRank: beltRanks.get(e.athleteId) || 0,
    legacyPointsOnlyRank: pointRanks.get(e.athleteId) || 0,
    futureUnifiedScorePlaceholderRank: futureRanks.get(e.athleteId) || 0,
    rankingPoints: e.rankingPoints,
    beltOrder: e.beltOrder,
  }))
}
