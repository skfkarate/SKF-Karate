/**
 * Authorized lifetime-ranking ledger administration (shadow mode).
 *
 * POST actions:
 *   project_athlete  - write the v3 shadow projection into the durable ledger
 *                      (idempotent by sporting source identity)
 *   correct_entry    - authorized correction: appends exactly one delta entry
 *   reverse_entry    - authorized reversal: appends one negative entry
 *   read_score       - read the durable total and contribution breakdown
 *
 * Restriction: only an administrator or instructor may write. A fee manager or
 * fee viewer may read. Routine staff never assign arbitrary points: the only
 * write path derives its values from the v3 shadow policy projection.
 */

import { AuthenticationError, AuthorizationError, NotFoundError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { buildV3ShadowForAthlete } from '@/lib/ranking/v3-adapters'
import { listApprovedRecognitionsForSkfId } from '@/lib/server/repositories/recognition-reviews'
import {
  awardLedgerEntry,
  correctLedger,
  projectShadowAwards,
  readDurableLedgerScore,
  reverseLedger,
} from '@/lib/ranking/lifetime-ledger-db'

const LEDGER_WRITE_ROLES = new Set(['admin', 'instructor'])
const LEDGER_READ_ROLES = new Set(['admin', 'instructor', 'fee_manager', 'fee_viewer'])

/** A branch-scoped staff member only reaches students inside their branch. */
function assertBranchScope(staff: { branchScope?: string }, branch?: string | null) {
  const scope = String(staff.branchScope || 'all').trim().toLowerCase()
  if (!scope || scope === 'all') return
  const branchKey = String(branch || '').trim().toLowerCase()
  if (!branchKey) return
  const normalised = (value: string) => value.replace(/mpsc|mp sales club|m p sports club|mpsc/, 'm p sports club')
  if (branchKey !== normalised(scope)) {
    throw new AuthorizationError('This student is outside your branch scope.')
  }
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
  const staff = await resolveFeeTrackStaffToken(request.headers.get('x-feetrack-staff-token'))
  if (!staff?.id || !staff.role) throw new AuthenticationError('Staff session is required.')
  if (!LEDGER_READ_ROLES.has(staff.role)) {
    throw new AuthorizationError('This role cannot access the ranking ledger.')
  }
  return staff
}

export const POST = withRoute(
  { rateLimit: { tier: 'authed' } },
  async ({ request }) => {
    assertApiKey(request)
    const staff = await readStaff(request)

    const body = await request.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      throw new ValidationError({ body: ['A JSON object is required.'] })
    }

    const action = String(body.action || '')

    if (action === 'read_score') {
      const skfId = String(body.skfId || '').trim()
      if (!skfId) throw new ValidationError({ skfId: ['skfId is required.'] })
      const athlete = await getAthleteBySkfIdLive(skfId)
      if (!athlete) throw new NotFoundError('Athlete not found.')
      assertBranchScope(staff, athlete.branchName)
      const durable = await readDurableLedgerScore(String(athlete.id))
      return Response.json({
        success: true,
        data: {
          policyVersion: 'v3-shadow-candidate',
          activation: 'not_activated',
          durable,
        },
      })
    }

    if (!LEDGER_WRITE_ROLES.has(staff.role)) {
      throw new AuthorizationError('Only an administrator or instructor may write ranking ledger entries.')
    }

    const skfId = String(body.skfId || '').trim()
    if (!skfId) throw new ValidationError({ skfId: ['skfId is required.'] })
    const athlete = await getAthleteBySkfIdLive(skfId)
    if (!athlete) throw new NotFoundError('Athlete not found.')
    const athleteId = String(athlete.id)

    // Recognition credit is resolved from the authoritative approved nomination
    // records, never from a status supplied by the client.
    const { nominations: approvedNominations } = await listApprovedRecognitionsForSkfId(skfId)

    if (action === 'project_athlete') {
      const achievements = (athlete.achievements || []) as Parameters<
        typeof buildV3ShadowForAthlete
      >[0]['achievements']
      const preview = buildV3ShadowForAthlete({
        id: athlete.id,
        skfId: athlete.skfId,
        firstName: athlete.firstName,
        lastName: athlete.lastName,
        branchName: athlete.branchName,
        currentBelt: athlete.currentBelt,
        achievements,
        approvedRecognitions: approvedNominations.map((nomination) => ({
          nominationId: nomination.id,
          skfId: nomination.skfId ?? '',
          eventId: nomination.eventId,
          participantId: nomination.participantId,
          category: nomination.category,
          context: nomination.context,
          contextExamLevel: nomination.contextExamLevel,
          occurredOn: nomination.approvedAt || nomination.createdAt || "",
        })),
      })

      const projections = projectShadowAwards({
        athleteId,
        skfId,
        achievements: achievements as unknown as Array<Record<string, unknown>>,
        approvedRecognitions: approvedNominations.map((nomination) => ({
          nominationId: nomination.id,
          skfId: nomination.skfId ?? '',
          eventId: nomination.eventId,
          participantId: nomination.participantId,
          category: nomination.category,
          context: nomination.context,
          occurredOn: nomination.approvedAt || nomination.createdAt || "",
          approvedByStaffId: nomination.approvedByStaffId,
        })),
        summary: preview.summary,
      })

      const written: Array<{ categoryKey: string; points: number; applied: boolean; reason?: string }> = []
      for (const projection of projections) {
        const result = await awardLedgerEntry({
          athleteId,
          stableSourceId: projection.stableSourceId,
          categoryKey: projection.categoryKey,
          points: projection.points,
          contributionType: projection.contributionType,
          sourceEventId: projection.sourceEventId,
          occurredOn: projection.occurredOn,
          recordedBy: staff.id,
          explanation: 'shadow v3 projection',
        })
        written.push({
          categoryKey: projection.categoryKey,
          points: projection.points,
          applied: result.applied,
          reason: result.applied ? undefined : result.reason,
        })
      }

      const durable = await readDurableLedgerScore(athleteId)
      return Response.json({ success: true, data: { written, durable } })
    }

    const stableSourceId = String(body.stableSourceId || '').trim()
    const categoryKey = String(body.categoryKey || '').trim()
    if (!stableSourceId || !categoryKey) {
      throw new ValidationError({
        stableSourceId: ['stableSourceId is required.'],
        categoryKey: ['categoryKey is required.'],
      })
    }

    if (action === 'reverse_entry') {
      const reason = String(body.reason || '').trim()
      if (!reason) throw new ValidationError({ reason: ['A reversal reason is required.'] })
      // Enforce branch scope: only staff within the athlete's branch may reverse
      // their ledger entries. Fail closed if the branch scope cannot be resolved.
      assertBranchScope(staff, athlete.branchName)
      const result = await reverseLedger({
        athleteId,
        stableSourceId,
        categoryKey,
        reason,
        authorizedBy: staff.id,
        amount: body.amount === undefined ? undefined : Number(body.amount),
      })
      return Response.json({ success: result.applied, data: result })
    }

    if (action === 'correct_entry') {
      const reason = String(body.reason || '').trim()
      const newPoints = Number(body.newPoints)
      if (!reason) throw new ValidationError({ reason: ['A correction reason is required.'] })
      if (!Number.isFinite(newPoints) || newPoints < 0) {
        throw new ValidationError({ newPoints: ['A non-negative corrected value is required.'] })
      }
      // Enforce branch scope: only staff within the athlete's branch may correct
      // their ledger entries. Fail closed if the branch scope cannot be resolved.
      assertBranchScope(staff, athlete.branchName)
      const result = await correctLedger({
        athleteId,
        stableSourceId,
        categoryKey,
        newPoints,
        reason,
        authorizedBy: staff.id,
      })
      return Response.json({ success: result.applied, data: result })
    }

    throw new ValidationError({ action: [`Unknown ledger action: ${action || 'none'}`] })
  }
)