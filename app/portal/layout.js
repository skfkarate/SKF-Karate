import './portal.css'
import AthleteHubNav from '@/app/_components/portal/AthleteHubNav'
import { buildNoIndexMetadata } from '@/data/constants/seo'

import { getPortalAthleteFromCookies } from '@/lib/server/auth/require-portal-athlete'

export const metadata = buildNoIndexMetadata(
  '/portal',
  'Access your SKF Karate athlete profile, home practice videos, certificates, rankings, timetable, and fees through the private athlete portal.'
)

// Portal chrome resolves the session cookie before rendering. With
// cacheComponents enabled, this is a deliberately blocking, authenticated
// route: an instant static shell would show the wrong navigation state.
export const instant = false

export default async function PortalLayout({ children }) {
  let portal = null

  try {
    portal = await getPortalAthleteFromCookies({ allowCertificateOwner: true })
  } catch {
    portal = null
  }

  const certificateOwnerOnly = Boolean(portal?.certificateOwnerOnly)
  return (
    <div className="hub-layout">
      <AthleteHubNav
        currentSession={portal?.session}
        currentAthlete={portal?.athlete}
        certificateOwnerOnly={certificateOwnerOnly}
      />
      <main className="hub-main">
        {certificateOwnerOnly && (
          <div style={{margin:'4.5rem 16px 12px',padding:'10px 12px',border:'1px solid rgba(200,184,138,.25)',borderRadius:10,color:'#f5f0e8',background:'rgba(255,255,255,.04)'}}>
            Certificate access only. Training, fees, and other portal services are not active for this account.
          </div>
        )}
        {children}
      </main>
    </div>
  )
}
