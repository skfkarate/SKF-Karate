import { requirePortalAthlete } from '@/lib/server/auth/require-portal-athlete'
import MyCertificatesClient from './MyCertificatesClient'
import { buildNoIndexMetadata } from '@/data/constants/seo'

export const metadata = buildNoIndexMetadata('/portal/certificates', 'My SKF certificates')

// The page resolves the signed-in owner before rendering. Keep it a blocking
// authenticated route instead of an instant static shell.
export const instant = false

export default async function MyCertificatesPage({ searchParams }: { searchParams: Promise<{ certificate?: string }> }) {
  const { athlete } = await requirePortalAthlete({ callbackUrl: '/portal/certificates', allowCertificateOwner: true })
  const params = await searchParams
  return <MyCertificatesClient skfId={athlete.skfId} initialCertificate={params?.certificate || ''} />
}
