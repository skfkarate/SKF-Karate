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

import { lifetimeV3Score, normaliseBelt, normaliseDan, normaliseExamOutcome, normaliseExamLevel, normaliseRecognitionKind, beltOrder } from './v3-policy'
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
  walkovers?: unknown
  uncontested?: unknown
  judgedPerformance?: unknown
  teamEvent?: unknown
  verified?: unknown
  sourceEventType?: unknown
  sourceEventDifficultyBand?: unknown
  sourcePublicationState?: unknown
}

export type ApprovedRecognition = {
  nominationId: string
  skfId: string
  eventId: string
  participantId: string | null
  category: string
  context: string
  recognitionKind?: string | null
  eventLevel?: string | null
  eventDifficultyBand?: string | null
  contextExamLevel?: string | null
  occurredOn?: string | null
  approvedByStaffId?: string | null
  approvedAt?: string | null
}

export type ApprovedNominationSource = {
  id: string
  skfId: string | null
  eventId: string
  participantId: string | null
  category: string
  context: string
  contextExamLevel?: string | null
  recognitionKind?: string | null
  /** Persisted authoritative occurrence date of the recognised performance. */
  occurredOn?: string | null
  approvedAt?: string | null
  approvedByStaffId?: string | null
  eventLevel?: string | null
  eventDifficultyBand?: string | null
}

/**
 * Authoritative nomination -> ranking input. The occurrence date is ONLY the
 * date persisted on the nomination (the date of the recognised performance).
 * `approvedAt` is deliberately never substituted for it: an approval stamp is
 * the date of the paperwork decision, not of the sporting performance. A
 * nomination without a persisted occurrence date stays review-required instead
 * of being dated from the approval or the row creation time.
 */
export function mapApprovedNominations(
  nominations: ApprovedNominationSource[]
): ApprovedRecognition[] {
  return nominations
    .filter((nomination) => Boolean(String(nomination.eventId || '').trim()))
    .map((nomination) => ({
      nominationId: nomination.id,
      skfId: nomination.skfId ?? '',
      eventId: nomination.eventId,
      participantId: nomination.participantId,
      category: nomination.category,
      context: nomination.context,
      recognitionKind: nomination.recognitionKind ?? null,
      eventLevel: nomination.eventLevel ?? null,
      eventDifficultyBand: nomination.eventDifficultyBand ?? null,
      contextExamLevel: nomination.contextExamLevel ?? null,
      occurredOn: nomination.occurredOn ?? null,
      approvedByStaffId: nomination.approvedByStaffId ?? null,
      approvedAt: nomination.approvedAt ?? null,
    }))
}

