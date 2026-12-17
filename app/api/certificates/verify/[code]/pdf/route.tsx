import { certificatePrincipal } from '@/lib/certificates/access'
import { findCertificate } from '@/lib/certificates/registry'
import { CertificateRenderer } from '@/lib/certificates/CertificateRenderer'
import { isCertificatesEnabled, disabledResponse } from '@/lib/server/feature-flags'
import { NotFoundError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'
import { CertificatePDF } from '@/lib/certificates/CertificatePDF'

export const GET = withRoute({ rateLimit: { tier: 'certificateLookup' }, cacheControl: 'private, no-store' }, async ({ request, params }) => {
  if (!isCertificatesEnabled()) return disabledResponse('Certificates', 503)
  const principal = await certificatePrincipal(request)
  const row = await findCertificate(params.code)
  if (!row) throw new NotFoundError('Certificate')
  const { data, png } = await new CertificateRenderer().getDocument(row.enrollment_id, principal)
  // Stream the PDF for the same hosting-body reason as the enrollment PDF route.
  const { renderToStream } = await import('@react-pdf/renderer')
  const stream = await renderToStream(<CertificatePDF data={data} png={png} />)
  return new Response(stream as unknown as BodyInit, { headers: { 'Content-Type': 'application/pdf', 'Vary': 'Cookie, Authorization', 'Content-Disposition': `attachment; filename="${data.certificateNumber}.pdf"` } })
})
