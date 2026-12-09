/**
 * SKF lifetime ranking — v3 shadow candidate policy.
 *
 * STATUS: SHADOW ONLY. `activation: 'not_activated'`.
 *
 * This module is a pure, deterministic, versioned policy implementation. It is
 * deliberately NOT imported by any live page, comparator, API response,
 * snapshot job or publication flow. It exists so that:
 *   - the v3 parameters can be executed and inspected;
 *   - shadow comparisons against the legacy ranking can be produced;
 *   - sensitivity and fairness can be tested before any approval decision.
 *
 * Design contract (Wave-03 section C1):
 *   Qualification + Competition + Examination + Outstanding Merit + Development
 *   No decay, no expiry, no seasonal reset, no removal on age transition,
 *   no best-result replacement that removes legitimate credit, no artificial
 *   lifetime maximum, and no financial-payment or reward influence.
 */

export const RANKING_POLICY_VERSION_V3 = 'v3-shadow-candidate'
export const V3_ACTIVATION = 'not_activated' as const

/* ────────────────────────────────────────────────────────────────────────────
 * Types
 * ──────────────────────────────────────────────────────────────────────────── */

export type OfficialLevel = 'club' | 'district' | 'state' | 'national' | 'international'
export type DifficultyBand =
  | 'very-easy'
  | 'easy'
  | 'moderate'
  | 'difficult'
  | 'elite'
export type BeltColour =
  | 'white'
  | 'yellow'
  | 'orange'
  | 'green-ii'
  | 'green-i'
  | 'blue'
  | 'purple'
  | 'brown-iii'
  | 'brown-ii'
  | 'brown-i'
  | 'black'
export type DanLevel = 'dan-2' | 'dan-3' | 'dan-4' | 'dan-5'
export type CompetitionPlacement =
  | 'gold'
  | 'silver'
  | 'bronze'
  | 'fifth'
  | 'quarterfinal'
  | 'round-of-16'
  | 'first-round'
  | 'participation'
export type ExamLevel = 'kyu' | 'dan-1' | 'dan-2' | 'dan-3' | 'dan-4' | 'dan-5' | 'unknown'
export type ExamOutcome = 'pass' | 'fail' | 'provisional' | 'absent' | 'withheld' | 'unknown'
export type ExamAssessment = 'ordinary' | 'merit' | 'distinction'
export type RecognitionKind = 'outstanding' | 'technical' | 'sportsmanship'
export type RecognitionContext = 'tournament' | 'examination' | 'other'
export type UnresolvedCode =
  | 'unresolved_dan_level'
  | 'unknown_difficulty'
  | 'unresolved_event_classification'
  | 'unknown_competition_performance'
  | 'missing_competition_identity'
  | 'legacy_missing_wins'
  | 'unapproved_recognition'
  | 'unsupported_assessment'
  | 'unsupported_exam_outcome'
  | 'missing_recognition_evidence'
  | 'missing_authoritative_date'
  | 'uncontested_without_judged_performance'
  | 'unverified_development'
  | 'missing_development_identity'
  | 'unverified_qualification_baseline'
  | 'no_debit_evidence'

export interface BaseRecord {
  id: string
  athleteId?: string
  date: string
}

export interface QualificationRecord extends BaseRecord {
  kind: 'qualification'
  belt: BeltColour | DanLevel | string
  verified: boolean
  /** `baseline` = the athlete's staff-verified current qualification. */
  source: 'exam' | 'recognition' | 'legacy' | 'baseline' | 'unknown'
  /** Set when the record could not be verified. Retained as history, not score. */
  revoked?: boolean
  revokeReason?: string
}

export interface CompetitionRecord extends BaseRecord {
  kind: 'competition'
  placement: CompetitionPlacement | string
  level: OfficialLevel | string
  difficultyBand?: DifficultyBand | string
  eventId?: string
  eventKey?: string
  categoryKey?: string
  format?: 'kata' | 'kumite' | 'mixed'
  /** Actual registered participant identity, when the source carries one. */
  participantId?: string
  /** Stable identity of the individual result within an event/category. */
  resultIdentity?: string
  /** Only verified bout wins may be supplied. */
  verifiedWins?: number | null
  /** Walkovers / byes are not genuine wins. */
  walkovers?: number | null
  bouts?: number | null
  noShow?: boolean
  /** True when the historical record has a medal but unknown win detail. */
  winsUnknown?: boolean
  teamEvent?: boolean
  /** A confirmed uncontested category lacking qualifying judged performance. */
  uncontested?: boolean
  /** Convenience flag used by callers that state contestability directly. */
  contested?: boolean
  /** Only true when a qualifying judged performance actually exists. */
  judgedPerformance?: boolean
  /**
   * True when the source result is an authoritative record of participation /
   * performance. Legacy medal labels alone must set this to false: an unknown
   * performance is retained for review, never silently scored.
   */
  performanceVerified?: boolean
}

export interface ExaminationRecord extends BaseRecord {
  kind: 'examination'
  outcome: ExamOutcome | string
  examLevel: ExamLevel | string
  beltLevel?: string
  /** Qualification obtained; required to credit the qualification increment. */
  qualificationAwarded?: BeltColour | DanLevel | string | null
  promotion?: 'single' | 'double' | 'triple' | number
  assessment?: ExamAssessment | string | null
  /** Only when actually recorded. */
  score?: number | null
  grade?: string | null
  eventId?: string
  eventKey?: string
}

export interface RecognitionRecord extends BaseRecord {
  kind: 'recognition'
  recognitionKind: RecognitionKind | string
  context: RecognitionContext | string
  approved: boolean
  criteria?: string[]
  eventId?: string
  eventKey?: string
  categoryKey?: string
  eventLevel?: OfficialLevel | string
  eventDifficultyBand?: DifficultyBand | string
  contextExamLevel?: ExamLevel | string
  nominationId?: string
  /** Staff member who authorized the recognition, when it is approved. */
  approvedByStaffId?: string | null
  /** Persisted approval revision, recorded with the resulting contribution. */
  sourceRevision?: string | null
}

export interface DevelopmentRecord extends BaseRecord {
  kind: 'development'
  developmentKind: 'camp' | 'seminar' | 'registration' | 'payment' | 'fun' | string
  verified: boolean
  eventId?: string
  eventKey?: string
}

export type LifetimeRecord =
  | QualificationRecord
  | CompetitionRecord
  | ExaminationRecord
  | RecognitionRecord
  | DevelopmentRecord

export type ContributionType =
  | 'qualification'
  | 'competition'
  | 'examination'
  | 'recognition'
  | 'development'

/**
 * One independently-addressable piece of sporting credit.
 *
 * The preview and the durable ledger projection consume exactly these rows, so
 * a displayed award and a persisted award can never disagree. `stableSourceId`
 * identifies the real-world fact (not the policy version, not a timestamp).
 */
export interface V3Contribution {
  stableSourceId: string
  categoryKey: string
  contributionType: ContributionType
  points: number
  occurredOn: string
  sourceEventId?: string | null
  sourceRecordId?: string | null
  /** Approval reference for recognition credit; null for non-approval facts. */
  approvalReference?: string | null
  /** Revision of the authoritative source fact at the time it was scored. */
  sourceRevision?: string | null
}

