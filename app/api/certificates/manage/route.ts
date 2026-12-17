import { applyRateLimitForKey } from '@/src/server/lib/rate-limit'
import { z } from 'zod'

import { getEventByIdAdminLive, getAllEventsAdminLive } from '@/lib/server/repositories/events-live'
import { getAthleteBySkfIdLive } from '@/lib/server/repositories/athletes-live'
import { prepareEventCertificates, listEventCertificates } from '@/lib/certificates/CertificateWorkflow'
import { canAccessBranch } from '@/lib/server/auth/branch-scope'
import { certificatePrincipal, assertCertificateAccess } from '@/lib/certificates/access'
import {
  assertCertificateStaff,
  createTemplateVersion,
  previewTemplateVersion,
  approveTemplateVersion,
  getApprovedVersion,
} from '@/lib/certificates/templates'
import { issuanceInputSchema, prepareCertificateIssuance, finalizeCertificateIssuance } from '@/lib/certificates/issuance'
import { freezeComposition, composeCertificate } from '@/lib/certificates/composition'
import { certificateDisplaySnapshot } from '@/lib/certificates/evidence'
import { templateVersionSchema } from '@/lib/certificates/model'
import { privateBucket } from '@/lib/certificates/assets'
import { markedCertificatePreview } from '@/lib/certificates/preview'
import { CERTIFICATE_ISSUER } from '@/lib/certificates/identity'
import { supabaseAdmin } from '@/lib/server/supabase'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import { AppError, AuthorizationError, ExternalServiceError, NotFoundError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'

const sample = z.record(z.string().max(100), z.string().max(600))
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('reserve_event'), eventId: z.string().min(1).max(150), selectedSkfIds: z.array(z.string().min(1).max(80)).min(1).max(200), allocationApproved: z.literal(true) }).strict(),
  z.object({ action: z.literal('list_event'), eventId: z.string().min(1).max(150) }).strict(),
  z.object({ action: z.literal('list_exams') }).strict(),
  z.object({ action: z.literal('list_register'), query: z.string().max(120).optional(), status: z.string().max(40).optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ action: z.literal('list_issuance_queue'), limit: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ action: z.literal('issuance_context'), enrollmentId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('list_historical'), limit: z.number().int().min(1).max(200).optional() }).strict(),
  z.object({ action: z.literal('reconstruct_historical'), enrollmentId: z.string().uuid(), templateVersionId: z.string().uuid(), reason: z.string().min(10).max(1000) }).strict(),
  z.object({ action: z.literal('list_programs') }).strict(),
  z.object({ action: z.literal('list_templates') }).strict(),
  z.object({ action: z.literal('create_template_family'), programId: z.string().uuid(), name: z.string().min(2).max(120) }).strict(),
  z.object({ action: z.literal('template_asset'), versionId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('create_template_version'), config: z.unknown() }).strict(),
  z.object({ action: z.literal('preview_template_version'), versionId: z.string().uuid(), sample }).strict(),
  z.object({ action: z.literal('approve_template_version'), versionId: z.string().uuid(), sample, reviewNote: z.string().min(10).max(1000) }).strict(),
  z.object({ action: z.literal('assign_template_version'), programId: z.string().uuid(), beltLevel: z.string().min(1).max(120), templateVersionId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('review_issuance'), input: issuanceInputSchema }).strict(),
  z.object({ action: z.literal('finalize_issuance'), input: issuanceInputSchema, reviewedHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  z.object({ action: z.literal('change_status'), enrollmentId: z.string().uuid(), status: z.enum(['revoked', 'void', 'superseded']), reason: z.string().min(5).max(1000), replacementEnrollmentId: z.string().uuid().optional() }).strict(),
  z.object({ action: z.literal('list_audit'), enrollmentId: z.string().uuid().optional(), limit: z.number().int().min(1).max(200).optional() }).strict(),
])

type Row = Record<string, unknown>

async function assertProgramScope(principal: { id: string }, programId: string | null) {
  const { error } = await supabaseAdmin.rpc('assert_certificate_staff', { p_actor: principal.id, p_program_id: programId })
  if (error) throw new AuthorizationError()
}

async function filterCertificatesForScope(principal: Awaited<ReturnType<typeof certificatePrincipal>>, rows: Row[]) {
  const allowed: Row[] = []
  for (const row of rows) {
    try {
      await assertCertificateAccess(principal, String(row.skf_id || ''))
      allowed.push(row)
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 403) continue
      throw error
    }
  }
  return allowed
}

