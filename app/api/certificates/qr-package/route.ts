import { z } from 'zod'
import { normalizeCertificateNumber } from '@/lib/certificates/registration'
import { certificatePrincipal,assertCertificateAccess } from '@/lib/certificates/access'
import { assertCertificateStaff } from '@/lib/certificates/templates'
import { getCertificateQrPayload } from '@/lib/certificates/CertificateWorkflow'
import { createQrPrintPackage } from '@/lib/certificates/qr-package'
import { disabledResponse,isCertificatesEnabled } from '@/lib/server/feature-flags'
import { NotFoundError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
const bodySchema=z.object({certificateNumbers:z.array(z.string().transform(normalizeCertificateNumber).refine((value): value is string => value !== null, 'Invalid certificate registration')).min(1).max(200),sizeMm:z.number().min(20).max(70).default(30)}).strict()
export const POST=withRoute({bodySchema,maxBodyBytes:16000,rateLimit:{tier:'authed'},cacheControl:'private, no-store'},async({request,body})=>{
 if(!isCertificatesEnabled()) return disabledResponse('Certificates',503)
 const staff=assertCertificateStaff(await certificatePrincipal(request)),items=[]
 for(const number of body.certificateNumbers){
   const row=await getCertificateQrPayload(number)
   if(!row) throw new NotFoundError('Certificate')
   await assertCertificateAccess(staff,row.skfId)
   items.push({certificateNumber:row.certificateNumber,printReference:row.skfId,status:row.status})
 }
 const {zip}=await createQrPrintPackage(items,body.sizeMm)
 return new Response(new Uint8Array(zip),{headers:{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="SKF-internal-certificate-qrs.zip"'}})
})
