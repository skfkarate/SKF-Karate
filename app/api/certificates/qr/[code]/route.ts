import { z } from 'zod'
import { certificatePrincipal, assertCertificateAccess } from '@/lib/certificates/access'
import { assertCertificateStaff } from '@/lib/certificates/templates'
import { getCertificateQrPayload } from '@/lib/certificates/CertificateWorkflow'
import { qrPng,qrSvg } from '@/lib/certificates/qr'
import { disabledResponse,isCertificatesEnabled } from '@/lib/server/feature-flags'
import { NotFoundError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
const querySchema=z.object({size:z.coerce.number().int().min(256).max(2400).default(1600),format:z.enum(['png','svg']).default('png')})
export const GET=withRoute({querySchema,rateLimit:{tier:'authed'},cacheControl:'private, no-store'},async({request,params,query})=>{
 if(!isCertificatesEnabled()) return disabledResponse('Certificates',503)
 const staff=assertCertificateStaff(await certificatePrincipal(request))
 const row=await getCertificateQrPayload(params.code)
 if(!row) throw new NotFoundError('Certificate')
 await assertCertificateAccess(staff,row.skfId)
 const bytes=query.format==='svg'?await qrSvg(row.certificateNumber,query.size):new Uint8Array(await qrPng(row.certificateNumber,query.size))
 return new Response(bytes,{headers:{'Content-Type':query.format==='svg'?'image/svg+xml':'image/png','Content-Disposition':`attachment; filename="${row.certificateNumber}_${row.skfId.replace(/[^a-zA-Z0-9_-]/g,"_")}.${query.format}"`,'X-Content-Type-Options':'nosniff'}})
})
