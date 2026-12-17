import { supabaseAdmin } from '@/lib/server/supabase'
import { templateVersionSchema, type FrozenSnapshot, type TemplateVersion } from './model'
import { stableJson } from './stable'
import { composeCertificate, freezeComposition } from './composition'
import { AppError, AuthorizationError, ExternalServiceError, NotFoundError } from '@/src/server/lib/errors'
import type { CertificatePrincipal } from './access'

export type ApprovedVersion = { id: string; family_id: string; config: TemplateVersion; state: string; approved_at: string; approved_by: string }
export async function getApprovedVersion(id: string, forIssuance = false): Promise<ApprovedVersion> {
  const { data, error } = await supabaseAdmin.from('certificate_template_versions').select('*').eq('id', id).maybeSingle()
  if (error) throw new ExternalServiceError('Template infrastructure is unavailable.')
  if (!data || !data.approved_at || !data.approved_by || !['approved', 'retired'].includes(data.state) || (forIssuance && data.state !== 'approved')) throw new AppError('DOCUMENT_UNAVAILABLE', 'Approved template version is unavailable.', 409)
  const config = templateVersionSchema.parse(data.config)
  if (config.purpose !== 'official') throw new AppError('SYNTHETIC_TEMPLATE', 'Synthetic artwork cannot be officially issued.', 409)
  return { ...data, config } as ApprovedVersion
}
export async function assertFrozenVersion(snapshot: FrozenSnapshot, forIssuance = false) {
  const version = await getApprovedVersion(snapshot.templateVersionId, forIssuance)
  if (stableJson(version.config) !== stableJson(snapshot.template)) throw new AppError('TEMPLATE_MISMATCH', 'Frozen template differs from the approved version.', 409)
  if (!version.config.qualificationKeys.includes(snapshot.qualification)) throw new AppError('TEMPLATE_MISMATCH', 'Template does not support the awarded qualification.', 409)
  return version
}
export function assertCertificateStaff(principal: CertificatePrincipal) {
  if (principal.kind !== 'staff' || !['admin', 'instructor'].includes(principal.role) || !principal.branchScope) throw new AuthorizationError()
  return principal
}
export async function createTemplateVersion(principal: CertificatePrincipal, input: unknown) {
  const staff = assertCertificateStaff(principal)
  const config = templateVersionSchema.parse(input)
  const { data, error } = await supabaseAdmin.rpc('create_certificate_template_version', { p_family: config.familyId, p_config: config, p_actor: staff.id })
  if (error) throw new AppError('TEMPLATE_SAVE_FAILED', 'Unable to create a new template version. Check scope and reload the version number.', 409)
  return data
}
export async function previewTemplateVersion(principal: CertificatePrincipal, versionId: string, values: Record<string, string>) {
  const staff = assertCertificateStaff(principal)
  const { data, error } = await supabaseAdmin.from('certificate_template_versions').select('*').eq('id', versionId).maybeSingle()
  if (error) throw new ExternalServiceError()
  if (!data) throw new NotFoundError('Template version')
  const { error: scopeError } = await supabaseAdmin.rpc('assert_certificate_staff', { p_actor: staff.id, p_program_id: (await supabaseAdmin.from('certificate_templates').select('program_id').eq('id', data.family_id).single()).data?.program_id || null })
  if (scopeError) throw new AuthorizationError()
  const template = templateVersionSchema.parse(data.config)
  const snapshot = await freezeComposition({ templateVersionId: data.id, template,
    fieldValues: values, issuer: 'SYNTHETIC REVIEW — NOT ISSUED', qualification: values.belt_level || 'SYNTHETIC', danGrade: null,
    examinationDate: '2000-01-01', issueDate: '2000-01-01' })
  const png = await composeCertificate(snapshot)
  return { snapshot, png }
}
export async function approveTemplateVersion(principal: CertificatePrincipal, versionId: string, values: Record<string, string>, reviewNote: string) {
  const staff = assertCertificateStaff(principal)
  const preview = await previewTemplateVersion(staff, versionId, values)
  const { error } = await supabaseAdmin.rpc('approve_certificate_template_version', { p_version: versionId, p_actor: staff.id, p_evidence: { compositionHash: preview.snapshot.compositionHash, reviewNote, rendererVersion: preview.snapshot.rendererVersion } })
  if (error) throw new AppError('TEMPLATE_APPROVAL_FAILED', 'Template approval requires authorized review.', 409)
}
