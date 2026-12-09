import { beforeEach, describe, expect, it, vi } from 'vitest'

type Filter = { kind: 'eq' | 'is'; column: string; value: unknown }

const state = vi.hoisted(() => ({
  updates: [] as Array<Record<string, unknown>>,
  filters: [] as Filter[],
  currentRow: null as Record<string, unknown> | null,
  updateResult: null as unknown,
  rpcResult: null as unknown,
  rpc: vi.fn(),
  from: vi.fn(),
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: { from: state.from, rpc: state.rpc },
}))

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ath_1',
    skf_id: 'SKF24001',
    first_name: 'Test',
    last_name: 'Student',
    date_of_birth: '2015-01-01',
    gender: 'female',
    branch_name: 'M P Sports Club',
    current_belt: 'brown-i',
    join_date: '2024-01-10',
    status: 'active',
    achievements: [],
    created_at: '2024-01-10T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  state.updates = []
  state.filters = []
  state.currentRow = row()
  state.updateResult = { data: row({ first_name: 'Corrected' }), error: null }
  state.rpcResult = { data: row({ first_name: 'Corrected' }), error: null }
  state.rpc.mockReset()
  state.rpc.mockImplementation(async () => state.rpcResult)
  state.from.mockReset()
  state.from.mockImplementation((table: string) => {
    if (table !== 'athletes') throw new Error(`Unexpected table ${table}`)

    const updateChain: Record<string, unknown> = {
      eq: (column: string, value: unknown) => {
        state.filters.push({ kind: 'eq', column, value })
        return updateChain
      },
      is: (column: string, value: unknown) => {
        state.filters.push({ kind: 'is', column, value })
        return updateChain
      },
      select: () => updateChain,
      maybeSingle: async () => state.updateResult,
    }

    const selectChain: Record<string, unknown> = {
      eq: () => selectChain,
      order: () => selectChain,
      single: async () =>
        state.currentRow ? { data: state.currentRow, error: null } : { data: null, error: { code: 'PGRST116' } },
    }

    return {
      update: (payload: Record<string, unknown>) => {
        state.updates.push(payload)
        return updateChain
      },
      select: () => selectChain,
    }
  })
})

describe('column-scoped athlete writes', () => {
  it('writes only the edited profile columns plus updated_at', async () => {
    const { updateAthleteProfileFieldsLive } = await import('@/lib/server/repositories/athletes-live')

    await updateAthleteProfileFieldsLive(
      'ath_1',
      { first_name: 'Corrected', last_name: '', phone: null },
      { first_name: 'Test', last_name: 'Student', phone: '9876543210' },
    )

    const payload = state.updates[0]
    expect(payload).toMatchObject({
      first_name: 'Corrected',
      last_name: '',
      phone: null,
    })
    expect(Object.keys(payload).sort()).toEqual(['first_name', 'last_name', 'phone', 'updated_at'])
    // Protected columns are never carried by an ordinary profile correction.
    for (const key of ['current_belt', 'branch_name', 'status', 'achievements', 'monthly_fee', 'skf_id']) {
      expect(payload[key]).toBeUndefined()
    }
  })

  it('guards each edited column with a compare-and-swap predicate', async () => {
    const { updateAthleteProfileFieldsLive } = await import('@/lib/server/repositories/athletes-live')

    await updateAthleteProfileFieldsLive(
      'ath_1',
      { first_name: 'Corrected', phone: null },
      { first_name: 'Test', phone: null },
    )

    expect(state.filters).toEqual([
      { kind: 'eq', column: 'id', value: 'ath_1' },
      { kind: 'eq', column: 'first_name', value: 'Test' },
      { kind: 'is', column: 'phone', value: null },
    ])
  })

  it('refuses a stale correction when another writer already changed the field', async () => {
    state.updateResult = { data: null, error: null }
    const { updateAthleteProfileFieldsLive } = await import('@/lib/server/repositories/athletes-live')

    await expect(
      updateAthleteProfileFieldsLive(
        'ath_1',
        { first_name: 'Corrected' },
        { first_name: 'Test' },
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining('changed since'),
    })
  })

  it('publishes sporting fields without rewriting profile or contact columns', async () => {
    const { updateAthleteSportingFieldsLive } = await import('@/lib/server/repositories/athletes-live')

    await updateAthleteSportingFieldsLive('ath_1', {
      achievements: [{ id: 'a1', type: 'tournament', date: '2026-01-01', pointsAwarded: 100 }],
      currentBelt: 'black',
    })

    const payload = state.updates[0]
    expect(Object.keys(payload).sort()).toEqual(['achievements', 'current_belt', 'updated_at'])
    for (const key of ['first_name', 'last_name', 'phone', 'email', 'photo_url', 'branch_name', 'status']) {
      expect(payload[key]).toBeUndefined()
    }
  })

  it('updates a photograph without touching profile or sporting fields', async () => {
    const { updateAthletePhotoFieldLive } = await import('@/lib/server/repositories/athletes-live')

    await updateAthletePhotoFieldLive('ath_1', 'https://example.test/photo.jpg')

    const payload = state.updates[0]
    expect(Object.keys(payload).sort()).toEqual(['photo_url', 'updated_at'])
  })
})