export interface V3Parameters {
  policyVersion: string
  timezone: string
  qualification: {
    /** Cumulative credibility by belt. Only the delta is ever credited. */
    cumulative: Record<BeltColour, number>
    /** Dan 2-5 are unresolved policy: configurable but not yet assigned. */
    dan: Partial<Record<DanLevel, number | null>>
    danPolicy: 'unresolved'
  }
  competition: {
    levelFactor: Record<OfficialLevel, number>
    difficultyFactor: Record<DifficultyBand, number>
    placementBase: Record<CompetitionPlacement, number>
    winBonus: readonly number[]
    maxScoredWins: number
    additionalCategoryFactor: number
    teamEventFactor: number
    /**
     * Credit multiplier for an uncontested category with no qualifying judged
     * performance. Zero by default: a walkover medal is not contested sporting
     * performance. Configurable only for explicit sensitivity testing.
     */
    uncontestedWithoutJudgedPerformanceFactor: number
    legacyIncompleteWinsPolicy: 'placement_only'
    roundTo: number
  }
  examination: {
    kyu: Record<ExamAssessment, number>
    dan: Record<ExamAssessment, number>
    assessmentBands: { merit: number; distinction: number }
  }
  outstandingMerit: {
    tournamentOutstandingCap: number
    tournamentOutstandingFactor: number
    examination: { kyu: number; dan: number }
  }
  development: {
    camp: number
    seminar: number
    annualCap: number
  }
}

export const RANKING_V3_PARAMETERS: V3Parameters = {
  policyVersion: RANKING_POLICY_VERSION_V3,
  timezone: 'Asia/Kolkata',
  qualification: {
    cumulative: {
      white: 0,
      yellow: 40,
      orange: 90,
      'green-ii': 150,
      'green-i': 220,
      blue: 310,
      purple: 420,
      'brown-iii': 550,
      'brown-ii': 700,
      'brown-i': 900,
      black: 1250,
    },
    dan: { 'dan-2': null, 'dan-3': null, 'dan-4': null, 'dan-5': null },
    danPolicy: 'unresolved',
  },
  competition: {
    levelFactor: {
      club: 0.9,
      district: 0.95,
      state: 1,
      national: 1.05,
      international: 1.1,
    },
    difficultyFactor: {
      'very-easy': 0.4,
      easy: 0.65,
      moderate: 1,
      difficult: 1.25,
      elite: 1.55,
    },
    placementBase: {
      gold: 300,
      silver: 220,
      bronze: 150,
      fifth: 100,
      quarterfinal: 65,
      'round-of-16': 40,
      'first-round': 20,
      participation: 10,
    },
    winBonus: [30, 25, 20, 15, 10],
    maxScoredWins: 5,
    additionalCategoryFactor: 0.5,
    teamEventFactor: 0.5,
    uncontestedWithoutJudgedPerformanceFactor: 0,
    legacyIncompleteWinsPolicy: 'placement_only',
    roundTo: 2,
  },
  examination: {
    kyu: { ordinary: 20, merit: 40, distinction: 60 },
    dan: { ordinary: 40, merit: 80, distinction: 120 },
    assessmentBands: { merit: 80, distinction: 90 },
  },
  outstandingMerit: {
    tournamentOutstandingCap: 150,
    tournamentOutstandingFactor: 0.25,
    examination: { kyu: 60, dan: 120 },
  },
  development: {
    camp: 10,
    seminar: 10,
    annualCap: 30,
  },
}

export type V3ParameterOverrides = {
  qualification?: Partial<V3Parameters['qualification']> & {
    cumulative?: Partial<Record<BeltColour, number>>
    dan?: Partial<Record<DanLevel, number | null>>
  }
  competition?: Partial<Omit<V3Parameters['competition'], 'levelFactor' | 'difficultyFactor' | 'placementBase' | 'winBonus'>> & {
    levelFactor?: Partial<Record<OfficialLevel, number>>
    difficultyFactor?: Partial<Record<DifficultyBand, number>>
    placementBase?: Partial<Record<CompetitionPlacement, number>>
    winBonus?: readonly number[]
  }
  examination?: Partial<Omit<V3Parameters['examination'], 'kyu' | 'dan' | 'assessmentBands'>> & {
    kyu?: Partial<Record<ExamAssessment, number>>
    dan?: Partial<Record<ExamAssessment, number>>
    assessmentBands?: Partial<V3Parameters['examination']['assessmentBands']>
  }
  outstandingMerit?: Partial<Omit<V3Parameters['outstandingMerit'], 'examination'>> & {
    examination?: Partial<Record<'kyu' | 'dan', number>>
  }
  development?: Partial<V3Parameters['development']>
}

