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
import { buildV3ShadowForAthlete, mapApprovedNominations } from '@/lib/ranking/v3-adapters'
import { listApprovedRecognitionsForSkfId } from '@/lib/server/repositories/recognition-reviews'
import {
  awardLedgerEntry,
  buildLedgerSourceId,
  correctLedger,
  projectShadowAwards,
  readDurableLedgerScore,
  reverseLedger,
} from '@/lib/ranking/lifetime-ledger-db'

const LEDGER_WRITE_ROLES = new Set(['admin', 'instructor'])
const LEDGER_READ_ROLES = new Set(['admin', 'instructor', 'fee_manager', 'fee_viewer'])

/**
 * A branch-scoped staff member only reaches students inside their branch.
 *
 * Fail closed: a branch-scoped actor whose student has no resolvable branch is
 * REFUSED, not waved through. Silently allowing an unresolved branch is how a
 * scoped staff member ends up writing another branch's student.
 */
function assertBranchScope(staff: { branchScope?: string }, branch?: string | null) {
  const scope = String(staff.branchScope || 'all').trim().toLowerCase()
  if (!scope || scope === 'all') return
  const normalised = (value: string) => value.replace(/mpsc|mp sales club|m p sports club/, 'm p sports club')
  const branchKey = String(branch || '').trim().toLowerCase()
  if (!branchKey || branchKey !== normalised(scope)) {
    throw new AuthorizationError('This student is outside your branch scope.')
  }
}

/**
 * The authoritative v3 shadow projection for one student.
 *
 * Both the preview route and this route resolve the SAME inputs through the
 * SAME builder, so a displayed award, a corrected entry and a persisted entry
 * can never disagree about what the student earned.
 */