describe('atomic profile update with audit', () => {
  const audit = {
    actorId: 'staff_admin',
    actorName: 'Admin',
    actorRole: 'admin',
    skfId: 'SKF24001',
    before: { firstName: 'Test' },
    after: { firstName: 'Corrected' },
    fields: ['first_name'],
  }

  it('commits the athlete update and audit through one database call', async () => {
    const { updateAthleteProfileWithAuditLive } = await import('@/lib/server/repositories/athletes-live')

    const result = await updateAthleteProfileWithAuditLive(
      'ath_1',
      { first_name: 'Corrected', last_name: '' },
      { first_name: 'Test', last_name: 'Student' },
      audit,
      'M P Sports Club',
    )

    expect(result?.firstName).toBe('Corrected')
    expect(state.rpc).toHaveBeenCalledWith('update_student_profile_with_audit', {
      p_athlete_id: 'ath_1',
      p_patch: { first_name: 'Corrected', last_name: '' },
      p_expected: { first_name: 'Test', last_name: 'Student' },
      p_expected_branch: 'M P Sports Club',
      p_actor_id: 'staff_admin',
      p_actor_name: 'Admin',
      p_actor_role: 'admin',
      p_skf_id: 'SKF24001',
      p_before: { firstName: 'Test' },
      p_after: { firstName: 'Corrected' },
      p_metadata: { fields: ['first_name'] },
    })
  })

  it('fails the save when the audit half fails instead of silently committing', async () => {
    state.rpcResult = { data: null, error: { code: '23514', message: 'audit insert rejected' } }
    const { updateAthleteProfileWithAuditLive } = await import('@/lib/server/repositories/athletes-live')

    await expect(
      updateAthleteProfileWithAuditLive(
        'ath_1',
        { first_name: 'Corrected' },
        { first_name: 'Test' },
        audit,
      ),
    ).rejects.toBeTruthy()
    // The mutation is never retried through a separate non-atomic path.
    expect(state.updates).toHaveLength(0)
  })

  it('fails closed when migration 070 is not installed', async () => {
    state.rpcResult = {
      data: null,
      error: { code: 'PGRST202', message: 'Could not find the function public.update_student_profile_with_audit' },
    }
    const { updateAthleteProfileWithAuditLive } = await import('@/lib/server/repositories/athletes-live')

    await expect(
      updateAthleteProfileWithAuditLive(
        'ath_1',
        { first_name: 'Corrected' },
        { first_name: 'Test' },
        audit,
      ),
    ).rejects.toMatchObject({ status: 503 })
  })

  it('reports a stale guard as a conflict rather than as success', async () => {
    state.rpcResult = { data: null, error: null }
    const { updateAthleteProfileWithAuditLive } = await import('@/lib/server/repositories/athletes-live')

    await expect(
      updateAthleteProfileWithAuditLive(
        'ath_1',
        { first_name: 'Corrected' },
        { first_name: 'Stale' },
        audit,
      ),
    ).rejects.toMatchObject({ status: 409 })
  })
})
