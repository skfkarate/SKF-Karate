import { canonicalDanQualification, DAN_QUALIFICATIONS } from '@/lib/grading/qualifications'
import { getBelt, getBeltOrder } from '@/data/constants/belts'
import { EVENT_TYPE_LABELS, isBeltExamType } from '@/lib/types/event'
import {
  AGE_GROUP_LABELS,
  EVENT_CATEGORY_LABELS,
  TOURNAMENT_LEVEL_LABELS,
} from '@/lib/types/tournament'
import { normaliseSkfId } from '@/lib/utils/registration'
import { isAchievementPubliclyVisible } from '@/lib/utils/athlete-achievements'
import {
  calculateEventAchievementPoints,
  normaliseResult,
} from '@/lib/utils/points'

import {
  getAllAthletesLive,
  updateAthleteSportingFieldsLive,
} from '@/lib/server/repositories/athletes-live'
import { captureRankingSnapshotLive } from '@/lib/server/repositories/ranking-snapshots'
import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { revalidateAthleteSitePaths } from '@/lib/server/revalidation'

type EventResultRecord = {
  id?: string
  athleteId?: string
  skfId?: string
  medal?: string
  result?: string
  completed?: boolean
  attended?: boolean
  beltAwarded?: string
  promotion?: string
  promotionType?: string
  doublePromotion?: boolean
  notes?: string
  examiner?: string
  grade?: string
  score?: number | string
  examScore?: number | null
  daysAttended?: number
  specialAward?: string
  award?: string
  recognitionType?: string
  /** Approval state of a recognition nomination. Unapproved carries no merit. */
  recognitionStatus?: string
  category?: string
  ageGroup?: string
  weightCategory?: string
  /** Genuine bout wins credited from the official result sheet. */
  wins?: number | string | null
  /** Total bouts contested, when the official result sheet records them. */
  bouts?: number | string | null
  /** Walkovers/byes inside the result; never genuine wins. */
  walkovers?: number | string | null
  /** Explicit contestability/judged-performance evidence from the sheet. */
  uncontested?: boolean | string | null
  judgedPerformance?: boolean | string | null
  teamEvent?: boolean | string | null
  difficultyLevel?: number | string | null
  position?: number | string
  participantId?: string
}

type AthleteAchievement = Record<string, unknown> & {
  id: string
  type: string
  date: string
  title: string
  description: string
  pointsAwarded: number
  sourceEventId?: string
  sourceEventSlug?: string
  sourceParticipantId?: string
  sourceEventType?: string
  sourceEventLevel?: string
  sourcePublicationState?: 'pending' | 'published' | 'unpublished'
  location?: string
  beltEarned?: string
  grade?: string
  examiner?: string
  result?: string
  examScore?: number | null
  promotionType?: string
  recognitionType?: string
  tournamentName?: string
  tournamentLevel?: string
  eventCategory?: string
  ageGroup?: string
  weightCategory?: string
  competitionResult?: string
  position?: number | string
  difficultyLevel?: number | null
  /** Outcome detail that makes the sporting fact addressable and auditable. */
  wins?: number
  bouts?: number | null
  walkovers?: number | null
  uncontested?: boolean
  judgedPerformance?: boolean
  teamEvent?: boolean
  verified?: boolean
  awardReason?: string
  awardedBy?: string
}

type AthleteRecord = Record<string, unknown> & {
  id?: string
  skfId?: string
  currentBelt?: string
  achievements?: AthleteAchievement[]
}

type EventRecord = {
  id?: string
  slug?: string
  name?: string
  type?: string
  level?: string
  venue?: string
  city?: string
  date?: string
  hostingBranch?: string
  results?: EventResultRecord[]
  winners?: EventResultRecord[]
}

function formatTitleCase(value: string) {
  return String(value || '')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ')
}

function formatEventTypeLabel(type: string) {
  return EVENT_TYPE_LABELS[type as keyof typeof EVENT_TYPE_LABELS] || formatTitleCase(type)
}

function formatTournamentLevel(level: string) {
  return TOURNAMENT_LEVEL_LABELS[level as keyof typeof TOURNAMENT_LEVEL_LABELS] || formatTitleCase(level)
}

function formatEventCategory(category: string) {
  return EVENT_CATEGORY_LABELS[category as keyof typeof EVENT_CATEGORY_LABELS] || formatTitleCase(category)
}