export function resolveV3Parameters(
  overrides?: V3ParameterOverrides
): V3Parameters {
  const base = RANKING_V3_PARAMETERS
  return {
    ...base,
    qualification: {
      ...base.qualification,
      ...overrides?.qualification,
      cumulative: { ...base.qualification.cumulative, ...overrides?.qualification?.cumulative },
      dan: { ...base.qualification.dan, ...overrides?.qualification?.dan },
    },
    competition: {
      ...base.competition,
      ...overrides?.competition,
      levelFactor: { ...base.competition.levelFactor, ...overrides?.competition?.levelFactor },
      difficultyFactor: {
        ...base.competition.difficultyFactor,
        ...overrides?.competition?.difficultyFactor,
      },
      placementBase: { ...base.competition.placementBase, ...overrides?.competition?.placementBase },
      winBonus: overrides?.competition?.winBonus ?? base.competition.winBonus,
    },
    examination: {
      ...base.examination,
      ...overrides?.examination,
      kyu: { ...base.examination.kyu, ...overrides?.examination?.kyu },
      dan: { ...base.examination.dan, ...overrides?.examination?.dan },
      assessmentBands: {
        ...base.examination.assessmentBands,
        ...overrides?.examination?.assessmentBands,
      },
    },
    outstandingMerit: {
      ...base.outstandingMerit,
      ...overrides?.outstandingMerit,
      examination: {
        ...base.outstandingMerit.examination,
        ...overrides?.outstandingMerit?.examination,
      },
    },
    development: { ...base.development, ...overrides?.development },
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Normalisation
 * ──────────────────────────────────────────────────────────────────────────── */

const PLACEMENT_ALIASES: Record<string, CompetitionPlacement> = {
  gold: 'gold',
  'gold medal': 'gold',
  '1': 'gold',
  '1st': 'gold',
  first: 'gold',
  winner: 'gold',
  silver: 'silver',
  'silver medal': 'silver',
  '2': 'silver',
  '2nd': 'silver',
  second: 'silver',
  bronze: 'bronze',
  'bronze medal': 'bronze',
  '3': 'bronze',
  '3rd': 'bronze',
  third: 'bronze',
  '5th': 'fifth',
  '5th place': 'fifth',
  '5': 'fifth',
  semifinalist: 'fifth',
  quarterfinalist: 'quarterfinal',
  'quarter-final': 'quarterfinal',
  quarterfinal: 'quarterfinal',
  qf: 'quarterfinal',
  'round of 16': 'round-of-16',
  'round-of-16': 'round-of-16',
  r16: 'round-of-16',
  'first round': 'first-round',
  'first-round': 'first-round',
  participation: 'participation',
  participated: 'participation',
  attended: 'participation',
}

const LEVEL_ALIASES: Record<string, OfficialLevel> = {
  club: 'club',
  'inter-dojo': 'club',
  invitational: 'club',
  'intra-club': 'club',
  district: 'district',
  taluk: 'district',
  state: 'state',
  'state championship': 'state',
  national: 'national',
  'national championship': 'national',
  international: 'international',
  wkf: 'international',
  continental: 'international',
  world: 'international',
}

const DIFFICULTY_ALIASES: Record<string, DifficultyBand> = {
  'very-easy': 'very-easy',
  beginner: 'very-easy',
  easy: 'easy',
  'entry-level': 'easy',
  moderate: 'moderate',
  standard: 'moderate',
  competitive: 'moderate',
  difficult: 'difficult',
  strong: 'difficult',
  elite: 'elite',
  'elite-open': 'elite',
}

const BELT_ORDER: Record<string, number> = {
  white: 0,
  yellow: 1,
  orange: 2,
  'green-ii': 3,
  'green-i': 4,
  blue: 5,
  purple: 6,
  'brown-iii': 7,
  'brown-ii': 8,
  'brown-i': 9,
  black: 10,
  'dan-2': 11,
  'dan-3': 12,
  'dan-4': 13,
  'dan-5': 14,
}

const BELT_ALIASES: Record<string, BeltColour> = {
  white: 'white',
  'white belt': 'white',
  yellow: 'yellow',
  'yellow belt': 'yellow',
  orange: 'orange',
  'orange belt': 'orange',
  'green-ii': 'green-ii',
  'green-2': 'green-ii',
  'green ii': 'green-ii',
  'green-i': 'green-i',
  'green-1': 'green-i',
  'green i': 'green-i',
  blue: 'blue',
  'blue belt': 'blue',
  purple: 'purple',
  'purple belt': 'purple',
  'brown-iii': 'brown-iii',
  'brown-3': 'brown-iii',
  'brown-ii': 'brown-ii',
  'brown-2': 'brown-ii',
  'brown-i': 'brown-i',
  'brown-1': 'brown-i',
  black: 'black',
  'black belt': 'black',
  shodan: 'black',
  'dan-1': 'black',
  '1st dan': 'black',
}

const DAN_ALIASES: Record<string, DanLevel> = {
  'dan-2': 'dan-2',
  nidan: 'dan-2',
  '2nd dan': 'dan-2',
  'dan-3': 'dan-3',
  sandan: 'dan-3',
  '3rd dan': 'dan-3',
  'dan-4': 'dan-4',
  yondan: 'dan-4',
  '4th dan': 'dan-4',
  'dan-5': 'dan-5',
  godan: 'dan-5',
  '5th dan': 'dan-5',
}

const RECOGNITION_ALIASES: Record<string, RecognitionKind> = {
  outstanding: 'outstanding',
  'outstanding-performance': 'outstanding',
  'outstanding performer': 'outstanding',
  exceptional: 'outstanding',
  technical: 'technical',
  'technical-award': 'technical',
  sportsmanship: 'sportsmanship',
  'fair-play': 'sportsmanship',
}

export function normalisePlacement(value: unknown): CompetitionPlacement {
  const key = String(value ?? '').trim().toLowerCase()
  return PLACEMENT_ALIASES[key] ?? 'participation'
}

export function normaliseOfficialLevel(value: unknown): OfficialLevel {
  const key = String(value ?? '').trim().toLowerCase()
  return LEVEL_ALIASES[key] ?? 'club'
}

export type OfficialLevelResolution = {
  level: OfficialLevel
  unresolved: boolean
}

/** Never silently treat a missing official level as `club`. */
export function resolveOfficialLevel(value: unknown): OfficialLevelResolution {
  const key = String(value ?? '').trim().toLowerCase()
  const level = LEVEL_ALIASES[key]
  return level ? { level, unresolved: false } : { level: 'club', unresolved: true }
}

export type DifficultyResolution = {
  band: DifficultyBand
  unresolved: boolean
}

export function resolveDifficultyBand(value: unknown): DifficultyResolution {
  const key = String(value ?? '').trim().toLowerCase()
  if (!key) return { band: 'moderate', unresolved: true }
  const band = DIFFICULTY_ALIASES[key]
  if (!band) return { band: 'moderate', unresolved: true }
  return { band, unresolved: false }
}

export function normaliseBelt(value: unknown): BeltColour | null {
  const key = String(value ?? '').trim().toLowerCase()
  return BELT_ALIASES[key] ?? null
}

export function normaliseDan(value: unknown): DanLevel | null {
  const key = String(value ?? '').trim().toLowerCase()
  return DAN_ALIASES[key] ?? null
}

export function beltOrder(value: unknown): number {
  const belt = normaliseBelt(value)
  if (belt) return BELT_ORDER[belt]
  const dan = normaliseDan(value)
  if (dan) return BELT_ORDER[dan]
  return -1
}

export function normaliseExamLevel(value: unknown): ExamLevel {
  const belt = normaliseBelt(value)
  if (belt === 'black') return 'dan-1'
  const dan = normaliseDan(value)
  if (dan) return dan
  if (belt) return 'kyu'
  const key = String(value ?? '').trim().toLowerCase()
  if (key === 'black' || key === 'dan-1' || key === 'shodan') return 'dan-1'
  if (key === 'kyu') return 'kyu'
  return 'unknown'
}

export function normaliseExamOutcome(value: unknown): ExamOutcome {
  const key = String(value ?? '').trim().toLowerCase()
  if (key === 'pass' || key === 'passed' || key === 'qualified') return 'pass'
  if (key === 'provisional' || key === 'pending') return 'provisional'
  if (key === 'absent') return 'absent'
  if (key === 'withheld') return 'withheld'
  if (key === 'fail' || key === 'failed' || key === 'not-qualified') return 'fail'
  // An unsupported or missing outcome is never silently converted into a pass.
  return 'unknown'
}

export function normaliseAssessment(value: unknown): ExamAssessment | null {
  const key = String(value ?? '').trim().toLowerCase()
  if (!key) return null
  if (key === 'distinction' || key === 'excellent' || key === 'outstanding') return 'distinction'
  if (key === 'merit' || key === 'good' || key === 'strong') return 'merit'
  if (key === 'ordinary' || key === 'pass' || key === 'satisfactory') return 'ordinary'
  return null
}

export function normaliseRecognitionKind(value: unknown): RecognitionKind | null {
  const key = String(value ?? '').trim().toLowerCase()
  return RECOGNITION_ALIASES[key] ?? null
}

/* ────────────────────────────────────────────────────────────────────────────
 * Helpers
 * ──────────────────────────────────────────────────────────────────────────── */

function round2(value: number, roundTo = 2): number {
  const factor = 10 ** roundTo
  return Math.round((value + Number.EPSILON) * factor) / factor
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'boolean') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function nonNegativeInt(value: unknown): number | null {
  const parsed = toFiniteNumber(value)
  if (parsed === null || parsed < 0) return null
  return Math.trunc(parsed)
}

/**
 * Calendar year in the administrative timezone. Asia/Kolkata is +05:30 with no
 * DST, so ICU timezone names cannot be resolved in a pure module: the offset is
 * explicit rather than inferred from the host locale.
 */
export function timezoneYear(date: string, tzOffsetMinutes = 330): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date ?? '').trim())
  if (match) return match[1]
  const parsed = new Date(String(date ?? ''))
  if (Number.isNaN(parsed.getTime())) return 'unknown'
  const shifted = new Date(parsed.getTime() + tzOffsetMinutes * 60_000)
  return String(shifted.getUTCFullYear())
}

