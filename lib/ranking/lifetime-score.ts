/**
 * SKF lifetime ranking — v2.1-candidate
 *
 * RECOMMENDATION ONLY. This module is deliberately not imported by any live
 * page, API route, read model, comparator or production policy. It exists so
 * the candidate formula can be executed, inspected and sensitivity-tested.
 *
 * Design rules encoded here:
 * - One lifetime score. No decay, no seasonal reset, no best-result replacement.
 * - Immutable achievement records. The same achievement id is counted once.
 * - Only verified facts score: placement, official level, approved difficulty
 *   band, verified bout wins, exam outcome/score, recognition type/criteria.
 * - No opponent ratings are invented.
 */

export const RANKING_POLICY_VERSION = 'v2.1-candidate' as const

export type OfficialLevel = 'international' | 'national' | 'state' | 'district' | 'club'
export type DifficultyBand = 'developmental' | 'standard' | 'strong' | 'elite'
export type TournamentPlacement =
  | 'gold'
  | 'silver'
  | 'bronze'
  | '5th-place'
  | 'quarterfinalist'
  | 'round-of-16'
  | 'first-round'
  | 'participation'
export type RecognitionType = 'outstanding-performance' | 'technical' | 'sportsmanship'
export type ExamLevel = 'kyu' | 'dan-1' | 'dan-2' | 'dan-3' | 'dan-4' | 'dan-5' | 'unknown'
export type ExamOutcome = 'pass' | 'fail'
export type CampSeminarKind =
  | 'camp'
  | 'seminar'
  | 'fun'
  | 'fee'
  | 'shop'
  | 'reward'
  | 'enrollment'
  | 'attendance'
  | 'other'

export type OutstandingCriterionCode =
  | 'unseeded-breakthrough'
  | 'seeded-upset'
  | 'return-from-absence'
  | 'first-year-medal'

/* ────────────────────────────────────────────────────────────────────────────
 * Parameters
 * ──────────────────────────────────────────────────────────────────────────── */

export interface RankingV21Parameters {
  tournament: {
    /** Placement is the anchor award; level and band only scale it. */
    placementBase: Record<TournamentPlacement, number>
    /** Official level is structural, approved at event creation. */
    levelWeight: Record<OfficialLevel, number>
    /** Approved, locked pre-event difficulty band. Unknown defaults to standard. */
    difficultyBand: Record<DifficultyBand, number>
    winBonus: {
      /** Base points for the first verified win at a standard state-level event. */
      unit: number
      /** Diminishing weights. Five wins are already a deep run, so cap at 5. */
      diminishingWeights: readonly number[]
      /** Hard cap: no event can pay for more than five verified wins. */
      maxWins: number
      /** sqrt(levelWeight / 5), clamped so club wins stay small and elite wins modest. */
      levelFactorClamp: readonly [number, number]
      /** Win bonus grows only 10% as fast as the difficulty band factor. */
      difficultyScale: number
    }
    /** A participation entry with zero verified bouts scores zero. */
    participationRequiresBout: boolean
    /** Team members share an individual award. */
    teamEventFactor: number
    /** Multi-category entry at one event is capped at 1.5x the best category. */
    eventCategoryCapMultiplier: number
  }
  exam: {
    kyuPass: number
    blackBeltDan1Pass: number
    /** Promotion multipliers apply to the target belt award only. */
    promotionMultiplier: {
      single: number
      double: number
      triple: number
    }
    /** Quality uplift only when a score or examiner grade is actually recorded. */
    qualityMultiplier: {
      ordinary: number
      merit: number
      distinction: number
    }
    /** Dan 2-5 are unconfirmed. The value must stay reserved, never invented. */
    dan2To5ReservedPoints: number
  }
  recognition: {
    /** Outstanding performance is a capped fraction of gold at the same event. */
    outstandingFactor: number
    outstandingCap: number
    /** Technical / sportsmanship recognition is deliberately smaller and separate. */
    technicalSportsmanshipFactor: number
    technicalSportsmanshipCap: number
  }
  campSeminar: {
    camp: number
    seminar: number
    /** New camp/seminar credits per athlete per calendar year. */
    annualCap: number
    fun: number
  }
}