function formatAgeGroup(ageGroup: string) {
  return AGE_GROUP_LABELS[ageGroup as keyof typeof AGE_GROUP_LABELS] || formatTitleCase(ageGroup)
}

function formatBeltLabel(belt: string) {
  return canonicalDanQualification(belt) || getBelt(belt || 'white')?.label || formatTitleCase(belt)
}

function slugify(value: string) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim()
}

function toIsoDate(value: string) {
  if (!value) {
    return new Date().toISOString().split('T')[0]
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return new Date().toISOString().split('T')[0]
  }

  return date.toISOString().split('T')[0]
}

function sortByDateDesc<T extends { date?: string }>(items: T[]) {
  return [...items].sort((a, b) => {
    const aTime = a.date ? new Date(a.date).getTime() : 0
    const bTime = b.date ? new Date(b.date).getTime() : 0
    return bTime - aTime
  })
}

function getLocationLabel(event: EventRecord) {
  return [event.venue, event.city].filter(Boolean).join(', ')
}

function getSourceMeta(event: EventRecord, participantId?: string) {
  return {
    sourceEventId: event.id,
    sourceEventSlug: event.slug || slugify(event.name || event.id || ''),
    sourceParticipantId: participantId || '',
    sourceEventType: event.type || '',
    sourceEventLevel: event.level || '',
    location: getLocationLabel(event),
  }
}

/**
 * Stable sporting achievement identity.
 *
 * A random UUID would give every re-publication a brand-new identity, so the
 * same tournament result would become a second achievement and a second
 * contribution. The identity is derived from the event, the participant and
 * the specific result, so re-publishing, republishing after withdrawal and
 * re-syncing all converge on exactly the same row.
 */
function buildAchievementId(parts: {
  eventId?: string
  participantId?: string
  resultKey: string
  kind: string
}): string {
  return [
    'ach',
    slugify(parts.eventId || 'no-event'),
    slugify(parts.participantId || 'no-participant'),
    slugify(parts.kind),
    slugify(parts.resultKey),
  ].join(':')
}

function getEventResultValue(event: EventRecord, result: EventResultRecord) {
  const eventType = event.type ?? ''
  if (eventType === 'tournament') {
    return String(result.medal || result.result || 'participation').toLowerCase()
  }

  if (eventType === 'grading' || isBeltExamType(eventType)) {
    if (result.result) return String(result.result).toLowerCase()
    if (result.beltAwarded || result.promotion) return 'pass'
    return 'fail'
  }

  if (result.result) return String(result.result).toLowerCase()
  if (result.completed) return 'completed'
  if (result.attended) return 'attended'
  return 'absent'
}

function getPromotionType(result: EventResultRecord) {
  const value = String(result.promotionType || '').toLowerCase()
  if (value === 'triple') return 'triple'
  if (value === 'double' || result.doublePromotion) return 'double'
  return 'normal'
}

function getPromotionLabel(result: EventResultRecord) {
  const promotionType = getPromotionType(result)
  if (promotionType === 'triple') return 'Triple Promotion'
  if (promotionType === 'double') return 'Double Promotion'
  return 'Promotion'
}

function getPromotionBonus(result: EventResultRecord) {
  const promotionType = getPromotionType(result)
  if (promotionType === 'triple') return 120
  if (promotionType === 'double') return 60
  return 0
}

/**
 * Exam score is optional evidence. It is stored as a first-class number so the
 * ranking candidate can distinguish merit levels, but the legacy points
 * formula intentionally ignores it until a scoring policy is approved.
 */
function getExamScore(result: EventResultRecord) {
  const numeric = Number(result.examScore ?? result.score)
  return Number.isFinite(numeric) ? numeric : null
}

function getPointsForEventOutcome(
  event: EventRecord,
  resultValue: string,
  options: {
    difficultyLevel?: number | null
    wins?: number | null
  } = {}
) {
  return Number(
    calculateEventAchievementPoints({
      eventType: event.type,
      level: event.level,
      tier: event.level,
      result: resultValue,
      difficultyLevel: options.difficultyLevel,
      wins: options.wins,
    }).toFixed(2)
  )
}

