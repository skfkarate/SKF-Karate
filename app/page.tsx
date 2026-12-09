import HomeHero from '@/app/_components/pages/home/HomeHero'
import './home.css'
import { Metadata } from 'next'
import { preload } from 'react-dom'
import JsonLdScript from '@/components/JsonLdScript'
import { buildHomeJsonLd, buildSeoMetadata } from '@/data/constants/seo'

export const metadata: Metadata = buildSeoMetadata(
  '/',
  "SKF (Sports Karate Do Fitness and Self-Defense Association) — a Wado Ryu Karate-Do association in Karnataka. Every student keeps a digital record of belt gradings, tournament results and achievements. Karate training, tournaments and self-defence in Bengaluru (M P Sports Club, Herohalli) and Kunigal."
)

export default function HomePage() {
  preload('/videos/august-4th-poster.webp', {
    as: 'image',
    fetchPriority: 'high',
  })

  const orgSchema = buildHomeJsonLd()

  return (
    <div className="home">
      <div className="home-orb home-orb--1" />
      <div className="home-orb home-orb--2" />

      <JsonLdScript data={orgSchema} />
      <HomeHero />
    </div>
  )
}