function dedupeById<T extends { id: string }>(records: T[]): {
  unique: T[]
  duplicateIds: string[]
} {
  const seen = new Set<string>()
  const unique: T[] = []
  const duplicateIds = new Set<string>()

  for (const record of [...records].sort((a, b) => a.id.localeCompare(b.id))) {
    const id = String(record.id ?? '').trim()
    if (!id) continue
    if (seen.has(id)) {
      duplicateIds.add(id)
      continue
    }
    seen.add(id)
    unique.push(record)
  }

  return { unique, duplicateIds: [...duplicateIds].sort((a, b) => a.localeCompare(b)) }
}

function stableKey(...parts: Array<string | number | null | undefined>): string {
  return parts
    .map((part) => String(part ?? '').trim().toLowerCase().replace(/\s+/g, '-'))
    .filter(Boolean)
    .join('|')
}

/* ────────────────────────────────────────────────────────────────────────────
 * Scoring — qualification
 * ──────────────────────────────────────────────────────────────────────────── */

export interface QualificationOutcome {
  points: number
  currentBelt: BeltColour | DanLevel | null
  milestones: Array<{
    belt: BeltColour | DanLevel
    delta: number
    cumulativeAtBelt: number
    date: string
    recordId: string
  }>
  unresolvedDan: DanLevel[]
  rejectedRecordIds: string[]
  contributions: V3Contribution[]
  reason: string[]
}

/**
 * Cumulative credibility is credited ONLY as the incremental delta above the
 * previously verified qualification. Regressions never subtract. Unverified
 * records are retained as history but never score.
 */
