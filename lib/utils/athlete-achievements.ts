export const INITIAL_WHITE_BELT_ACHIEVEMENT_ID = 'ach_initial_white_belt'

/**
 * Achievements copied from an event are only publicly visible after the event
 * publication step flips them to `published`. `pending` covers the window
 * between achievement sync and event exposure; `unpublished` covers an
 * explicit withdrawal. Legacy achievements have no state and stay visible.
 */
export type AchievementPublicationState = 'pending' | 'published' | 'unpublished'

export type AthleteAchievementLike = {
  id?: string
  type?: string
  date?: string
  title?: string
  description?: string
  pointsAwarded?: number | string
  beltEarned?: string
  grade?: string
  result?: string
  awardedBy?: string
  location?: string
  sourceEventId?: string
  sourcePublicationState?: string
}

export function isAchievementPubliclyVisible(
  achievement?: AthleteAchievementLike | null
) {
  if (!achievement) return false
  const state = String(achievement.sourcePublicationState || '').trim()
  return state !== 'pending' && state !== 'unpublished'
}

export function filterPublicAchievements<T extends AthleteAchievementLike>(
  achievements: T[] | null | undefined
): T[] {
  return (Array.isArray(achievements) ? achievements : [])
    .filter(isAchievementPubliclyVisible)
    .map((achievement) => sanitisePublicAchievement(achievement) as T)
}

/**
 * Fields that must never reach a public payload: examiner and nomination detail,
 * assessment evidence, internal identifiers and administrative notes.
 */
const PRIVATE_ACHIEVEMENT_FIELDS = [
  'observedTechnicalExcellence',
  'challengeOrExpectation',
  'recognitionReason',
  'evidence',
  'nominationId',
  'assessedBy',
  'assessmentNotes',
  'examinerNotes',
  'studentAssessment',
  'assessmentDetail',
  'remarks',
  'awardRank',
  'staffNotes',
  'reviewNotes',
  'feedback',
  'sourceParticipantId',
] as const

/**
 * Strip private assessment and nomination detail before a public render.
 * The sporting facts (type, date, placement, belt, points, event) are kept.
 */
export function sanitisePublicAchievement<T extends AthleteAchievementLike>(
  achievement: T
): T {
  const sanitised: Record<string, unknown> = { ...(achievement as Record<string, unknown>) }
  for (const field of PRIVATE_ACHIEVEMENT_FIELDS) {
    delete sanitised[field]
  }
  return sanitised as T
}

function toIsoDate(value?: string | null) {
  const raw = String(value || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw

  const parsed = raw ? new Date(raw) : new Date()
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString().split('T')[0]
  }

  return parsed.toISOString().split('T')[0]
}

export function isInitialWhiteBeltAchievement(achievement?: AthleteAchievementLike | null) {
  const type = String(achievement?.type || '').trim().toLowerCase()
  const id = String(achievement?.id || '').trim()
  const sourceEventId = String(achievement?.sourceEventId || '').trim()
  const beltEarned = String(achievement?.beltEarned || '').trim().toLowerCase()

  return (
    id === INITIAL_WHITE_BELT_ACHIEVEMENT_ID ||
    (type === 'enrollment' && !sourceEventId && (!beltEarned || beltEarned === 'white'))
  )
}

export function buildInitialWhiteBeltAchievement({
  joinDate,
  branchName,
}: {
  joinDate?: string | null
  branchName?: string | null
} = {}): AthleteAchievementLike {
  return {
    id: INITIAL_WHITE_BELT_ACHIEVEMENT_ID,
    type: 'enrollment',
    date: toIsoDate(joinDate),
    title: 'Joined SKF Karate',
    description: 'Started SKF Karate as a White Belt.',
    pointsAwarded: 50,
    beltEarned: 'white',
    grade: 'Enrollment',
    result: 'pass',
    awardedBy: 'SKF Karate',
    location: String(branchName || '').trim() || 'SKF Karate',
  }
}

export function ensureInitialWhiteBeltAchievement(
  achievements: unknown,
  options: {
    joinDate?: string | null
    branchName?: string | null
  } = {}
) {
  const existingAchievements = Array.isArray(achievements)
    ? achievements.filter(
        (achievement): achievement is AthleteAchievementLike =>
          Boolean(achievement) && typeof achievement === 'object'
      )
    : []
  const starter = buildInitialWhiteBeltAchievement(options)
  const nextAchievements: AthleteAchievementLike[] = []
  let hasStarter = false

  for (const achievement of existingAchievements) {
    if (!isInitialWhiteBeltAchievement(achievement)) {
      nextAchievements.push(achievement)
      continue
    }

    if (hasStarter) continue
    hasStarter = true
    nextAchievements.push({
      ...achievement,
      ...starter,
      id: String(achievement.id || starter.id),
      title: String(achievement.title || starter.title),
      description: String(achievement.description || starter.description),
      pointsAwarded: achievement.pointsAwarded ?? starter.pointsAwarded,
    })
  }

  if (!hasStarter) {
    return [starter, ...nextAchievements]
  }

  return nextAchievements
}
