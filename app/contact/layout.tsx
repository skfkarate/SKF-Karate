import JsonLdScript from '@/components/JsonLdScript'
import { buildBreadcrumbJsonLd, buildFaqJsonLd, buildSeoMetadata } from '@/data/constants/seo'

export const metadata = buildSeoMetadata(
  '/contact',
  "Find your nearest SKF Karate training centre — M P Sports Club and Herohalli in Bengaluru, and Kunigal in Karnataka. Contact SKF today.",
  { title: "Contact SKF | Karate Classes Near You | Branches Across Karnataka & India" }
)

export default function ContactLayout({ children }: { children: React.ReactNode }) {
  const breadcrumbJsonLd = buildBreadcrumbJsonLd('Contact', '/contact')
  const faqJsonLd = buildFaqJsonLd([
    {
      question: 'What age can my child start training?',
      answer:
        'We accept students starting from age 5. Early training builds foundational motor skills, focus, and discipline.',
    },
    {
      question: 'Do I need any prior martial arts experience?',
      answer:
        'Not at all. Our beginner batches are designed specifically for zero-experience individuals of all ages.',
    },
    {
      question: 'What are the training fees?',
      answer:
        'Fees vary slightly by branch and program (group vs personal training). Please book a free trial and our Sensei will discuss the structure during your visit.',
    },
    {
      question: 'What gear do I need for the first class?',
      answer:
        'Just comfortable athletic wear (track pants and a t-shirt). Once enrolled, you will need to purchase the official SKF Karate Gi.',
    },
    {
      question: 'Are the certificates valid globally?',
      answer:
        'SKF records belt gradings and tournament results in each student\'s digital profile, and certificates issued by SKF can be checked through the certificate verification page.',
    },
  ])

  return (
    <>
      <JsonLdScript data={breadcrumbJsonLd} />
      <JsonLdScript data={faqJsonLd} />
      {children}
    </>
  )
}
