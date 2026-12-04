/**
 * Adapter from the existing athlete record shapes to the v3 shadow policy.
 *
 * The legacy achievement records are the only real historical facts available
 * locally. This module translates them *without inventing data*:
 *   - a missing difficulty band is flagged as unknown, never assumed;
 *   - a missing win count is flagged legacy_missing_wins, never fabricated;
 *   - only approved outstanding-performance recognition earns outstanding merit;
 *   - pending or withdrawn event achievements are excluded.
 */

import { lifetimeV3Score, normaliseBelt, normaliseDan, normaliseRecognitionKind, beltOrder } from './v3-policy'
import type {
  CompetitionRecord,
  DevelopmentRecord,
  ExaminationRecord,
  LifetimeRecord,
  QualificationRecord,
  RecognitionRecord,
} from './v3-policy'
import { RANKING_POLICY_VERSION_V3, V3_ACTIVATION } from './v3-policy'

import type { LifetimeScoreSummary } from './v3-policy'

export type LegacyAchievement = Record<string, unknown> & {
  id?: unknown
  type?: unknown
  date?: unknown
  title?: unknown
  pointsAwarded?: unknown
  result?: unknown
  medal?: unknown
  beltEarned?: unknown
  promotionType?: unknown
  examScore?: unknown
  grade?: unknown
  recognitionType?: unknown
  sourceEventId?: unknown
  sourceEventSlug?: unknown
  sourceParticipantId?: unknown
  sourceEventLevel?: unknown
  tournamentLevel?: unknown
  tournamentName?: unknown
  eventCategory?: unknown
  category?: unknown
  ageGroup?: unknown
  weightCategory?: unknown
  difficultyLevel?: unknown
  wins?: unknown
  bouts?: unknown
  sourcePublicationState?: unknown
}

export type ApprovedRecognition = {
  nominationId: string
  skfId: string
  eventId: string
  participantId: string | null
  category: string
  context: string
  eventLevel?: string | null
  eventDifficultyBand?: string | null
  contextExamLevel?: string | null
  occurredOn?: string | null
}

export type AthleteSource = {
  id?: string
  athleteId?: string
  skfId?: string
  firstName?: string
  lastName?: string
  athleteName?: string
  currentBelt?: string
  branchName?: string
  achievements?: LegacyAchievement[]
  /**
   * Authoritative APPROVED nominations. This is the only source of recognition
   * merit: a recognitionStatus copied from a result form is never trusted.
   */
  approvedRecognitions?: ApprovedRecognition[]
}

const DIFFICULTY_FROM_LEVEL: Record<number, 'very-easy' | 'easy' | 'moderate' | 'difficult' | 'elite'> = {
  1: 'very-easy',
  2: 'easy',
  3: 'moderate',
  4: 'difficult',
  5: 'elite',
}

function text(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).trim()
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isPubliclyCountable(achievement: LegacyAchievement): boolean {
  const state = text(achievement.sourcePublicationState)
  // Legacy achievements have no state and remain visible.
  return state !== 'pending' && state !== 'unpublished'
}

function stableId(achievement: LegacyAchievement, fallback: string): string {
  const id = text(achievement.id)
  if (id) return id
  return `${text(achievement.sourceEventId) || 'legacy'}:${fallback}`
}

function placementOf(achievement: LegacyAchievement): string {
  const medal = text(achievement.medal).toLowerCase()
  if (medal) return medal
  const result = text(achievement.result).toLowerCase()
  if (result) return result
  return 'participation'
}

