import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { searchAthletesByNameLive } from '@/lib/server/repositories/athletes-live'
import { normaliseSkfId } from '@/lib/utils/registration'

const ENV_KEYS = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
] as const
const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]])
) as Record<(typeof ENV_KEYS)[number], string | undefined>

describe('athlete search linkage', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key]
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })

  it('normalizes branch-year imports into canonical SKF IDs', () => {
    expect(normaliseSkfId('mp25 001')).toBe('SKF25MP001')
  })

  it('preserves a reserved all-zero SKF test ID for portal authentication', () => {
    expect(normaliseSkfId('SKF0000000')).toBe('SKF0000000')
  })

  it('finds public athletes by SKF ID, not only by name', async () => {
    const results = await searchAthletesByNameLive('skf24rj042')

    expect(results[0]).toEqual(
      expect.objectContaining({
        skfId: 'SKF24RJ042',
        firstName: 'Rohan',
      })
    )
  })
})
