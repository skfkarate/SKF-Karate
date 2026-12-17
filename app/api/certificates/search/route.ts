import { verifyCertificate } from '@/lib/certificates/registry'
import { certificateSearchQuerySchema } from '@/src/server/api/validators/certificates.validator'
import { NotFoundError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'

export const GET = withRoute({ querySchema: certificateSearchQuerySchema, rateLimit: { tier: 'certificateLookup' }, cacheControl: 'no-store' }, async ({ query }) => {
  const certificate = await verifyCertificate(query.id)
  if (!certificate) throw new NotFoundError('Certificate')
  return Response.json({ certificateNumber: certificate.certificateNumber })
})