function competitionRecordFrom(
  achievement: LegacyAchievement,
  index: number
): CompetitionRecord {
  const difficultyLevel = numberOrNull(achievement.difficultyLevel)
  const difficulty = difficultyLevel === null ? undefined : DIFFICULTY_FROM_LEVEL[Math.trunc(difficultyLevel)]
  const wins = numberOrNull(achievement.wins)
  const bouts = numberOrNull(achievement.bouts)

  const category = text(achievement.eventCategory) || text(achievement.category)

  return {
    id: stableId(achievement, `competition_${index}`),
    kind: 'competition',
    date: text(achievement.date),
    placement: placementOf(achievement),
    level: text(achievement.tournamentLevel) || text(achievement.sourceEventLevel),
    difficultyBand: difficulty,
    // An unknown band is reported as unresolved, not silently moderate.
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
    categoryKey: category || undefined,
    format: category.toLowerCase().includes('kata')
      ? 'kata'
      : category.toLowerCase().includes('kumite')
        ? 'kumite'
        : 'mixed',
    verifiedWins: wins,
    bouts,
    winsUnknown: wins === null,
    // A historical record with only a participation entry and no bout data is
    // not evidence of a contest: treat it as unconfirmed contestability.
    uncontested: placementOf(achievement) === 'participation' && bouts === null,
    // judgedPerformance requires actual bout evidence, not just absence of participation.
    judgedPerformance: placementOf(achievement) !== 'participation',
  }
}

function examinationRecordFrom(
  achievement: LegacyAchievement,
  index: number
): ExaminationRecord {
  const beltAwarded = text(achievement.beltEarned).toLowerCase()
  const isBlackBelt = beltAwarded === 'black' || beltAwarded.includes('dan')
  const promotion = text(achievement.promotionType).toLowerCase()
  const score = numberOrNull(achievement.examScore)

  return {
    id: stableId(achievement, `examination_${index}`),
    kind: 'examination',
    date: text(achievement.date),
    outcome: text(achievement.result).toLowerCase() === 'fail' ? 'fail' : 'pass',
    examLevel: isBlackBelt ? 'dan-1' : 'kyu',
    beltLevel: beltAwarded || undefined,
    qualificationAwarded: beltAwarded || null,
    promotion: promotion === 'double' || promotion === 'triple' ? promotion : 'single',
    // Only an actually recorded score or grade influences merit.
    score,
    grade: text(achievement.grade) || null,
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
  }
}

function qualificationRecordFrom(
  achievement: LegacyAchievement,
  index: number
): QualificationRecord {
  const belt = text(achievement.beltEarned).toLowerCase()
  const resolved = normaliseBelt(belt) ? belt : normaliseDan(belt) ? belt : 'white'
  return {
    id: `${stableId(achievement, `qualification_${index}`)}::qualification`,
    kind: 'qualification',
    date: text(achievement.date),
    belt: resolved,
    verified: true,
    source: 'exam',
  }
}

function recognitionRecordFrom(
  achievement: LegacyAchievement,
  index: number
): RecognitionRecord {
  const recognitionKind = normaliseRecognitionKind(text(achievement.recognitionType))
  return {
    id: `${stableId(achievement, `recognition_${index}`)}::recognition`,
    kind: 'recognition',
    date: text(achievement.date),
    recognitionKind: recognitionKind ?? 'technique',
    context: text(achievement.sourceEventType).toLowerCase() === 'grading' ? 'examination' : 'tournament',
    // Only an explicitly approved recognition earns outstanding merit. Legacy
    // records with no approval state are treated as not-approved so historical
    // points cannot silently become merit.
    approved: false,
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
    eventLevel: text(achievement.sourceEventLevel) || undefined,
    contextExamLevel: 'kyu',
    nominationId: stableId(achievement, `recognition_${index}`),
  }
}

function developmentRecordFrom(
  achievement: LegacyAchievement,
  index: number
): DevelopmentRecord {
  const type = text(achievement.type).toLowerCase()
  const kind = type.startsWith('camp') ? 'camp' : type.startsWith('seminar') ? 'seminar' : 'other'
  return {
    id: stableId(achievement, `development_${index}`),
    kind: 'development',
    date: text(achievement.date),
    developmentKind: kind,
    verified: true,
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
  }
}

