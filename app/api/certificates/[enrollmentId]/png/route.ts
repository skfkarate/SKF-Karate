import { certificatePrincipal } from '@/lib/certificates/access'
import { CertificateRenderer } from '@/lib/certificates/CertificateRenderer'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import { withRoute } from '@/src/server/lib/route'
export const GET = withRoute({ rateLimit: { tier: 'certificateLookup' }, cacheControl: 'private, no-store' }, async ({ request, params }) => {
  if (!isCertificatesEnabled()) return disabledResponse('Certificates', 503)
  const principal = await certificatePrincipal(request)
  const { data, png } = await new CertificateRenderer().getDocument(params.enrollmentId, principal)
  // Stream the document. Vercel limits buffered function responses to 4.5 MB;
  // a legitimate high-resolution master can produce a larger PNG than the
  // synthetic benchmark, and streaming keeps that download valid.
  return new Response(new Blob([new Uint8Array(png)]).stream(), { headers: { 'Content-Type': 'image/png', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Cookie, Authorization', 'Content-Disposition': `inline; filename="${data.certificateNumber}.png"` } })
})
