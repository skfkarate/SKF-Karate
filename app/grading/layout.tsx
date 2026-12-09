import JsonLdScript from '@/components/JsonLdScript'
import { buildBreadcrumbJsonLd, buildSeoMetadata } from '@/data/constants/seo'

export const metadata = buildSeoMetadata(
  '/grading',
  "Explore the SKF Karate belt grading path from white belt to black belt. Digital grading records, dan levels, kata, kumite, kihon standards tracked in your personal profile.",
  { title: "Karate Belt Grading | SKF | White Belt to Black Belt | India's Best Karate Academy" }
)

function JsonLd() {
  const faqSchema = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: 'What age can children start karate at SKF?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'Children can begin karate training at SKF Karate from as young as 5 years old. Our kids\' program is designed for all ages with age-appropriate techniques.',
        },
      },
      {
        '@type': 'Question',
        name: 'How long does it take to get a black belt?',
        acceptedAnswer: {
          '@type': 'Answer',
          text: 'At SKF Karate, reaching black belt typically takes several years of consistent training, following the SKF belt grading syllabus.',
        },
      },
    ],
  }

  return <JsonLdScript data={faqSchema} />
}

export default function GradingLayout({ children }: { children: React.ReactNode }) {
  const breadcrumbJsonLd = buildBreadcrumbJsonLd('Grading', '/grading')

  return (
    <>
      <JsonLdScript data={breadcrumbJsonLd} />
      <JsonLd />
      {children}
    </>
  )
}