function getTournamentOutcomeLabel(resultValue: string) {
  if (resultValue === 'gold') return 'Gold Medal'
  if (resultValue === 'silver') return 'Silver Medal'
  if (resultValue === 'bronze') return 'Bronze Medal'
  if (resultValue === '5th-place') return '5th Place'
  if (resultValue === 'semifinalist') return 'Semifinalist'
  if (resultValue === 'quarterfinalist') return 'Quarterfinalist'
  if (resultValue === 'round-of-16') return 'Round of 16'
  if (resultValue === 'first-round') return 'First Round'
  return 'Participation'
}

function buildTournamentAchievement(event: EventRecord, tournamentResult: EventResultRecord): AthleteAchievement {
  const resultValue = normaliseResult(
    tournamentResult.medal || tournamentResult.result || 'participation'
  )
  const categoryLabel = formatEventCategory(tournamentResult.category ?? '')
  const ageGroupLabel = formatAgeGroup(tournamentResult.ageGroup ?? '')
  const weightLabel = tournamentResult.weightCategory ? ` ${tournamentResult.weightCategory}` : ''
  const normalizedWins =
    tournamentResult.wins === undefined || tournamentResult.wins === null || tournamentResult.wins === ''
      ? null
      : Number(tournamentResult.wins)
  const normalizedBouts =
    tournamentResult.bouts === undefined || tournamentResult.bouts === null || tournamentResult.bouts === ''
      ? null
      : Number(tournamentResult.bouts)
  const normalizedWalkovers =
    tournamentResult.walkovers === undefined || tournamentResult.walkovers === null || tournamentResult.walkovers === ''
      ? null
      : Number(tournamentResult.walkovers)
  const normalizedDifficulty =
    tournamentResult.difficultyLevel === undefined ||
    tournamentResult.difficultyLevel === null ||
    tournamentResult.difficultyLevel === ''
      ? null
      : Number(tournamentResult.difficultyLevel)

  const resultSummary = [
    categoryLabel,
    `${ageGroupLabel}${weightLabel}`,
    (normalizedWins ?? 0) > 0
      ? `${normalizedWins} fight${normalizedWins === 1 ? '' : 's'} won`
      : '',
    (normalizedDifficulty ?? 0) > 0
      ? `Difficulty ${normalizedDifficulty}/5`
      : '',
  ]
    .filter(Boolean)
    .join(' • ')

  return {
    id: buildAchievementId({
      eventId: event.id,
      participantId: tournamentResult.participantId || tournamentResult.id,
      kind: 'tournament',
      resultKey: `${resultValue} ${tournamentResult.category ?? ''}`,
    }),
    type: `tournament-${resultValue}`,
    date: toIsoDate(event.date ?? ''),
    title: `${getTournamentOutcomeLabel(resultValue)} — ${event.name ?? ''}`,
    description: resultSummary || `${formatTournamentLevel(event.level ?? '')} tournament result`,
    pointsAwarded: getPointsForEventOutcome(
      { ...event, type: 'tournament' },
      resultValue,
      {
    difficultyLevel: normalizedDifficulty ?? undefined,
        wins: Number.isFinite(normalizedWins) ? normalizedWins : null,
      }
    ),
    tournamentName: event.name,
    tournamentLevel: event.level || '',
    eventCategory: tournamentResult.category || '',
    ageGroup: tournamentResult.ageGroup || '',
    weightCategory: tournamentResult.weightCategory || '',
    competitionResult: resultValue,
    result: resultValue,
    position: tournamentResult.position || '',
    difficultyLevel: Number.isFinite(normalizedDifficulty) ? normalizedDifficulty : null,
    wins: (normalizedWins ?? 0),
    // Outcome detail: genuine wins, bouts contested, walkovers and the
    // authoritative contestability evidence. The ranking candidate reads these
    // instead of inferring performance from a medal label.
    bouts: normalizedBouts === null || !Number.isFinite(normalizedBouts)
      ? null
      : Math.max(0, Math.trunc(normalizedBouts)),
    walkovers: normalizedWalkovers === null || !Number.isFinite(normalizedWalkovers)
      ? null
      : Math.max(0, Math.trunc(normalizedWalkovers)),
    uncontested: tournamentResult.uncontested === true || tournamentResult.uncontested === 'true',
    judgedPerformance: typeof tournamentResult.judgedPerformance === 'undefined'
      ? undefined
      : tournamentResult.judgedPerformance === true || tournamentResult.judgedPerformance === 'true',
    teamEvent: tournamentResult.teamEvent === true || tournamentResult.teamEvent === 'true',
    verified: true,
    ...getSourceMeta(
      { ...event, type: 'tournament' },
      tournamentResult.participantId || tournamentResult.id
    ),
  }
}