function eventBranch(event: object): string | null {
  return 'hostingBranch' in event ? (event as { hostingBranch?: string | null }).hostingBranch || null : null
}

function eventCertificateSnapshot(row: Row) {
  return certificateDisplaySnapshot({
    issued_snapshot: row.issued_snapshot,
    reconstruction_snapshot: row.reconstruction_snapshot,
  }) as { fieldValues?: Record<string, unknown> }
}

export const POST = withRoute({ bodySchema: schema, maxBodyBytes: 1024 * 1024, rateLimit: { tier: 'write' }, cacheControl: 'private, no-store' }, async ({ request, body }) => {
  if (!isCertificatesEnabled()) return disabledResponse('Certificates', 503)
  const principal = assertCertificateStaff(await certificatePrincipal(request))

  if (['preview_template_version', 'approve_template_version', 'review_issuance', 'finalize_issuance', 'reconstruct_historical'].includes(body.action)) {
    const rate = await applyRateLimitForKey('certificateRender', `manage:${principal.id}`)
    if (!rate.allowed) throw new AppError('RATE_LIMITED', 'Too many document rendering requests. Please retry shortly.', 429)
  }
  switch (body.action) {
    case 'reserve_event':
    case 'list_event': {
      const event = await getEventByIdAdminLive(body.eventId)
      if (!event) throw new NotFoundError('Examination')
      if (!canAccessBranch(principal.branchScope, eventBranch(event))) throw new AuthorizationError()
      const summary = body.action === 'reserve_event'
        ? await prepareEventCertificates(event, body.selectedSkfIds, principal, body.allocationApproved)
        : await listEventCertificates(event, principal)
      return Response.json({ data: summary })
    }

    case 'list_exams': {
      const events = await getAllEventsAdminLive()
      const exams = events
        .filter((event) => {
          const type = String(event.type || '').toLowerCase()
          const name = String(event.name || '').toLowerCase()
          return canAccessBranch(principal.branchScope, eventBranch(event))
            && (['grading', 'examination', 'belt_exam'].includes(type) || /exam|grading|belt/.test(name))
        })
        .slice(0, 100)
        .map((event) => ({
          id: event.id,
          name: event.name,
          type: event.type,
          date: event.date,
          hostingBranch: eventBranch(event),
          participants: (event.participants || [])
            .filter((participant) => participant.skfId &&
              !('registrationWithdrawn' in participant && participant.registrationWithdrawn) &&
              !('withdrawn' in participant && participant.withdrawn) &&
              !('registrationStatus' in participant && participant.registrationStatus === 'withdrawn'))
            .map((participant) => ({
              skfId: String(participant.skfId || '').toUpperCase(),
              athleteName: participant.athleteName || participant.skfId,
              branchName: participant.branchName || eventBranch(event),
            })),
        }))
      if (exams.length) {
        const { data: classifications, error: categoryError } = await supabaseAdmin.from('events').select('id,certificate_category').in('id', exams.map(event => event.id))
        if (categoryError) throw new ExternalServiceError()
        return Response.json({ data: { exams: exams.map(event => {
          const stored = classifications?.find(row => row.id === event.id)?.certificate_category
          const category = stored || (/\b(black[ -]+belt|dan)\b/i.test(`${event.name} ${event.type}`) ? 'D' : 'C')
          return { ...event, registrationCategory: category }
        }) } })
      }
      return Response.json({ data: { exams } })
    }

    case 'list_register': {
      const q = (body.query || '').trim()
      const safeQ = q.replace(/[%_,]/g, '')
      let nameMatchedSkfIds: string[] = []
      if (safeQ.length >= 2) {
        // The register shows student names from the frozen snapshot, which is
        // not searchable through PostgREST. Resolve name matches to identities
        // first, then search certificate numbers and those identities together.
        const { data: named } = await supabaseAdmin.from('athletes')
          .select('skf_id')
          .or(`first_name.ilike.%${safeQ}%,last_name.ilike.%${safeQ}%,skf_id.ilike.%${safeQ}%`)
          .limit(200)
        nameMatchedSkfIds = (named || []).map((entry) => String(entry.skf_id || '').toUpperCase()).filter(Boolean)
      }
      let req = supabaseAdmin.from('certificates')
        .select('enrollment_id,skf_id,certificate_number,certificate_type,status,issued_at,prepared_at,template_version_id,render_hash,reconstruction_snapshot,reconstruction_hash,issued_snapshot,programs(name)')
        .order('certificate_number', { ascending: false })
        .limit(body.limit || 100)
      if (body.status) req = req.eq('status', body.status)
      if (safeQ) {
        const search = [`certificate_number.ilike.%${safeQ}%`, `skf_id.ilike.%${safeQ}%`, ...nameMatchedSkfIds.map((id) => `skf_id.eq.${id}`)]
        req = req.or(search.join(','))
      }
      const { data, error } = await req
      if (error) throw new ExternalServiceError()
      const rows = await filterCertificatesForScope(principal, (data || []) as Row[])
      return Response.json({
        data: {
          items: rows.map((row) => {
            const snap = eventCertificateSnapshot(row)
            const values = (snap.fieldValues && typeof snap.fieldValues === 'object') ? snap.fieldValues : {}
            const program = Array.isArray(row.programs) ? row.programs[0] as { name?: string } | undefined : row.programs as { name?: string } | null
            return {
              enrollmentId: String(row.enrollment_id),
              skfId: String(row.skf_id),
              certificateNumber: String(row.certificate_number),
              certificateType: String(row.certificate_type),
              status: String(row.status),
              issuedAt: (row.issued_at as string | null) || null,
              programName: program?.name || (typeof values.program_name === 'string' ? values.program_name : null),
              qualification: typeof values.belt_level === 'string' ? values.belt_level : null,
              studentName: typeof values.student_name === 'string' ? values.student_name : null,
              hasApprovedDigital: Boolean((row.render_hash || row.reconstruction_hash) && (row.template_version_id || row.reconstruction_snapshot)),
            }
          }),
        },
      })
    }

    case 'list_issuance_queue': {
      const { data, error } = await supabaseAdmin.from('certificates')
        .select('enrollment_id,skf_id,certificate_number,certificate_type,status,issued_at,prepared_at,issued_snapshot,programs(name,source_event_id)')
        .eq('status', 'draft')
        .order('prepared_at', { ascending: false })
        .limit(body.limit || 100)
      if (error) throw new ExternalServiceError()
      const rows = await filterCertificatesForScope(principal, (data || []) as Row[])
      return Response.json({
        data: {
          items: rows.map((row) => {
            const snap = eventCertificateSnapshot(row)
            const values = (snap.fieldValues && typeof snap.fieldValues === 'object') ? snap.fieldValues : {}
            const program = Array.isArray(row.programs) ? row.programs[0] as { name?: string; source_event_id?: string } | undefined : row.programs as { name?: string; source_event_id?: string } | null
            return {
              enrollmentId: String(row.enrollment_id),
              skfId: String(row.skf_id),
              certificateNumber: String(row.certificate_number),
              certificateType: String(row.certificate_type),
              programName: program?.name || (typeof values.program_name === 'string' ? values.program_name : null),
              eventId: program?.source_event_id || null,
              preparedAt: (row.prepared_at as string | null) || null,
            }
          }),
        },
      })
    }

    case 'issuance_context': {
      const { data: certificate, error } = await supabaseAdmin.from('certificates')
        .select('enrollment_id,skf_id,program_id,status,certificate_type,certificate_number')
        .eq('enrollment_id', body.enrollmentId)
        .maybeSingle()
      if (error) throw new ExternalServiceError()
      if (!certificate) throw new NotFoundError('Certificate reservation')
      if (certificate.status !== 'draft') throw new AppError('CERTIFICATE_NOT_DRAFT', 'Only a draft reservation can be prepared for issuance.', 409)
      await assertCertificateAccess(principal, certificate.skf_id)
      await assertProgramScope(principal, certificate.program_id)

      const { data: program } = await supabaseAdmin.from('programs').select('id,name,source_event_id').eq('id', certificate.program_id).maybeSingle()
      const { data: attempts, error: attemptError } = await supabaseAdmin.from('grading_attempts')
        .select('attempt_key,awarded_belt,exam_date,result_status,applied_to_qualification,needs_review')
        .eq('skf_id', certificate.skf_id)
        .eq('event_id', program?.source_event_id || '')
        .eq('result_status', 'pass')
        .eq('applied_to_qualification', true)
        .order('exam_date', { ascending: false })
      if (attemptError) throw new ExternalServiceError()
      const { data: assignments, error: assignmentError } = await supabaseAdmin.from('certificate_template_assignments')
        .select('belt_level,template_id,template_version_id')
        .eq('program_id', certificate.program_id)
      if (assignmentError) throw new ExternalServiceError()
      const versionIds = (assignments || []).map((assignment) => assignment.template_version_id).filter(Boolean) as string[]
      const { data: versions, error: versionError } = versionIds.length
        ? await supabaseAdmin.from('certificate_template_versions').select('id,family_id,version,state,config').in('id', versionIds)
        : { data: [], error: null }
      if (versionError) throw new ExternalServiceError()
      const usableVersions = (versions || []).filter((version) => version.state === 'approved' && version.config?.purpose === 'official')
      return Response.json({
        data: {
          certificate: {
            enrollmentId: certificate.enrollment_id,
            skfId: certificate.skf_id,
            certificateNumber: certificate.certificate_number,
            certificateType: certificate.certificate_type,
            programId: certificate.program_id,
            programName: program?.name || null,
            eventId: program?.source_event_id || null,
          },
          attempts: (attempts || []).filter((attempt) => !attempt.needs_review),
          assignments: (assignments || []).filter((assignment) => usableVersions.some((version) => version.id === assignment.template_version_id)),
        },
      })
    }

    case 'list_historical': {
      const { data, error } = await supabaseAdmin.from('certificates')
        .select('enrollment_id,skf_id,certificate_number,certificate_type,status,issued_at,issued_snapshot,reconstruction_snapshot,template_version_id,render_hash,reconstruction_hash,programs(name)')
        .in('status', ['issued', 'reissued'])
        .is('reconstruction_snapshot', null)
        .or('render_hash.is.null,template_version_id.is.null')
        .order('issued_at', { ascending: false })
        .limit(body.limit || 100)
      if (error) throw new ExternalServiceError()
      const rows = await filterCertificatesForScope(principal, (data || []) as Row[])
      return Response.json({
        data: {
          items: rows.map((row) => {
            const snap = eventCertificateSnapshot(row)
            const values = (snap.fieldValues && typeof snap.fieldValues === 'object') ? snap.fieldValues : {}
            const program = Array.isArray(row.programs) ? row.programs[0] as { name?: string } | undefined : row.programs as { name?: string } | null
            const reconstruction = (row.reconstruction_snapshot && typeof row.reconstruction_snapshot === 'object')
              ? row.reconstruction_snapshot as { fieldValues?: Record<string, unknown>; qualification?: string }
              : null
            const reconstructionValues = (reconstruction?.fieldValues && typeof reconstruction.fieldValues === 'object') ? reconstruction.fieldValues : {}
            return {
              enrollmentId: String(row.enrollment_id),
              skfId: String(row.skf_id),
              certificateNumber: String(row.certificate_number),
              certificateType: String(row.certificate_type),
              status: String(row.status),
              issuedAt: (row.issued_at as string | null) || null,
              qualification: typeof values.belt_level === 'string' ? values.belt_level : (typeof reconstructionValues.belt_level === 'string' ? reconstructionValues.belt_level : (typeof reconstruction?.qualification === 'string' ? reconstruction.qualification : null)),
              studentName: typeof values.student_name === 'string' ? values.student_name : (typeof reconstructionValues.student_name === 'string' ? reconstructionValues.student_name : null),
              programName: program?.name || null,
              missingSnapshot: !row.issued_snapshot || Object.keys(snap).length === 0,
              missingTemplate: !row.template_version_id,
              missingRender: !row.render_hash,
              reconstructed: Boolean(row.reconstruction_snapshot),
            }
          }),
        },
      })
    }

    case 'reconstruct_historical': {
      const { data: certificate, error } = await supabaseAdmin.from('certificates')
        .select('enrollment_id,skf_id,program_id,certificate_number,status,issued_at,issued_snapshot,reconstruction_snapshot,template_version_id')
        .eq('enrollment_id', body.enrollmentId)
        .maybeSingle()
      if (error) throw new ExternalServiceError()
      if (!certificate) throw new NotFoundError('Certificate')
      if (!['issued', 'reissued'].includes(certificate.status)) throw new AppError('NOT_HISTORICAL_ISSUED', 'Only an already-issued historical certificate can be reconstructed.', 409)
      if (certificate.reconstruction_snapshot) throw new AppError('DIGITAL_EVIDENCE_EXISTS', 'Reviewed reconstruction evidence is already attached to this certificate.', 409)
      await assertCertificateAccess(principal, certificate.skf_id)
      await assertProgramScope(principal, certificate.program_id)
      const { data: enrollment, error: enrollmentError } = await supabaseAdmin.from('enrollments')
        .select('skf_id,program_id,belt_level,completion_date')
        .eq('id', certificate.enrollment_id)
        .maybeSingle()
      if (enrollmentError) throw new ExternalServiceError()
      if (!enrollment) throw new NotFoundError('Enrollment')
      if (!enrollment.belt_level || !enrollment.completion_date) throw new AppError('HISTORICAL_EVIDENCE_MISSING', 'Original awarded grade and examination date are required for reconstruction.', 409)
      const version = await getApprovedVersion(body.templateVersionId, true)
      if (!version.config.qualificationKeys.includes(enrollment.belt_level)) throw new AppError('TEMPLATE_MISMATCH', 'The selected template does not support the original awarded grade.', 409)
      const { data: assignment, error: assignmentError } = await supabaseAdmin.from('certificate_template_assignments')
        .select('template_id,template_version_id').eq('program_id', certificate.program_id).eq('belt_level', enrollment.belt_level).maybeSingle()
      if (assignmentError) throw new ExternalServiceError()
      if (!assignment || assignment.template_version_id !== version.id || assignment.template_id !== version.family_id) throw new AppError('TEMPLATE_MISMATCH', 'An exact approved template assignment for the original grade is required.', 409)
      const athlete = await getAthleteBySkfIdLive(certificate.skf_id)
      if (!athlete) throw new NotFoundError('Recipient')
      if (!certificate.issued_at) throw new AppError('HISTORICAL_EVIDENCE_MISSING', 'Original issue date is missing.', 409)
      const issueDate = String(certificate.issued_at).slice(0, 10)
      const examinationDate = String(enrollment.completion_date).slice(0, 10)
      const legacySnapshot = (certificate.issued_snapshot && typeof certificate.issued_snapshot === 'object')
        ? certificate.issued_snapshot as { fieldValues?: Record<string, unknown> }
        : null
      const legacyValues = (legacySnapshot?.fieldValues && typeof legacySnapshot.fieldValues === 'object')
        ? legacySnapshot.fieldValues
        : {}
      const historicalStudentName = typeof legacyValues.student_name === 'string' && legacyValues.student_name.trim()
        ? legacyValues.student_name.trim()
        : [athlete.firstName, athlete.lastName].filter(Boolean).join(' ').trim()
      const historicalProgramName = typeof legacyValues.program_name === 'string' && legacyValues.program_name.trim()
        ? legacyValues.program_name.trim()
        : ''
      const fieldValues = {
        student_name: historicalStudentName,
        skf_id: certificate.skf_id,
        certificate_number: certificate.certificate_number,
        belt_level: enrollment.belt_level,
        program_name: historicalProgramName,
        examination_date: examinationDate,
        completion_date: examinationDate,
        issue_date: issueDate,
        issuer_name: CERTIFICATE_ISSUER,
      }
      if (!historicalProgramName) {
        const { data: program } = await supabaseAdmin.from('programs').select('name').eq('id', certificate.program_id).maybeSingle()
        fieldValues.program_name = program?.name || ''
      }
      const snapshot = await freezeComposition({
        templateVersionId: version.id,
        template: version.config,
        fieldValues,
        issuer: CERTIFICATE_ISSUER,
        qualification: enrollment.belt_level,
        danGrade: null,
        examinationDate,
        issueDate,
      })
      await composeCertificate(snapshot)
      const { error: recoveryError } = await supabaseAdmin.rpc('reconstruct_historical_certificate', {
        p_enrollment: certificate.enrollment_id,
        p_version: version.id,
        p_snapshot: snapshot,
        p_actor: principal.id,
        p_reason: body.reason,
      })
      if (recoveryError) throw new AppError('RECOVERY_REJECTED', 'Historical reconstruction was rejected. Confirm the original grade/date evidence and migration 140.', 409)
      return Response.json({ data: { certificateNumber: certificate.certificate_number, status: certificate.status, issueDate } })
    }

    case 'list_programs': {
      const { data, error } = await supabaseAdmin.from('programs').select('id,name,branch,type').order('name').limit(300)
      if (error) throw new ExternalServiceError()
      const programs: Row[] = []
      for (const program of (data || []) as Row[]) {
        const { error: scopeError } = await supabaseAdmin.rpc('assert_certificate_staff', { p_actor: principal.id, p_program_id: program.id })
        if (!scopeError) programs.push(program)
      }
      return Response.json({ data: { programs } })
    }

    case 'list_templates': {
      // `certificate_templates` is the legacy family table. New families store
      // their operator-facing label in `belt_level` so the prepared migrations
      // remain additive and legacy rows keep working. Version configs are the
      // authoritative source for qualifications and physical dimensions.
      const { data: families, error: fErr } = await supabaseAdmin.from('certificate_templates')
        .select('id,program_id,belt_level,created_at')
        .order('created_at', { ascending: false })
        .limit(200)
      if (fErr) throw new ExternalServiceError()
      const { data: versions, error: vErr } = await supabaseAdmin.from('certificate_template_versions').select('id,family_id,version,state,created_at,approved_at,approved_by,config').order('version', { ascending: false }).limit(500)
      if (vErr) throw new ExternalServiceError()
      const { data: assignments, error: aErr } = await supabaseAdmin.from('certificate_template_assignments').select('id,program_id,belt_level,template_id,template_version_id')
      if (aErr) throw new ExternalServiceError()
      const { data: programs } = await supabaseAdmin.from('programs').select('id,name,branch').limit(300)
      const programById = new Map((programs || []).map((program) => [String(program.id), program]))
      const allowedFamilies: Row[] = []
      for (const family of (families || []) as Row[]) {
        const { error } = await supabaseAdmin.rpc('assert_certificate_staff', { p_actor: principal.id, p_program_id: family.program_id })
        if (!error) allowedFamilies.push({
          ...family,
          name: String(family.belt_level || '') || 'Certificate family',
          program_name: programById.get(String(family.program_id))?.name || null,
        })
      }
      const familyIds = new Set(allowedFamilies.map((family) => String(family.id)))
      return Response.json({
        data: {
          families: allowedFamilies,
          versions: ((versions || []) as Row[]).filter((version) => familyIds.has(String(version.family_id))),
          assignments: ((assignments || []) as Row[]).filter((assignment) => familyIds.has(String(assignment.template_id))),
        },
      })
    }

    case 'create_template_family': {
      await assertProgramScope(principal, body.programId)
      const label = body.name.trim()
      if (!label) throw new ValidationError(undefined, 'A template family name is required.')
      const { data, error } = await supabaseAdmin.from('certificate_templates')
        .insert({
          program_id: body.programId,
          belt_level: label,
          template_image_url: 'private://certificate-masters',
          fields: [],
          use_qr_code: false,
        })
        .select('id,program_id,belt_level,created_at')
        .single()
      if (error) {
        if (error.code === '23505') throw new AppError('FAMILY_EXISTS', 'A template family with this name already exists for the selected program.', 409)
        throw new AppError('FAMILY_SAVE_FAILED', 'Unable to create the template family. Confirm migration 138 and branch scope.', 409)
      }
      return Response.json({ data: { family: { ...data, name: label } } })
    }

    case 'template_asset': {
      const { data: version, error } = await supabaseAdmin.from('certificate_template_versions')
        .select('id,family_id,config')
        .eq('id', body.versionId)
        .maybeSingle()
      if (error) throw new ExternalServiceError()
      if (!version) throw new NotFoundError('Template version')
      const { data: family, error: familyError } = await supabaseAdmin.from('certificate_templates').select('program_id').eq('id', version.family_id).maybeSingle()
      if (familyError) throw new ExternalServiceError()
      if (!family) throw new NotFoundError('Template family')
      await assertProgramScope(principal, family.program_id)
      const config = templateVersionSchema.parse(version.config)
      const { data: signed, error: signedError } = await supabaseAdmin.storage.from(privateBucket()).createSignedUrl(config.artwork.path, 600)
      if (signedError || !signed?.signedUrl) throw new ExternalServiceError('Private template preview is unavailable.')
      return Response.json({ data: { signedUrl: signed.signedUrl, asset: config.artwork, widthMm: config.widthMm, heightMm: config.heightMm, pixelWidth: config.pixelWidth, pixelHeight: config.pixelHeight } })
    }

    case 'create_template_version':
      return Response.json({ data: await createTemplateVersion(principal, body.config) })

    case 'preview_template_version': {
      const { png } = await previewTemplateVersion(principal, body.versionId, body.sample)
      return new Response(new Blob([new Uint8Array(await markedCertificatePreview(png))]).stream(), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' } })
    }

    case 'approve_template_version':
      await approveTemplateVersion(principal, body.versionId, body.sample, body.reviewNote)
      return Response.json({ approved: true })

    case 'assign_template_version': {
      const version = await getApprovedVersion(body.templateVersionId, true)
      if (version.family_id !== version.config.familyId) throw new AppError('TEMPLATE_MISMATCH', 'Approved template family mismatch.', 409)
      if (!version.config.qualificationKeys.includes(body.beltLevel)) throw new ValidationError(undefined, 'The template does not support this qualification.')
      const { data: family, error: familyError } = await supabaseAdmin.from('certificate_templates').select('id,program_id').eq('id', version.family_id).maybeSingle()
      if (familyError) throw new ExternalServiceError()
      if (!family || family.program_id !== body.programId) throw new AppError('TEMPLATE_MISMATCH', 'Template does not belong to the selected program.', 409)
      await assertProgramScope(principal, body.programId)
      const { data, error } = await supabaseAdmin.from('certificate_template_assignments')
        .upsert({
          program_id: body.programId,
          belt_level: body.beltLevel,
          template_id: version.family_id,
          template_version_id: version.id,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'program_id,belt_level' })
        .select()
        .single()
      if (error) throw new AppError('ASSIGNMENT_REJECTED', 'Unable to save the template assignment. Check migration 138 and scope.', 409)
      return Response.json({ data })
    }

    case 'review_issuance': {
      const { snapshot, png } = await prepareCertificateIssuance(principal, body.input)
      return Response.json({ reviewedHash: snapshot.compositionHash, previewPng: `data:image/png;base64,${(await markedCertificatePreview(png)).toString('base64')}` })
    }

    case 'finalize_issuance':
      return Response.json(await finalizeCertificateIssuance(principal, body.input, body.reviewedHash))

    case 'change_status': {
      const { data: row, error } = await supabaseAdmin.from('certificates').select('skf_id').eq('enrollment_id', body.enrollmentId).maybeSingle()
      if (error) throw new ExternalServiceError()
      if (!row) throw new NotFoundError('Certificate')
      await assertCertificateAccess(principal, row.skf_id)
      const { error: transitionError } = await supabaseAdmin.rpc('change_certificate_status', {
        p_enrollment: body.enrollmentId,
        p_status: body.status,
        p_actor: principal.id,
        p_reason: body.reason,
        p_replacement: body.replacementEnrollmentId || null,
      })
      if (transitionError) throw new AppError('TRANSITION_REJECTED', 'Certificate lifecycle change was rejected.', 409)
      return Response.json({ updated: true })
    }

    case 'list_audit': {
      let enrollmentIds: string[] = []
      if (body.enrollmentId) {
        const { data: row, error } = await supabaseAdmin.from('certificates').select('skf_id').eq('enrollment_id', body.enrollmentId).maybeSingle()
        if (error) throw new ExternalServiceError()
        if (!row) throw new NotFoundError('Certificate')
        await assertCertificateAccess(principal, row.skf_id)
        enrollmentIds = [body.enrollmentId]
      } else {
        // An unscoped audit feed must still respect branch scope. Resolve the
        // certificates visible to this staff member first; never expose another
        // branch's actors, reasons or evidence through the global feed.
        const { data: certificates, error: certificateError } = await supabaseAdmin.from('certificates')
          .select('enrollment_id,skf_id')
          .order('issued_at', { ascending: false })
          .limit(500)
        if (certificateError) throw new ExternalServiceError()
        const scoped = await filterCertificatesForScope(principal, (certificates || []) as Row[])
        enrollmentIds = scoped.map((row) => String(row.enrollment_id))
        if (!enrollmentIds.length) return Response.json({ data: { items: [] } })
      }
      let req = supabaseAdmin.from('certificate_audit_events')
        .select('id,enrollment_id,action,actor,reason,evidence,created_at')
        .order('created_at', { ascending: false })
        .limit(body.limit || 100)
      req = body.enrollmentId ? req.eq('enrollment_id', body.enrollmentId) : req.in('enrollment_id', enrollmentIds)
      const { data, error } = await req
      if (error) throw new ExternalServiceError()
      return Response.json({ data: { items: data || [] } })
    }
  }
})
