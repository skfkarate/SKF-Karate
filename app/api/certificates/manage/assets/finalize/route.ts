import { z } from 'zod'

import { certificatePrincipal } from '@/lib/certificates/access'
import {
  assertPrivateCertificateBucket,
  privateBucket,
  storeCertificateFont,
  storeCertificateMaster,
} from '@/lib/certificates/assets'
import { MAX_FONT_BYTES, maxCertificateAssetBytes } from '@/lib/certificates/limits'
import { assertCertificateStaff } from '@/lib/certificates/templates'
import { verifyCertificateUploadTicket } from '@/lib/certificates/upload-ticket'
import { supabaseAdmin } from '@/lib/server/supabase'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import { AppError, AuthorizationError, ExternalServiceError, NotFoundError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'

const schema = z.object({ ticket: z.string().min(1).max(8_000) }).strict()

// Finalization downloads the staged object with the service role, validates
// actual bytes/MIME/dimensions/hash, then writes an immutable content-addressed
// asset. Retain immutable staging for retries until the 24-hour cleanup policy;
// the provider upload permission outlives the 30-minute application ticket.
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
    const ticket = verifyCertificateUploadTicket(body.ticket)
    if (ticket.staffId !== principal.id) throw new AuthorizationError()

    const { data: family, error: familyError } = await supabaseAdmin
      .from('certificate_templates')
      .select('id,program_id')
      .eq('id', ticket.familyId)
      .maybeSingle()
    if (familyError) throw new ExternalServiceError()
    if (!family) throw new NotFoundError('Template family')
    const { error: scopeError } = await supabaseAdmin.rpc('assert_certificate_staff', {
      p_actor: principal.id,
      p_program_id: family.program_id,
    })
    if (scopeError) throw new AuthorizationError()

    const maxBytes = ticket.kind === 'artwork' ? maxCertificateAssetBytes() : MAX_FONT_BYTES
    if (ticket.bytes > maxBytes) throw new AppError('ASSET_TOO_LARGE', 'The upload permission exceeds the current asset limit.', 413)
    await assertPrivateCertificateBucket()

    {
      // Check the stored object's metadata before downloading it so an
      // unexpectedly large staged upload is rejected without buffering it.
      const { data: stagedInfo, error: infoError } = await supabaseAdmin.storage
        .from(privateBucket())
        .info(ticket.path)
      if (infoError || !stagedInfo) {
        throw new AppError('UPLOAD_NOT_FOUND', 'The staged upload was not found. Start the upload again.', 409)
      }
      if (!stagedInfo.size || stagedInfo.size <= 0) throw new ValidationError(undefined, 'The staged upload is empty.')
      if (stagedInfo.size > maxBytes) {
        throw new AppError('ASSET_TOO_LARGE', `Uploaded bytes exceed the ${(maxBytes / 1024 / 1024).toFixed(0)}MB asset limit.`, 413)
      }
      if (stagedInfo.size > ticket.bytes) {
        throw new AppError('UPLOAD_SIZE_MISMATCH', 'Uploaded bytes exceed the size authorized by the upload ticket.', 413)
      }

      const { data: staged, error: downloadError } = await supabaseAdmin.storage
        .from(privateBucket())
        .download(ticket.path)
      if (downloadError || !staged) {
        throw new AppError('UPLOAD_NOT_FOUND', 'The staged upload was not found. Start the upload again.', 409)
      }
      if (staged.size <= 0) throw new ValidationError(undefined, 'The staged upload is empty.')
      if (staged.size > maxBytes || staged.size > ticket.bytes) {
        throw new AppError('UPLOAD_SIZE_MISMATCH', 'Uploaded bytes exceed the size authorized by the upload ticket.', 413)
      }

      const bytes = Buffer.from(await staged.arrayBuffer())
      if (bytes.length === 0) throw new ValidationError(undefined, 'The staged upload is empty.')
      if (bytes.length > maxBytes || bytes.length > ticket.bytes) {
        throw new AppError('UPLOAD_SIZE_MISMATCH', 'Uploaded bytes exceed the authorized asset size.', 413)
      }

      if (ticket.kind === 'artwork') {
        const result = await storeCertificateMaster(bytes)
        const { data: signed, error: signedError } = await supabaseAdmin.storage
          .from(privateBucket())
          .createSignedUrl(result.asset.path, 600)
        return Response.json({
          data: {
            kind: ticket.kind,
            ...result,
            signedUrl: signedError ? null : signed?.signedUrl || null,
            originalBytes: bytes.length,
            declaredContentType: ticket.contentType,
          },
        })
      }

      const result = await storeCertificateFont(bytes, ticket.postscriptName)
      return Response.json({
        data: { kind: ticket.kind, ...result, originalBytes: bytes.length, declaredContentType: ticket.contentType },
      })
    }
  }
)