function buildStandaloneEventAchievements(event: EventRecord, result: EventResultRecord): AthleteAchievement[] {
  const resultValue = getEventResultValue(event, result)
  const sourceMeta = getSourceMeta(event, result.id)
  const pointsAwarded = getPointsForEventOutcome(event, resultValue)
  const achievements: AthleteAchievement[] = []

  // Absence remains an examination record, never a failed grading achievement.
  if (event.type === 'grading' && resultValue === 'absent') return []
  if (event.type === 'grading') {
    const beltAwarded = canonicalDanQualification(result.beltAwarded || result.promotion) || String(result.beltAwarded || result.promotion || '').toLowerCase()
    const isPass = resultValue === 'pass' && beltAwarded
    const promotionLabel = getPromotionLabel(result)
    const promotionBonus = getPromotionBonus(result)

    achievements.push(
      isPass
        ? {
            id: buildAchievementId({
              eventId: event.id,
              participantId: result.id,
              kind: 'belt-grading',
              resultKey: beltAwarded,
            }),
            type: 'belt-grading',
            date: toIsoDate(event.date ?? ''),
            title: promotionLabel !== 'Promotion'
              ? `${promotionLabel} — ${event.name}`
              : `Passed ${event.name}`,
            description: promotionLabel !== 'Promotion'
              ? `Promoted to ${formatBeltLabel(beltAwarded)} with ${promotionLabel.toLowerCase()}${result.notes ? ` • ${result.notes}` : ''}`
              : result.notes || `Promoted to ${formatBeltLabel(beltAwarded)}`,
            pointsAwarded: Number((pointsAwarded + promotionBonus).toFixed(2)),
            beltEarned: beltAwarded,
            grade: promotionLabel,
            examiner: result.examiner || '',
            result: 'pass',
            examScore: getExamScore(result),
            promotionType: getPromotionType(result),
            verified: true,
            ...sourceMeta,
          }
        : {
            id: buildAchievementId({
              eventId: event.id,
              participantId: result.id,
              kind: 'grading-fail',
              resultKey: resultValue,
            }),
            type: 'grading-fail',
            date: toIsoDate(event.date ?? ''),
            title: `Did Not Pass ${event.name ?? ''}`,
            description: result.notes || 'Grading attempt recorded.',
            pointsAwarded: 0,
            grade: 'Grading Attempt',
            examiner: result.examiner || '',
            result: 'fail',
            examScore: getExamScore(result),
            promotionType: getPromotionType(result),
            verified: true,
            ...sourceMeta,
          }
    )
  } else if (isBeltExamType(event.type ?? '')) {
    const beltAwarded = canonicalDanQualification(result.beltAwarded || result.promotion) || String(result.beltAwarded || result.promotion || '').toLowerCase()
    const isPass = resultValue === 'pass'
    const promotionLabel = getPromotionLabel(result)
    const promotionBonus = getPromotionBonus(result)
    achievements.push({
      id: buildAchievementId({
        eventId: event.id,
        participantId: result.id,
        kind: isPass ? 'belt-pass' : 'belt-fail',
        resultKey: beltAwarded || resultValue,
      }),
      type: resultValue === 'pass' ? 'belt-pass' : 'belt-fail',
      date: toIsoDate(event.date ?? ''),
      title:
        isPass && promotionLabel !== 'Promotion'
          ? `${promotionLabel} — ${event.name ?? ''}`
          : `${isPass ? 'Passed' : 'Attempted'} ${event.name ?? ''}`,
      description: [
        isPass && beltAwarded ? `Promoted to ${formatBeltLabel(beltAwarded)}` : '',
        result.grade ? `Grade ${result.grade}` : '',
        result.score === 0 || result.score ? `Score ${result.score}` : '',
        result.notes || '',
      ]
        .filter(Boolean)
        .join(' • '),
      pointsAwarded: Number((pointsAwarded + (isPass ? promotionBonus : 0)).toFixed(2)),
      beltEarned: isPass ? beltAwarded : '',
      examiner: result.examiner || '',
      grade: result.grade || '',
      result: resultValue,
      examScore: getExamScore(result),
      promotionType: getPromotionType(result),
      verified: true,
      ...sourceMeta,
    })
  } else {
    const typePrefix = event.type || 'event'
    const outcomeTitle =
      resultValue === 'completed'
        ? `Completed ${event.name}`
        : resultValue === 'attended'
          ? `Attended ${event.name}`
          : resultValue === 'absent'
            ? `Absent from ${event.name}`
            : `${formatEventTypeLabel(typePrefix)} Update — ${event.name}`

    achievements.push({
      id: buildAchievementId({
        eventId: event.id,
        participantId: result.id,
        kind: typePrefix,
        resultKey: resultValue,
      }),
      type: `${typePrefix}-${resultValue}`,
      date: toIsoDate(event.date ?? ''),
      title: outcomeTitle,
      description: [
        result.daysAttended ? `${result.daysAttended} day${result.daysAttended === 1 ? '' : 's'} attended` : '',
        result.notes || '',
      ]
        .filter(Boolean)
        .join(' • '),
      pointsAwarded,
      result: resultValue,
      verified: true,
      ...sourceMeta,
    })
  }

  const specialAward = result.specialAward || result.award

  // Recognition status is first-class: an award that has not been approved is
  // recorded for history but carries no sporting merit. Approval must be
  // explicit — an absent status means "not reviewed", not "approved". The old
  // default silently granted 150 exceptional-merit points to any award typed
  // into a result form.
  const recognitionStatus = String(result.recognitionStatus || '').trim().toLowerCase()
  const recognitionApproved = recognitionStatus === 'approved'

  if (specialAward) {
    const recognitionKind = String(result.recognitionType || 'outstanding-performance')
    // Only an approved outstanding-performance recognition is exceptional
    // sporting merit; technical and sportsmanship awards stay visible but are
    // never treated as exceptional performance.
    const isOutstanding = recognitionKind === 'outstanding-performance'
      || recognitionKind === 'outstanding'
    const meritsOutstanding = recognitionApproved && isOutstanding

    achievements.push({
      id: buildAchievementId({
        eventId: event.id,
        participantId: result.id,
        kind: 'special-award',
        resultKey: recognitionKind,
      }),
      type: 'special-award',
      date: toIsoDate(event.date ?? ''),
      title: `${specialAward} — ${event.name ?? ''}`,
      description: result.notes || `${formatEventTypeLabel(event.type ?? '')} recognition`,
      pointsAwarded: meritsOutstanding ? 150 : 0,
      awardReason: specialAward,
      recognitionType: recognitionKind,
      recognitionStatus: recognitionApproved ? 'approved' : (recognitionStatus || 'pending'),
      recognisedAsExceptional: meritsOutstanding,
      awardedBy: result.examiner || event.hostingBranch || 'SKF Karate',
      result: resultValue,
      verified: true,
      ...sourceMeta,
    })
  }

  return achievements
}

