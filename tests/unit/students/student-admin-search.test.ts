import { beforeEach, describe, expect, it, vi } from 'vitest'

type Call = { method: string; args: unknown[] }

const state = vi.hoisted(() => ({
  calls: [] as Call[],
  rows: [] as Array<Record<string, unknown>>,
  count: 0,
  error: null as unknown,
  columns: '',
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: {
    from: (table: string) => {
      if (table !== 'athletes') throw new Error(`Unexpected table ${table}`)
      const query: Record<string, unknown> = {}
      const record = (method: string) => (...args: unknown[]) => {
        state.calls.push({ method, args })
        return query
      }
      query.select = (columns: string) => {
        state.columns = columns
        state.calls.push({ method: 'select', args: [columns] })
        return query
      }
      for (const method of ['ilike', 'in', 'eq', 'or', 'order']) {
        query[method] = record(method)
      }
      query.range = async (from: number, to: number) => {
        state.calls.push({ method: 'range', args: [from, to] })
        return { data: state.rows, error: state.error, count: state.count }
      }
      return query
    },
  },
}))

import {
  authorizedBranches,
  searchStudents,
} from '@/lib/server/services/student-admin.service'

function session(role: string, branchScope: string) {
  return {
    expires: '2099-01-01T00:00:00.000Z',
    user: { id: 'staff_test', name: 'Tester', role, branchScope },
  } as never
}

function argsOf(method: string) {
  return state.calls.filter((call) => call.method === method).map((call) => call.args)
}

beforeEach(() => {
  state.calls = []
  state.rows = []
  state.count = 0
  state.error = null
  state.columns = ''
})

describe('student search authorization and pagination', () => {
  it('selects only the minimal display fields, never contact or birth data', async () => {
    await searchStudents(session('admin', 'all'), {})
    expect(state.columns).toContain('skf_id')
    expect(state.columns).toContain('branch_name')
    expect(state.columns).not.toContain('phone')
    expect(state.columns).not.toContain('email')
    expect(state.columns).not.toContain('date_of_birth')
    expect(state.columns).not.toContain('parent_name')
  })

  it('forces a branch-scoped administrator onto their own branch', async () => {
    await searchStudents(session('fee_manager', 'M P Sports Club'), {})
    expect(argsOf('ilike')).toEqual([['branch_name', 'M P Sports Club']])
  })

  it('refuses a branch filter outside the administrator branch scope', async () => {
    await expect(
      searchStudents(session('fee_manager', 'M P Sports Club'), { branch: 'Herohalli' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })

  it('treats legacy and current branch names as the same scope', async () => {
    await searchStudents(session('instructor', 'Herohalli'), { branch: 'Hero Martial Arts Club' })
    // The alias is accepted, and the stored scope label is still enforced.
    expect(argsOf('ilike')).toEqual([['branch_name', 'Herohalli']])
  })

  it('computes the page range instead of loading every student', async () => {
    await searchStudents(session('admin', 'all'), { page: 3, pageSize: 20 })
    expect(argsOf('range')).toEqual([[40, 59]])
  })

  it('tolerates legacy belt storage formats in the belt filter', async () => {
    await searchStudents(session('admin', 'all'), { belt: 'brown-i' })
    const [, variants] = argsOf('in')[0]
    expect(variants).toEqual(expect.arrayContaining(['brown i', 'brown_i', 'brown-i']))
  })

  it('applies a token per search word across ID and name', async () => {
    await searchStudents(session('admin', 'all'), { query: 'Meera Nair' })
    const filters = argsOf('or').map(([value]) => String(value))
    expect(filters).toHaveLength(2)
    expect(filters[0]).toContain('skf_id.ilike.*Meera*')
    expect(filters[1]).toContain('last_name.ilike.*Nair*')
  })

  it('reports a failed read as a failure rather than an empty directory', async () => {
    state.error = { code: '500', message: 'synthetic failure' }
    await expect(searchStudents(session('admin', 'all'), {})).rejects.toMatchObject({
      code: 'STUDENT_SEARCH_FAILED',
    })
  })

  it('rejects a role that is not allowed to read students', async () => {
    await expect(searchStudents(session('visitor', 'all'), {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
    })
    expect(state.calls).toHaveLength(0)
  })
})

describe('authorized branch list', () => {
  it('returns every configured branch for an all-branch administrator', () => {
    const branches = authorizedBranches(session('admin', 'all'))
    expect(branches.length).toBeGreaterThan(1)
    expect(branches.every((branch) => branch.value === branch.label)).toBe(true)
  })

  it('returns only the scoped branch for a branch-bound administrator', () => {
    const branches = authorizedBranches(session('fee_manager', 'MPSC'))
    expect(branches).toEqual([{ value: 'M P Sports Club', label: 'M P Sports Club' }])
  })

  it('never widens an unknown scope to every branch', () => {
    const branches = authorizedBranches(session('fee_manager', 'Some New Centre'))
    expect(branches).toEqual([{ value: 'Some New Centre', label: 'Some New Centre' }])
  })
})