/**
 * Coefficients for v2.1-candidate.
 *
 * Why these numbers:
 * - National/international placement still dominates because sporting difficulty
 *   is mostly structural. The level range is 10:1, not the legacy 12:1, and the
 *   difficulty band range is only 0.85-1.30, so no single event is unbounded.
 * - A verified win is worth more than a participation token but cannot replace
 *   a medal. Five wins at a national event add roughly 8% to a gold; five wins at
 *   a district event add roughly 27% to a gold. That makes genuine runs matter
 *   without letting easy-event win farming dominate.
 * - A Black Belt / Dan 1 pass (400) is substantial: it beats all five kyu passes
 *   combined (5 x 60 = 300) and equals one state standard gold, but is far below
 *   repeated national excellence (3 x 805 = 2,415).
 * - Exam quality tops out at +20%. It distinguishes an excellent assessment
 *   without inventing a second credential or dwarfing the pass itself.
 * - Outstanding performance is 25% of gold at the same event, hard-capped at
 *   250. Technical/sportsmanship is 10%, capped at 50, and never merged into
 *   "outstanding performance".
 * - Camps and seminars are small (10) and capped at 30 per calendar year. Fun
 *   events, fees, shop purchases and reward redemptions are always zero.
 */
export const RANKING_V2_1_PARAMETERS: RankingV21Parameters = {
  tournament: {
    placementBase: {
      gold: 100,
      silver: 70,
      bronze: 50,
      '5th-place': 30,
      quarterfinalist: 20,
      'round-of-16': 12,
      'first-round': 8,
      participation: 5,
    },
    levelWeight: {
      international: 10,
      national: 7,
      state: 4,
      district: 2,
      club: 1,
    },
    difficultyBand: {
      developmental: 0.85,
      standard: 1,
      strong: 1.15,
      elite: 1.3,
    },
    winBonus: {
      unit: 18,
      diminishingWeights: [1, 0.8, 0.65, 0.55, 0.45],
      maxWins: 5,
      levelFactorClamp: [0.75, 1.5],
      difficultyScale: 0.1,
    },
    participationRequiresBout: true,
    teamEventFactor: 0.5,
    eventCategoryCapMultiplier: 1.5,
  },
  exam: {
    kyuPass: 60,
    blackBeltDan1Pass: 400,
    promotionMultiplier: {
      single: 1,
      double: 1.5,
      triple: 2,
    },
    qualityMultiplier: {
      ordinary: 1,
      merit: 1.1,
      distinction: 1.2,
    },
    dan2To5ReservedPoints: 0,
  },
  recognition: {
    outstandingFactor: 0.25,
    outstandingCap: 250,
    technicalSportsmanshipFactor: 0.1,
    technicalSportsmanshipCap: 50,
  },
  campSeminar: {
    camp: 10,
    seminar: 10,
    annualCap: 30,
    fun: 0,
  },
}

export interface RankingParameterOverrides {
  tournament?: Partial<Omit<RankingV21Parameters['tournament'], 'placementBase' | 'levelWeight' | 'difficultyBand' | 'winBonus'>> & {
    placementBase?: Partial<Record<TournamentPlacement, number>>
    levelWeight?: Partial<Record<OfficialLevel, number>>
    difficultyBand?: Partial<Record<DifficultyBand, number>>
    winBonus?: Partial<RankingV21Parameters['tournament']['winBonus']>
  }
  exam?: Partial<Omit<RankingV21Parameters['exam'], 'promotionMultiplier' | 'qualityMultiplier'>> & {
    promotionMultiplier?: Partial<RankingV21Parameters['exam']['promotionMultiplier']>
    qualityMultiplier?: Partial<RankingV21Parameters['exam']['qualityMultiplier']>
  }
  recognition?: Partial<RankingV21Parameters['recognition']>
  campSeminar?: Partial<RankingV21Parameters['campSeminar']>
}

