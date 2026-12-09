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
 * Explicit public DTO allowlist for achievements.
 *
 * This is deliberately an allowlist, not a deny-list: anything not named here
 * is dropped, so a new private field added to the athlete record can never leak
 * into a public payload by being forgotten in a removal list. Private
 * assessment/nomination detail (examiner notes, remarks, evidence, internal
 * identifiers, staff notes) is therefore never present in the result.
 */
export const PUBLIC_ACHIEVEMENT_FIELDS = [
  'id',
  'type',
  'date',
  'title',
  'description',
  'pointsAwarded',
  'beltEarned',
  'grade',
  'result',
  'location',
  'sourceEventId',
  'sourcePublicationState',
  'sourceEventType',
  'tournamentName',
  'tournamentLevel',
  'sourceEventLevel',
  'eventCategory',
  'category',
  'ageGroup',
  'weightCategory',
  'competitionResult',
  'wins',
  'difficultyLevel',
] as const

/**
 * Build the public-safe view of one achievement. Only allowlisted sporting
 * facts survive; `description` is additionally rewritten through
 * `buildPublicAchievementDescription` so that no arbitrary private free-text is
 * forwarded to a public page.
 */
export function sanitisePublicAchievement<T extends AthleteAchievementLike>(
  achievement: T
): T {
  const source = (achievement || {}) as Record<string, unknown>
  const sanitised: Record<string, unknown> = {}

  for (const field of PUBLIC_ACHIEVEMENT_FIELDS) {
    if (!(field in source)) continue
    const value = source[field]
    if (value === undefined) continue
    sanitised[field] = value
  }

  // Never forward arbitrary narrative free text. Replace it with a summary
  // derived only from the sporting facts above.
  const publicDescription = buildPublicAchievementDescription(achievement)
  if (publicDescription) sanitised.description = publicDescription
  else delete sanitised.description

  return sanitised as T
}

/**
 * A short, public-safe narrative derived only from sporting facts.
 *
 * Arbitrary stored free-text (`description`, `awardReason`, remarks) is never
 * forwarded: those fields routinely hold assessment remarks, nomination
 * rationale and other private detail.
 */
export function buildPublicAchievementDescription(
  achievement?: AthleteAchievementLike | null
): string {
  if (!achievement) return ''

  const type = String(achievement.type || '').trim().toLowerCase()
  const belt = String(achievement.beltEarned || '').trim()
  const location = String(achievement.location || '').trim()

  if (type === 'enrollment') {
    return belt ? `Joined SKF Karate as a ${belt} belt.` : 'Joined SKF Karate.'
  }

  if (type === 'belt-pass' || type === 'grading-pass') {
    return belt ? `Promoted to ${belt}.` : 'Grading passed.'
  }

  if (type === 'belt-fail' || type === 'grading-fail') {
    return belt ? `Grading for ${belt} not passed.` : 'Grading not passed.'
  }

  if (type === 'belt-grading' || type === 'grading') {
    return belt ? `Sat a grading for ${belt}.` : 'Sat a belt grading.'
  }

  if (type.startsWith('tournament')) {
    const event = String(achievement.title || '').trim()
    return event ? `Competed at ${event}.` : 'Competed in an SKF tournament.'
  }

  if (type === 'special-award') {
    return 'Recognition recorded by SKF Karate.'
  }

  // Only the sporting facts above are used. `awardedBy`, `examiner` and any
  // other attribution field are deliberately excluded: they are not approved
  // for public publication.
  const parts: string[] = []
  if (type) parts.push(titleCaseType(type))
  if (location) parts.push(`at ${location}`)
  return parts.join(' ')
}

function titleCaseType(type: string) {
  return type
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Public-safe examination outcome. Absent, failed, provisional and withheld
 * outcomes are preserved distinctly instead of collapsing to pass/fail.
 */
export function publicBeltExaminationOutcome(
  achievement?: AthleteAchievementLike | null
): 'Pass' | 'Not Promoted' | 'Pending' | 'Withheld' | 'Recorded' {
  if (!achievement) return 'Recorded'

  const type = String(achievement.type || '').trim().toLowerCase()
  const declared = String(achievement.result || '').trim().toLowerCase()

  if (type === 'belt-fail' || type === 'grading-fail' || declared === 'fail' || declared === 'failed') {
    return 'Not Promoted'
  }
  if (type === 'belt-pass' || type === 'grading-pass' || declared === 'pass' || declared === 'passed') {
    return 'Pass'
  }
  if (declared === 'pending' || declared === 'provisional') return 'Pending'
  if (declared === 'withheld') return 'Withheld'

  return 'Recorded'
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
