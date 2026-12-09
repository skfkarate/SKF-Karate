import type { ReactNode } from 'react'

import JsonLdScript from '@/components/JsonLdScript'
import { buildBreadcrumbJsonLd, buildSeoMetadata } from '@/data/constants/seo'

export const metadata = buildSeoMetadata(
  '/shop',
  "SKF Karate uniforms, belts, protective gear and training equipment, supplied through SKF for students and member dojos.",
  { title: "SKF Karate Shop | Official Karate Gear & Equipment | India" }
)

export default function ShopLayout({ children }: { children: ReactNode }) {
  const breadcrumbJsonLd = buildBreadcrumbJsonLd('Shop', '/shop')

  return (
    <>
      <JsonLdScript data={breadcrumbJsonLd} />
      {children}
    </>
  )
}
