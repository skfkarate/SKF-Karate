import { NextResponse } from 'next/server'
import { CertificateRenderer } from '@/lib/certificates/CertificateRenderer'
import { certificatePrincipal } from '@/lib/certificates/access'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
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
    const data = await renderer.getData(params.enrollmentId, principal)
    
    return NextResponse.json({ data })
  }
)
