import { getPortalSession } from '@/lib/server/auth/portal'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { supabaseAdmin } from '@/lib/server/supabase'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import { certificateDocumentAvailability } from '@/lib/certificates/availability'
import { certificateDisplaySnapshot, certificateDisplayValues, certificateRenderEvidence } from '@/lib/certificates/evidence'
import { normalizeCertificateNumber, type CertificateStatus } from '@/lib/certificates/registration'
import { permanentCertificateUrl } from '@/lib/certificates/qr'
import { AuthenticationError, ExternalServiceError } from '@/src/server/lib/errors'
import { ok } from '@/src/server/lib/response'
import { withRoute } from '@/src/server/lib/route'

type Row = {
  enrollment_id: string
  skf_id: string
  certificate_number: string
  certificate_type: string
  status: CertificateStatus
  issued_at: string | null
  issued_snapshot: Record<string, unknown> | null
  reconstruction_snapshot: Record<string, unknown> | null
  render_hash: string | null
  reconstruction_hash: string | null
  template_version_id: string | null
  programs: { name?: string | null; type?: string | null } | { name?: string | null; type?: string | null }[] | null
}

export const GET = withRoute({
  // Authenticated owner listing, not a public lookup. The tight
  // certificateLookup tier is for unauthenticated verification and would
  // throttle ordinary portal use (including Strict Mode's double mount).
  rateLimit: { tier: 'authed' },
  cacheControl: 'private, no-store',
}, async ({ request }) => {
  if (!isCertificatesEnabled()) return disabledResponse('Certificates', 503)
  const session = getPortalSession(request)
  if (!session?.skfId) throw new AuthenticationError()
  const athlete = await getAthleteBySkfIdLive(session.skfId)
  const status = String(athlete?.status || '').trim().toLowerCase()
  if (!athlete || !['active', 'discontinued', 'inactive', 'former'].includes(status) || athlete.admissionPending) throw new AuthenticationError()
  const skfId = athlete.skfId.trim().toUpperCase()

  const { data, error } = await supabaseAdmin
    .from('certificates')
    .select('enrollment_id, skf_id, certificate_number, certificate_type, status, issued_at, issued_snapshot, reconstruction_snapshot, render_hash, reconstruction_hash, template_version_id, programs(name, type)')
    .eq('skf_id', skfId)
    .order('issued_at', { ascending: false })
  if (error) throw new ExternalServiceError('Certificates are unavailable.')

  const certificates = [] as Array<Record<string, unknown>>
  for (const row of (data || []) as Row[]) {
    const number = normalizeCertificateNumber(row.certificate_number)
    if (!number) continue
    const snapshot = certificateDisplaySnapshot(row) as {
      fieldValues?: Record<string, unknown>
      qualification?: string
      examinationDate?: string
      issueDate?: string
    }
    const values = certificateDisplayValues(row)
    const program = Array.isArray(row.programs) ? row.programs[0] : row.programs
    const evidence = certificateRenderEvidence(row)
    const availability = await certificateDocumentAvailability({
      enrollment_id: row.enrollment_id,
      skf_id: row.skf_id,
      certificate_number: number,
      status: row.status,
      issued_at: row.issued_at || '',
      issued_snapshot: row.issued_snapshot,
      reconstruction_snapshot: row.reconstruction_snapshot,
      render_hash: row.render_hash,
      reconstruction_hash: row.reconstruction_hash,
      template_version_id: row.template_version_id,
    })
    const reconstructed = evidence.reconstructed ? evidence.snapshot : null
    certificates.push({
      enrollmentId: row.enrollment_id,
      certificateNumber: number,
      certificateType: row.certificate_type,
      status: row.status,
      qualification: (typeof values.belt_level === 'string' && values.belt_level) || (typeof snapshot.qualification === 'string' ? snapshot.qualification : null) || reconstructed?.qualification || null,
      programName: (typeof values.program_name === 'string' && values.program_name) || program?.name || (typeof reconstructed?.fieldValues.program_name === 'string' ? reconstructed.fieldValues.program_name : null) || 'SKF Program',
      examinationDate: (typeof values.examination_date === 'string' && values.examination_date) || snapshot.examinationDate || reconstructed?.examinationDate || null,
      issueDate: (typeof values.issue_date === 'string' && values.issue_date) || row.issued_at?.slice(0, 10) || reconstructed?.issueDate || null,
      verifyUrl: permanentCertificateUrl(number),
      digitalDocument: availability,
      canViewDocument: availability === 'available' && ['issued', 'reissued'].includes(row.status),
    })
  }

  return ok({ certificates })
})
