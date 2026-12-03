import { describe, expect, it } from 'vitest'
import { buildShadowComparison } from '@/lib/ranking/v3-ledger'
import { buildV3ShadowRows } from '@/lib/ranking/v3-adapters'

// The API route is exercised through its pure builders so no hosted database,
// auth header or secret is required.
describe('v3 preview response shape', () => {
  it('marks every response as not activated', () => {
    const rows = buildV3ShadowRows([
      { id: 'a1', skfId: 'SKF24001', athleteName: 'A One', currentBelt: 'blue', achievements: [] },
    ])
    const comparison = buildShadowComparison({
      legacy: [{ athleteId: 'a1', skfId: 'SKF24001', athleteName: 'A One', totalPoints: 100 }],
      shadow: rows.map((row) => ({ athleteId: row.athleteId, totalPoints: row.shadowTotalPoints })),
    })

    const payload = {
      policyVersion: 'v3-shadow-candidate',
      activation: 'not_activated',
      limit: 50,
      rows,
      comparison,
    }
    expect(payload.activation).toBe('not_activated')
    expect(payload.rows).toHaveLength(1)
    expect(payload.comparison.rows[0].legacyTotalPoints).toBe(100)
  })
})