export function qualificationScore(
  records: QualificationRecord[],
  overrides?: V3ParameterOverrides
): QualificationOutcome {
  const params = resolveV3Parameters(overrides)
  const milestones: QualificationOutcome['milestones'] = []
  const rejectedRecordIds: string[] = []
  const unresolvedDan = new Set<DanLevel>()
  const reason: string[] = []

  const verified = records
    .filter((record) => {
      if (record.revoked) {
        rejectedRecordIds.push(record.id)
        reason.push(`qualification ${record.id} revoked: ${record.revokeReason || 'no reason'}`)
        return false
      }
      if (!record.verified) {
        rejectedRecordIds.push(record.id)
        reason.push(`qualification ${record.id} is not verified`)
        return false
      }
      return true
    })
    .sort((a, b) => {
      const orderDiff = beltOrder(a.belt) - beltOrder(b.belt)
      if (orderDiff !== 0) return orderDiff
      return a.date.localeCompare(b.date)
    })

  let currentBelt: BeltColour | DanLevel | null = null
  let currentCumulative = 0
  let points = 0

  for (const record of verified) {
    const dan = normaliseDan(record.belt)
    const belt = normaliseBelt(record.belt)
    const order = beltOrder(record.belt)

    if (dan) {
      const configured = params.qualification.dan[dan]
      if (configured === null || configured === undefined) {
        unresolvedDan.add(dan)
        reason.push(`dan grade ${dan} is unresolved policy; no credibility assigned`)
        continue
      }
      if (order <= beltOrder(currentBelt)) continue
      const delta = configured - currentCumulative
      if (delta <= 0) continue
      points += delta
      currentCumulative = configured
      currentBelt = dan
      milestones.push({
        belt: dan,
        delta,
        cumulativeAtBelt: configured,
        date: record.date,
        recordId: record.id,
      })
      continue
    }

    if (!belt) {
      rejectedRecordIds.push(record.id)
      reason.push(`qualification ${record.id} has an unknown belt`)
      continue
    }

    const cumulative = params.qualification.cumulative[belt]
    if (order <= beltOrder(currentBelt)) continue
    const delta = cumulative - currentCumulative
    if (delta <= 0) continue
    points += delta
    currentCumulative = cumulative
    currentBelt = belt
    milestones.push({ belt, delta, cumulativeAtBelt: cumulative, date: record.date, recordId: record.id })
    reason.unshift(`qualification milestone ${belt}: +${delta}`)
  }

  return {
    points,
    currentBelt,
    milestones,
    unresolvedDan: [...unresolvedDan].sort(),
    rejectedRecordIds,
    contributions: milestones.map((milestone) => ({
      stableSourceId: `qualification:${milestone.recordId}`,
      categoryKey: 'qualification',
      contributionType: 'qualification',
      points: milestone.delta,
      occurredOn: milestone.date,
      sourceRecordId: milestone.recordId,
    })),
    reason,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Scoring — competition
 * ──────────────────────────────────────────────────────────────────────────── */

export interface CompetitionOutcome {
  points: number
  countedRecordIds: string[]
  excludedRecordIds: string[]
  flags: UnresolvedCode[]
  contributions: V3Contribution[]
  reason: string[]
}

/**
 * Durable sporting identity for one competition result.
 *
 * It describes the real result — event, registered participant, category,
 * individual/team participation and the specific result — not the mutable
 * achievement UUID. When the source has no event/participant identity the
 * record id is the only remaining discriminator and the adapter flags the
 * result for reconciliation.
 */
export function competitionSourceIdentity(record: CompetitionRecord): string {
  const event = stableKey(record.eventId || record.eventKey || record.id)
  const participant = stableKey(record.participantId || 'athlete')
  const category = stableKey(record.categoryKey || record.format || 'category')
  const participation = record.teamEvent ? 'team' : 'individual'
  const result = stableKey(
    record.resultIdentity || normalisePlacement(record.placement) || record.id
  )
  return `competition:${event}:${participant}:${category}:${participation}:${result}`
}

export function competitionScore(
  records: CompetitionRecord[],
  overrides?: V3ParameterOverrides
): CompetitionOutcome {
  const params = resolveV3Parameters(overrides)
  const countedRecordIds: string[] = []
  const excludedRecordIds: string[] = []
  const flags = new Set<UnresolvedCode>()
  const contributions: V3Contribution[] = []
  const reason: string[] = []

  type CompetitionGroupEntry = { record: CompetitionRecord; score: number }
  const groups = new Map<string, { entries: CompetitionGroupEntry[]; primary: number }>()
  let total = 0

  for (const record of records) {
    if (record.noShow) {
      excludedRecordIds.push(record.id)
      reason.push(`competition ${record.id}: no-show scores zero`)
      continue
    }

    const placement = normalisePlacement(record.placement)
    const levelResolution = resolveOfficialLevel(record.level)
    const level = levelResolution.level
    const difficulty = resolveDifficultyBand(record.difficultyBand)
    if (difficulty.unresolved) flags.add('unknown_difficulty')

    // An unsupported official classification must block durable scoring. A
    // missing level is not a club event and a missing band is not moderate.
    if (levelResolution.unresolved) {
      flags.add('unresolved_event_classification')
      excludedRecordIds.push(record.id)
      reason.push(`competition ${record.id}: official event level is unknown — review required`)
      continue
    }
    if (difficulty.unresolved) {
      excludedRecordIds.push(record.id)
      reason.push(`competition ${record.id}: difficulty band is unknown — review required`)
      continue
    }

    if (
      record.performanceVerified === false
      && !record.eventId
      && !record.eventKey
      && !record.participantId
      && !record.resultIdentity
    ) {
      flags.add('missing_competition_identity')
      excludedRecordIds.push(record.id)
      reason.push(`competition ${record.id}: no authoritative event/participant identity — reconciliation required`)
      continue
    }

    const bouts = nonNegativeInt(record.bouts)
    let verifiedWins = nonNegativeInt(record.verifiedWins) ?? 0
    if (bouts !== null) verifiedWins = Math.min(verifiedWins, bouts)

    // Distinguish three states explicitly:
    //   confirmed performance  -> judged flag true, real bouts/wins, or an
    //                             authoritative result marked verified;
    //   confirmed no performance -> explicit uncontested / false judged flag /
    //                             a recorded zero-bout no-performance;
    //   unknown                -> a historical medal label with no evidence.
    const explicitJudged = typeof record.judgedPerformance === 'boolean'
      ? record.judgedPerformance
      : null
    const confirmedNoPerformance =
      (record.uncontested === true && explicitJudged !== true)
      || explicitJudged === false
      || (bouts === 0 && explicitJudged !== true)

    if (confirmedNoPerformance) {
      flags.add('uncontested_without_judged_performance')
      excludedRecordIds.push(record.id)
      reason.push(`competition ${record.id}: no qualifying judged / contested performance — scores zero`)
      continue
    }

    // A caller that supplies a policy-shaped record has already verified the
    // sporting fact. The legacy adapter explicitly marks unverified historical
    // medals with `performanceVerified: false`, which must be reviewed rather
    // than credited from the medal label alone.
    const confirmedPerformance =
      explicitJudged === true
      || record.contested === true
      || (bouts !== null && bouts > 0)
      || (record.verifiedWins !== null && record.verifiedWins !== undefined && Number(record.verifiedWins) > 0)
      || record.performanceVerified === true
      || record.performanceVerified === undefined

    if (!confirmedPerformance) {
      flags.add('unknown_competition_performance')
      excludedRecordIds.push(record.id)
      reason.push(`competition ${record.id}: performance evidence is unknown — review required`)
      continue
    }

    // Walkovers and byes are removed before anything is scored so a bye cannot
    // purchase a win bonus.
    const walkovers = nonNegativeInt(record.walkovers) ?? 0
    const genuineWins = Math.max(0, verifiedWins - walkovers)

    const base = params.competition.placementBase[placement]
    if (record.winsUnknown) {
      flags.add('legacy_missing_wins')
      reason.push(
        `competition ${record.id}: legacy medal without win detail — placement retained, win bonus withheld`
      )
    }

    const scoredWins = Math.min(genuineWins, params.competition.maxScoredWins)
    const winWeights = params.competition.winBonus.slice(0, scoredWins)
    const winBonus = winWeights.reduce((sum, weight) => sum + weight, 0)

    // Placement and genuine wins are the contested performance. Level and
    // difficulty then scale the whole performance, exactly once.
    let raw =
      (base + winBonus) *
      params.competition.levelFactor[level] *
      params.competition.difficultyFactor[difficulty.band]

    if (record.uncontested && record.judgedPerformance === false) {
      flags.add('uncontested_without_judged_performance')
      raw *= params.competition.uncontestedWithoutJudgedPerformanceFactor
      reason.push(
        `competition ${record.id}: uncontested category without qualifying judged performance — scores zero`
      )
    }

    const teamAdjusted = record.teamEvent ? raw * params.competition.teamEventFactor : raw
    const score = round2(teamAdjusted, params.competition.roundTo)

    // Group per EVENT, aggregating every category contested at that event. The
    // multi-category cap therefore applies across categories, while the primary
    // (best) category always keeps full credit.
    const groupKey = stableKey(
      record.eventId ?? record.eventKey ?? `date:${record.date}`
    )
    const group = groups.get(groupKey) ?? { entries: [], primary: 0 }
    group.entries.push({ record, score })
    group.primary = Math.max(group.primary, score)
    groups.set(groupKey, group)
  }

  for (const group of groups.values()) {
    const capped = Math.min(
      group.entries.reduce((sum, entry) => sum + entry.score, 0),
      // Primary category keeps full credit; an additional category is
      // diminishing rather than full, so a later publication can never remove
      // credit already earned by the primary category.
      group.primary * (1 + params.competition.additionalCategoryFactor),
      group.primary * group.entries.length
    )

    // Allocate the capped credit to individual records. The primary (best)
    // category keeps its full score; additional categories consume the
    // remaining capped budget in deterministic order. Every persisted
    // contribution therefore equals the previewed contribution.
    const ordered = [...group.entries].sort((a, b) =>
      b.score - a.score || a.record.id.localeCompare(b.record.id)
    )
    let remaining = round2(capped, params.competition.roundTo)
    for (const entry of ordered) {
      const allocation = round2(
        Math.min(entry.score, Math.max(0, remaining)),
        params.competition.roundTo
      )
      if (allocation > 0) {
        contributions.push({
          stableSourceId: competitionSourceIdentity(entry.record),
          categoryKey: entry.record.categoryKey || entry.record.format || 'competition',
          contributionType: 'competition',
          points: allocation,
          occurredOn: entry.record.date,
          sourceEventId: entry.record.eventId ?? null,
          sourceRecordId: entry.record.id,
        })
        countedRecordIds.push(entry.record.id)
        remaining = round2(remaining - allocation, params.competition.roundTo)
      } else {
        excludedRecordIds.push(entry.record.id)
      }
    }

    total += capped
  }

  return {
    points: round2(total, params.competition.roundTo),
    countedRecordIds,
    excludedRecordIds,
    flags: [...flags],
    contributions,
    reason,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Scoring — examination
 * ──────────────────────────────────────────────────────────────────────────── */

export interface ExaminationOutcome {
  points: number
  countedRecordIds: string[]
  excludedRecordIds: string[]
  unresolvedExamLevels: ExamLevel[]
  repeatedAttempts: string[]
  flags: UnresolvedCode[]
  contributions: V3Contribution[]
  reason: string[]
}

/**
 * Durable sporting identity of an examination.
 *
 * It is the qualification (belt) examined, at the event that examined it — not
 * the attempt row id, so a corrected or later-reported result for the same
 * qualification updates that one sporting fact instead of duplicating it.
 */
export function examinationSourceIdentity(record: ExaminationRecord): string {
  const qualification = stableKey(
    record.beltLevel ?? record.qualificationAwarded ?? record.examLevel
  )
  const event = stableKey(record.eventId ?? record.eventKey ?? 'no-event')
  return `examination:${event}:${qualification}`
}

export function examinationScore(
  records: ExaminationRecord[],
  overrides?: V3ParameterOverrides
): ExaminationOutcome {
  const params = resolveV3Parameters(overrides)
  const countedRecordIds: string[] = []
  const excludedRecordIds: string[] = []
  const unresolved = new Set<ExamLevel>()
  const repeatedAttempts: string[] = []
  const flags = new Set<UnresolvedCode>()
  const reason: string[] = []

  const byBelt = new Map<string, ExaminationRecord & { points: number }>()

  const sorted = [...records].sort((a, b) => a.date.localeCompare(b.date))

  for (const record of sorted) {
    const outcome = normaliseExamOutcome(record.outcome)
    // Provisional/withheld/absent/failed attempts are permanent history, but
    // only a genuinely confirmed pass earns examination or qualification merit.
    if (outcome !== 'pass') {
      if (outcome === 'unknown') flags.add('unsupported_exam_outcome')
      excludedRecordIds.push(record.id)
      reason.push(`examination ${record.id}: outcome ${outcome} scores zero until confirmed`)
      continue
    }

    const level = normaliseExamLevel(record.examLevel)
    if (level === 'unknown') {
      excludedRecordIds.push(record.id)
      reason.push(`examination ${record.id}: unknown exam level`)
      continue
    }
    if (level !== 'kyu' && level !== 'dan-1') {
      unresolved.add(level)
      excludedRecordIds.push(record.id)
      reason.push(`examination ${record.id}: ${level} is unresolved policy`)
      continue
    }

    // Only an assessment that was actually recorded may be credited.
    const explicitAssessment = normaliseAssessment(record.assessment ?? record.grade)
    const numeric = toFiniteNumber(record.score)
    let assessment: ExamAssessment = 'ordinary'

    if (explicitAssessment) {
      assessment = explicitAssessment
    } else if (numeric !== null) {
      if (numeric >= params.examination.assessmentBands.distinction) assessment = 'distinction'
      else if (numeric >= params.examination.assessmentBands.merit) assessment = 'merit'
    } else {
      flags.add('unsupported_assessment')
      reason.push(`examination ${record.id}: no score or grade recorded — ordinary pass only`)
    }

    const table = level === 'kyu' ? params.examination.kyu : params.examination.dan
    // Only a genuinely confirmed pass pays examination merit. A provisional,
    // withheld or absent attempt is permanent history and scores zero: a
    // half-merit fallback would invent sporting achievement that was never
    // authorized.
    const points = table[assessment]

    // One award per qualification. A repeat attempt of the SAME belt can never
    // add a second examination award. Where the attempted belt was not recorded
    // the exam level is the most specific identity available.
    const beltKey = stableKey(record.beltLevel ?? record.qualificationAwarded ?? level)
    const existing = byBelt.get(beltKey)
    if (existing) {
      repeatedAttempts.push(record.id)
      reason.push(`examination ${record.id}: repeat attempt for ${beltKey} — best result kept`)
      if (points <= existing.points) continue
    }

    byBelt.set(beltKey, { ...record, points })
    countedRecordIds.push(record.id)
  }

  // A repeat attempt for the same qualification is one examination, not many:
  // only the surviving record per belt is counted.
  const qualifying = [...byBelt.values()]
  const surviving = new Set(qualifying.map((record) => record.id))
  const counted = qualifying.map((record) => record.id)

  for (const record of records) {
    if (surviving.has(record.id)) continue
    if (excludedRecordIds.includes(record.id)) continue
    excludedRecordIds.push(record.id)
    reason.push(`examination ${record.id} superseded by the best result for that qualification`)
  }

  const total = qualifying.reduce((sum, record) => sum + record.points, 0)

  return {
    points: round2(total),
    countedRecordIds: [...new Set(counted)],
    excludedRecordIds: [...new Set(excludedRecordIds)],
    unresolvedExamLevels: [...unresolved],
    repeatedAttempts,
    flags: [...flags],
    contributions: qualifying.map((record) => ({
      // The durable identity is the QUALIFICATION that was examined (and the
      // event that examined it), never the attempt row. A later confirmation
      // that replaces a provisional/ordinary result therefore corrects the
      // same sporting fact instead of adding a second examination award.
      stableSourceId: examinationSourceIdentity(record),
      categoryKey: 'examination',
      contributionType: 'examination',
      points: record.points,
      occurredOn: record.date,
      sourceEventId: record.eventId ?? null,
      sourceRecordId: record.id,
    })),
    reason,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Scoring — outstanding merit
 * ──────────────────────────────────────────────────────────────────────────── */

export interface RecognitionOutcome {
  points: number
  countedRecordIds: string[]
  excludedRecordIds: string[]
  flags: UnresolvedCode[]
  contributions: V3Contribution[]
  reason: string[]
}

export function recognitionScore(
  records: RecognitionRecord[],
  overrides?: V3ParameterOverrides
): RecognitionOutcome {
  const params = resolveV3Parameters(overrides)
  const countedRecordIds: string[] = []
  const excludedRecordIds: string[] = []
  const flags = new Set<UnresolvedCode>()
  const contributions: V3Contribution[] = []
  const reason: string[] = []
  const groups = new Map<string, { points: number; record: RecognitionRecord }>()

  for (const record of records) {
    const kind = normaliseRecognitionKind(record.recognitionKind)
    if (!kind) {
      excludedRecordIds.push(record.id)
      reason.push(`recognition ${record.id}: unknown recognition kind`)
      continue
    }
    if (!record.approved) {
      flags.add('unapproved_recognition')
      excludedRecordIds.push(record.id)
      reason.push(`recognition ${record.id}: nomination is not approved`)
      continue
    }
    // Technical excellence and sportsmanship remain visible achievements but
    // are never treated as exceptional sporting performance.
    if (kind !== 'outstanding') {
      excludedRecordIds.push(record.id)
      reason.push(`recognition ${record.id}: ${kind} is not exceptional sporting performance`)
      continue
    }

    if (!String(record.date ?? '').trim()) {
      flags.add('missing_authoritative_date')
      excludedRecordIds.push(record.id)
      reason.push(`recognition ${record.id}: no authoritative date`)
      continue
    }

    // Without an event identity, two separate performances cannot be told
    // apart. The date alone is not an event identity: never invent one.
    const eventIdentity = String(record.eventId ?? record.eventKey ?? '').trim()
    if (!eventIdentity) {
      flags.add('missing_recognition_evidence')
      excludedRecordIds.push(record.id)
      reason.push(`recognition ${record.id}: no event identity — review required`)
      continue
    }

    let points: number
    if (record.context === 'examination') {
      const level = normaliseExamLevel(record.contextExamLevel)
      if (level !== 'kyu' && level !== 'dan-1') {
        flags.add('missing_recognition_evidence')
        excludedRecordIds.push(record.id)
        reason.push(`recognition ${record.id}: examination level is unknown — review required`)
        continue
      }
      points = level === 'kyu' ? params.outstandingMerit.examination.kyu : params.outstandingMerit.examination.dan
    } else {
      const level = resolveOfficialLevel(record.eventLevel)
      const difficulty = resolveDifficultyBand(record.eventDifficultyBand)
      if (level.unresolved || difficulty.unresolved) {
        flags.add('missing_recognition_evidence')
        excludedRecordIds.push(record.id)
        reason.push(`recognition ${record.id}: event level or difficulty is missing — review required`)
        continue
      }
      const goldReference =
        300 * params.competition.levelFactor[level.level] * params.competition.difficultyFactor[difficulty.band]
      points = Math.min(params.outstandingMerit.tournamentOutstandingCap, params.outstandingMerit.tournamentOutstandingFactor * goldReference)
    }

    // One award per athlete per event per category family. A second equivalent
    // label for the same performance cannot generate duplicate credibility.
    // The event identity and category are required; a date is never used as a
    // substitute event identity.
    const groupKey = stableKey(
      eventIdentity,
      record.categoryKey ?? 'default',
      'outstanding'
    )
    const existing = groups.get(groupKey)
    if (existing) {
      if (points <= existing.points) {
        excludedRecordIds.push(record.id)
        reason.push(`recognition ${record.id}: duplicate label for an already recognised performance`)
        continue
      }
    }
    groups.set(groupKey, { points, record })
    countedRecordIds.push(record.id)
  }

  for (const group of groups.values()) {
    contributions.push({
      stableSourceId: `recognition:${group.record.nominationId || group.record.id}`,
      categoryKey: group.record.categoryKey || 'outstanding',
      contributionType: 'recognition',
      points: group.points,
      occurredOn: group.record.date,
      sourceEventId: group.record.eventId ?? group.record.eventKey ?? null,
      sourceRecordId: group.record.id,
      approvalReference: group.record.approvedByStaffId ?? null,
      sourceRevision: group.record.sourceRevision ?? null,
    })
  }

  const total = [...groups.values()].reduce((sum, group) => sum + group.points, 0)

  return {
    points: round2(total),
    countedRecordIds,
    excludedRecordIds,
    flags: [...flags],
    contributions,
    reason,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Scoring — development
 * ──────────────────────────────────────────────────────────────────────────── */

export interface DevelopmentOutcome {
  points: number
  pointsByYear: Record<string, number>
  countedRecordIds: string[]
  excludedRecordIds: string[]
  flags: UnresolvedCode[]
  contributions: V3Contribution[]
  reason: string[]
}

export function developmentScore(
  records: DevelopmentRecord[],
  overrides?: V3ParameterOverrides
): DevelopmentOutcome {
  const params = resolveV3Parameters(overrides)
  const countedRecordIds: string[] = []
  const excludedRecordIds: string[] = []
  const flags = new Set<UnresolvedCode>()
  const contributions: V3Contribution[] = []
  const reason: string[] = []

  const seenEvents = new Set<string>()
  const byYear = new Map<string, Array<{ record: DevelopmentRecord; points: number }>>()

  for (const record of [...records].sort((a, b) => a.date.localeCompare(b.date))) {
    if (record.developmentKind === 'registration' || record.developmentKind === 'payment') {
      excludedRecordIds.push(record.id)
      reason.push(`development ${record.id}: registration or payment is not achievement`)
      continue
    }
    if (record.developmentKind === 'fun') {
      excludedRecordIds.push(record.id)
      reason.push(`development ${record.id}: unrelated fun activity`)
      continue
    }
    if (!record.verified) {
      // Development participation is only credited when completion was
      // verified. An unverified camp or seminar is review-required history,
      // never default durable credit.
      flags.add('unverified_development')
      excludedRecordIds.push(record.id)
      reason.push(`development ${record.id}: completion is not verified`)
      continue
    }

    const key = record.developmentKind === 'camp' || record.developmentKind === 'seminar'
      ? params.development[record.developmentKind]
      : 0

    if (key === 0) {
      excludedRecordIds.push(record.id)
      reason.push(`development ${record.id}: not an approved camp or seminar`)
      continue
    }

    // Without an event identity a re-published attendance cannot be told apart
    // from a second genuine attendance, so the record is flagged rather than
    // silently treated as its own event.
    const hasEventIdentity = Boolean(String(record.eventId ?? record.eventKey ?? '').trim())
    if (!hasEventIdentity) flags.add('missing_development_identity')

    const eventKey = hasEventIdentity
      ? stableKey(record.eventId ?? record.eventKey ?? '')
      : stableKey(record.id)
    if (seenEvents.has(eventKey)) {
      excludedRecordIds.push(record.id)
      reason.push(`development ${record.id}: repeated attendance at the same approved event`)
      continue
    }
    seenEvents.add(eventKey)

    const year = timezoneYear(record.date)
    const entries = byYear.get(year) ?? []
    entries.push({ record, points: key })
    byYear.set(year, entries)
  }

  const pointsByYear: Record<string, number> = {}
  let total = 0
  for (const [year, entries] of [...byYear.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    let remaining = params.development.annualCap
    for (const entry of entries) {
      const allocation = round2(Math.min(entry.points, Math.max(0, remaining)))
      if (allocation > 0) {
        contributions.push({
          stableSourceId: `development:${entry.record.id}`,
          categoryKey: 'development',
          contributionType: 'development',
          points: allocation,
          occurredOn: entry.record.date,
          sourceEventId: entry.record.eventId ?? entry.record.eventKey ?? null,
          sourceRecordId: entry.record.id,
        })
        countedRecordIds.push(entry.record.id)
        remaining = round2(remaining - allocation)
      } else {
        excludedRecordIds.push(entry.record.id)
        reason.push(`development ${entry.record.id}: annual cap already reached`)
      }
    }
    const capped = round2(params.development.annualCap - remaining)
    pointsByYear[year] = capped
    total += capped
  }

  return {
    points: round2(total),
    pointsByYear,
    countedRecordIds,
    excludedRecordIds,
    flags: [...flags],
    contributions,
    reason,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Aggregation
 * ──────────────────────────────────────────────────────────────────────────── */

export interface LifetimeScoreSummary {
  policyVersion: string
  activation: typeof V3_ACTIVATION
  timezone: string
  athleteId: string | null
  athleteName?: string
  skfId?: string
  beltOrder?: number | null
  totalPoints: number
  qualificationPoints: number
  competitionPoints: number
  examinationPoints: number
  outstandingMeritPoints: number
  developmentPoints: number
  goldCount: number
  silverCount: number
  bronzeCount: number
  scoredWinCount: number
  bestSingleCompetition: number
  currentBelt: BeltColour | DanLevel | null
  milestones: QualificationOutcome['milestones']
  countedRecordIds: string[]
  excludedRecordIds: string[]
  duplicateRecordIds: string[]
  unresolvedCodes: UnresolvedCode[]
  unresolvedExamLevels: ExamLevel[]
  unresolvedDan: DanLevel[]
  developmentPointsByYear: Record<string, number>
  contributions: V3Contribution[]
  earliestScoredDate: string | null
  explanation: string[]
}

export function lifetimeV3Score(
  records: LifetimeRecord[],
  options: { overrides?: V3ParameterOverrides; identity?: { athleteId?: string; athleteName?: string; skfId?: string; beltOrder?: number | null } } = {}
): LifetimeScoreSummary {
  const params = resolveV3Parameters(options.overrides)
  const { unique, duplicateIds } = dedupeById(records)

  const qualification = qualificationScore(
    unique.filter((record): record is QualificationRecord => record.kind === 'qualification'),
    options.overrides
  )
  const competition = competitionScore(
    unique.filter((record): record is CompetitionRecord => record.kind === 'competition'),
    options.overrides
  )
  const examination = examinationScore(
    unique.filter((record): record is ExaminationRecord => record.kind === 'examination'),
    options.overrides
  )
  const recognition = recognitionScore(
    unique.filter((record): record is RecognitionRecord => record.kind === 'recognition'),
    options.overrides
  )
  const development = developmentScore(
    unique.filter((record): record is DevelopmentRecord => record.kind === 'development'),
    options.overrides
  )

  const competitionRecords = unique.filter(
    (record): record is CompetitionRecord => record.kind === 'competition'
  )
  let goldCount = 0
  let silverCount = 0
  let bronzeCount = 0
  for (const record of competitionRecords) {
    const placement = normalisePlacement(record.placement)
    if (placement === 'gold') goldCount += 1
    if (placement === 'silver') silverCount += 1
    if (placement === 'bronze') bronzeCount += 1
  }

  const unambiguousWins = competitionRecords.map((record) => {
    const bouts = nonNegativeInt(record.bouts)
    const wins = nonNegativeInt(record.verifiedWins) ?? 0
    const walkovers = nonNegativeInt(record.walkovers) ?? 0
    return Math.max(0, (bouts === null ? wins : Math.min(wins, bouts)) - walkovers)
  })
  const scoredWinCount = unambiguousWins.reduce((sum, value) => sum + Math.min(value, params.competition.maxScoredWins), 0)

  const total =
    qualification.points +
    competition.points +
    examination.points +
    recognition.points +
    development.points

  const dates: string[] = []
  for (const record of unique) {
    if (
      qualification.milestones.some((milestone) => milestone.recordId === record.id) ||
      competition.countedRecordIds.includes(record.id) ||
      examination.countedRecordIds.includes(record.id) ||
      recognition.countedRecordIds.includes(record.id) ||
      development.countedRecordIds.includes(record.id)
    ) {
      dates.push(record.date)
    }
  }

  return {
    policyVersion: params.policyVersion,
    activation: V3_ACTIVATION,
    timezone: params.timezone,
    athleteId: options.identity?.athleteId ?? null,
    athleteName: options.identity?.athleteName,
    skfId: options.identity?.skfId,
    beltOrder: qualification.currentBelt ? beltOrder(qualification.currentBelt) : (options.identity?.beltOrder ?? null),
    totalPoints: round2(total),
    qualificationPoints: qualification.points,
    competitionPoints: competition.points,
    examinationPoints: examination.points,
    outstandingMeritPoints: recognition.points,
    developmentPoints: development.points,
    goldCount,
    silverCount,
    bronzeCount,
    scoredWinCount,
    bestSingleCompetition: competitionRecords.reduce((best, record) => {
      const single = competitionScore([record], options.overrides).points
      return Math.max(best, single)
    }, 0),
    currentBelt: qualification.currentBelt,
    milestones: qualification.milestones,
    countedRecordIds: [
      ...new Set([
        ...competition.countedRecordIds,
        ...examination.countedRecordIds,
        ...recognition.countedRecordIds,
        ...development.countedRecordIds,
      ]),
    ].sort(),
    excludedRecordIds: [
      ...new Set([
        ...qualification.rejectedRecordIds,
        ...competition.excludedRecordIds,
        ...examination.excludedRecordIds,
        ...recognition.excludedRecordIds,
        ...development.excludedRecordIds,
      ]),
    ].sort(),
    duplicateRecordIds: duplicateIds,
    unresolvedCodes: [
      ...new Set([
        ...competition.flags,
        ...examination.flags,
        ...recognition.flags,
        ...development.flags,
      ]),
    ].sort(),
    unresolvedExamLevels: examination.unresolvedExamLevels,
    unresolvedDan: qualification.unresolvedDan,
    developmentPointsByYear: development.pointsByYear,
    contributions: [
      ...qualification.contributions,
      ...competition.contributions,
      ...examination.contributions,
      ...recognition.contributions,
      ...development.contributions,
    ],
    earliestScoredDate: dates.length > 0 ? [...dates].sort((a, b) => a.localeCompare(b))[0] : null,
    explanation: [
      ...qualification.reason,
      ...competition.reason,
      ...examination.reason,
      ...recognition.reason,
      ...development.reason,
    ],
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Comparator
 * ──────────────────────────────────────────────────────────────────────────── */

export interface LifetimeV3Comparable {
  athleteId?: string | null
  name: string
  lifetimePoints: number
  goldCount: number
  silverCount: number
  bronzeCount: number
  bestSingleCompetition: number
  highestExamLevel: number
  earliestScoredDate?: string | null
  beltOrder?: number | null
}

/**
 * One future authoritative comparator must prioritise total lifetime
 * credibility, NOT belt order. Deterministic tie handling, no randomness.
 */
export function compareLifetimeV3(
  a: LifetimeV3Comparable,
  b: LifetimeV3Comparable
): number {
  if (b.lifetimePoints !== a.lifetimePoints) return b.lifetimePoints - a.lifetimePoints
  if (b.goldCount !== a.goldCount) return b.goldCount - a.goldCount
  if (b.silverCount !== a.silverCount) return b.silverCount - a.silverCount
  if (b.bronzeCount !== a.bronzeCount) return b.bronzeCount - a.bronzeCount
  if (b.bestSingleCompetition !== a.bestSingleCompetition) {
    return b.bestSingleCompetition - a.bestSingleCompetition
  }
  if (b.highestExamLevel !== a.highestExamLevel) {
    return b.highestExamLevel - a.highestExamLevel
  }
  const aDate = a.earliestScoredDate || '9999-12-31'
  const bDate = b.earliestScoredDate || '9999-12-31'
  if (aDate !== bDate) return aDate.localeCompare(bDate)
  const aBelt = a.beltOrder ?? -1
  const bBelt = b.beltOrder ?? -1
  if (bBelt !== aBelt) return bBelt - aBelt
  const aId = String(a.athleteId ?? '')
  const bId = String(b.athleteId ?? '')
  if (aId !== bId) return aId.localeCompare(bId)
  return a.name.localeCompare(b.name)
}

export function toV3Comparable(
  summary: LifetimeScoreSummary,
  identity: Partial<LifetimeV3Comparable> = {}
): LifetimeV3Comparable {
  const examLevelRank =
    summary.unresolvedExamLevels.length > 0 ? 10 : summary.unresolvedDan.length > 0 ? 11 : summary.currentBelt ? 1 : 1
  return {
    athleteId: summary.athleteId,
    name: identity.name ?? summary.athleteName ?? summary.skfId ?? summary.athleteId ?? '',
    lifetimePoints: summary.totalPoints,
    goldCount: summary.goldCount,
    silverCount: summary.silverCount,
    bronzeCount: summary.bronzeCount,
    bestSingleCompetition: summary.bestSingleCompetition,
    highestExamLevel: examLevelRank,
    earliestScoredDate: summary.earliestScoredDate,
    beltOrder: summary.beltOrder ?? null,
  }
}