import { canonicalDanQualification } from '@/lib/grading/qualifications'
import { z } from 'zod'
import { supabaseAdmin } from '@/lib/server/supabase'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { assertCertificateAccess, type CertificatePrincipal } from './access'
import { assertCertificateStaff, getApprovedVersion } from './templates'
import { composeCertificate, freezeComposition } from './composition'
import { CERTIFICATE_ISSUER } from './identity'
import { AppError, ExternalServiceError, NotFoundError } from '@/src/server/lib/errors'

export const issuanceInputSchema = z.object({
  enrollmentId: z.string().uuid(), templateVersionId: z.string().uuid(), attemptKey: z.string().min(1).max(250),
  issueDate: z.iso.date(),
})
export type IssuanceInput = z.infer<typeof issuanceInputSchema>
export function explicitDanGrade(value: string): string | null {
  // Recognize explicit identities only. This does not establish authority or
  // infer a Dan from a generic black belt. Existing grading approval is required.
  if (canonicalDanQualification(value)) return value
  return /^(shodan|nidan|sandan|yondan|godan|rokudan|nanadan|hachidan|kudan|judan|dan\s+(?:[1-9]|10)|(?:[1-9]|10)(?:st|nd|rd|th)?\s+dan)$/i.test(value.trim()) ? value : null
}
export async function prepareCertificateIssuance(principal: CertificatePrincipal, raw: IssuanceInput) {
  assertCertificateStaff(principal)
  const input = issuanceInputSchema.parse(raw)
  const { data: certificate, error } = await supabaseAdmin.from('certificates').select('*').eq('enrollment_id', input.enrollmentId).maybeSingle()
  if (error) throw new ExternalServiceError()
  if (!certificate) throw new NotFoundError('Certificate reservation')
  await assertCertificateAccess(principal, certificate.skf_id)
  if (certificate.status !== 'draft') throw new AppError('CERTIFICATE_NOT_DRAFT', 'Use the historical document or an audited correction/reissue workflow.', 409)
  const { data: enrollment, error: enrollmentError } = await supabaseAdmin.from('enrollments').select('*, programs(name, source_event_id)').eq('id', input.enrollmentId).single()
  if (enrollmentError || !enrollment) throw new ExternalServiceError()
  const program = Array.isArray(enrollment.programs) ? enrollment.programs[0] : enrollment.programs
  const { data: attempt, error: attemptError } = await supabaseAdmin.from('grading_attempts').select('*').eq('attempt_key', input.attemptKey).maybeSingle()
  const { data: approval, error: approvalError } = await supabaseAdmin.rpc('valid_grading_promotion_approval', { p_attempt_key: input.attemptKey })
  const approved = Array.isArray(approval) ? approval[0] : approval
  if (attemptError || approvalError) throw new ExternalServiceError('Qualification approval infrastructure is unavailable.')
  if (!attempt || attempt.skf_id !== certificate.skf_id || attempt.event_id !== program?.source_event_id
    || attempt.result_status !== 'pass' || !attempt.applied_to_qualification || attempt.needs_review
    || !approved?.approved || approved.proposed_belt !== attempt.awarded_belt) throw new AppError('QUALIFICATION_REQUIRED', 'A current approved and applied examination qualification is required.', 409)
  const danGrade = explicitDanGrade(attempt.awarded_belt || '')
  if (certificate.certificate_type === 'black_belt_exam' && !danGrade) throw new AppError('EXPLICIT_DAN_REQUIRED', 'An explicit authoritative Dan grade is required.', 409)
  const version = await getApprovedVersion(input.templateVersionId, true)
  const { data: assignment, error: assignmentError } = await supabaseAdmin.from('certificate_template_assignments')
    .select('template_id, template_version_id').eq('program_id', certificate.program_id).eq('belt_level', attempt.awarded_belt).maybeSingle()
  if (assignmentError) throw new ExternalServiceError()
  if (!assignment || assignment.template_version_id !== version.id || assignment.template_id !== version.family_id || !version.config.qualificationKeys.includes(attempt.awarded_belt)) throw new AppError('TEMPLATE_MISMATCH', 'An exact approved qualification/template assignment is required.', 409)
  const athlete = await getAthleteBySkfIdLive(certificate.skf_id)
  if (!athlete) throw new NotFoundError('Recipient')
  const fieldValues = {
    student_name: [athlete.firstName, athlete.lastName].filter(Boolean).join(' ').trim(),
    skf_id: certificate.skf_id, certificate_number: certificate.certificate_number,
    belt_level: attempt.awarded_belt, dan_grade: danGrade || '', program_name: program?.name || '',
    examination_date: attempt.exam_date, completion_date: attempt.exam_date, issue_date: input.issueDate,
    issuer_name: CERTIFICATE_ISSUER,
  }
  const snapshot = await freezeComposition({ templateVersionId: version.id, template: version.config, fieldValues,
    issuer: CERTIFICATE_ISSUER, qualification: attempt.awarded_belt, danGrade, examinationDate: attempt.exam_date, issueDate: input.issueDate })
  const png = await composeCertificate(snapshot)
  return { snapshot, png }
}
export async function finalizeCertificateIssuance(principal: CertificatePrincipal, input: IssuanceInput, reviewedHash: string) {
  const staff = assertCertificateStaff(principal)
  // Support a network retry after successful issuance without deriving a new
  // snapshot from a changed name, grade or template.
  const { data: existing, error: existingError } = await supabaseAdmin.from('certificates')
    .select('skf_id, certificate_number, status, render_hash, template_version_id, qualification_attempt_key').eq('enrollment_id', input.enrollmentId).maybeSingle()
  if (existingError) throw new ExternalServiceError()
  if (existing) {
    await assertCertificateAccess(principal, existing.skf_id)
    if (['issued','reissued'].includes(existing.status) && existing.render_hash === reviewedHash && existing.template_version_id === input.templateVersionId && existing.qualification_attempt_key === input.attemptKey) return { certificateNumber: existing.certificate_number, status: existing.status }
  }
  const { snapshot } = await prepareCertificateIssuance(staff, input)
  if (snapshot.compositionHash !== reviewedHash) throw new AppError('REVIEW_STALE', 'Certificate details changed. Review the new composition before issuance.', 409)
  const { data, error } = await supabaseAdmin.rpc('issue_certificate', {
    p_enrollment: input.enrollmentId, p_version: input.templateVersionId, p_snapshot: snapshot,
    p_actor: staff.id, p_attempt_key: input.attemptKey,
  })
  if (error) throw new AppError('ISSUANCE_REJECTED', 'Certificate issuance was rejected. Check current qualification, template assignment and scope.', 409)
  const issued = Array.isArray(data) ? data[0] : data
  return { certificateNumber: issued.certificate_number, status: issued.status }
}
