import { buildSeoMetadata } from '@/data/constants/seo'

export const metadata = buildSeoMetadata(
  '/about',
  "About SKF – Sports Karate Do Fitness and Self-Defense Association, a Wado Ryu Karate-Do association in Karnataka. Student profiles, association rankings and achievement records, and how SKF trains.",
  { title: "About SKF | Wado Ryu Karate-Do Association in Karnataka" }
)

export default function AboutLayout({ children }: { children: React.ReactNode }) {
  return children
}
