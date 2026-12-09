/**
 * FeeTrack recognition (Outstanding Performer) integration endpoints.
 *
 * Separate from the main integration route so recognition permission rules are
 * explicit and independently testable:
 *   - any event-write role may NOMINATE;
 *   - only admin or instructor may APPROVE;
 *   - self-approval is blocked unless explicitly authorized;
 *   - branch scope is enforced on both write and review.
 */

import { AuthenticationError, AuthorizationError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
import { timingSafeStringEqual } from '@/src/server/lib/security'
import { resolveFeeTrackStaffToken } from '@/lib/server/auth/feetrack-token'
import { getActiveStaffById } from '@/lib/server/auth/staff'
import {
  createRecognitionNomination,
  listRecognitionNominations,
  reviewRecognitionNomination,
  type StaffActor,
} from '@/lib/server/repositories/recognition-reviews'
import { getEventByIdAdminLive } from '@/lib/server/repositories/events-live'

const MAX_BODY_BYTES = 64 * 1024

/**
 * Server-side self-approval policy for recognition nominations.
 *
 * A staff member may not approve a nomination they created themselves. Only an
 * explicitly configured server-side policy can allow an administrator to do so
 * — a flag in the request body never can, because the body is supplied by the
 * very party being authorized.
 */
const RECOGNITION_SELF_APPROVAL_POLICY: 'never' | 'admin' =
  String(process.env.RECOGNITION_SELF_APPROVAL_POLICY || '').trim().toLowerCase() === 'admin'
    ? 'admin'
    : 'never'

function assertApiKey(request: Request) {
  const expected = process.env.FEETRACK_API_KEY
  if (!expected) {
    throw new AuthenticationError('FeeTrack integration key is not configured.')
  }
  const actual = request.headers.get('x-feetrack-api-key') || ''
  if (!timingSafeStringEqual(actual, expected)) {
    throw new AuthenticationError('Invalid FeeTrack integration key.')
  }
}

async function assertStaff(body: Record<string, unknown>): Promise<StaffActor> {
  const staff = await resolveFeeTrackStaffToken(body.staffToken)
  if (!staff?.id || !staff.role) {
    throw new AuthenticationError('FeeTrack staff session is required.')
  }
  // Reload the account so active status, role and branch scope are authoritative.
  const active = await getActiveStaffById(staff.id)
  if (!active) {
    throw new AuthorizationError('This staff account is not active.')
  }
  return {
    id: active.id,
    name: active.name || active.id,
    role: active.role,
    // Preserve explicit scope only; missing/blank scope must not become global.
    branchScope: active.branchScope ?? '',
  }
}

function normalizeBranchScope(value: string | null | undefined): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isExplicitGlobalScope(value: unknown) {
  const key = normalizeBranchScope(value as string | null | undefined)
  return key === 'all' || key === 'global' || key === 'both'
}

function branchAccessAllowed(actor: StaffActor, branch?: string | null): boolean {
  const rawScope = actor.branchScope ?? ''
  if (isExplicitGlobalScope(rawScope)) return true
  const scope = normalizeBranchScope(rawScope)
  // Missing/blank/malformed scope must never grant unrestricted access.
  if (!scope) return false
  const target = normalizeBranchScope(branch)
  // If the record has no branch label, do not grant branch-scoped actors implicit
  // access across an unknown scope.
  if (!target) return false
  return target === scope
}

/**
 * Difficulty band actually contested by this student at this event.
 *
 * The official event level is a property of the event, but the difficulty band
 * is a property of the RESULT: it is the difficulty of the category the
 * student actually contested. It is therefore read from that registered
 * result — never guessed from the event, the request body, or a club/moderate
 * default. When no such registered result exists the band stays unknown and
 * the ranking surface reports `review_required`.
 */
function resolveContestedDifficultyBand(
  event: Record<string, unknown> | null,
  skfId?: string | null,
  participantId?: string | null
): string | null {
  const results = Array.isArray(event?.results)
    ? (event!.results as Record<string, unknown>[])
    : []

  const normalisedSkf = String(skfId || '').trim().toUpperCase()
  const normalisedParticipant = String(participantId || '').trim()
  const match = results.find((result) => (
    (normalisedParticipant && String(result.participantId ?? '').trim() === normalisedParticipant)
    || (normalisedSkf && String(result.skfId ?? '').trim().toUpperCase() === normalisedSkf)
  ))
  if (!match) return null

  const numeric = Number(match.difficultyLevel)
  if (!Number.isFinite(numeric)) return null
  const bands: Record<number, string> = {
    1: 'very-easy',
    2: 'easy',
    3: 'moderate',
    4: 'difficult',
    5: 'elite',
  }
  return bands[Math.trunc(numeric)] ?? null
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text()
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    throw new ValidationError({ body: ['Recognition payload is too large.'] })
  }
  const parsed = JSON.parse(raw || '{}')
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError({ body: ['A JSON object is required.'] })
  }
  return parsed as Record<string, unknown>
}

