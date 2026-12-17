import { z } from 'zod'

import { certificatePrincipal } from '@/lib/certificates/access'
import {
  assertPrivateCertificateBucket,
  cleanupCertificateStaging,
  privateBucket,
} from '@/lib/certificates/assets'
import { MAX_FONT_BYTES, maxCertificateAssetBytes } from '@/lib/certificates/limits'
import { assertCertificateStaff } from '@/lib/certificates/templates'
import {
  certificateStagingPath,
  issueCertificateUploadTicket,
  type CertificateUploadKind,
} from '@/lib/certificates/upload-ticket'
import { supabaseAdmin } from '@/lib/server/supabase'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import { AppError, AuthorizationError, ExternalServiceError, NotFoundError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'

const schema = z.object({
  familyId: z.string().uuid(),
  kind: z.enum(['artwork', 'font']),
  bytes: z.number().int().positive().max(500 * 1024 * 1024),
  contentType: z.string().max(160).optional(),
  postscriptName: z.string().max(160).optional(),
}).strict()

// Staff authorize one short-lived upload to one server-chosen staging path.
// The browser uploads the bytes directly to private Supabase Storage, so a
// large master never passes through the 4.5 MB Vercel request body limit.
export const POST = withRoute(
  {
    bodySchema: schema,
    maxBodyBytes: 16 * 1024,
    rateLimit: { tier: 'write' },
    cacheControl: 'private, no-store',
  },
  async ({ request, body }) => {
    if (!isCertificatesEnabled()) return disabledResponse('Certificates', 503)
    const principal = assertCertificateStaff(await certificatePrincipal(request))

    const { data: family, error: familyError } = await supabaseAdmin
      .from('certificate_templates')
      .select('id,program_id')
      .eq('id', body.familyId)
      .maybeSingle()
    if (familyError) throw new ExternalServiceError()
    if (!family) throw new NotFoundError('Template family')
    const { error: scopeError } = await supabaseAdmin.rpc('assert_certificate_staff', {
      p_actor: principal.id,
      p_program_id: family.program_id,
    })
    if (scopeError) throw new AuthorizationError()

    const kind = body.kind as CertificateUploadKind
    const maxBytes = kind === 'artwork' ? maxCertificateAssetBytes() : MAX_FONT_BYTES
    if (body.bytes > maxBytes) {
      throw new AppError(
        'ASSET_TOO_LARGE',
        `${kind === 'artwork' ? 'Artwork' : 'Font'} is ${(body.bytes / 1024 / 1024).toFixed(1)}MB; the configured limit is ${(maxBytes / 1024 / 1024).toFixed(0)}MB.`,
        413
      )
    }

    await assertPrivateCertificateBucket()
    await cleanupCertificateStaging().catch(() => 0)
    const path = certificateStagingPath()
    const { data: signed, error: signedError } = await supabaseAdmin.storage
      .from(privateBucket())
      .createSignedUploadUrl(path, { upsert: false })
    if (signedError || !signed) throw new ExternalServiceError('Certificate upload permission could not be created.')

    const { ticket, expiresAt } = issueCertificateUploadTicket({
      path,
      familyId: body.familyId,
      kind,
      bytes: body.bytes,
      contentType: body.contentType || 'application/octet-stream',
      staffId: principal.id,
      postscriptName: body.postscriptName,
    })

    return Response.json({
      data: {
        ticket,
        path,
        bucket: privateBucket(),
        signedUrl: signed.signedUrl,
        token: signed.token,
        maxBytes,
        // Supabase signed upload URLs remain usable for two hours.
        providerExpiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
      },
    })
  }
)
