/**
 * Read-only ranking diagnostics.
 *
 * This does NOT calculate a new score or activate the v2.1 candidate. It
 * explains the points that already exist on each achievement record so an
 * administrator can see why a displayed total is what it is. Reward points and
 * fee balances are deliberately separate and are never included.
 */

export type DiagnosticAchievement = {
  id?: string
  type?: string
  date?: string
  title?: string
  pointsAwarded?: number | string
  sourceEventId?: string
  sourcePublicationState?: string
  tournamentName?: string
}

export type RankingDiagnosticEntry = {
  id: string
  date: string
  type: string
  title: string
  points: number
  sourceEventId: string | null
  publicationState: 'legacy' | 'pending' | 'published' | 'unpublished'
  counted: boolean
  reason: string
}

export type RankingDiagnosticBreakdown = {
  category: 'tournament' | 'exam' | 'recognition' | 'camp_seminar' | 'other'
  points: number
  entries: number
}

export type RankingDiagnostics = {
  skfId: string
  athleteName: string
  branchName: string
  currentBelt: string
  totalAchievementPoints: number
  countedPoints: number
  excludedPoints: number
  breakdown: RankingDiagnosticBreakdown[]
  entries: RankingDiagnosticEntry[]
  rewardPointsExcluded: number
  policy: 'legacy_achievement_points_only'
  activation: 'not_activated'
}

function toPoints(value: unknown) {
  const numeric = Number(value ?? 0)
  return Number.isFinite(numeric) ? numeric : 0
}

function publicationState(value: unknown): RankingDiagnosticEntry['publicationState'] {
  const state = String(value || '').trim()
  if (state === 'pending' || state === 'published' || state === 'unpublished') return state
  return 'legacy'
}

export function diagnosticCategory(typeInput: unknown): RankingDiagnosticBreakdown['category'] {
  const type = String(typeInput || '').toLowerCase()
  if (type.startsWith('tournament')) return 'tournament'
  if (type.includes('belt') || type.includes('grading') || type.startsWith('exam')) return 'exam'
  if (type.includes('award') || type.includes('recognition') || type.includes('outstanding')) {
    return 'recognition'
  }
  if (type.startsWith('camp') || type.startsWith('seminar')) return 'camp_seminar'
  return 'other'
}

export function buildRankingDiagnostics({
  skfId,
  athleteName,
  branchName,
  currentBelt,
  achievements,
  rewardPointsBalance = 0,
}: {
  skfId: string
  athleteName: string
  branchName: string
  currentBelt: string
  achievements: DiagnosticAchievement[]
  rewardPointsBalance?: number
}): RankingDiagnostics {
  const entries: RankingDiagnosticEntry[] = (Array.isArray(achievements) ? achievements : []).map(
    (achievement, index) => {
      const state = publicationState(achievement.sourcePublicationState)
      const counted = state !== 'pending' && state !== 'unpublished'
      const points = toPoints(achievement.pointsAwarded)
      return {
        id: String(achievement.id || `achievement-${index + 1}`),
        date: String(achievement.date || ''),
        type: String(achievement.type || 'unknown'),
        title: String(achievement.title || achievement.tournamentName || 'Achievement'),
        points,
        sourceEventId: achievement.sourceEventId ? String(achievement.sourceEventId) : null,
        publicationState: state,
        counted,
        reason: counted
          ? state === 'published'
            ? 'Published event achievement'
            : 'Legacy achievement without an event publication state'
          : state === 'pending'
            ? 'Awaiting event publication; intentionally hidden'
            : 'Event results withdrawn; retained as history but hidden',
      }
    }
  )

  const breakdownMap = new Map<RankingDiagnosticBreakdown['category'], RankingDiagnosticBreakdown>()
  for (const entry of entries) {
    if (!entry.counted) continue
    const category = diagnosticCategory(entry.type)
    const bucket = breakdownMap.get(category) || { category, points: 0, entries: 0 }
    bucket.points += entry.points
    bucket.entries += 1
    breakdownMap.set(category, bucket)
  }

  const countedPoints = entries
    .filter((entry) => entry.counted)
    .reduce((sum, entry) => sum + entry.points, 0)
  const excludedPoints = entries
    .filter((entry) => !entry.counted)
    .reduce((sum, entry) => sum + entry.points, 0)

  return {
    skfId,
    athleteName,
    branchName,
    currentBelt,
    totalAchievementPoints: countedPoints,
    countedPoints,
    excludedPoints,
    breakdown: Array.from(breakdownMap.values()).sort((a, b) => b.points - a.points),
    entries: [...entries].sort((a, b) => b.date.localeCompare(a.date)),
    rewardPointsExcluded: toPoints(rewardPointsBalance),
    policy: 'legacy_achievement_points_only',
    activation: 'not_activated',
  }
}
