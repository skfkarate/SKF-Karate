import { redirect } from 'next/navigation'

import { requirePortalAthlete } from '@/lib/server/auth/require-portal-athlete'
import { FeeLedgerService } from '@/src/server/services/fee-ledger.service'
import { isExternallyManagedBranch } from '@/data/constants/branches'

import FeesClient from './FeesClient'


export default async function FeesPage() {
  const { athlete, session } = await requirePortalAthlete({ callbackUrl: '/portal/fees' })

  // Externally managed branches (e.g. Kunigal) collect fees locally.
  if (isExternallyManagedBranch(athlete?.branchName || session?.branch)) {
    redirect('/portal/dashboard')
  }

  // Use the smart ledger service which auto-generates missing months based on the student's personal fee amount
  // It handles customized/decremented fees per student securely.
  if (!session.skfId) {
    redirect('/portal/login')
  }
  const skfId = session.skfId
  const ledgerData = await FeeLedgerService.getPortalLedger(skfId)

  return (
    <FeesClient
      feeRecords={ledgerData.entries}
      credits={ledgerData.credits}
      athleteSkfId={skfId}
    />
  )
}