export type QualificationBaseline = {
  /** Authoritative verified current qualification. */
  belt: string
  /** Authoritative date this qualification was verified. Never fabricated. */
  verifiedOn: string
  /** Where the baseline came from. `baseline` means the athlete's record. */
  source?: QualificationRecord['source']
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
  /**
   * Authoritative verified qualification from the athlete's own record.
   *
   * This is what makes an athlete with incomplete examination history score a
   * meaningful qualification baseline instead of zero: the current belt is the
   * staff-verified fact. It is a FLOOR, never a ceiling — later milestones in
   * the achievement history still credit their own increment, and a belt that
   * is already covered by a verified exam is never credited twice.
   */
  qualificationBaseline?: QualificationBaseline | null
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
  const walkovers = numberOrNull(achievement.walkovers)

  const category = text(achievement.eventCategory) || text(achievement.category)
  const format: CompetitionRecord['format'] = category.toLowerCase().includes('kata')
    ? 'kata'
    : category.toLowerCase().includes('kumite')
      ? 'kumite'
      : 'mixed'
  const placement = placementOf(achievement)

  // Contestability is only "confirmed uncontested" when the record says so.
  // Missing bout data is unknown, NOT confirmed uncontested: zeroing unknown
  // history would be an invented penalty.
  const confirmedUncontested = achievement.uncontested === true

  // Qualifying judged performance requires recorded evidence: an explicit
  // judged-performance flag, recorded bouts, or recorded wins. A Kata placement
  // or a medal label alone is NOT evidence of a contested judged performance —
  // inferring it from the label is exactly how a walkover title becomes credit.
  // A participation entry, conversely, is an explicit statement that nothing
  // was contested.
  const explicitJudged = typeof achievement.judgedPerformance === 'boolean'
    ? achievement.judgedPerformance
    : null
  const positiveEvidence =
    (bouts !== null && bouts > 0)
    || (wins !== null && wins > 0)
    || explicitJudged === true
  const isParticipation = placement === 'participation'
  const judgedPerformance =
    explicitJudged
    ?? (confirmedUncontested ? false
      : positiveEvidence ? true
        : isParticipation ? false
          : undefined)

  return {
    id: stableId(achievement, `competition_${index}`),
    kind: 'competition',
    date: text(achievement.date),
    placement,
    level: text(achievement.tournamentLevel) || text(achievement.sourceEventLevel),
    difficultyBand: difficulty,
    // An unknown band is reported as unresolved, not silently moderate.
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
    categoryKey: category || undefined,
    format,
    verifiedWins: wins,
    bouts,
    walkovers: walkovers ?? undefined,
    winsUnknown: wins === null && bouts === null,
    uncontested: confirmedUncontested || undefined,
    judgedPerformance,
    teamEvent: achievement.teamEvent === true,
    // The registered participant, when the source carries one.
    participantId: text(achievement.sourceParticipantId) || undefined,
  }
}