function deriveCurrentBelt(athlete: AthleteRecord, achievements: AthleteAchievement[]) {
  // A pending or withdrawn event promotion must not change the athlete's
  // public belt before the event is published. Legacy achievements (which have
  // no publication state) continue to count.
  const latestBeltAchievement = sortByDateDesc(
    achievements.filter((achievement) =>
      isAchievementPubliclyVisible(achievement) &&
      (achievement.type === 'belt-grading' || achievement.type === 'belt-pass') &&
      achievement.beltEarned
    )
  ).sort((a, b) => {
    const rank = (value: string) => DAN_QUALIFICATIONS.find((g) => g.key === canonicalDanQualification(value))?.order ?? getBeltOrder(value)
    const beltDiff = rank(b.beltEarned || '') - rank(a.beltEarned || '')
    if (beltDiff !== 0) return beltDiff
    return new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()
  })[0]

  return latestBeltAchievement?.beltEarned || athlete.currentBelt || 'white'
}

async function syncAchievementsForSource(
  sourceEventId: string,
  buildArtifacts: (
    athletesById: Map<string, AthleteRecord>,
    athletesBySkfId: Map<string, AthleteRecord>
  ) => Map<string, AthleteAchievement[]>,
  publicationState: 'pending' | 'published' = 'pending'
) {
  const athletes = (await getAllAthletesLive()) as unknown as AthleteRecord[]
  const athletesById = new Map<string, AthleteRecord>()
  const athletesBySkfId = new Map<string, AthleteRecord>()

  for (const athlete of athletes) {
    athletesById.set(String(athlete.id), athlete)
    athletesBySkfId.set(
      normaliseSkfId(String(athlete.skfId || '')).toUpperCase(),
      athlete
    )
  }

  const nextAchievementsByAthlete = buildArtifacts(athletesById, athletesBySkfId)
  // Achievements copied from an event are hidden from public routes until the
  // event itself is published. This closes the window where a failed publish
  // exposes results through rankings or athlete profiles.
  for (const [athleteId, achievements] of nextAchievementsByAthlete) {
    nextAchievementsByAthlete.set(
      athleteId,
      achievements.map((achievement) => ({
        ...achievement,
        sourceEventId: achievement.sourceEventId || sourceEventId,
        sourcePublicationState: publicationState,
      }))
    )
  }
  const athleteIdsWithExistingSourceData = athletes
    .filter((athlete) =>
      Array.isArray(athlete.achievements) &&
      athlete.achievements.some((achievement) => achievement.sourceEventId === sourceEventId)
    )
    .map((athlete) => String(athlete.id))

  const affectedAthleteIds = new Set<string>([
    ...athleteIdsWithExistingSourceData,
    ...nextAchievementsByAthlete.keys(),
  ])

  const updatedSkfIds: string[] = []

  if (!isSupabaseReady()) {
    // Non-atomic fallback used when the Supabase publication RPCs are not
    // configured (local/file mode). Persist the staged `pending` projection so
    // publish/unpublish/clear can later flip or remove it. When Supabase is
    // ready we deliberately never write here: the atomic publication statement
    // applies the artifacts below in one transaction, so a crash can never
    // expose an event without its athlete outcomes (C2).
    for (const athleteId of affectedAthleteIds) {
      const athlete = athletesById.get(athleteId)
      if (!athlete?.id) continue

      const nextAchievements = nextAchievementsByAthlete.get(athleteId) || []
      const preservedAchievements = Array.isArray(athlete.achievements)
        ? athlete.achievements.filter((achievement) => achievement.sourceEventId !== sourceEventId)
        : []
      const mergedAchievements = sortByDateDesc([...nextAchievements, ...preservedAchievements])
      const currentBelt = deriveCurrentBelt(athlete, mergedAchievements)

      const existingSerialized = JSON.stringify(sortByDateDesc(Array.isArray(athlete.achievements) ? athlete.achievements : []))
      const mergedSerialized = JSON.stringify(mergedAchievements)

      if (existingSerialized === mergedSerialized && currentBelt === athlete.currentBelt) {
        continue
      }

      await updateAthleteSportingFieldsLive(athlete.id, {
        achievements: mergedAchievements,
        currentBelt,
      })

      if (athlete.skfId) {
        updatedSkfIds.push(athlete.skfId)
      }
    }

    for (const skfId of updatedSkfIds) {
      revalidateAthleteSitePaths(skfId)
    }
  }

  // Publication artifacts are the projections the atomic statement writes.
  // They are published by definition, so the derived belt is computed from
  // the published copy: a staged `pending` promotion never leaks early, but
  // an approved promotion is not lost at publication either.
  const artifacts = [...nextAchievementsByAthlete.entries()].map(([athleteId, achievements]) => {
    const athlete = athletesById.get(athleteId)
    const preservedAchievements = Array.isArray(athlete?.achievements)
      ? (athlete!.achievements as AthleteAchievement[]).filter((achievement) => achievement.sourceEventId !== sourceEventId)
      : []
    const publishedAchievements = achievements.map((achievement) => ({
      ...achievement,
      sourcePublicationState: 'published' as const,
    }))
    const publishedMergedForBelt = sortByDateDesc([...publishedAchievements, ...preservedAchievements])
    return {
      athleteId,
      skfId: String(athlete?.skfId ?? ''),
      athleteName: athlete ? [athlete.firstName, athlete.lastName].filter(Boolean).join(' ').trim() : '',
      branchName: String(athlete?.branchName ?? ''),
      achievements: publishedAchievements,
      // Belt derived from the published projection (this event published + all
      // other already-persisted achievements), never from unpublished staging.
      currentBelt: deriveCurrentBelt(athlete!, publishedMergedForBelt),
    }
  })

  return {
    updatedAthletes: updatedSkfIds.length,
    staged: !isSupabaseReady(),
    // The exact athlete outcomes that must become visible with the event. The
    // atomic publication RPC applies these in the same statement that exposes
    // the event, so a crash can never leave one without the other.
    artifacts,
  }
}