export const POST = withRoute(
  { rateLimit: { tier: 'authed' } },
  async ({ request }) => {
    assertApiKey(request)
    const body = await readBody(request)
    const actor = await assertStaff(body)
    const action = String(body.action || '').trim()

    switch (action) {
      case 'list_nominations': {
        const status = String(body.status || 'all')
        const { nominations, available } = await listRecognitionNominations({
          status: (['pending', 'approved', 'rejected', 'withdrawn', 'all'].includes(status)
            ? status
            : 'all') as 'pending',
          eventId: body.eventId ? String(body.eventId) : undefined,
        })
        const scoped = nominations.filter((nomination) =>
          branchAccessAllowed(actor, nomination.branchName))
        return Response.json({
          success: true,
          data: { nominations: scoped, durable: available },
        })
      }

      case 'create_nomination': {
        const eventId = String(body.eventId || '').trim()
        if (!eventId) {
          throw new ValidationError({ eventId: ['An event is required for a recognition nomination.'] })
        }

        const event = await getEventByIdAdminLive(eventId).catch(() => null)
        if (event && !branchAccessAllowed(actor, String((event as { hostingBranch?: string }).hostingBranch || ''))) {
          throw new AuthorizationError('This event is outside your branch scope.')
        }

        const result = await createRecognitionNomination({
          nomination: {
            eventId,
            eventType: String(body.eventType || event?.type || 'tournament'),
            participantId: body.participantId ? String(body.participantId) : null,
            skfId: body.skfId ? String(body.skfId) : null,
            athleteName: String(body.athleteName || ''),
            branchName: body.branchName
              ? String(body.branchName)
              : (String((event as { hostingBranch?: string } | null)?.hostingBranch || '') || null),
            context: String(body.context || 'tournament'),
            category: String(body.category || 'other'),
            contextExamLevel: body.contextExamLevel ? String(body.contextExamLevel) : null,
            // The event classification and the occurrence date come from the
            // stored event, never from the request: a nomination must not be
            // able to declare its own difficulty band or invent a date for the
            // recognised performance.
            eventLevel: String((event as { level?: string } | null)?.level || '') || null,
            eventDifficultyBand: resolveContestedDifficultyBand(
              event as Record<string, unknown> | null,
              body.skfId ? String(body.skfId) : null,
              body.participantId ? String(body.participantId) : null
            ),
            recognitionKind: String(body.recognitionType || 'outstanding-performance') || null,
            occurredOn: String((event as { date?: string } | null)?.date || '') || null,
            observedTechnicalExcellence: String(body.observedTechnicalExcellence || ''),
            challengeOrExpectation: String(body.challengeOrExpectation || ''),
            reason: String(body.reason || ''),
            evidence: body.evidence,
          },
          actor,
        })

        if (result.nomination) {
          return Response.json({ success: true, data: { nomination: result.nomination } })
        }
        if (result.reason === 'duplicate_recognition') {
          return Response.json(
            {
              success: false,
              error: 'An equivalent recognition already exists for this performance.',
              code: 'duplicate_recognition',
            },
            { status: 409 }
          )
        }
        return Response.json(
          {
            success: false,
            error: 'Recognition nominations require migration 058 to be applied.',
            code: 'recognition_not_durable',
          },
          { status: 503 }
        )
      }

      case 'review_nomination': {
        const nominationId = String(body.nominationId || '').trim()
        if (!nominationId) {
          throw new ValidationError({ nominationId: ['A nomination is required.'] })
        }
        const action2 = String(body.decision || '')
        if (!['approve', 'reject', 'withdraw'].includes(action2)) {
          throw new ValidationError({ decision: ['decision must be approve, reject or withdraw.'] })
        }

        // Self-approval policy is decided SERVER-SIDE. A request body flag can never
        // authorize a staff member to approve their own nomination: the body
        // itself comes from the party being authorized, so honoring `allowSelfApproval`
        // here would make the rule client-enforced and therefore meaningless.
        const result = await reviewRecognitionNomination({
          nominationId,
          action: action2 as 'approve' | 'reject' | 'withdraw',
          reason: body.reason ? String(body.reason) : undefined,
          actor,
          allowSelfApproval:
            RECOGNITION_SELF_APPROVAL_POLICY === 'admin'
            && actor.role === 'admin',
        })

        if (!result.decision.allowed) {
          return Response.json(
            { success: false, error: result.decision.reason, code: result.decision.code },
            { status: result.decision.code === 'not_approver' || result.decision.code === 'self_approval' ? 403 : 400 }
          )
        }
        if (result.nomination) {
          return Response.json({ success: true, data: { nomination: result.nomination } })
        }
        return Response.json(
          {
            success: false,
            error: 'Recognition nominations require migration 058 to be applied.',
            code: 'recognition_not_durable',
          },
          { status: 503 }
        )
      }

      case 'withdraw_nomination': {
        const nominationId = String(body.nominationId || '').trim()
        if (!nominationId) {
          throw new ValidationError({ nominationId: ['A nomination is required.'] })
        }
        const result = await reviewRecognitionNomination({
          nominationId,
          action: 'withdraw',
          reason: body.reason ? String(body.reason) : undefined,
          actor,
        })
        if (!result.decision.allowed) {
          return Response.json(
            { success: false, error: result.decision.reason, code: result.decision.code },
            { status: 400 }
          )
        }
        return Response.json({ success: true, data: { nomination: result.nomination ?? null } })
      }

      default:
        throw new ValidationError({ action: [`Unknown recognition action: ${action || 'none'}`] })
    }
  }
)