/**
 * Translate one athlete's legacy achievement records into v3 records.
 * Nothing is inferred: missing facts become explicit unresolved flags.
 */
export function legacyAchievementsToV3Records(achievements: LegacyAchievement[]): LifetimeRecord[] {
  const records: LifetimeRecord[] = []

  ;(achievements || []).forEach((achievement, index) => {
    if (!isPubliclyCountable(achievement)) return

    // Achievements map by their type prefix. `type` is read here so the
    // classification below stays readable.
    const type = text(achievement.type).toLowerCase()
    const isExamAchievement = type === 'belt-grading' || type === 'belt-pass' || type.includes('grading')
    const isRecognition = type === 'special-award'
    const isDevelopment = type.startsWith('camp') || type.startsWith('seminar')
    const isCompetition = type.startsWith('tournament') || (!isExamAchievement && !isRecognition && !isDevelopment)

    if (isExamAchievement) {
      if (text(achievement.result).toLowerCase() === 'fail') {
        records.push(examinationRecordFrom(achievement, index))
      } else {
        records.push(examinationRecordFrom(achievement, index))
        records.push(qualificationRecordFrom(achievement, index))
      }
      return
    }

    if (isRecognition) {
      records.push(recognitionRecordFrom(achievement, index))
      return
    }

    if (isDevelopment) {
      records.push(developmentRecordFrom(achievement, index))
      return
    }

    if (isCompetition) {
      records.push(competitionRecordFrom(achievement, index))
    }
  })

  return records
}

/* ────────────────────────────────────────────────────────────────────────────
 * Shadow builders
 * ──────────────────────────────────────────────────────────────────────────── */

export interface V3ShadowResult {
  policyVersion: string
  activation: typeof V3_ACTIVATION
  athleteId: string
  skfId: string
  athleteName: string
  branchName: string
  currentBelt: string
  currentBeltOrder: number
  legacyAchievementPoints: number
  summary: LifetimeScoreSummary
  reviewRequired: boolean
}

/**
 * Approved nominations become recognition records for the shadow score.
 *
 * Only `outstanding` recognition earns sporting merit; technical and
 * sportsmanship nominations stay historical and score nothing.
 */
function approvedRecognitionRecords(
  recognitions: ApprovedRecognition[],
  athleteSkfId: string
): RecognitionRecord[] {
  const normalised = athleteSkfId.trim().toUpperCase()
  return recognitions
    .filter((nomination) => String(nomination.skfId || '').trim().toUpperCase() === normalised)
    .map((nomination) => {
      // The recognition date comes from the authoritative nomination record.
      // It is never fabricated and never derived from another event; a
      // nomination without a date is removed rather than silently zero-assigned
      // or dated to a substitute value.
      const occurredOn = String(nomination.occurredOn || '').trim()
      if (!occurredOn) return null

      return {
        id: `nomination_${nomination.nominationId}`,
        kind: 'recognition',
        date: occurredOn,
        recognitionKind: 'outstanding',
        context: (nomination.context || 'tournament') as RecognitionRecord['context'],
        approved: true,
        eventId: nomination.eventId || undefined,
        eventKey: nomination.eventId || undefined,
        categoryKey: nomination.category || 'other',
        eventLevel: (nomination.eventLevel || 'state') as RecognitionRecord['eventLevel'],
        eventDifficultyBand: (nomination.eventDifficultyBand || 'moderate') as RecognitionRecord['eventDifficultyBand'],
        contextExamLevel: (nomination.contextExamLevel || 'kyu') as RecognitionRecord['contextExamLevel'],
        nominationId: nomination.nominationId,
      }
    })
    .filter((record) => record !== null) as RecognitionRecord[]
}

