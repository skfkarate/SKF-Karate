import { applyRateLimitForKey } from '@/src/server/lib/rate-limit'
import type { CertificateStatus } from './registration'
import { isPublicCertificateStatus } from './registration'
import { supabaseAdmin } from '@/lib/server/supabase'
import { assertCertificateAccess, type CertificatePrincipal } from './access'
import { assertFrozenVersion } from './templates'
import { composeCertificate } from './composition'
import { certificateRenderEvidence } from './evidence'
import { permanentCertificateUrl } from './qr'
import { AppError, ExternalServiceError, NotFoundError, RateLimitError } from '@/src/server/lib/errors'

// Client contract contains only composed output and document metadata.
export interface CertificateData {
  enrollmentId: string; skfId: string; certificateNumber: string; certificateType: string
  status: CertificateStatus; issuedAt: string; studentName: string; programName: string
  beltLevel: string | null; completionDate: string; issuerName: string; verifyUrl: string
  composedImageUrl: string; widthMm: number; heightMm: number; pixelWidth: number; pixelHeight: number
}
export class CertificateRenderer {
  private async load(enrollmentId: string, principal: CertificatePrincipal) {
    const { data, error } = await supabaseAdmin.from('certificates')
      .select('enrollment_id, skf_id, status, issued_snapshot, reconstruction_snapshot, render_hash, reconstruction_hash, certificate_number, issued_at, certificate_type, template_version_id')
      .eq('enrollment_id', enrollmentId).maybeSingle()
    if (error) throw new ExternalServiceError()
    if (!data) throw new NotFoundError('Certificate')
    await assertCertificateAccess(principal, data.skf_id)
    if (!isPublicCertificateStatus(data.status)) throw new AppError('CERTIFICATE_NOT_ISSUED', 'Certificate is not issued or is no longer valid.', 409)
    const evidence = certificateRenderEvidence(data)
    const snapshot = evidence.snapshot
    if (snapshot?.version !== 2 || !evidence.templateVersionId || !evidence.hash) throw new AppError('DOCUMENT_UNAVAILABLE', 'The approved digital document is not yet available.', 409)
    if (snapshot.templateVersionId !== evidence.templateVersionId || snapshot.compositionHash !== evidence.hash
      || snapshot.fieldValues.certificate_number !== data.certificate_number || snapshot.fieldValues.skf_id !== data.skf_id) throw new AppError('DOCUMENT_INTEGRITY', 'Certificate evidence does not match its registration.', 409)
    await assertFrozenVersion(snapshot)
    const values = snapshot.fieldValues, template = snapshot.template
    const metadata: CertificateData = {
      enrollmentId: data.enrollment_id, skfId: data.skf_id, certificateNumber: data.certificate_number,
      certificateType: data.certificate_type, status: data.status, issuedAt: data.issued_at,
      studentName: values.student_name, programName: values.program_name, beltLevel: snapshot.qualification,
      completionDate: snapshot.examinationDate, issuerName: snapshot.issuer,
      verifyUrl: permanentCertificateUrl(data.certificate_number),
      composedImageUrl: `/api/certificates/${encodeURIComponent(data.enrollment_id)}/png`,
      widthMm: template.widthMm, heightMm: template.heightMm, pixelWidth: template.pixelWidth, pixelHeight: template.pixelHeight,
    }
    return { metadata, snapshot }
  }
  async getData(enrollmentId: string, principal: CertificatePrincipal): Promise<CertificateData> {
    return (await this.load(enrollmentId, principal)).metadata
  }
  async getDocument(enrollmentId: string, principal: CertificatePrincipal) {
    const { metadata, snapshot } = await this.load(enrollmentId, principal)
    const rate = await applyRateLimitForKey('certificateRender', `document:${principal.kind}:${principal.kind === 'student' ? principal.skfId : principal.id}`)
    if (!rate.allowed) throw new RateLimitError(rate.headers)
    return { data: metadata, png: await composeCertificate(snapshot) }
  }
}
