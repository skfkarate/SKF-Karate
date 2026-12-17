import { notFound, redirect } from 'next/navigation'

import AthleteProfileClient from '@/app/_components/athlete/profile/AthleteProfileClient'
import { buildRestoredAthleteProfileData } from '@/app/_components/athlete/profile/athleteProfileData'
import { getAthleteBySkfIdLive, getAthleteRankLive } from '@/lib/server/repositories/athletes-live'
import { listPublicCertificationsForAthlete } from '@/lib/certificates/registry'
import { getAllEventsLive } from '@/lib/server/repositories/events-live'
import { getBranchCoachNameMapLive } from '@/lib/server/repositories/senseis-live'
import { resolveServerAthleteProfilePhoto } from '@/lib/server/profile-photos'
import { absoluteMediaUrl, absoluteSiteUrl } from '@/data/constants/siteConfig'

export async function generateMetadata({ params }: { params: Promise<{ skfId: string }> }) {
  const { skfId } = await params
  const athlete = await getAthleteBySkfIdLive(skfId)

  if (!athlete || !athlete.isPublic) {
    return {
      title: 'SKF Karate',
      robots: { index: false, follow: false },
    }
  }

  const name = `${athlete.firstName} ${athlete.lastName}`
  const canonicalSkfId = athlete.skfId || skfId
  const canonicalUrl = absoluteSiteUrl(`/athlete/${canonicalSkfId}`)
  const imageUrl = absoluteMediaUrl(resolveServerAthleteProfilePhoto(athlete))

  const title = `${name} — ${athlete.currentBelt} Belt | SKF Karate`
  const description = `${name} · ${athlete.currentBelt} Belt · SKF Karate ${athlete.branchName}. Official athlete profile, achievements and certification records.`

  return {
    title,
    description,
    robots: { index: true, follow: true },
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      title,
      description,
      type: 'profile',
      url: canonicalUrl,
      images: [{ url: imageUrl, width: 1200, height: 630, alt: `${name} SKF Karate profile` }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [imageUrl],
    },
  }
}

export default async function AthleteProfilePage({ params }: { params: Promise<{ skfId: string }> }) {
  const { skfId } = await params
  const athlete = await getAthleteBySkfIdLive(skfId)

  // Approved public profiles remain visible after discontinuation.
  // Consent/public-profile approval is the gate; membership status is not.
  if (!athlete || !athlete.isPublic) {
    notFound()
  }

  if (athlete.skfId && athlete.skfId !== skfId) {
    redirect(`/athlete/${encodeURIComponent(athlete.skfId)}`)
  }

  const [rankInfo, allEvents, branchCoachMap, certifications] = await Promise.all([
    getAthleteRankLive(athlete.id),
    getAllEventsLive(),
    getBranchCoachNameMapLive(),
    listPublicCertificationsForAthlete(athlete.skfId),
  ])
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const profile = buildRestoredAthleteProfileData(athlete as any, rankInfo, allEvents, branchCoachMap)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return <AthleteProfileClient {...(profile as any)} certifications={certifications} />
}