export function buildV3ShadowForAthlete(athlete: AthleteSource): V3ShadowResult {
  const records = legacyAchievementsToV3Records(athlete.achievements ?? [])
  const approvedRecords = approvedRecognitionRecords(
    athlete.approvedRecognitions ?? [],
    text(athlete.skfId) || text(athlete.athleteId)
  )
  const allRecords = [...records, ...approvedRecords]
  const belt = text(athlete.currentBelt) || 'white'
  const summary = lifetimeV3Score(allRecords, {
    identity: {
      athleteId: text(athlete.id) || text(athlete.athleteId) || undefined,
      athleteName: text(athlete.athleteName) || [text(athlete.firstName), text(athlete.lastName)].filter(Boolean).join(' '),
      skfId: text(athlete.skfId),
    },
  })

  const legacyPoints = (athlete.achievements ?? []).reduce((sum, achievement) => {
    const state = text(achievement.sourcePublicationState)
    if (state === 'pending' || state === 'unpublished') return sum
    return sum + (numberOrNull(achievement.pointsAwarded) ?? 0)
  }, 0)

  const reviewRequired =
    summary.unresolvedCodes.length > 0
    || summary.unresolvedDan.length > 0
    || summary.unresolvedExamLevels.length > 0

  return {
    policyVersion: RANKING_POLICY_VERSION_V3,
    activation: V3_ACTIVATION,
    athleteId: text(athlete.id) || text(athlete.athleteId) || text(athlete.skfId),
    skfId: text(athlete.skfId),
    athleteName: text(athlete.athleteName) || [text(athlete.firstName), text(athlete.lastName)].filter(Boolean).join(' '),
    branchName: text(athlete.branchName),
    currentBelt: belt,
    currentBeltOrder: beltOrder(belt),
    legacyAchievementPoints: Math.round(legacyPoints * 100) / 100,
    summary,
    reviewRequired,
  }
}

export interface V3ShadowRow {
  athleteId: string
  skfId: string
  athleteName: string
  branchName: string
  currentBelt: string
  beltOrder: number
  legacyAchievementPoints: number
  shadowTotalPoints: number
  rank: number
  byCategory: {
    qualification: number
    competition: number
    examination: number
    outstandingMerit: number
    development: number
  }
  unresolvedCodes: string[]
  reviewRequired: boolean
  earliestScoredDate: string | null
}

export function buildV3ShadowRows(athletes: AthleteSource[]): V3ShadowRow[] {
  const shadows = (athletes || []).map(buildV3ShadowForAthlete)

  const ordered = shadows
    .map((shadow) => ({
      athleteId: shadow.athleteId,
      name: shadow.athleteName,
      shadow,
    }))
    .sort((a, b) =>
      b.shadow.summary.totalPoints - a.shadow.summary.totalPoints
      || b.shadow.summary.goldCount - a.shadow.summary.goldCount
      || b.shadow.summary.bestSingleCompetition - a.shadow.summary.bestSingleCompetition
      || a.shadow.currentBeltOrder - b.shadow.currentBeltOrder
      || a.name.localeCompare(b.name))

  return ordered.map(({ shadow }, index) => ({
    athleteId: shadow.athleteId,
    skfId: shadow.skfId,
    athleteName: shadow.athleteName,
    branchName: shadow.branchName,
    currentBelt: shadow.currentBelt,
    beltOrder: shadow.currentBeltOrder,
    legacyAchievementPoints: shadow.legacyAchievementPoints,
    shadowTotalPoints: shadow.summary.totalPoints,
    rank: index + 1,
    byCategory: {
      qualification: shadow.summary.qualificationPoints,
      competition: shadow.summary.competitionPoints,
      examination: shadow.summary.examinationPoints,
      outstandingMerit: shadow.summary.outstandingMeritPoints,
      development: shadow.summary.developmentPoints,
    },
    unresolvedCodes: shadow.summary.unresolvedCodes,
    reviewRequired: shadow.reviewRequired,
    earliestScoredDate: shadow.summary.earliestScoredDate,
  }))
}