import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  staff: vi.fn(),
  athlete: vi.fn(),
  from: vi.fn(() => { throw new Error('database must not be touched before authorization') }),
  rpc: vi.fn(() => { throw new Error('database must not be touched before authorization') }),
}))

vi.mock('@/lib/server/auth/portal', () => ({ getPortalSession: mocks.session }))
vi.mock('@/lib/server/auth/feetrack-token', () => ({ resolveFeeTrackStaffToken: mocks.staff }))
vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: mocks.athlete,
  getAllAthletesLive: vi.fn(async () => []),
}))
vi.mock('@/lib/server/supabase', () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc, storage: {} },
  isSupabaseReady: () => false,
}))
vi.mock('@/lib/server/feature-flags', () => ({
  isCertificatesEnabled: () => true,
  disabledResponse: () => Response.json({ error: 'disabled' }, { status: 503 }),
}))

import { POST } from '@/app/api/certificates/manage/route'
import { POST as uploadAsset } from '@/app/api/certificates/manage/assets/route'
import { POST as signAssetUpload } from '@/app/api/certificates/manage/assets/sign/route'
import { POST as finalizeAssetUpload } from '@/app/api/certificates/manage/assets/finalize/route'

const ENROLLMENT = '00000000-0000-4000-8000-000000000001'
const VERSION = '00000000-0000-4000-8000-000000000002'
const PROGRAM = '00000000-0000-4000-8000-000000000003'

const actionBodies: Array<Record<string, unknown>> = [
  { action: 'reserve_event', eventId: 'event-1', selectedSkfIds: ['SKF00AA001'], allocationApproved: true },
  { action: 'list_event', eventId: 'event-1' },
  { action: 'list_exams' },
  { action: 'list_register' },
  { action: 'list_issuance_queue' },
  { action: 'issuance_context', enrollmentId: ENROLLMENT },
  { action: 'list_historical' },
  { action: 'reconstruct_historical', enrollmentId: ENROLLMENT, templateVersionId: VERSION, reason: 'Reviewed original register evidence' },
  { action: 'list_programs' },
  { action: 'list_templates' },
  { action: 'create_template_family', programId: PROGRAM, name: 'SYNTHETIC FAMILY' },
  { action: 'template_asset', versionId: VERSION },
  { action: 'create_template_version', config: {} },
  { action: 'preview_template_version', versionId: VERSION, sample: {} },
  { action: 'approve_template_version', versionId: VERSION, sample: {}, reviewNote: 'Synthetic local review only' },
  { action: 'assign_template_version', programId: PROGRAM, beltLevel: 'Shodan', templateVersionId: VERSION },
  { action: 'review_issuance', input: { enrollmentId: ENROLLMENT, templateVersionId: VERSION, attemptKey: 'attempt-1', issueDate: '2026-01-01' } },
  { action: 'finalize_issuance', input: { enrollmentId: ENROLLMENT, templateVersionId: VERSION, attemptKey: 'attempt-1', issueDate: '2026-01-01' }, reviewedHash: 'a'.repeat(64) },
  { action: 'change_status', enrollmentId: ENROLLMENT, status: 'revoked', reason: 'Synthetic local review' },
  { action: 'list_audit' },
]

function request(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return POST(new Request('https://www.skfkarate.org/api/certificates/manage', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.0.${Math.floor(Math.random() * 200) + 1}`, ...headers },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.session.mockReturnValue(null)
  mocks.staff.mockResolvedValue(null)
  mocks.athlete.mockResolvedValue({ skfId: 'SKF00AA001', admissionPending: false, isPublic: true, branchName: 'Herohalli' })
  mocks.from.mockImplementation(() => { throw new Error('database must not be touched before authorization') })
  mocks.rpc.mockImplementation(() => { throw new Error('database must not be touched before authorization') })
})

describe('certificate management authorization', () => {
  it('rejects browser-supplied registration prefix or category overrides', async () => {
    for (const extra of [{ prefix: 'SKF-D' }, { certificateCategory: 'D' }, { certificateType: 'black_belt_exam' }]) {
      const response = await request({ action: 'reserve_event', eventId: 'event-1', selectedSkfIds: ['SKF00AA001'], allocationApproved: true, ...extra })
      expect(response.status).toBe(400)
    }
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
  it.each(actionBodies.map((body) => [body.action, body] as const))(
    'rejects anonymous %s before any database access',
    async (_action, body) => {
      const response = await request(body)
      expect(response.status).toBe(401)
      expect(mocks.from).not.toHaveBeenCalled()
      expect(mocks.rpc).not.toHaveBeenCalled()
    }
  )

  it.each(actionBodies.map((body) => [body.action, body] as const))(
    'rejects certificate-owner athlete sessions from staff action %s',
    async (_action, body) => {
      mocks.session.mockReturnValue({ skfId: 'SKF00AA001' })
      const response = await request(body)
      expect(response.status).toBe(403)
      expect(mocks.from).not.toHaveBeenCalled()
      expect(mocks.rpc).not.toHaveBeenCalled()
    }
  )

  it('rejects a fee-viewer staff token from every management action', async () => {
    mocks.staff.mockResolvedValue({ id: 'viewer', role: 'fee_viewer', branchScope: 'all' })
    for (const body of actionBodies) {
      const response = await request(body, { authorization: 'Bearer viewer-token' })
      expect(response.status, String(body.action)).toBe(403)
    }
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('rejects blank branch scope even for an admin token', async () => {
    mocks.staff.mockResolvedValue({ id: 'admin', role: 'admin', branchScope: '' })
    const response = await request(actionBodies[3], { authorization: 'Bearer admin-token' })
    expect(response.status).toBe(403)
  })

  it('rejects student sessions and anonymous callers from template asset upload', async () => {
    for (const session of [null, { skfId: 'SKF00AA001' }]) {
      mocks.session.mockReturnValue(session)
      const form = new FormData()
      form.set('familyId', PROGRAM)
      form.set('kind', 'artwork')
      form.set('file', new File([Buffer.from('not-an-image')], 'master.png', { type: 'image/png' }))
      const response = await uploadAsset(new Request('https://www.skfkarate.org/api/certificates/manage/assets', { method: 'POST', body: form }))
      expect(response.status, session ? 'student' : 'anonymous').toBe(session ? 403 : 401)
    }
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('rejects student sessions and anonymous callers from direct-upload authorization', async () => {
    for (const session of [null, { skfId: 'SKF00AA001' }]) {
      mocks.session.mockReturnValue(session)
      const response = await signAssetUpload(new Request('https://www.skfkarate.org/api/certificates/manage/assets/sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ familyId: PROGRAM, kind: 'artwork', bytes: 1024, contentType: 'image/png' }),
      }))
      expect(response.status, session ? 'student' : 'anonymous').toBe(session ? 403 : 401)
    }
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('rejects student sessions and anonymous callers from direct-upload finalization', async () => {
    for (const session of [null, { skfId: 'SKF00AA001' }]) {
      mocks.session.mockReturnValue(session)
      const response = await finalizeAssetUpload(new Request('https://www.skfkarate.org/api/certificates/manage/assets/finalize', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: 'not-a-real-ticket' }),
      }))
      expect(response.status, session ? 'student' : 'anonymous').toBe(session ? 403 : 401)
    }
    expect(mocks.from).not.toHaveBeenCalled()
  })
})
