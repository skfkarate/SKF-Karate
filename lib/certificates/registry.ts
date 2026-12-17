import { certificateDocumentAvailability } from './availability'
import { certificateDisplayValues } from './evidence'
import { supabaseAdmin } from '@/lib/server/supabase'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { normalizeCertificateNumber, normalizeVerificationCode, isPublicCertificateStatus, type CertificateStatus } from './registration'
import { ExternalServiceError } from '@/src/server/lib/errors'

import { CERTIFICATE_ISSUER } from './identity'
export { CERTIFICATE_ISSUER } from './identity'
export type RegistryRecord = {
  enrollment_id: string; skf_id: string; certificate_number: string; status: CertificateStatus
  issued_at: string; issued_snapshot: Record<string, unknown> | null; render_hash: string | null
  reconstruction_snapshot?: Record<string, unknown> | null; reconstruction_hash?: string | null
  template_version_id?: string | null
}
export type PublicCertificate = {
  certificateNumber: string; status: CertificateStatus; valid: boolean
  recipientName: string | null; qualification: string | null; issueDate: string | null
  issuer: string; digitalDocument: 'available' | 'unavailable' | 'temporarily_unavailable'
}

export type PublicCertificationRecord = {
  certificateNumber: string
  qualification: string | null
  issueDate: string | null
  status: CertificateStatus
  verifyHref: string
}

/**
 * Registry-only public certification history for an approved profile.
 * Deliberately excludes artwork/storage paths, verification codes, recipient
 * addresses, snapshots and any document bytes. Valid issued/reissued records
 * only; revocation/void remain visible through the verification lookup itself.
 */
export async function listPublicCertificationsForAthlete(skfId: string): Promise<PublicCertificationRecord[]> {
  if (!skfId) return []
  try {
    const { data, error } = await supabaseAdmin.from('certificates')
      .select('certificate_number, status, issued_at, issued_snapshot, reconstruction_snapshot')
      .eq('skf_id', skfId)
      .in('status', ['issued', 'reissued'])
      .order('issued_at', { ascending: false })
      .limit(50)
    if (error) throw error
    return (data || []).map((row) => {
      const values = certificateDisplayValues(row)
      const qualification = values.belt_level
      return {
        certificateNumber: String(row.certificate_number),
        qualification: typeof qualification === 'string' ? qualification : null,
        issueDate: row.issued_at ? String(row.issued_at).slice(0, 10) : null,
        status: row.status as CertificateStatus,
        verifyHref: `/verify/c/${encodeURIComponent(String(row.certificate_number))}`,
      }
    })
  } catch {
    // A missing registry must not take an approved athlete profile offline.
    return []
  }
}

export async function findCertificate(lookup: string): Promise<RegistryRecord | null> {
  const number = normalizeCertificateNumber(lookup)
  const code = normalizeVerificationCode(lookup)
  if (!number && !code) return null
  const { data, error } = await supabaseAdmin.from('certificates')
    .select('enrollment_id, skf_id, certificate_number, status, issued_at, issued_snapshot, reconstruction_snapshot, render_hash, reconstruction_hash, template_version_id')
    .eq(number ? 'certificate_number' : 'verification_code', number || code!).maybeSingle()
  if (error) throw new ExternalServiceError('Certificate verification is unavailable.')
  return data as RegistryRecord | null
}

// Rendering availability is assessed separately. Registry verification must
// never depend on storage, artwork, fonts, or a successful document render.
export async function verifyCertificate(lookup: string): Promise<PublicCertificate | null> {
  const row = await findCertificate(lookup)
  if (!row) return null
  const valid = isPublicCertificateStatus(row.status)
  const values = certificateDisplayValues(row)
  let disclose = false
  try {
    const athlete = await getAthleteBySkfIdLive(row.skf_id)
    // Use existing explicit public-profile approval; never manufacture consent,
    // consult membership status, or fall back to a mutable recipient name.
    disclose = athlete?.isPublic === true
  } catch { /* Fail closed on recipient disclosure; retain registry validity. */ }
  return {
    certificateNumber: row.certificate_number, status: row.status, valid,
    recipientName: valid && disclose && typeof values.student_name === 'string' ? values.student_name : null,
    qualification: valid && typeof values.belt_level === 'string' ? values.belt_level : null,
    issueDate: valid ? row.issued_at : null, issuer: CERTIFICATE_ISSUER,
    digitalDocument: valid ? await certificateDocumentAvailability(row) : 'unavailable',
  }
}
