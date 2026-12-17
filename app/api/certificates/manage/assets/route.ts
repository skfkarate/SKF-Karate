import { certificatePrincipal } from '@/lib/certificates/access'
import {
  privateBucket,
  storeCertificateFont,
  storeCertificateMaster,
} from '@/lib/certificates/assets'
import { assertCertificateStaff } from '@/lib/certificates/templates'
import { supabaseAdmin } from '@/lib/server/supabase'
import { disabledResponse, isCertificatesEnabled } from '@/lib/server/feature-flags'
import { AuthorizationError, ExternalServiceError, NotFoundError, ValidationError } from '@/src/server/lib/errors'
import { withRoute } from '@/src/server/lib/route'

// Small-file fallback only. Vercel caps a normal function request body at
// 4.5 MB, so large masters must use the signed direct-upload routes. Keeping
// this path avoids breaking integrations that upload a small synthetic asset.
export const POST = withRoute(
  {
    maxBodyBytes: 4 * 1024 * 1024,
    rateLimit: { tier: 'write' },
    cacheControl: 'private, no-store',
  },
  async ({ request }) => {
    if (!isCertificatesEnabled()) return disabledResponse('Certificates', 503)
    const principal = assertCertificateStaff(await certificatePrincipal(request))

    const form = await request.formData()
    const familyId = String(form.get('familyId') || '').trim()
    const kind = String(form.get('kind') || '').trim()
    const fileValue = form.get('file')
    if (!familyId || !['artwork', 'font'].includes(kind)) {
      throw new ValidationError(undefined, 'A template family and asset kind are required.')
    }
    if (!(fileValue instanceof File) || fileValue.size === 0) {
      throw new ValidationError(undefined, 'Select a master file to upload.')
    }
    if (fileValue.size > 4 * 1024 * 1024) {
      throw new ValidationError(undefined, 'This endpoint is limited to 4MB; use the direct certificate upload flow for a large master.')
    }

    const { data: family, error: familyError } = await supabaseAdmin
      .from('certificate_templates')
      .select('id,program_id')
      .eq('id', familyId)
      .maybeSingle()
    if (familyError) throw new ExternalServiceError()
    if (!family) throw new NotFoundError('Template family')
    const { error: scopeError } = await supabaseAdmin.rpc('assert_certificate_staff', {
      p_actor: principal.id,
      p_program_id: family.program_id,
    })
    if (scopeError) throw new AuthorizationError()

    const bytes = Buffer.from(await fileValue.arrayBuffer())
    if (kind === 'artwork') {
      const result = await storeCertificateMaster(bytes)
      const { data: signed, error: signedError } = await supabaseAdmin.storage
        .from(privateBucket())
        .createSignedUrl(result.asset.path, 600)
      return Response.json({
        data: {
          kind,
          asset: result.asset,
          pixelWidth: result.pixelWidth,
          pixelHeight: result.pixelHeight,
          signedUrl: signedError ? null : signed?.signedUrl || null,
          originalBytes: bytes.length,
          contentType: fileValue.type || null,
        },
      })
    }

    const result = await storeCertificateFont(bytes, String(form.get('postscriptName') || ''))
    return Response.json({ data: { kind, ...result, originalBytes: bytes.length } })
  }
)