async function authoritativeContributions(skfId: string) {
  const athlete = await getAthleteBySkfIdLive(skfId)
  if (!athlete) throw new NotFoundError('Athlete not found.')
  const { nominations: approvedNominations } = await listApprovedRecognitionsForSkfId(skfId)
  const preview = buildV3ShadowForAthlete({
    id: athlete.id,
    skfId: athlete.skfId,
    firstName: athlete.firstName,
    lastName: athlete.lastName,
    branchName: athlete.branchName,
    currentBelt: athlete.currentBelt,
    achievements: (athlete.achievements || []) as Parameters<
      typeof buildV3ShadowForAthlete
    >[0]['achievements'],
    approvedRecognitions: mapApprovedNominations(approvedNominations),
    qualificationBaseline: {
      belt: athlete.currentBelt,
      verifiedOn: athlete.updatedAt,
      source: 'baseline',
    },
  })
  return preview.summary.contributions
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
      // Branch scope applies to every ledger action, including the projection
      // write. A scoped staff member can never project another branch's student.
      assertBranchScope(staff, athlete.branchName)

      const achievements = (athlete.achievements || []) as Parameters<
        typeof buildV3ShadowForAthlete
      >[0]['achievements']
      const approvedRecognitions = mapApprovedNominations(approvedNominations)
      const preview = buildV3ShadowForAthlete({
        id: athlete.id,
        skfId: athlete.skfId,
        firstName: athlete.firstName,
        lastName: athlete.lastName,
        branchName: athlete.branchName,
        currentBelt: athlete.currentBelt,
        achievements,
        approvedRecognitions,
        // The verified current qualification is part of the authoritative
        // input, exactly as the preview route supplies it.
        qualificationBaseline: {
          belt: athlete.currentBelt,
          verifiedOn: athlete.updatedAt,
          source: 'baseline',
        },
      })

      // Persist exactly the contributions the preview displayed. There is no
      // second, independent re-derivation of the award values.
      const projections = projectShadowAwards({
        athleteId,
        contributions: preview.summary.contributions,
      })

      // Sequential competition accounting (I-04 / event-cap): preserve credit
      // already earned for a source identity and award only the genuine
      // eligible increment. When categories from the same event are published
      // at different times, an existing category's durable points are kept and
      // a later category may only consume the remaining policy-capped headroom
      // for that event. This never reduces existing earned credit and never
      // creates duplicate credit.
      const eventCapTotal = new Map<string, number>()
      for (const p of projections) {
        if (p.contributionType === 'competition' && p.sourceEventId) {
          eventCapTotal.set(p.sourceEventId, (eventCapTotal.get(p.sourceEventId) ?? 0) + p.points)
        }
      }
      const { readActiveEventCompetitionTotal } = await import('@/lib/ranking/lifetime-ledger-db')
      const existingEventTotals = new Map<string, number>()
      const existingSourceIds = new Set<string>()
      for (const eventId of eventCapTotal.keys()) {
        const existing = await readActiveEventCompetitionTotal(athleteId, eventId)
        existingEventTotals.set(eventId, existing.total)
        for (const sid of existing.sourceIds) existingSourceIds.add(sid)
      }
      const awardedEventDelta = new Map<string, number>()

      const written: Array<{ categoryKey: string; points: number; applied: boolean; reason?: string }> = []
      for (const projection of projections) {
        const alreadyRecorded = existingSourceIds.has(projection.stableSourceId)
        let pointsToAward = projection.points
        if (projection.contributionType === 'competition' && projection.sourceEventId) {
          const cap = eventCapTotal.get(projection.sourceEventId) ?? projection.points
          const existing = existingEventTotals.get(projection.sourceEventId) ?? 0
          const alreadyAwarded = awardedEventDelta.get(projection.sourceEventId) ?? 0
          const remaining = Math.max(0, cap - existing - alreadyAwarded)
          if (alreadyRecorded) {
            // Preserve earned credit; never reduce an existing source via projection.
            written.push({ categoryKey: projection.categoryKey, points: projection.points, applied: false, reason: 'already_recorded' })
            continue
          }
          pointsToAward = Math.min(pointsToAward, remaining)
          if (pointsToAward <= 0) {
            written.push({ categoryKey: projection.categoryKey, points: 0, applied: false, reason: 'event_cap_reached' })
            continue
          }
        } else if (alreadyRecorded) {
          written.push({ categoryKey: projection.categoryKey, points: projection.points, applied: false, reason: 'already_recorded' })
          continue
        }

        const result = await awardLedgerEntry({
          athleteId,
          stableSourceId: projection.stableSourceId,
          categoryKey: projection.categoryKey,
          points: pointsToAward,
          contributionType: projection.contributionType,
          sourceEventId: projection.sourceEventId,
          sourceRecordId: projection.sourceRecordId,
          occurredOn: projection.occurredOn,
          recordedBy: staff.id,
          explanation: 'shadow v3 projection',
          approvalReference: projection.approvalReference,
          sourceRevision: projection.sourceRevision,
        })
        written.push({
          categoryKey: projection.categoryKey,
          points: pointsToAward,
          applied: result.applied,
          reason: result.applied ? undefined : result.reason,
        })
        if (result.applied && projection.contributionType === 'competition' && projection.sourceEventId) {
          awardedEventDelta.set(projection.sourceEventId, (awardedEventDelta.get(projection.sourceEventId) ?? 0) + pointsToAward)
        }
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
      })
      return Response.json({ success: result.applied, data: result })
    }

    if (action === 'correct_entry') {
      const reason = String(body.reason || '').trim()
      if (!reason) throw new ValidationError({ reason: ['A correction reason is required.'] })
      // Enforce branch scope: only staff within the athlete's branch may correct
      // their ledger entries. Fail closed if the branch scope cannot be resolved.
      assertBranchScope(staff, athlete.branchName)

      // Optimistic concurrency is MANDATORY: a correction may never silently
      // overwrite a newer value. Supplying a missing or stale revision is a
      // client error, not a silently applied write.
      const rawExpectedRevision = body.expectedRevision
      const parsedRevision = Number(rawExpectedRevision)
      if (
        rawExpectedRevision === undefined
        || rawExpectedRevision === null
        || rawExpectedRevision === ''
        || !Number.isInteger(parsedRevision)
        || parsedRevision < 1
      ) {
        throw new ValidationError({
          expectedRevision: ['expectedRevision (a positive integer) is required.'],
        })
      }

      // The corrected value is derived from the authoritative shadow
      // projection for this student — never accepted from the request body. A
      // client cannot invent a sporting score, only reference one the policy
      // itself computed.
      const contributions = await authoritativeContributions(skfId)
      const matching = contributions.filter((contribution) =>
        buildLedgerSourceId(athleteId, contribution.stableSourceId) === stableSourceId
        && contribution.categoryKey === categoryKey
      )
      if (matching.length === 0) {
        throw new ValidationError({
          stableSourceId: [
            'This sporting source identity is not part of the athlete\'s authoritative projection.',
          ],
        })
      }

      const newPoints = matching.reduce((sum, contribution) => sum + contribution.points, 0)
      const requestedPoints = Object.prototype.hasOwnProperty.call(body, 'newPoints')
        ? Number(body.newPoints)
        : newPoints
      if (!Number.isFinite(requestedPoints) || requestedPoints < 0) {
        throw new ValidationError({ newPoints: ['A non-negative corrected value is required.'] })
      }
      if (requestedPoints !== newPoints) {
        throw new ValidationError({
          newPoints: [
            `The authoritative value for this source is ${newPoints}.`,
          ],
        })
      }

      const result = await correctLedger({
        athleteId,
        stableSourceId,
        categoryKey,
        newPoints,
        reason,
        authorizedBy: staff.id,
        expectedRevision: parsedRevision,
      })
      return Response.json({ success: result.applied, data: result })
    }

    throw new ValidationError({ action: [`Unknown ledger action: ${action || 'none'}`] })
  }
)