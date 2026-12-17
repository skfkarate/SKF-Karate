import { isCertificateRenderingEnabled } from './limits'
import { isCertificatesEnabled } from '@/lib/server/feature-flags'
import { supabaseAdmin } from '@/lib/server/supabase'
import { assertPrivateCertificateBucket, privateBucket } from './assets'
import { assertFrozenVersion } from './templates'
import { RENDER_DEPENDENCIES } from './composition'
import { certificateRenderEvidence } from './evidence'
import { stableJson } from './stable'
import type { RegistryRecord, PublicCertificate } from './registry'
export async function certificateDocumentAvailability(row: RegistryRecord): Promise<PublicCertificate['digitalDocument']> {
  const evidence = certificateRenderEvidence(row)
  const snapshot = evidence.snapshot
  if (!isCertificatesEnabled() || !isCertificateRenderingEnabled() || snapshot?.version !== 2 || !snapshot.layout || !snapshot.compositionHash || snapshot.compositionHash !== evidence.hash || stableJson(snapshot.dependencies) !== stableJson(RENDER_DEPENDENCIES)) return 'unavailable'
  try {
    await assertFrozenVersion(snapshot)
    await assertPrivateCertificateBucket()
    const references = [snapshot.template.artwork, ...snapshot.template.fonts.map(f => f.asset)]
    const availability = await Promise.all(references.map(ref => supabaseAdmin.storage.from(privateBucket()).exists(ref.path)))
    if (availability.some(result => result.error)) return 'temporarily_unavailable'
    return availability.every(result => result.data) ? 'available' : 'unavailable'
  } catch (error) {
    return (error as { statusCode?: number }).statusCode === 409 ? 'unavailable' : 'temporarily_unavailable'
  }
}