function resolveParameters(overrides?: RankingParameterOverrides): RankingV21Parameters {
  const base = RANKING_V2_1_PARAMETERS
  return {
    tournament: {
      ...base.tournament,
      ...overrides?.tournament,
      placementBase: { ...base.tournament.placementBase, ...overrides?.tournament?.placementBase },
      levelWeight: { ...base.tournament.levelWeight, ...overrides?.tournament?.levelWeight },
      difficultyBand: { ...base.tournament.difficultyBand, ...overrides?.tournament?.difficultyBand },
      winBonus: { ...base.tournament.winBonus, ...overrides?.tournament?.winBonus },
    },
    exam: {
      ...base.exam,
      ...overrides?.exam,
      promotionMultiplier: { ...base.exam.promotionMultiplier, ...overrides?.exam?.promotionMultiplier },
      qualityMultiplier: { ...base.exam.qualityMultiplier, ...overrides?.exam?.qualityMultiplier },
    },
    recognition: { ...base.recognition, ...overrides?.recognition },
    campSeminar: { ...base.campSeminar, ...overrides?.campSeminar },
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Input records
 * ──────────────────────────────────────────────────────────────────────────── */

export interface BaseLifetimeAchievement {
  /** Immutable achievement identity. Duplicate ids are counted once. */
  id: string
  athleteId?: string
  athleteName?: string
  /** ISO date (YYYY-MM-DD or full ISO timestamp). */
  date: string
}

export interface TournamentAchievement extends BaseLifetimeAchievement {
  kind: 'tournament'
  placement: TournamentPlacement | string
  level: OfficialLevel | string
  difficultyBand?: DifficultyBand | string
  /** Only verified bout wins may be supplied. Unverified/estimated wins do not score. */
  verifiedWins?: number
  /** Optional verified bout count. If supplied, wins cannot exceed it. */
  bouts?: number
  teamEvent?: boolean
  eventKey?: string
  eventId?: string
  eventName?: string
  category?: string
}

export interface ExamAchievement extends BaseLifetimeAchievement {
  kind: 'exam'
  /** Only an explicit pass scores. A missing outcome is treated as not-scoring. */
  outcome?: ExamOutcome | string
  result?: ExamOutcome | string
  examLevel: ExamLevel | string
  /** Used to ensure a re-take of the same belt never double-counts. */
  beltLevel?: string
  promotion?: 'single' | 'double' | 'triple' | number
  /** 0-100 assessment score, only when actually recorded. */
  score?: number | null
  /** Examiner grade, only when actually recorded. */
  examinerGrade?: string | null
  assessment?: 'ordinary' | 'merit' | 'distinction' | string | null
}

export interface RecognitionAchievement extends BaseLifetimeAchievement {
  kind: 'recognition'
  recognitionType: RecognitionType | string
  /** Required for outstanding performance; ignored for technical/sportsmanship. */
  criteria?: string[]
  eventKey?: string
  eventId?: string
  eventName?: string
  eventLevel: OfficialLevel | string
  eventDifficultyBand?: DifficultyBand | string
}

export interface CampSeminarAchievement extends BaseLifetimeAchievement {
  kind: CampSeminarKind
  eventKey?: string
  eventId?: string
  eventName?: string
}

export type LifetimeAchievement =
  | TournamentAchievement
  | ExamAchievement
  | RecognitionAchievement
  | CampSeminarAchievement

/* ────────────────────────────────────────────────────────────────────────────
 * Normalisation
 * ──────────────────────────────────────────────────────────────────────────── */

const PLACEMENT_ALIASES: Record<string, TournamentPlacement> = {
  gold: 'gold',
  'gold medal': 'gold',
  '1': 'gold',
  '1st': 'gold',
  first: 'gold',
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
  '5th': '5th-place',
  '5th place': '5th-place',
  'semi-finalist': '5th-place',
  semifinalist: '5th-place',
  'quarter-final': 'quarterfinalist',
  'quarter-finalist': 'quarterfinalist',
  quarterfinalist: 'quarterfinalist',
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
  international: 'international',
  wkf: 'international',
  'premier-league': 'international',
  continental: 'international',
  national: 'national',
  'national championship': 'national',
  state: 'state',
  'state championship': 'state',
  district: 'district',
  'district championship': 'district',
  club: 'club',
  'inter-dojo': 'club',
  invitational: 'club',
  open: 'club',
}

const DIFFICULTY_ALIASES: Record<string, DifficultyBand> = {
  developmental: 'developmental',
  development: 'developmental',
  standard: 'standard',
  strong: 'strong',
  competitive: 'strong',
  elite: 'elite',
  'elite-open': 'elite',
}

const EXAM_LEVEL_ALIASES: Record<string, ExamLevel> = {
  kyu: 'kyu',
  'kyu-pass': 'kyu',
  'colour-belt': 'kyu',
  'color-belt': 'kyu',
  black: 'dan-1',
  'black-belt': 'dan-1',
  'black belt': 'dan-1',
  'dan-1': 'dan-1',
  shodan: 'dan-1',
  '1st-dan': 'dan-1',
  'dan-2': 'dan-2',
  nidan: 'dan-2',
  '2nd-dan': 'dan-2',
  'dan-3': 'dan-3',
  sandan: 'dan-3',
  '3rd-dan': 'dan-3',
  'dan-4': 'dan-4',
  yondan: 'dan-4',
  '4th-dan': 'dan-4',
  'dan-5': 'dan-5',
  godan: 'dan-5',
  '5th-dan': 'dan-5',
}

const OUTSTANDING_CRITERIA = new Set<OutstandingCriterionCode>([
  'unseeded-breakthrough',
  'seeded-upset',
  'return-from-absence',
  'first-year-medal',
])

export function normalisePlacement(value: unknown): TournamentPlacement {
  const key = String(value ?? '').trim().toLowerCase()
  return PLACEMENT_ALIASES[key] ?? 'participation'
}

export function normaliseOfficialLevel(value: unknown): OfficialLevel {
  const key = String(value ?? '').trim().toLowerCase()
  return LEVEL_ALIASES[key] ?? 'club'
}

export function normaliseDifficultyBand(value: unknown): DifficultyBand {
  const key = String(value ?? '').trim().toLowerCase()
  return DIFFICULTY_ALIASES[key] ?? 'standard'
}

export function normaliseExamLevel(value: unknown): ExamLevel {
  const key = String(value ?? '').trim().toLowerCase()
  return EXAM_LEVEL_ALIASES[key] ?? 'unknown'
}

export function normaliseExamOutcome(value: unknown): ExamOutcome {
  const key = String(value ?? '').trim().toLowerCase()
  if (key === 'pass' || key === 'passed' || key === 'qualified') return 'pass'
  return 'fail'
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function normaliseVerifiedWins(verifiedWins: unknown, bouts: unknown): number {
  const wins = toFiniteNumber(verifiedWins)
  if (wins === null || wins < 0) return 0

  const boutCount = toFiniteNumber(bouts)
  const boundedWins = Math.trunc(wins)
  if (boutCount === null || boutCount < 0) return boundedWins
  return Math.min(boundedWins, Math.trunc(boutCount))
}

/* ────────────────────────────────────────────────────────────────────────────
 * Exam helpers
 * ──────────────────────────────────────────────────────────────────────────── */

const EXAM_LEVEL_RANK: Record<ExamLevel, number> = {
  unknown: 0,
  kyu: 1,
  'dan-1': 10,
  'dan-2': 11,
  'dan-3': 12,
  'dan-4': 13,
  'dan-5': 14,
}

const RESERVED_DAN_LEVELS = new Set<ExamLevel>(['dan-2', 'dan-3', 'dan-4', 'dan-5'])

export function examLevelRank(level: ExamLevel | string): number {
  return EXAM_LEVEL_RANK[normaliseExamLevel(level)] ?? 0
}

export function isReservedExamLevel(level: ExamLevel | string): boolean {
  return RESERVED_DAN_LEVELS.has(normaliseExamLevel(level))
}

function examPromotionMultiplier(
  promotion: ExamAchievement['promotion'],
  params: RankingV21Parameters
): number {
  if (promotion === 'double' || promotion === 2) return params.exam.promotionMultiplier.double
  if (promotion === 'triple' || promotion === 3) return params.exam.promotionMultiplier.triple
  return params.exam.promotionMultiplier.single
}

function examQualityMultiplier(input: ExamAchievement, params: RankingV21Parameters): number {
  const score = toFiniteNumber(input.score)
  const grade = String(input.examinerGrade ?? input.assessment ?? '').trim().toLowerCase()

  if (
    (score !== null && score >= 90) ||
    ['distinction', 'excellent', 'outstanding', 'excellent-assessment'].includes(grade)
  ) {
    return params.exam.qualityMultiplier.distinction
  }

  if ((score !== null && score >= 80) || ['merit', 'good', 'strong'].includes(grade)) {
    return params.exam.qualityMultiplier.merit
  }

  return params.exam.qualityMultiplier.ordinary
}

/* ────────────────────────────────────────────────────────────────────────────
 * Score functions
 * ──────────────────────────────────────────────────────────────────────────── */

function tournamentScoreWithParameters(
  input: TournamentAchievement,
  params: RankingV21Parameters
): number {
  const placement = normalisePlacement(input.placement)
  const level = normaliseOfficialLevel(input.level)
  const band = normaliseDifficultyBand(input.difficultyBand)
  const bouts = input.bouts === undefined ? null : normaliseVerifiedWins(input.bouts, null)

  let base = params.tournament.placementBase[placement]
  if (
    placement === 'participation' &&
    params.tournament.participationRequiresBout &&
    (bouts === null || bouts < 1)
  ) {
    base = 0
  }

  const placementPoints =
    base * params.tournament.levelWeight[level] * params.tournament.difficultyBand[band]

  const wins = normaliseVerifiedWins(input.verifiedWins, input.bouts)
  const winWeights = params.tournament.winBonus.diminishingWeights
  const countedWins = Math.min(wins, params.tournament.winBonus.maxWins, winWeights.length)
  const weightSum = winWeights.slice(0, countedWins).reduce((sum, weight) => sum + weight, 0)

  const levelFactor = clamp(
    Math.sqrt(params.tournament.levelWeight[level] / 5),
    params.tournament.winBonus.levelFactorClamp[0],
    params.tournament.winBonus.levelFactorClamp[1]
  )
  const difficultyFactor =
    1 + params.tournament.winBonus.difficultyScale * (params.tournament.difficultyBand[band] - 1)

  const winBonus =
    countedWins > 0
      ? params.tournament.winBonus.unit * weightSum * levelFactor * difficultyFactor
      : 0

  const raw = placementPoints + winBonus
  const teamAdjusted = input.teamEvent ? raw * params.tournament.teamEventFactor : raw
  return round2(teamAdjusted)
}

/** Tournament placement, scaled by official level and approved difficulty band. */
export function tournamentScore(
  input: TournamentAchievement,
  overrides?: RankingParameterOverrides
): number {
  return tournamentScoreWithParameters(input, resolveParameters(overrides))
}

function examScoreWithParameters(
  input: ExamAchievement,
  params: RankingV21Parameters
): number {
  const outcome = normaliseExamOutcome(input.outcome ?? input.result)
  if (outcome !== 'pass') return 0

  const level = normaliseExamLevel(input.examLevel)
  if (level === 'unknown') return 0
  if (RESERVED_DAN_LEVELS.has(level)) return params.exam.dan2To5ReservedPoints

  const base = level === 'kyu' ? params.exam.kyuPass : params.exam.blackBeltDan1Pass
  const promotion = examPromotionMultiplier(input.promotion, params)
  const quality = examQualityMultiplier(input, params)
  return round2(base * promotion * quality)
}

/**
 * Exam score. Ordinary pass and excellent assessment are distinguished only
 * when an assessment score or examiner grade was actually recorded.
 */
export function examScore(
  input: ExamAchievement,
  overrides?: RankingParameterOverrides
): number {
  return examScoreWithParameters(input, resolveParameters(overrides))
}

export function recognitionGoldScore(
  level: unknown,
  band: unknown,
  overrides?: RankingParameterOverrides
): number {
  const params = resolveParameters(overrides)
  return round2(
    params.tournament.placementBase.gold *
      params.tournament.levelWeight[normaliseOfficialLevel(level)] *
      params.tournament.difficultyBand[normaliseDifficultyBand(band)]
  )
}

function recognitionScoreWithParameters(
  input: RecognitionAchievement,
  params: RankingV21Parameters
): number {
  const type = String(input.recognitionType ?? '').trim().toLowerCase()
  const goldAtEvent =
    params.tournament.placementBase.gold *
    params.tournament.levelWeight[normaliseOfficialLevel(input.eventLevel)] *
    params.tournament.difficultyBand[normaliseDifficultyBand(input.eventDifficultyBand)]

  if (type === 'outstanding-performance' || type === 'outstanding') {
    const criteria = (input.criteria ?? []).filter((code): code is OutstandingCriterionCode =>
      OUTSTANDING_CRITERIA.has(code as OutstandingCriterionCode)
    )
    if (criteria.length === 0) return 0
    return round2(
      Math.min(params.recognition.outstandingCap, params.recognition.outstandingFactor * goldAtEvent)
    )
  }

  if (type === 'technical' || type === 'sportsmanship' || type === 'technical-sportsmanship') {
    return round2(
      Math.min(
        params.recognition.technicalSportsmanshipCap,
        params.recognition.technicalSportsmanshipFactor * goldAtEvent
      )
    )
  }

  return 0
}

/**
 * Criterion-based recognition. Outstanding performance and technical /
 * sportsmanship recognition are separate award families with separate caps.
 */
export function recognitionScore(
  input: RecognitionAchievement,
  overrides?: RankingParameterOverrides
): number {
  return recognitionScoreWithParameters(input, resolveParameters(overrides))
}

function campSeminarScoreWithParameters(
  input: CampSeminarAchievement,
  params: RankingV21Parameters
): number {
  if (input.kind === 'camp') return params.campSeminar.camp
  if (input.kind === 'seminar') return params.campSeminar.seminar
  if (input.kind === 'fun') return params.campSeminar.fun
  return 0
}

/** Per-event camp/seminar credit. The annual cap is applied by the aggregator. */
export function campSeminarScore(
  input: CampSeminarAchievement,
  overrides?: RankingParameterOverrides
): number {
  return campSeminarScoreWithParameters(input, resolveParameters(overrides))
}

/* ────────────────────────────────────────────────────────────────────────────
 * Aggregation
 * ──────────────────────────────────────────────────────────────────────────── */

export interface LifetimeScoreOptions {
  parameters?: RankingParameterOverrides
}

export interface LifetimeScoreSummary {
  totalPoints: number
  tournamentPoints: number
  examPoints: number
  recognitionPoints: number
  campSeminarPoints: number
  goldCount: number
  silverCount: number
  bronzeCount: number
  tournamentCount: number
  verifiedWinCount: number
  bestSingleTournament: number
  highestExamLevel: number
  highestExamLevelLabel: string | null
  earliestAchievementDate: string | null
  countedAchievementIds: string[]
  duplicateAchievementIds: string[]
  ignoredAchievementIds: string[]
  reservedExamLevels: string[]
  campSeminarPointsByYear: Record<string, number>
}

function achievementDateKey(date: string): string {
  return String(date ?? '').trim()
}

function yearOf(date: string): string {
  const match = /^(\d{4})/.exec(achievementDateKey(date))
  return match ? match[1] : 'unknown'
}

function eventKeyOf(
  input: TournamentAchievement | RecognitionAchievement | CampSeminarAchievement,
  fallbackId: string
): string {
  return (
    input.eventKey?.trim() ||
    input.eventId?.trim() ||
    input.eventName?.trim() ||
    fallbackId
  )
}

function sortAchievements(achievements: LifetimeAchievement[]): LifetimeAchievement[] {
  return [...achievements].sort((a, b) => {
    const dateCompare = achievementDateKey(a.date).localeCompare(achievementDateKey(b.date))
    if (dateCompare !== 0) return dateCompare
    return a.id.localeCompare(b.id)
  })
}

function dedupeAchievements(achievements: LifetimeAchievement[]): {
  unique: LifetimeAchievement[]
  duplicateIds: string[]
} {
  const seen = new Set<string>()
  const duplicateIds = new Set<string>()
  const unique: LifetimeAchievement[] = []

  for (const achievement of sortAchievements(achievements)) {
    const id = String(achievement.id ?? '').trim()
    if (!id) continue
    if (seen.has(id)) {
      duplicateIds.add(id)
      continue
    }
    seen.add(id)
    unique.push(achievement)
  }

  return { unique, duplicateIds: [...duplicateIds].sort((a, b) => a.localeCompare(b)) }
}

/**
 * Sum immutable achievement records into one lifetime score.
 *
 * Deduplication:
 * - Global: identical achievement ids count once.
 * - Exams: one award per belt level; a re-take cannot double-count.
 * - Recognition: one outstanding award per athlete per event.
 * - Tournaments: multi-category entries at one event are capped at
 *   `eventCategoryCapMultiplier` x the best single category.
 * - Camps/seminars: annual cap applies to new credits in each calendar year.
 */
export function lifetimeScoreFromAchievements(
  achievements: LifetimeAchievement[],
  options: LifetimeScoreOptions = {}
): LifetimeScoreSummary {
  const params = resolveParameters(options.parameters)
  const { unique, duplicateIds } = dedupeAchievements(achievements)

  const countedAchievementIds: string[] = []
  const ignoredAchievementIds: string[] = []
  const reservedExamLevels = new Set<string>()
  const scoredDates: string[] = []

  let tournamentPoints = 0
  let examPoints = 0
  let recognitionPoints = 0
  let campSeminarPoints = 0

  let goldCount = 0
  let silverCount = 0
  let bronzeCount = 0
  let tournamentCount = 0
  let verifiedWinCount = 0
  let bestSingleTournament = 0
  let highestExamLevel = 0
  let highestExamLevelLabel: string | null = null

  const tournamentGroups = new Map<string, { scores: number[]; highest: number; sum: number }>()
  const examByBelt = new Map<string, { points: number; achievement: ExamAchievement }>()
  const recognitionGroups = new Map<string, { points: number; achievement: RecognitionAchievement }>()
  const campSeminarByYear = new Map<string, number>()
  const campSeminarSeenEvents = new Set<string>()

  for (const achievement of unique) {
    if (achievement.kind === 'tournament') {
      const score = tournamentScoreWithParameters(achievement, params)
      const placement = normalisePlacement(achievement.placement)
      const groupKey = eventKeyOf(achievement, achievement.id)
      const group = tournamentGroups.get(groupKey) ?? { scores: [], highest: 0, sum: 0 }

      group.scores.push(score)
      group.sum += score
      group.highest = Math.max(group.highest, score)
      tournamentGroups.set(groupKey, group)

      tournamentCount += 1
      verifiedWinCount += normaliseVerifiedWins(achievement.verifiedWins, achievement.bouts)
      bestSingleTournament = Math.max(bestSingleTournament, score)
      if (placement === 'gold') goldCount += 1
      if (placement === 'silver') silverCount += 1
      if (placement === 'bronze') bronzeCount += 1

      if (score > 0) {
        countedAchievementIds.push(achievement.id)
        scoredDates.push(achievement.date)
      } else {
        ignoredAchievementIds.push(achievement.id)
      }
      continue
    }

    if (achievement.kind === 'exam') {
      const level = normaliseExamLevel(achievement.examLevel)
      const score = examScoreWithParameters(achievement, params)

      if (score <= 0) {
        if (RESERVED_DAN_LEVELS.has(level)) reservedExamLevels.add(level)
        ignoredAchievementIds.push(achievement.id)
        continue
      }

      // One award per belt level. A re-take keeps the best result, not the sum.
      const beltKey =
        String(achievement.beltLevel ?? '').trim().toLowerCase() || (level === 'kyu' ? achievement.id : level)
      const existing = examByBelt.get(beltKey)
      if (!existing || score > existing.points) {
        examByBelt.set(beltKey, { points: score, achievement })
      }

      const rank = examLevelRank(level)
      if (rank > highestExamLevel) {
        highestExamLevel = rank
        highestExamLevelLabel = level
      }

      countedAchievementIds.push(achievement.id)
      scoredDates.push(achievement.date)
      continue
    }

    if (achievement.kind === 'recognition') {
      const score = recognitionScoreWithParameters(achievement, params)
      if (score <= 0) {
        ignoredAchievementIds.push(achievement.id)
        continue
      }

      const type = String(achievement.recognitionType ?? '').trim().toLowerCase()
      const family =
        type === 'outstanding-performance' || type === 'outstanding' ? 'outstanding' : 'technical'
      const groupKey = `${eventKeyOf(achievement, achievement.id)}|${family}`
      const existing = recognitionGroups.get(groupKey)
      if (!existing || score > existing.points) {
        recognitionGroups.set(groupKey, { points: score, achievement })
      }

      countedAchievementIds.push(achievement.id)
      scoredDates.push(achievement.date)
      continue
    }

    // Camp, seminar, fun, fee, shop, reward, enrollment, attendance and other.
    const score = campSeminarScoreWithParameters(achievement, params)
    if (score <= 0) {
      ignoredAchievementIds.push(achievement.id)
      continue
    }

    // Repeated attendance at the same approved event must not farm the cap.
    if (achievement.kind === 'camp' || achievement.kind === 'seminar') {
      const key = eventKeyOf(achievement, achievement.id)
      if (achievement.eventKey || achievement.eventId || achievement.eventName) {
        if (campSeminarSeenEvents.has(key)) {
          ignoredAchievementIds.push(achievement.id)
          continue
        }
        campSeminarSeenEvents.add(key)
      }
    }

    const year = yearOf(achievement.date)
    campSeminarByYear.set(year, (campSeminarByYear.get(year) ?? 0) + score)
    countedAchievementIds.push(achievement.id)
    scoredDates.push(achievement.date)
  }

  for (const group of tournamentGroups.values()) {
    tournamentPoints += Math.min(
      group.sum,
      group.highest * params.tournament.eventCategoryCapMultiplier
    )
  }

  for (const { points } of examByBelt.values()) examPoints += points
  for (const { points } of recognitionGroups.values()) recognitionPoints += points

  const campSeminarPointsByYear: Record<string, number> = {}
  for (const [year, rawPoints] of campSeminarByYear.entries()) {
    const capped = Math.min(rawPoints, params.campSeminar.annualCap)
    campSeminarPointsByYear[year] = round2(capped)
    campSeminarPoints += capped
  }

  const totalPoints = round2(
    tournamentPoints + examPoints + recognitionPoints + campSeminarPoints
  )

  const earliestAchievementDate =
    scoredDates.length > 0
      ? [...scoredDates].sort((a, b) => achievementDateKey(a).localeCompare(achievementDateKey(b)))[0]
      : null

  return {
    totalPoints,
    tournamentPoints: round2(tournamentPoints),
    examPoints: round2(examPoints),
    recognitionPoints: round2(recognitionPoints),
    campSeminarPoints: round2(campSeminarPoints),
    goldCount,
    silverCount,
    bronzeCount,
    tournamentCount,
    verifiedWinCount,
    bestSingleTournament: round2(bestSingleTournament),
    highestExamLevel,
    highestExamLevelLabel,
    earliestAchievementDate,
    countedAchievementIds: [...new Set(countedAchievementIds)].sort((a, b) => a.localeCompare(b)),
    duplicateAchievementIds: duplicateIds,
    ignoredAchievementIds: [...new Set(ignoredAchievementIds)].sort((a, b) => a.localeCompare(b)),
    reservedExamLevels: [...reservedExamLevels].sort((a, b) => a.localeCompare(b)),
    campSeminarPointsByYear,
  }
}

/* ────────────────────────────────────────────────────────────────────────────
 * Comparator
 * ──────────────────────────────────────────────────────────────────────────── */

export interface LifetimeRankingComparable {
  athleteId?: string
  name: string
  lifetimePoints: number
  goldCount: number
  silverCount: number
  bronzeCount: number
  bestSingleTournament: number
  highestExamLevel: number
  earliestAchievementDate?: string | null
  beltOrder?: number | null
}

/**
 * Ordering for the candidate lifetime table.
 *
 * Belt order is only a LATE tie-break. It is consulted after lifetime points,
 * medal counts, best single tournament, highest approved exam level and the
 * earliest scored achievement date. This is deliberate: a brown belt with a
 * genuine competitive record outranks a black belt with zero performance, while
 * a black belt may still win a genuine performance tie.
 *
 * Tie-break order:
 * 1. lifetime points (desc)
 * 2. gold count (desc)
 * 3. silver count (desc)
 * 4. bronze count (desc)
 * 5. best single tournament score (desc)
 * 6. highest approved exam level (desc)
 * 7. earliest scored achievement date (asc, longer record wins)
 * 8. belt order (desc, late tie-break only)
 * 9. name (asc)
 */
export function compareLifetimeRanking(
  a: LifetimeRankingComparable,
  b: LifetimeRankingComparable
): number {
  if (b.lifetimePoints !== a.lifetimePoints) return b.lifetimePoints - a.lifetimePoints
  if (b.goldCount !== a.goldCount) return b.goldCount - a.goldCount
  if (b.silverCount !== a.silverCount) return b.silverCount - a.silverCount
  if (b.bronzeCount !== a.bronzeCount) return b.bronzeCount - a.bronzeCount
  if (b.bestSingleTournament !== a.bestSingleTournament) {
    return b.bestSingleTournament - a.bestSingleTournament
  }
  if (b.highestExamLevel !== a.highestExamLevel) {
    return b.highestExamLevel - a.highestExamLevel
  }

  const aDate = a.earliestAchievementDate || '9999-12-31'
  const bDate = b.earliestAchievementDate || '9999-12-31'
  if (aDate !== bDate) return aDate.localeCompare(bDate)

  const aBelt = a.beltOrder ?? 0
  const bBelt = b.beltOrder ?? 0
  if (bBelt !== aBelt) return bBelt - aBelt

  return a.name.localeCompare(b.name)
}

/** Convenience adapter from an aggregated summary to a comparator entry. */
export function toLifetimeRankingComparable(
  summary: LifetimeScoreSummary,
  identity: Pick<LifetimeRankingComparable, 'name' | 'athleteId' | 'beltOrder'>
): LifetimeRankingComparable {
  return {
    athleteId: identity.athleteId,
    name: identity.name,
    beltOrder: identity.beltOrder ?? null,
    lifetimePoints: summary.totalPoints,
    goldCount: summary.goldCount,
    silverCount: summary.silverCount,
    bronzeCount: summary.bronzeCount,
    bestSingleTournament: summary.bestSingleTournament,
    highestExamLevel: summary.highestExamLevel,
    earliestAchievementDate: summary.earliestAchievementDate,
  }
}
