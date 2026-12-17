import { verifyCertificate } from '@/lib/certificates/registry'
import { withRoute } from '@/src/server/lib/route'
import { NotFoundError } from '@/src/server/lib/errors'

export const GET = withRoute({ rateLimit: { tier: 'certificateLookup' }, cacheControl: 'no-store' }, async ({ params }) => {
  const certificate = await verifyCertificate(params.code)
  if (!certificate) throw new NotFoundError('Certificate')
  return Response.json({ success: true, data: { certificate } })
})
