import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  athlete: null as Record<string, unknown> | null,
  receipts: { data: [] as Array<Record<string, unknown>> | null, error: null as unknown },
  certificates: { data: [] as Array<Record<string, unknown>> | null, error: null as unknown },
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: {
    from: (table: string) => {
      const result = table === 'fee_records' ? state.receipts : state.certificates
      const chain: Record<string, unknown> = {}
      for (const method of ['select', 'eq', 'not', 'in']) {
        chain[method] = () => chain
      }
      chain.order = async () => result
      return chain
    },
  },
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: async () => state.athlete,
  updateAthleteProfileWithAuditLive: vi.fn(),
}))

vi.mock('@/lib/server/repositories/grading-attempts', () => ({
  listGradingAttempts: vi.fn(),
  readQualification: vi.fn(),
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: { getStudent: vi.fn() },
}))

import {
  buildStudentProfileDto,
  getStudentDocuments,
} from '@/lib/server/services/student-admin.service'

function athlete(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ath_1',
    skfId: 'SKF24001',
    firstName: 'Meera',
    lastName: 'Nair',
    parentName: 'Parent',
    phone: '9876543210',
    email: '',
    dateOfBirth: '2015-01-01',
    gender: 'female',
    photoUrl: null,
    branchName: 'M P Sports Club',
    currentBelt: 'brown-i',
    joinDate: '2024-01-10',
    status: 'active',
    batch: 'Evening',
    isPublic: true,
    updatedAt: '2026-01-01T00:00:00.000Z',
    achievements: [],
    pointsBalance: 0,
    pointsLifetime: 0,
    ...overrides,
  }
}

function session(role = 'admin', branchScope = 'all') {
  return {
    expires: '2099-01-01T00:00:00.000Z',
    user: { id: 'staff_test', name: 'Tester', role, branchScope },
  } as never
}

beforeEach(() => {
  // Verification runs may export a loopback app URL. The unit suite asserts the
  // trusted default explicitly, so clear ambient configuration for determinism.
  vi.stubEnv('NEXT_PUBLIC_APP_URL', '')
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', '')
  state.athlete = athlete()
  state.receipts = { data: [], error: null }
  state.certificates = { data: [], error: null }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('authoritative profile DTO', () => {
  it('represents an absent surname as an empty string and never null', () => {
    const dto = buildStudentProfileDto(athlete({ lastName: '', batch: 'Morning' }) as never)
    expect(dto.lastName).toBe('')
    expect(dto.meta.expected.last_name).toBe('')
    expect(dto.batch).toBe('Morning')
    expect(dto.meta.expected.first_name).toBe('Meera')
    expect(dto.meta.expected.date_of_birth).toBe('2015-01-01')
  })
})

describe('student documents with per-source availability', () => {
  it('builds an absolute trusted verification URL and never exposes a storage path', async () => {
    state.certificates = {
      data: [
        {
          enrollment_id: 'enr_1',
          issued_at: '2026-01-01T00:00:00.000Z',
          verification_code: 'ABC123',
          certificate_number: 'C-1',
          certificate_type: 'grading',
          status: 'issued',
          published_at: null,
          storage_path: 'private/certificates/C-1.pdf',
        },
      ],
      error: null,
    }

    const documents = await getStudentDocuments(session(), { skfId: 'SKF24001' })

    expect(documents.sources).toEqual({ receipts: 'ok', certificates: 'ok' })
    expect(documents.certificates[0].verifyUrl).toBe(
      'https://www.skfkarate.org/verify/c/ABC123',
    )
    expect(documents.certificates[0].verifyPath).toBe('/verify/c/ABC123')
    expect(JSON.stringify(documents.certificates[0])).not.toContain('private/certificates')
  })

  it('honours a configured trusted base and ignores any client-supplied origin', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://backend.example.test/')
    state.certificates = {
      data: [
        {
          enrollment_id: 'enr_1',
          issued_at: '2026-01-01T00:00:00.000Z',
          verification_code: 'ABC123',
          certificate_number: 'C-1',
          certificate_type: 'grading',
          status: 'issued',
          published_at: null,
          storage_path: 'private/certificates/C-1.pdf',
        },
      ],
      error: null,
    }

    const documents = await getStudentDocuments(session(), {
      skfId: 'SKF24001',
      origin: 'https://evil.example.test',
    })

    expect(documents.certificates[0].verifyUrl).toBe(
      'https://backend.example.test/verify/c/ABC123',
    )
  })

  it('reports one failed source as partial instead of an empty success', async () => {
    state.receipts = { data: [], error: { code: '500', message: 'receipt read failed' } }

    const documents = await getStudentDocuments(session(), { skfId: 'SKF24001' })

    expect(documents.sources).toEqual({ receipts: 'error', certificates: 'ok' })
    expect(documents.partial).toBe(true)
    expect(documents.available).toBe(true)
  })

  it('reports a missing certificates relation as unavailable, not as a failure', async () => {
    state.certificates = { data: null, error: { code: '42P01', message: 'relation does not exist' } }

    const documents = await getStudentDocuments(session(), { skfId: 'SKF24001' })

    expect(documents.sources.certificates).toBe('unavailable')
    expect(documents.available).toBe(true)
    expect(documents.partial).toBe(true)
  })

  it('reports both failed sources as unavailable rather than presenting empty lists as success', async () => {
    state.receipts = { data: null, error: { code: '500', message: 'receipt read failed' } }
    state.certificates = { data: null, error: { code: '500', message: 'certificate read failed' } }

    const documents = await getStudentDocuments(session(), { skfId: 'SKF24001' })

    expect(documents.available).toBe(false)
    expect(documents.partial).toBe(false)
    expect(documents.sources).toEqual({ receipts: 'error', certificates: 'error' })
  })

  it('denies a cross-branch student before reading any document source', async () => {
    state.athlete = athlete({ branchName: 'Herohalli' })
    await expect(
      getStudentDocuments(session('fee_manager', 'M P Sports Club'), { skfId: 'SKF24001' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' })
  })
})