function examinationRecordFrom(
  achievement: LegacyAchievement,
  index: number
): ExaminationRecord {
  const beltAwarded = text(achievement.beltEarned).toLowerCase()
  const promotion = text(achievement.promotionType).toLowerCase()
  const score = numberOrNull(achievement.examScore)
  const recordedResult = text(achievement.result)
    || text(achievement.medal)
    || text(achievement.competitionResult)

  // Never convert an unsupported or missing outcome into a pass. Qualification
  // and examination credit both require an explicit, supported outcome; a belt
  // name alone (or an unrecognised value) is not verification of a pass.
  const outcome = normaliseExamOutcome(recordedResult)

  // The exam level is derived from what was actually attempted or awarded:
  // a Dan-2 grading is a Dan-2 examination (unresolved policy), NOT a Shodan.
  const examLevel = normaliseExamLevel(beltAwarded || text(achievement.grade))

  return {
    id: stableId(achievement, `examination_${index}`),
    kind: 'examination',
    date: text(achievement.date),
    outcome,
    examLevel,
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
): QualificationRecord | null {
  const belt = text(achievement.beltEarned).toLowerCase()
  const resolvedBelt = normaliseBelt(belt) ?? normaliseDan(belt)
  // A qualification is only real when the belt itself is recognised. Never
  // substitute `white` for missing evidence.
  if (!resolvedBelt) return null

  // The qualification increment is durable identity only alongside a confirmed
  // pass: the belt name on a failed or unconfirmed attempt is history, not
  // a qualification.
  return {
    id: `${stableId(achievement, `qualification_${index}`)}::qualification`,
    kind: 'qualification',
    date: text(achievement.date),
    belt: resolvedBelt,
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
    // An unknown kind is never silently upgraded to an award category.
    recognitionKind: recognitionKind ?? '',
    context: text(achievement.sourceEventType).toLowerCase() === 'grading' ? 'examination' : 'tournament',
    // Only an explicitly approved recognition earns outstanding merit. Legacy
    // records with no approval state are treated as not-approved so historical
    // points cannot silently become merit.
    approved: false,
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
    categoryKey: text(achievement.eventCategory) || text(achievement.category) || undefined,
    eventLevel: text(achievement.sourceEventLevel) || text(achievement.tournamentLevel) || undefined,
    eventDifficultyBand: text(achievement.sourceEventDifficultyBand) || undefined,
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
    // Completion is verified only when the record says so. Achievement rows
    // that are reachable here are already publicly countable, so a visible
    // (published) camp or seminar record is verified history; an explicitly
    // unverified one is not.
    verified: achievement.verified === false
      ? false
      : text(achievement.sourcePublicationState) === 'unpublished'
        ? false
        : true,
    eventId: text(achievement.sourceEventId) || undefined,
    eventKey: text(achievement.sourceEventSlug) || undefined,
  }
}

/**
 * Authoritative verified qualification floor for one athlete.
 *
 * Where detailed examination history already covers the belt, the floor is not
 * needed (and would never add credit, because qualification scoring credits
 * only increments above the already-verified qualification). Where the history
 * is incomplete, the athlete's staff-verified current belt is the only real
 * evidence and it must be used — identically by the preview and the durable
 * projection — rather than silently scoring zero.
 */
function qualificationBaselineRecord(
  athlete: AthleteSource,
  records: LifetimeRecord[]
): QualificationRecord[] {
  const baseline = athlete.qualificationBaseline
  if (!baseline) return []

  const belt = text(baseline.belt) || text(athlete.currentBelt)
  const resolvedBelt = normaliseBelt(belt) ?? normaliseDan(belt)
  if (!resolvedBelt) return []

  const verifiedOn = text(baseline.verifiedOn)
  if (!/^\d{4}-\d{2}-\d{2}/.test(verifiedOn)) return []

  const alreadyCovered = records.some((record) => {
    if (record.kind !== 'qualification') return false
    if (!record.verified) return false
    const order = beltOrder(record.belt)
    return order >= 0 && order >= beltOrder(resolvedBelt)
  })
  if (alreadyCovered) return []

  return [{
    id: 'qualification-baseline',
    kind: 'qualification',
    date: verifiedOn.slice(0, 10),
    belt: resolvedBelt,
    verified: true,
    source: baseline.source ?? 'baseline',
  }]
}

/**
 * Translate one athlete's legacy achievement records into v3 records.
 * Nothing is inferred: missing facts become explicit unresolved flags.
 */
export function legacyAchievementsToV3Records(achievements: LegacyAchievement[]): LifetimeRecord[] {
  const records: LifetimeRecord[] = []

  ;(achievements || []).forEach((achievement, index) => {
    if (!isPubliclyCountable(achievement)) return

    // Achievements map by their explicit type. There is deliberately no
    // catch-all competition branch: enrollment, payments, rewards, fun
    // activities and unknown legacy types score nothing.
    const type = text(achievement.type).toLowerCase()
    const isExamAchievement = type === 'belt-grading' || type === 'belt-pass' || type.includes('grading')
    const isRecognition = type === 'special-award' || type === 'outstanding-performance'
    const isDevelopment = type.startsWith('camp') || type.startsWith('seminar')
    const isCompetition = type.startsWith('tournament-') || type === 'tournament'

    if (isExamAchievement) {
      const examination = examinationRecordFrom(achievement, index)
      records.push(examination)
      // A qualification increment requires a confirmed pass and a recognised
      // awarded belt. Provisional, withheld, absent, failed and unknown
      // outcomes remain history only.
      if (examination.outcome === 'pass') {
        const qualification = qualificationRecordFrom(achievement, index)
        if (qualification) records.push(qualification)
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
  reviewReasons: string[]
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
): { records: RecognitionRecord[]; reviewReasons: string[] } {
  const normalised = athleteSkfId.trim().toUpperCase()
  const records: RecognitionRecord[] = []
  const reviewReasons: string[] = []

  for (const nomination of recognitions) {
    if (String(nomination.skfId || '').trim().toUpperCase() !== normalised) continue

    const occurredOn = String(nomination.occurredOn || '').trim()
    const eventId = String(nomination.eventId || '').trim()

    if (!occurredOn) {
      reviewReasons.push(`recognition ${nomination.nominationId}: no authoritative date`)
      continue
    }
    if (!eventId) {
      reviewReasons.push(`recognition ${nomination.nominationId}: no event identity`)
      continue
    }
    if (!String(nomination.context || '').trim()) {
      reviewReasons.push(`recognition ${nomination.nominationId}: no recognition context`)
      continue
    }

    // Persisted kind is authoritative. A missing/unknown kind is never silently
    // promoted to `outstanding`; technical and sportsmanship never earn merit.
    const kind = normaliseRecognitionKind(nomination.recognitionKind)
    if (!kind) {
      reviewReasons.push(`recognition ${nomination.nominationId}: recognition kind is missing`)
      continue
    }

    if (nomination.context === 'examination') {
      const level = String(nomination.contextExamLevel || '').trim().toLowerCase()
      if (level !== 'kyu' && level !== 'dan-1' && level !== 'black') {
        reviewReasons.push(`recognition ${nomination.nominationId}: examination level is missing`)
        continue
      }
    } else if (nomination.context === 'tournament') {
      if (!String(nomination.eventLevel || '').trim()) {
        reviewReasons.push(`recognition ${nomination.nominationId}: event level is missing`)
        continue
      }
      if (!String(nomination.eventDifficultyBand || '').trim()) {
        reviewReasons.push(`recognition ${nomination.nominationId}: event difficulty is missing`)
        continue
      }
    } else {
      reviewReasons.push(`recognition ${nomination.nominationId}: unsupported recognition context`)
      continue
    }

    records.push({
      id: `nomination_${nomination.nominationId}`,
      kind: 'recognition',
      date: occurredOn,
      // The persisted kind is carried through unchanged.
      recognitionKind: kind,
      context: nomination.context as RecognitionRecord['context'],
      approved: true,
      eventId,
      eventKey: eventId,
      categoryKey: nomination.category || 'other',
      eventLevel: nomination.eventLevel as RecognitionRecord['eventLevel'],
      eventDifficultyBand: nomination.eventDifficultyBand as RecognitionRecord['eventDifficultyBand'],
      contextExamLevel: nomination.contextExamLevel as RecognitionRecord['contextExamLevel'],
      nominationId: nomination.nominationId,
      approvedByStaffId: nomination.approvedByStaffId ?? null,
      sourceRevision: nomination.approvedAt ?? null,
    })
  }

  return { records, reviewReasons }
}

export function buildV3ShadowForAthlete(athlete: AthleteSource): V3ShadowResult {
  const records = legacyAchievementsToV3Records(athlete.achievements ?? [])
  const baseline = qualificationBaselineRecord(athlete, records)
  const approved = approvedRecognitionRecords(
    athlete.approvedRecognitions ?? [],
    text(athlete.skfId) || text(athlete.athleteId)
  )
  const allRecords = [...records, ...baseline, ...approved.records]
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

  const reviewReasons = [...approved.reviewReasons]
  // A current-belt label outside the canonical structure is not silently
  // treated as white or as some nearby grade. It is retained for display but
  // forces review so an unsupported qualification can never become a floor.
  const currentBeltOrder = beltOrder(belt)
  if (currentBeltOrder < 0) {
    reviewReasons.push(`current belt "${belt}" is not a recognised qualification label`)
  }
  const reviewRequired =
    reviewReasons.length > 0
    || summary.unresolvedCodes.length > 0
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
    currentBeltOrder,
    legacyAchievementPoints: Math.round(legacyPoints * 100) / 100,
    summary,
    reviewRequired,
    reviewReasons,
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
  reviewReasons: string[]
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
    reviewReasons: shadow.reviewReasons,
    earliestScoredDate: shadow.summary.earliestScoredDate,
  }))
}