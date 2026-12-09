import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const supabaseState = vi.hoisted(() => ({
  ranges: [] as Array<{ from: number; to: number }>,
  orders: [] as Array<{ column: string; options: unknown }>,
  selects: [] as string[],
  rows: [] as Row[],
  failAtOffset: null as number | null,
  from: vi.fn(),
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: {
    from: supabaseState.from,
  },
}))

function makeRow(i: number, createdAt = '2026-01-01T00:00:00.000Z'): Row {
  return {
    id: `ath_${String(i).padStart(4, '0')}`,
    skf_id: `SKF26MP${String(i).padStart(3, '0')}`,
    first_name: `First${i}`,
    last_name: `Last${i}`,
    date_of_birth: '2012-01-01',
    gender: 'male',
    branch_name: 'M P Sports Club',
    current_belt: 'white',
    join_date: '2026-01-01',
    status: 'active',
    achievements: [],
    created_at: createdAt,
    updated_at: createdAt,
  }
}

function setupRows(rows: Row[]) {
  supabaseState.rows = rows
  supabaseState.ranges = []
  supabaseState.orders = []
  supabaseState.selects = []
  supabaseState.failAtOffset = null

  supabaseState.from.mockImplementation((table: string) => {
    if (table !== 'athletes') throw new Error(`Unexpected table ${table}`)

    const query: any = {}
    query.select = (columns: string) => {
      supabaseState.selects.push(columns)
      return query
    }
    query.order = (column: string, options: unknown) => {
      supabaseState.orders.push({ column, options })
      return query
    }
    query.range = async (from: number, to: number) => {
      supabaseState.ranges.push({ from, to })
      if (supabaseState.failAtOffset === from) {
        return { data: null, error: { code: '500', message: 'synthetic failure' } }
      }
      return { data: supabaseState.rows.slice(from, to + 1), error: null }
    }
    return query
  })
}

describe('athletes-live pagination', () => {
  beforeEach(() => {
    vi.resetModules()
    supabaseState.from.mockReset()
  })

  const cases: Array<[string, number]> = [
    ['zero athletes', 0],
    ['one athlete', 1],
    ['999 athletes', 999],
    ['1000 athletes', 1000],
    ['1001 athletes', 1001],
    ['2000 athletes', 2000],
    ['2500 athletes', 2500],
  ]

  for (const [label, count] of cases) {
    it(`readAthletesByColumnsFromDatabase returns all records for ${label}`, async () => {
      const rows = Array.from({ length: count }, (_, i) => makeRow(i + 1))
      setupRows(rows)

      const { readAthletesByColumnsFromDatabase } = await import('@/lib/server/repositories/athletes-live')
      const result = await readAthletesByColumnsFromDatabase(['id', 'skf_id', 'first_name'])

      expect(result).toHaveLength(count)
      expect(result.map((r) => r.id)).toEqual(rows.map((r) => r.id))

      // No duplicates
      const ids = new Set(result.map((r) => r.id))
      expect(ids.size).toBe(count)

      // Expected range calls: full pages of 1000 + terminal partial/empty as needed
      const expectedRanges: Array<{ from: number; to: number }> = []
      let offset = 0
      while (true) {
        expectedRanges.push({ from: offset, to: offset + 999 })
        const remaining = count - offset
        if (remaining <= 0) break // empty page case
        if (remaining < 1000) break
        offset += 1000
      }
      expect(supabaseState.ranges).toEqual(expectedRanges)

      // Deterministic ordering: created_at desc, id desc on every page query
      expect(supabaseState.orders).toHaveLength(supabaseState.ranges.length * 2)
      for (let i = 0; i < supabaseState.ranges.length; i++) {
        expect(supabaseState.orders[i * 2]).toEqual({ column: 'created_at', options: { ascending: false } })
        expect(supabaseState.orders[i * 2 + 1]).toEqual({ column: 'id', options: { ascending: false } })
      }
    })
  }

  it('handles multiple full pages followed by an empty terminal page (exact multiple of page size)', async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => makeRow(i + 1))
    setupRows(rows)

    const { readAthletesByColumnsFromDatabase } = await import('@/lib/server/repositories/athletes-live')
    const result = await readAthletesByColumnsFromDatabase(['id'])

    expect(result).toHaveLength(2000)
    // 0-999 (full), 1000-1999 (full), 2000-2999 (empty)
    expect(supabaseState.ranges).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
      { from: 2000, to: 2999 },
    ])
  })

  it('handles final partial page', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => makeRow(i + 1))
    setupRows(rows)

    const { readAthletesByColumnsFromDatabase } = await import('@/lib/server/repositories/athletes-live')
    const result = await readAthletesByColumnsFromDatabase(['id'])

    expect(result).toHaveLength(1001)
    expect(supabaseState.ranges).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
    ])
  })

  it('preserves records with identical primary ordering values (stable secondary key by id)', async () => {
    const sameDate = '2026-05-01T00:00:00.000Z'
    const rows = Array.from({ length: 1005 }, (_, i) => makeRow(i + 1, sameDate))
    setupRows(rows)

    const { readAthletesByColumnsFromDatabase } = await import('@/lib/server/repositories/athletes-live')
    const result = await readAthletesByColumnsFromDatabase(['id', 'created_at'])

    expect(result).toHaveLength(1005)
    expect(new Set(result.map((r) => r.id)).size).toBe(1005)
    // Verify the secondary sort was requested
    expect(supabaseState.orders[1]).toEqual({ column: 'id', options: { ascending: false } })
  })

  it('propagates query failure', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => makeRow(i + 1))
    setupRows(rows)
    supabaseState.failAtOffset = 1000

    const { readAthletesByColumnsFromDatabase } = await import('@/lib/server/repositories/athletes-live')
    await expect(readAthletesByColumnsFromDatabase(['id'])).rejects.toEqual({
      code: '500',
      message: 'synthetic failure',
    })
  })

  it('readAllAthletesFromDatabase also paginates completely with stable ordering', async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => makeRow(i + 1))
    setupRows(rows)

    const { readAllAthletesFromDatabase } = await import('@/lib/server/repositories/athletes-live')
    const result = await readAllAthletesFromDatabase()

    expect(result).toHaveLength(2500)
    expect(new Set(result.map((r) => r.id)).size).toBe(2500)
    expect(supabaseState.ranges).toEqual([
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
      { from: 2000, to: 2999 },
    ])
    expect(supabaseState.orders).toHaveLength(supabaseState.ranges.length * 2)
    for (let i = 0; i < supabaseState.ranges.length; i++) {
      expect(supabaseState.orders[i * 2]).toEqual({ column: 'created_at', options: { ascending: false } })
      expect(supabaseState.orders[i * 2 + 1]).toEqual({ column: 'id', options: { ascending: false } })
    }
  })
})
