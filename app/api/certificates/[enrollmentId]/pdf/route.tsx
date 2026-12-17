import { CertificatePDF } from '@/lib/certificates/CertificatePDF'
import { CertificateRenderer } from '@/lib/certificates/CertificateRenderer'
import { certificatePrincipal } from '@/lib/certificates/access'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import React from 'react'
import { certificateDataQuerySchema } from '@/src/server/api/validators/certificates.validator'
import { withRoute } from '@/src/server/lib/route'

export const GET = withRoute(
  {
    querySchema: certificateDataQuerySchema,
    rateLimit: { tier: 'certificateLookup' },
    cacheControl: 'private, no-store',
  },
  async ({ request, params }) => {
    if (!isCertificatesEnabled()) {
      return disabledResponse('Certificates', 503)
    }

    const principal = await certificatePrincipal(request)
    const renderer = new CertificateRenderer()
    const { data, png } = await renderer.getDocument(params.enrollmentId, principal)

    const { renderToStream } = await import('@react-pdf/renderer')
    const stream = await renderToStream(<CertificatePDF data={data} png={png} />)
    
    return new Response(stream as unknown as BodyInit, {
      headers: {
        'Content-Type': 'application/pdf', 'Vary': 'Cookie, Authorization',
        'Content-Disposition': `attachment; filename="${data.certificateNumber}.pdf"`
      }
    })
  }
)