function resolveAthlete(
  entry: EventResultRecord,
  athletesById: Map<string, AthleteRecord>,
  athletesBySkfId: Map<string, AthleteRecord>
) {
  if (entry.athleteId && athletesById.has(String(entry.athleteId))) {
    return athletesById.get(String(entry.athleteId)) || null
  }

  const skfId = normaliseSkfId(String(entry.skfId || '')).toUpperCase()
  if (skfId && athletesBySkfId.has(skfId)) {
    return athletesBySkfId.get(skfId) || null
  }

  return null
}

export async function clearSyncedEventArtifactsFromAthletes(sourceEventId: string) {
  await captureRankingSnapshotLive({
    reason: 'before_event_results_cleared',
    sourceType: 'event',
    sourceId: sourceEventId,
  })
  let summary: { updatedAthletes: number } = { updatedAthletes: 0 }
  if (isSupabaseReady()) {
    const { data, error } = await supabaseAdmin.rpc('clear_event_achievements', { p_event_id: sourceEventId })
    if (!error) {
      const updated = Number(data ?? 0)
      summary = { updatedAthletes: Number.isFinite(updated) ? updated : 0 }
    } else {
      const code = String((error as { code?: unknown })?.code || '')
      if (code === '42883' || code === 'PGRST202' || code === '42P01' || code === 'PGRST205') {
        throw new Error(`clear_event_achievements_rpc_missing:${code}`)
      }
      throw error
    }
  } else {
    summary = await syncAchievementsForSource(sourceEventId, () => new Map())
  }
  await captureRankingSnapshotLive({
    reason: 'event_results_cleared',
    sourceType: 'event',
    sourceId: sourceEventId,
  })
  return summary
}

