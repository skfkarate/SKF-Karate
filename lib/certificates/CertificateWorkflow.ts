import { supabaseAdmin } from '@/lib/server/supabase'
import { assertCertificateAccess, type CertificatePrincipal } from './access'
import { assertCertificateStaff } from './templates'
import { permanentCertificateUrl } from './qr'
import { certificateDisplayValues } from './evidence'
import { normalizeCertificateNumber, normalizeVerificationCode, type CertificateStatus } from './registration'
import { AppError, ExternalServiceError } from '@/src/server/lib/errors'

export type CertificateWorkflowParticipant = { skfId?: string | null; athleteName?: string | null }
export type CertificateWorkflowResult = Record<string, unknown> & { skfId?: string; athleteName?: string }
export type CertificateWorkflowEvent = { id:string; name:string; type?:string; participants?:CertificateWorkflowParticipant[]; results?:CertificateWorkflowResult[] }
export type CertificateNumberAssignment = { skfId:string; certificateNumber:string }
export type EventCertificateRecord = {
  enrollmentId:string; skfId:string; studentName:string; certificateNumber:string; certificateType:string
  status:CertificateStatus; programName:string; beltLevel:string|null; verifyUrl:string; qrDownloadUrl:string
  result:string; preparedAt:string|null; publishedAt:string|null
}
export type EventCertificateSummary = {
  programId:string|null; programName:string; totalResults:number; eligibleCount:number; preparedCount:number
  issuedCount:number; draftCount:number; skippedCount:number; revokedCount:number
  certificates:EventCertificateRecord[]; skipped:{skfId:string;studentName:string;reason:string}[]
}
export const certificateVerifyUrl = permanentCertificateUrl
export function certificateQrDownloadUrl(number:string,size=1600) {
  return `/api/certificates/qr/${encodeURIComponent(number)}?size=${size}`
}
export async function listEventCertificates(event:CertificateWorkflowEvent, principal:CertificatePrincipal):Promise<EventCertificateSummary> {
  assertCertificateStaff(principal)
  const {data:program,error} = await supabaseAdmin.from('programs').select('id,name').eq('source_event_id',event.id).maybeSingle()
  if(error) throw new ExternalServiceError()
  const {data:rows,error:certificateError} = program ? await supabaseAdmin.from('certificates')
    .select('enrollment_id,skf_id,certificate_number,certificate_type,status,prepared_at,published_at,issued_snapshot,reconstruction_snapshot')
    .eq('program_id',program.id).order('certificate_number') : {data:[],error:null}
  if(certificateError) throw new ExternalServiceError()
  const certificates:EventCertificateRecord[]=[]
  for(const row of rows||[]) {
    // A shared event never authorizes access to another branch's recipients.
    try { await assertCertificateAccess(principal,row.skf_id) } catch(error) { if((error as {statusCode?:number}).statusCode===403) continue; throw error }
    // Recovered legacy records keep their original snapshot and carry reviewed
    // reconstruction beside it. Display either source without mutating history.
    const values=certificateDisplayValues({
      issued_snapshot: row.issued_snapshot,
      reconstruction_snapshot: row.reconstruction_snapshot,
    }) as Record<string,string>
    const participant=event.participants?.find(p=>p.skfId?.toUpperCase()===row.skf_id.toUpperCase())
    certificates.push({ enrollmentId:row.enrollment_id,skfId:row.skf_id,studentName:values.student_name||participant?.athleteName||row.skf_id,
      certificateNumber:row.certificate_number,certificateType:row.certificate_type,status:row.status,
      programName:program!.name,beltLevel:values.belt_level||null,verifyUrl:permanentCertificateUrl(row.certificate_number),
      qrDownloadUrl:certificateQrDownloadUrl(row.certificate_number),result:'',preparedAt:row.prepared_at,publishedAt:row.published_at })
  }
  return {programId:program?.id||null,programName:program?.name||event.name,totalResults:event.results?.length||0,
    eligibleCount:certificates.length,preparedCount:certificates.length,issuedCount:certificates.filter(c=>['issued','reissued'].includes(c.status)).length,
    draftCount:certificates.filter(c=>c.status==='draft').length,skippedCount:0,revokedCount:certificates.filter(c=>c.status==='revoked').length,certificates,skipped:[]}
}
export async function prepareEventCertificates(event:CertificateWorkflowEvent, selectedSkfIds:string[], principal:CertificatePrincipal, allocationApproved:boolean) {
  const staff=assertCertificateStaff(principal)
  const roster=new Set((event.participants||[]).map(p=>p.skfId?.trim().toUpperCase()))
  if(!allocationApproved || selectedSkfIds.length<1 || selectedSkfIds.length>200 || selectedSkfIds.some(id=>!roster.has(id.trim().toUpperCase()))) throw new AppError('ROSTER_APPROVAL_REQUIRED','Select an authorized roster and explicitly approve registration allocation.',409)
  for(const id of selectedSkfIds) await assertCertificateAccess(staff,id)
  const {error}=await supabaseAdmin.rpc('reserve_event_certificates',{p_event_id:event.id,p_skf_ids:selectedSkfIds,p_actor:staff.id,p_allocation_approved:allocationApproved})
  if(error) throw new AppError('RESERVATION_REJECTED','Reservation was rejected. Check roster, branch scope and certificate migrations.',409)
  return listEventCertificates(event,staff)
}
export async function assignEventCertificateNumbers(_event:CertificateWorkflowEvent,_assignments:CertificateNumberAssignment[]):Promise<never> {
  throw new AppError('CERTIFICATE_NUMBER_IMMUTABLE','Registration numbers are permanent and allocated by the database.',409)
}
export async function publishEventCertificates(_input:unknown):Promise<never> {
  throw new AppError('ISSUANCE_REVIEW_REQUIRED','Review an approved template and qualification, then explicitly finalize through the certificate workflow.',409)
}
export async function getCertificateQrPayload(lookup:string) {
  const number=normalizeCertificateNumber(lookup),code=normalizeVerificationCode(lookup)
  if(!number&&!code) return null
  const {data,error}=await supabaseAdmin.from('certificates').select('skf_id,certificate_number,status').eq(number?'certificate_number':'verification_code',number||code!).maybeSingle()
  if(error) throw new ExternalServiceError()
  if(!data || ['void','revoked','superseded'].includes(data.status)) return null
  return {certificateNumber:data.certificate_number,skfId:data.skf_id,status:data.status,verifyUrl:permanentCertificateUrl(data.certificate_number)}
}
