import { redirect } from 'next/navigation'
import { supabaseAdmin } from '@/lib/server/supabase'
import { buildNoIndexMetadata } from '@/data/constants/seo'
export const metadata = buildNoIndexMetadata('/verify', 'SKF Certificate Registry')
export default async function LegacyCertificatePage({ params }: { params: Promise<{ skfId: string; enrollmentId: string }> }) {
  const { skfId, enrollmentId } = await params
  const { data, error } = await supabaseAdmin.from('certificates').select('certificate_number')
    .eq('enrollment_id', enrollmentId).eq('skf_id', skfId).maybeSingle()
  if (error) return <main><h1>Verification unavailable</h1></main>
  if (data?.certificate_number) redirect(`/verify/c/${encodeURIComponent(data.certificate_number)}`)
  return <main><h1>Certificate not found</h1></main>
}
