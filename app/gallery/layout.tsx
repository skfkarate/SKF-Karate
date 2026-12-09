import JsonLdScript from '@/components/JsonLdScript'
import { buildBreadcrumbJsonLd, buildSeoMetadata } from '@/data/constants/seo'

export const metadata = buildSeoMetadata(
  '/gallery',
  "Browse the SKF Karate gallery — dojo training, kata practice, kumite tournaments, belt examinations, camps and student events at our Karnataka training centres.",
  { title: "SKF Karate Gallery | Training Photos | Tournaments & Events | Karnataka" }
)

export default function GalleryLayout({ children }: { children: React.ReactNode }) {
  const breadcrumbJsonLd = buildBreadcrumbJsonLd('Gallery', '/gallery')

  return (
    <>
      <JsonLdScript data={breadcrumbJsonLd} />
      {children}
    </>
  )
}
