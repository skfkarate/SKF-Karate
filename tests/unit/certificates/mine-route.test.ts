import { describe, expect, it, vi, beforeEach } from 'vitest'
const mocks = vi.hoisted(() => ({ session: vi.fn(), athlete: vi.fn(), query: vi.fn(), eq: vi.fn() }))
vi.mock('@/lib/server/auth/portal', () => ({ getPortalSession: mocks.session }))
vi.mock('@/lib/server/repositories/athletes-live', () => ({ getAthleteBySkfIdLive: mocks.athlete }))
vi.mock('@/lib/server/supabase', () => ({ supabaseAdmin: { from: mocks.query } }))
vi.mock('@/lib/server/feature-flags', () => ({ isCertificatesEnabled: () => true, disabledResponse: () => new Response('disabled', { status: 503 }) }))
vi.mock('@/lib/certificates/availability', () => ({ certificateDocumentAvailability: vi.fn(async () => 'available') }))
vi.mock('@/src/server/lib/rate-limit', () => ({ applyRateLimit: async () => ({ allowed: true, headers: {} }) }))
vi.mock('@/src/server/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/src/server/lib/monitoring', () => ({ captureError: vi.fn() }))
import { GET } from '@/app/api/certificates/mine/route'

const ownCertificate = {
  enrollment_id: 'e1', skf_id: 'SKF-1', certificate_number: 'SKF-C-010001', certificate_type: 'qualification',
  status: 'issued', issued_at: '2026-01-01', issued_snapshot: { fieldValues: { student_name: 'A', belt_level: 'Yellow' } },
  render_hash: 'h', programs: { name: 'Prog' },
}

describe('my certificates route', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.eq.mockReturnThis()
    mocks.query.mockImplementation(() => ({
      select: vi.fn().mockReturnThis(),
      eq: mocks.eq,
      order: vi.fn().mockResolvedValue({ data: [ownCertificate], error: null }),
    }))
  })

  it('rejects missing session', async () => {
    mocks.session.mockReturnValue(null)
    const res = await GET(new Request('https://x.test/api/certificates/mine'))
    expect(res.status).toBe(401)
  })

  it('returns only own certificates for discontinued owner', async () => {
    mocks.session.mockReturnValue({ skfId: 'SKF-1' })
    mocks.athlete.mockResolvedValue({ skfId: 'SKF-1', status: 'discontinued', admissionPending: false })
    const res = await GET(new Request('https://x.test/api/certificates/mine'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.certificates[0].certificateNumber).toBe('SKF-C-010001')
    expect(body.data.certificates[0].canViewDocument).toBe(true)
  })

  it('keeps a former-student session isolated to its own identity', async () => {
    mocks.session.mockReturnValue({ skfId: 'skf-1' })
    mocks.athlete.mockResolvedValue({ skfId: 'SKF-1', status: 'former', admissionPending: false })
    // A caller cannot select another student through query parameters.
    const res = await GET(new Request('https://x.test/api/certificates/mine?skfId=SKF-2&skf_id=SKF-2&owner=SKF-2'))
    expect(res.status).toBe(200)
    expect(mocks.eq).toHaveBeenCalledWith('skf_id', 'SKF-1')
    expect(mocks.eq).not.toHaveBeenCalledWith('skf_id', 'SKF-2')
  })

  it('rejects pending identity', async () => {
    mocks.session.mockReturnValue({ skfId: 'SKF-1' })
    mocks.athlete.mockResolvedValue({ skfId: 'SKF-1', status: 'discontinued', admissionPending: true })
    const res = await GET(new Request('https://x.test/api/certificates/mine'))
    expect(res.status).toBe(401)
  })
})
