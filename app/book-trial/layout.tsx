import type { ReactNode } from 'react'

import JsonLdScript from '@/components/JsonLdScript'
import { buildBreadcrumbJsonLd, buildSeoMetadata } from '@/data/constants/seo'

export const metadata = buildSeoMetadata(
  '/book-trial',
  "Book a trial class with SKF Karate at our Bengaluru (M P Sports Club, Herohalli) or Kunigal centre. Karate for kids and adults — kata, kumite, self-defence and fitness.",
  { title: "Book Free Trial | SKF Karate | Best Karate Classes in Bangalore & Karnataka" }
)

export default function BookTrialLayout({ children }: { children: ReactNode }) {
  const breadcrumbJsonLd = buildBreadcrumbJsonLd('Book Trial', '/book-trial')

  return (
    <>
      <JsonLdScript data={breadcrumbJsonLd} />
      {children}
    </>
  )
}
