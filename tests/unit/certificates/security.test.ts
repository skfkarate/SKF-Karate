import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ query: vi.fn(), athlete: vi.fn(), session: vi.fn(), staff: vi.fn() }))
vi.mock('@/lib/server/supabase', () => ({ supabaseAdmin: { from: mocks.query } }))
vi.mock('@/lib/server/repositories/athletes-live', () => ({ getAthleteBySkfIdLive: mocks.athlete }))
vi.mock('@/lib/server/auth/portal', () => ({ getPortalSession: mocks.session }))
vi.mock('@/lib/server/auth/feetrack-token', () => ({ resolveFeeTrackStaffToken: mocks.staff }))
import { verifyCertificate } from '@/lib/certificates/registry'
import { certificatePrincipal, assertCertificateAccess } from '@/lib/certificates/access'
import { CertificateRenderer } from '@/lib/certificates/CertificateRenderer'

const row = { enrollment_id: 'enrollment', skf_id: 'SKF-1', certificate_number: 'SKF-C-010001', status: 'issued', issued_at: '2026-07-03', issued_snapshot: { version: 1, templateImageUrl: '/private/master.png', fieldValues: { student_name: 'Frozen Name', belt_level: 'Yellow' } }, verification_code: 'secret', render_hash: null }
function query(data: unknown, error: unknown = null) {
  const q = { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data, error }) }
  mocks.query.mockReturnValue(q)
  return q
}
beforeEach(() => { vi.resetAllMocks(); mocks.athlete.mockResolvedValue({ skfId: 'SKF-1', isPublic: true, status: 'discontinued', branchName: 'Herohalli' }); query(row) })
describe('read-only registry and object authorization', () => {
  it('preserves old QR identity without rendering or exposing private evidence', async () => {
    const result = await verifyCertificate('SKF-C-010001')
    expect(result).toMatchObject({ certificateNumber: 'SKF-C-010001', valid: true, recipientName: 'Frozen Name', qualification: 'Yellow', digitalDocument: 'unavailable' })
    expect(JSON.stringify(result)).not.toMatch(/secret|master.png|enrollment|SKF-1/)
  })
  it.each(['SKF-C-010016', 'SKF-D-010017'])('does not disclose draft grades or names for %s', async (certificate_number) => {
    query({ ...row, certificate_number, status: 'draft' })
    expect(await verifyCertificate(certificate_number)).toMatchObject({ certificateNumber: certificate_number, status: 'draft', valid: false, qualification: null, recipientName: null, issueDate: null })
  })
  it('honors privacy independently of membership', async () => {
    mocks.athlete.mockResolvedValue({ skfId: 'SKF-1', isPublic: false, status: 'discontinued', branchName: 'Herohalli' })
    expect((await verifyCertificate('SKF-C-010001'))?.recipientName).toBeNull()
  })
  it('reports outages separately from not found', async () => {
    query(null, { code: 'offline' }); await expect(verifyCertificate('SKF-C-010001')).rejects.toMatchObject({ statusCode: 503 })
    query(null); expect(await verifyCertificate('SKF-C-010001')).toBeNull()
  })
  it.each(['revoked', 'void'])('retains %s state without qualification disclosure', async (status) => {
    query({ ...row, status }); expect(await verifyCertificate('SKF-C-010001')).toMatchObject({ status, valid: false, qualification: null })
  })
  it('requires identity, rejects cross-student and cross-branch requests', async () => {
    await expect(certificatePrincipal(new Request('https://example.test'))).rejects.toMatchObject({ statusCode: 401 })
    await expect(assertCertificateAccess({ kind: 'student', skfId: 'SKF-2' }, 'SKF-1')).rejects.toMatchObject({ statusCode: 403 })
    await expect(assertCertificateAccess({ kind: 'staff', id: 'staff', role: 'instructor', branchScope: 'mp' }, 'SKF-1')).rejects.toMatchObject({ statusCode: 403 })
  })
  it('permits owners and scoped staff, fails closed on blank scope and wrong role', async () => {
    await expect(assertCertificateAccess({ kind: 'student', skfId: 'SKF-1' }, 'SKF-1')).resolves.toBeUndefined()
    await expect(assertCertificateAccess({ kind: 'staff', id: 'staff', role: 'instructor', branchScope: 'hero' }, 'SKF-1')).resolves.toBeUndefined()
    await expect(assertCertificateAccess({ kind: 'staff', id: 'staff', role: 'admin', branchScope: '' }, 'SKF-1')).rejects.toMatchObject({ statusCode: 403 })
    await expect(assertCertificateAccess({ kind: 'staff', id: 'staff', role: 'fee_viewer', branchScope: 'all' }, 'SKF-1')).rejects.toMatchObject({ statusCode: 403 })
  })
  it('document GET never inserts or finalizes and rejects generic legacy artwork', async () => {
    await expect(new CertificateRenderer().getData('enrollment', { kind: 'student', skfId: 'SKF-1' })).rejects.toMatchObject({ code: 'DOCUMENT_UNAVAILABLE' })
    // Query mock intentionally implements read operations only: any write fails.
  })
})
