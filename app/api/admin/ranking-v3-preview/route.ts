import { AuthenticationError, AuthorizationError, NotFoundError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { getAthleteBySkfIdLive, getAllAthletesLive } from '@/lib/server/repositories/athletes-live'
import { buildShadowComparison } from '@/lib/ranking/v3-ledger'
import { readDurableLedgerScore } from '@/lib/ranking/lifetime-ledger-db'
import { listApprovedRecognitionsForSkfId } from '@/lib/server/repositories/recognition-reviews'
import type { ApprovedRecognition } from '@/lib/ranking/v3-adapters'
import { buildV3ShadowForAthlete, buildV3ShadowRows, mapApprovedNominations } from '@/lib/ranking/v3-adapters'
import { isAchievementPubliclyVisible } from '@/lib/utils/athlete-achievements'
import {
  buildCompetitionResultsFromAthletes,
  getRankedAthletes,
} from '@/lib/utils/rankings'
import type { Athlete } from '@/data/types'

const DIAGNOSTIC_ROLES = new Set(['admin', 'instructor', 'fee_manager', 'fee_viewer'])

function assertBranchScopeInScope(staff: { branchScope?: string }, branch?: string | null) {
  const scope = String(staff.branchScope || 'all').trim().toLowerCase()
  if (!scope || scope === 'all') return
  const branchKey = String(branch || '').trim().toLowerCase()
  // Fail closed: an unresolved branch is a refusal, never a bypass.
  if (!branchKey) {
    throw new AuthorizationError('This student is outside your branch scope.')
  }
  const normalised = (value: string) => value.replace(/mpsc|mp sales club|m p sports club|mpsc/, 'm p sports club')
  if (branchKey !== normalised(scope)) {
    throw new AuthorizationError('This student is outside your branch scope.')
  }
}

/**
 * The verified current qualification is part of the authoritative input.
 * Where examination history is incomplete, the staff-verified current belt is
 * the only real evidence of what the student has earned.
 */
function qualificationBaselineOf(athlete: { currentBelt?: string; updatedAt?: string }) {
  const belt = String(athlete.currentBelt || '').trim()
  const verifiedOn = String(athlete.updatedAt || '').trim()
  if (!belt || !/^\d{4}-\d{2}-\d{2}/.test(verifiedOn)) return null
  return { belt, verifiedOn: verifiedOn.slice(0, 10), source: 'baseline' as const }
}

function assertApiKey(request: Request) {
  const expected = process.env.FEETRACK_API_KEY
  if (!expected) throw new AuthenticationError('Integration key is not configured.')
  const actual = request.headers.get('x-feetrack-api-key') || ''
  if (!timingSafeStringEqual(actual, expected)) {
    throw new AuthenticationError('Invalid integration key.')
  }
}

async function readStaff(request: Request) {
  const token = request.headers.get('x-feetrack-staff-token')
  const staff = await resolveFeeTrackStaffToken(token)
  if (!staff?.id || !staff.role) throw new AuthenticationError('Staff session is required.')
  if (!DIAGNOSTIC_ROLES.has(staff.role)) {
    throw new AuthorizationError('This role cannot read ranking previews.')
  }
  return staff
}

/**
 * Canonical legacy ranking for comparison. This uses the same engine as the
 * public/legacy ranking pages; it is never reconstructed from a loose sum of
 * achievement rows.
 */
function canonicalLegacyByAthlete(athletes: Record<string, unknown>[]) {
  const legacyAthletes = athletes as unknown as Athlete[]
  const results = buildCompetitionResultsFromAthletes(legacyAthletes)
  const ranked = getRankedAthletes(legacyAthletes, results)
  return new Map(ranked.map((entry) => [entry.athleteId, entry.totalPoints]))
}

/**
 * Shadow lifetime ranking preview (v3 candidate).
 *
 * READ-ONLY. This endpoint does not activate, persist or change any ranking
 * policy. It converts existing achievement records into the candidate policy
 * inputs so an administrator can inspect the difference, and returns
 * `activation: 'not_activated'` on every response.
 *
 * Authorization: integration key + staff token + role, identical to the
 * diagnostics endpoint. Private fields (phone, email, address, fee balances,
 * reward history, assessment evidence) are never returned.
 */
export const GET = withRoute(
  { rateLimit: { tier: 'authed' } },
  async ({ request }) => {
    assertApiKey(request)
    const staff = await readStaff(request)

    const url = new URL(request.url)
    const skfId = String(url.searchParams.get('skfId') || '').trim()
    const requestedLimit = Number(url.searchParams.get('limit') || '50')
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 200)
      : 50

    if (skfId) {
      const athlete = await getAthleteBySkfIdLive(skfId)
      if (!athlete) throw new NotFoundError('Athlete not found.')
      // Branch scope: a branch-scoped staff member may only preview students
      // inside their own branch.
      assertBranchScopeInScope(staff, athlete.branchName)
      const achievements = (athlete.achievements || []) as Parameters<
        typeof buildV3ShadowForAthlete
      >[0]['achievements']
      const { nominations } = await listApprovedRecognitionsForSkfId(skfId)
      const approvedRecognitions = mapApprovedNominations(nominations)
      const preview = buildV3ShadowForAthlete({
        id: athlete.id,
        skfId: athlete.skfId,
        firstName: athlete.firstName,
        lastName: athlete.lastName,
        branchName: athlete.branchName,
        currentBelt: athlete.currentBelt,
        achievements,
        approvedRecognitions,
        qualificationBaseline: qualificationBaselineOf(athlete),
      })

      const identityId = String(athlete.id || athlete.skfId || '')
      const legacyMap = canonicalLegacyByAthlete([
        { ...(athlete as unknown as Record<string, unknown>), id: identityId },
      ])
      const legacyTotalPoints = legacyMap.get(identityId) ?? 0

      // READ-ONLY. Writing the shadow projection is a separate authorized
      // mutation (POST /api/admin/ranking-ledger with action project_athlete).
      const durable = await readDurableLedgerScore(String(athlete.id))
      return Response.json({
        success: true,
        data: {
          ...preview,
          legacyRanking: { athleteId: identityId, totalPoints: legacyTotalPoints },
          ledger: { written: [], durable },
        },
      })
    }

    const allAthletes = (await getAllAthletesLive()) as unknown as Record<string, unknown>[]
    const scopedAthletes = allAthletes.filter((athlete) => {
      const scope = String(staff.branchScope || 'all').trim().toLowerCase()
      if (!scope || scope === 'all') return true
      const branch = String(athlete.branchName || '').trim().toLowerCase()
      if (!branch) return true
      const normalised = (value: string) => value.replace(/mpsc|mp sports club|m p sports club/, 'm p sports club')
      return branch === normalised(scope)
    })

    // Approved recognitions are read from the authoritative nomination records so
    // the preview, the ledger projection and every other view all calculate from the
    // same evidence.
    const scopedSkfIds = scopedAthletes
      .map((athlete) => String(athlete.skfId || '').trim().toUpperCase())
      .filter(Boolean)
    const approvedNomsBySkfId = new Map<string, ApprovedRecognition[]>()
    await Promise.all([...new Set(scopedSkfIds)].map(async (skfId) => {
      const { nominations } = await listApprovedRecognitionsForSkfId(skfId)
      approvedNomsBySkfId.set(skfId, mapApprovedNominations(nominations))
    }))

    // Pending or withdrawn event achievements never enter the shadow ranking.
    const visible = scopedAthletes.map((athlete) => ({
      // The verified qualification baseline travels with the row so the
      // population table and the durable projection use the same evidence.
      // Keep the complete athlete record so the canonical legacy engine sees
      // status/joinDate/currentBelt exactly as it does on the ranking pages.
      // Only the achievement visibility filter is applied here.
      ...athlete,
      // A single identity is used by the shadow row, the canonical legacy map
      // and the comparison. Never let one side fall back to skfId while the
      // other keeps an empty id.
      qualificationBaseline: qualificationBaselineOf(athlete),
      id: String(athlete.id || athlete.skfId || ''),
      skfId: String(athlete.skfId ?? ''),
      firstName: String(athlete.firstName ?? ''),
      lastName: String(athlete.lastName ?? ''),
      branchName: String(athlete.branchName ?? ''),
      currentBelt: String(athlete.currentBelt ?? ''),
      achievements: ((athlete.achievements ?? []) as Record<string, unknown>[]).filter((achievement) =>
        isAchievementPubliclyVisible({
          sourcePublicationState: typeof achievement.sourcePublicationState === 'string'
            ? achievement.sourcePublicationState
            : undefined,
        })
      ),
      approvedRecognitions:
        approvedNomsBySkfId.get(String(athlete.skfId || '').trim().toUpperCase()) ?? [],
    }))

    const rows = buildV3ShadowRows(visible).slice(0, limit)
    const includeDurable = String(url.searchParams.get('durable') || '') === '1'

    // The durable ledger total is read only when explicitly requested, so a
    // normal table load never spends one request per athlete.
    const durableByAthlete = new Map<string, { available: boolean; totalPoints: number }>()
    if (includeDurable) {
      for (const row of rows.slice(0, 50)) {
        const durable = await readDurableLedgerScore(row.athleteId)
        durableByAthlete.set(row.athleteId, {
          available: durable.available,
          totalPoints: durable.totalPoints,
        })
      }
    }
    // Canonical legacy ranking: the same engine used by the legacy ranking
    // pages, keyed by the same athlete identity the shadow row uses. A loose
    // sum of achievement rows is NOT the legacy ranking and must not be
    // presented as if it were.
    const legacyByAthlete = canonicalLegacyByAthlete(visible)

    const comparison = buildShadowComparison({
      legacy: visible.map((athlete) => ({
        athleteId: String(athlete.id ?? ''),
        skfId: String(athlete.skfId ?? ''),
        athleteName: `${athlete.firstName ?? ''} ${athlete.lastName ?? ''}`.trim(),
        totalPoints: legacyByAthlete.get(String(athlete.id ?? '')) ?? 0,
      })),
      shadow: rows.map((row) => ({ athleteId: row.athleteId, totalPoints: row.shadowTotalPoints })),
    })

    return Response.json({
      success: true,
      data: {
        policyVersion: 'v3-shadow-candidate',
        activation: 'not_activated',
        limit,
        requestedBy: staff.id,
        rows: rows.map((row) => {
          const durable = durableByAthlete.get(row.athleteId)
          return durable ? { ...row, durableTotalPoints: durable.totalPoints, durableAvailable: durable.available } : row
        }),
        comparison,
      },
    })
  }
)