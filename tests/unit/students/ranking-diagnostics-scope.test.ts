import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  staff: { id: 'staff_1', role: 'admin', branchScope: 'all' } as {
    id: string
    role: string
    branchScope?: string
  },
  athlete: {
    id: 'ath_1',
    skfId: 'SKF24001',
    firstName: 'Meera',
    lastName: 'Nair',
    branchName: 'M P Sports Club',
    currentBelt: 'brown-i',
    pointsBalance: 999,
    achievements: [
      { id: 'a1', type: 'tournament-gold', date: '2026-01-01', pointsAwarded: 100, sourceEventId: 'evt_1' },
    ],
  } as Record<string, unknown>,
}))

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  resolveFeeTrackStaffToken: vi.fn(async () => state.staff),
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: vi.fn(async () => state.athlete),
}))

import { GET } from '@/app/api/admin/ranking-diagnostics/route'

function request() {
  return new Request('http://localhost/api/admin/ranking-diagnostics?skfId=SKF24001', {
    headers: {
      'x-feetrack-api-key': 'test-feetrack-api-key-123456',
      'x-feetrack-staff-token': 'test-staff-token',
    },
  })
}

beforeEach(() => {
  vi.stubEnv('FEETRACK_API_KEY', 'test-feetrack-api-key-123456')
  state.staff = { id: 'staff_1', role: 'admin', branchScope: 'all' }
  state.athlete = {
    id: 'ath_1',
    skfId: 'SKF24001',
    firstName: 'Meera',
    lastName: 'Nair',
    branchName: 'M P Sports Club',
    currentBelt: 'brown-i',
    pointsBalance: 999,
    achievements: [
      { id: 'a1', type: 'tournament-gold', date: '2026-01-01', pointsAwarded: 100, sourceEventId: 'evt_1' },
    ],
  }
})

describe('ranking diagnostics branch scope', () => {
  it('denies a scoped staff member reading another branch by SKF ID', async () => {
    state.staff = { id: 'staff_1', role: 'fee_manager', branchScope: 'Herohalli' }

    const response = await GET(request())

    expect(response.status).toBe(403)
  })

  it('accepts a legacy branch alias for the same scope', async () => {
    state.staff = { id: 'staff_1', role: 'fee_manager', branchScope: 'Hero Martial Arts Club' }
    state.athlete = { ...state.athlete, branchName: 'Herohalli' }

    const response = await GET(request())

    expect(response.status).toBe(200)
  })

  it('keeps reward points separate from stored achievement points', async () => {
    const response = await GET(request())
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.data.totalAchievementPoints).toBe(100)
    expect(payload.data.rewardPointsExcluded).toBe(999)
  })
})