/**
 * Flip every achievement copied from an event to the requested publication
 * state. This is idempotent and never changes achievement identity or points.
 * Publishing only after the event row is exposed keeps a partial sync safe:
 * unfinished achievements stay hidden (`pending`) instead of leaking.
 */
async function setSyncedEventArtifactsPublicationState(
  sourceEventId: string,
  state: 'pending' | 'published' | 'unpublished'
) {
  // Source-scoped SQL is required (no read-modify-write over whole athlete rows).
  if (isSupabaseReady()) {
    const { data, error } = await supabaseAdmin.rpc('set_event_achievements_publication_state', {
      p_event_id: sourceEventId,
      p_state: state,
    })
    if (!error) {
      const updated = Number(data ?? 0)
      return { updatedAthletes: Number.isFinite(updated) ? updated : 0 }
    }
    const code = String((error as { code?: unknown })?.code || '')
    if (code === '42883' || code === 'PGRST202' || code === '42P01' || code === 'PGRST205') {
      throw new Error(`publication_state_rpc_missing:${code}`)
    }
    throw error
  }

  const athletes = (await getAllAthletesLive()) as unknown as AthleteRecord[]
  const updatedSkfIds: string[] = []

  for (const athlete of athletes) {
    if (!athlete.id || !Array.isArray(athlete.achievements)) continue

    let changed = false
    const achievements = athlete.achievements.map((achievement) => {
      if (String(achievement.sourceEventId || '') !== sourceEventId) return achievement
      if (achievement.sourcePublicationState === state) return achievement
      changed = true
      return { ...achievement, sourcePublicationState: state }
    })

    if (!changed) continue

    const currentBelt = deriveCurrentBelt(athlete, achievements)

    await updateAthleteSportingFieldsLive(athlete.id, { achievements, currentBelt })
    if (athlete.skfId) updatedSkfIds.push(athlete.skfId)
  }

  for (const skfId of updatedSkfIds) {
    revalidateAthleteSitePaths(skfId)
  }

  return { updatedAthletes: updatedSkfIds.length }
}

export async function publishSyncedEventArtifacts(sourceEventId: string) {
  await captureRankingSnapshotLive({
    reason: 'before_event_artifacts_published',
    sourceType: 'event',
    sourceId: sourceEventId,
  })
  const summary = await setSyncedEventArtifactsPublicationState(sourceEventId, 'published')
  await captureRankingSnapshotLive({
    reason: 'event_artifacts_published',
    sourceType: 'event',
    sourceId: sourceEventId,
  })
  return summary
}

export async function unpublishSyncedEventArtifacts(sourceEventId: string) {
  await captureRankingSnapshotLive({
    reason: 'before_event_artifacts_unpublished',
    sourceType: 'event',
    sourceId: sourceEventId,
  })
  const summary = await setSyncedEventArtifactsPublicationState(sourceEventId, 'unpublished')
  await captureRankingSnapshotLive({
    reason: 'event_artifacts_unpublished',
    sourceType: 'event',
    sourceId: sourceEventId,
  })
  return summary
}

export async function syncStandaloneEventResultsToAthletes(event: EventRecord) {
  await captureRankingSnapshotLive({
    reason: 'before_event_results_published',
    sourceType: String(event.type || 'event'),
    sourceId: String(event.id || ''),
  })
  const summary = await syncAchievementsForSource(String(event.id), (athletesById, athletesBySkfId) => {
    const achievementsByAthlete = new Map<string, AthleteAchievement[]>()

    for (const result of Array.isArray(event.results) ? event.results : []) {
      const athlete = resolveAthlete(result, athletesById, athletesBySkfId)
      if (!athlete) continue

      const nextAchievements = buildStandaloneEventAchievements(event, result)
      const bucket = achievementsByAthlete.get(String(athlete.id)) || []
      bucket.push(...nextAchievements)
      achievementsByAthlete.set(String(athlete.id), bucket)
    }

    return achievementsByAthlete
  })

  await captureRankingSnapshotLive({
    reason: 'event_results_published',
    sourceType: String(event.type || 'event'),
    sourceId: String(event.id || ''),
  })

  return summary
}

export async function syncTournamentResultsToAthletes(tournament: EventRecord) {
  await captureRankingSnapshotLive({
    reason: 'before_tournament_results_published',
    sourceType: 'tournament',
    sourceId: String(tournament.id || ''),
  })
  const summary = await syncAchievementsForSource(String(tournament.id), (athletesById, athletesBySkfId) => {
    const achievementsByAthlete = new Map<string, AthleteAchievement[]>()
    const sourceEntries =
      Array.isArray(tournament.results) && tournament.results.length > 0
        ? tournament.results
        : Array.isArray(tournament.winners)
          ? tournament.winners
          : []

    for (const entry of sourceEntries) {
      const athlete = resolveAthlete(entry, athletesById, athletesBySkfId)
      if (!athlete) continue

      const nextAchievement = buildTournamentAchievement(tournament, entry)
      const bucket = achievementsByAthlete.get(String(athlete.id)) || []
      bucket.push(nextAchievement)
      const specialAward = entry.specialAward || entry.award
      if (specialAward) {
        bucket.push({
          id: buildAchievementId({
            eventId: tournament.id,
            participantId: entry.participantId || entry.id,
            kind: 'special-award',
            resultKey: entry.recognitionType || 'outstanding-performance',
          }),
          type: 'special-award',
          date: toIsoDate(tournament.date ?? ''),
          title: `${specialAward} — ${tournament.name}`,
          description: entry.notes || `${formatTournamentLevel(tournament.level || '')} tournament recognition`,
          pointsAwarded: 150,
          awardReason: specialAward,
          recognitionType: entry.recognitionType || 'outstanding-performance',
          awardedBy: tournament.hostingBranch || 'SKF Karate',
          result: normaliseResult(entry.medal || entry.result || 'participation'),
          verified: true,
          ...getSourceMeta(
            { ...tournament, type: 'tournament' },
            entry.participantId || entry.id
          ),
        })
      }
      achievementsByAthlete.set(String(athlete.id), bucket)
    }

    return achievementsByAthlete
  })

  await captureRankingSnapshotLive({
    reason: 'tournament_results_published',
    sourceType: 'tournament',
    sourceId: String(tournament.id || ''),
  })

  return summary
}
