/**
 * Participation pricing and event fee generation (E3).
 *
 * The service is exercised against a small in-memory Supabase double so the
 * precedence rules, preview/generation agreement, config persistence and the
 * paid-record guards are all checked on the real service code path.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  configRow: null as Record<string, unknown> | null,
  feeRows: [] as Record<string, unknown>[],
  athletes: [] as Array<Record<string, unknown>>,
  event: {
    id: 'evt_fee',
    name: 'Winter Open',
    type: 'tournament',
    date: '2026-07-12',
    hostingBranch: 'M P Sports Club',
    participants: [
      { skfId: 'SKF26MP001', registrationCategories: ['kata-individual'] },
      { skfId: 'SKF26MP002', registrationCategories: ['kata-individual', 'kumite-individual'] },
      { skfId: 'SKF26HH001', registrationCategories: ['kumite-individual'] },
    ],
  } as Record<string, unknown>,
  upsertedConfigs: [] as Array<Record<string, unknown> | null>,
  feeUpdates: [] as Array<Record<string, unknown>>,
  configUpdates: [] as Array<Record<string, unknown>>,
  notCalls: [] as Array<{ table: string; args: unknown[] }>,
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
}))

vi.mock('@/lib/server/supabase', () => {
  function builder(table: string) {
    let mode = 'select'
    let payload: Record<string, unknown> | null = null
    const chain: Record<string, unknown> = {}
    chain.select = () => chain
    chain.eq = () => chain
    chain.in = () => chain
    chain.is = () => chain
    chain.order = () => chain
    chain.limit = () => chain
    chain.maybeSingle = async () => ({
      data: table === 'event_fee_configs' ? h.configRow : null,
      error: null,
    })
    chain.single = async () => {
      if (table === 'event_fee_configs' && mode === 'upsert') {
        h.upsertedConfigs.push(payload)
        return { data: { ...(payload || {}) }, error: null }
      }
      return { data: null, error: null }
    }
    chain.upsert = (next: Record<string, unknown>) => {
      mode = 'upsert'
      payload = next
      return chain
    }
    chain.update = (next: Record<string, unknown>) => {
      mode = 'update'
      payload = next
      if (table === 'fee_records') h.feeUpdates.push(next)
      if (table === 'event_fee_configs') h.configUpdates.push(next)
      return chain
    }
    chain.not = (...args: unknown[]) => {
      h.notCalls.push({ table, args })
      return chain
    }
    chain.insert = () => chain
    chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) => {
      const result = table === 'fee_records' && mode === 'select'
        ? { data: h.feeRows, error: null }
        : { data: null, error: null }
      return Promise.resolve(result).then(resolve, reject)
    }
    return chain
  }

  return {
    isSupabaseReady: () => true,
    supabaseAdmin: {
      from: (table: string) => builder(table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        h.rpcCalls.push({ name, args })
        return { data: [{ id: `fee_${h.rpcCalls.length}`, ...args }], error: null }
      },
    },
  }
})

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAllAthletesLive: vi.fn(async () => h.athletes),
}))

vi.mock('@/lib/server/repositories/events-live', () => ({
  getAllEventsAdminLive: vi.fn(async () => []),
  getEventByIdAdminLive: vi.fn(async () => h.event),
}))

vi.mock('@/lib/server/repositories/blackbelt-live', () => ({
  getActiveBBProgram: vi.fn(async () => null),
  getAllBBCandidates: vi.fn(async () => []),
}))

vi.mock('@/lib/server/profile-photos', () => ({
  resolveServerAthleteProfilePhoto: vi.fn(() => ''),
}))

import {
  EventFeesService,
  participationPriceFor,
  resolveParticipationKind,
} from '@/src/server/services/event-fees.service'

const session = {
  user: { role: 'admin', name: 'Admin One', branchScope: 'all' },
} as unknown as Parameters<typeof EventFeesService.preview>[0]

const ATHLETES = [
  {
    skfId: 'SKF26MP001',
    firstName: 'Asha',
    lastName: 'Rao',
    branchName: 'M P Sports Club',
    currentBelt: 'green-i',
    status: 'active',
  },
  {
    skfId: 'SKF26MP002',
    firstName: 'Bala',
    lastName: 'Kumar',
    branchName: 'M P Sports Club',
    currentBelt: 'blue',
    status: 'active',
  },
  {
    skfId: 'SKF26HH001',
    firstName: 'Chitra',
    lastName: 'Shetty',
    branchName: 'Herohalli',
    currentBelt: 'yellow',
    status: 'active',
  },
]

function configRow(overrides: Record<string, unknown> = {}) {
  return {
    event_id: 'evt_fee',
    event_name: 'Winter Open',
    event_type: 'tournament',
    event_date: '2026-07-12',
    fee_category: 'tournament',
    targeting_mode: 'branch_and_eligibility',
    pricing_mode: 'fixed',
    default_amount: 1000,
    due_date: '2026-07-20',
    branch_scope: ['M P Sports Club', 'Herohalli'],
    belt_scope: [],
    branch_prices: {},
    belt_prices: {},
    branch_belt_prices: {},
    participation_prices: { kata: 500, kumite: 600, both: 900 },
    student_overrides: [],
    notes: '',
    status: 'active',
    ...overrides,
  }
}

describe('participation kind resolution', () => {
  it('maps individual and team categories to one participation kind', () => {
    expect(resolveParticipationKind(['kata-individual'])).toBe('kata')
    expect(resolveParticipationKind(['kumite-individual'])).toBe('kumite')
    expect(resolveParticipationKind(['kata-individual', 'kumite-individual'])).toBe('both')
    expect(resolveParticipationKind(['kata-team'])).toBe('kataTeam')
    expect(resolveParticipationKind(['kumite-team'])).toBe('kumiteTeam')
    expect(resolveParticipationKind([])).toBeNull()
    expect(resolveParticipationKind(undefined)).toBeNull()
  })

  it('returns only explicitly configured participation prices', () => {
    expect(participationPriceFor({ kata: 500 }, 'kata')).toBe(500)
    expect(participationPriceFor({ kata: 500 }, 'both')).toBeNull()
    expect(participationPriceFor(undefined, 'kata')).toBeNull()
  })
})

describe('event fee participation pricing and generation', () => {
  beforeEach(() => {
    h.configRow = configRow()
    h.feeRows = []
    h.event = {
      id: 'evt_fee',
      name: 'Winter Open',
      type: 'tournament',
      date: '2026-07-12',
      hostingBranch: 'M P Sports Club',
      participants: [
        { skfId: 'SKF26MP001', registrationCategories: ['kata-individual'] },
        { skfId: 'SKF26MP002', registrationCategories: ['kata-individual', 'kumite-individual'] },
        { skfId: 'SKF26HH001', registrationCategories: ['kumite-individual'] },
      ],
    }
    h.athletes = ATHLETES.map((athlete) => ({ ...athlete }))
    h.upsertedConfigs = []
    h.feeUpdates = []
    h.configUpdates = []
    h.notCalls = []
    h.rpcCalls = []
  })

  it('previews kata, kumite, both and a student exception', async () => {
    const result = await EventFeesService.preview(session, {
      eventId: 'evt_fee',
      config: {
        studentOverrides: [{ skfId: 'SKF26HH001', amount: 300, reason: 'Hardship' }],
      },
    })

    const byId = new Map(result.rows.map((row) => [row.skfId, row]))
    expect(byId.get('SKF26MP001')).toMatchObject({ participationKind: 'kata', amount: 500, finalAmount: 500 })
    expect(byId.get('SKF26MP002')).toMatchObject({ participationKind: 'both', amount: 900, finalAmount: 900 })
    // Individual exception outranks the participation price.
    expect(byId.get('SKF26HH001')).toMatchObject({ participationKind: 'kumite', amount: 300, finalAmount: 300 })
    expect(result.summary.totalAmount).toBe(1700)
  })

  it('falls through to branch, belt and default when no participation price applies', async () => {
    h.configRow = configRow({ participation_prices: { kata: 500 } })
    const result = await EventFeesService.preview(session, { eventId: 'evt_fee' })
    const byId = new Map(result.rows.map((row) => [row.skfId, row]))
    // Bala registered both, but only kata is priced: no participation price,
    // so the default amount applies.
    expect(byId.get('SKF26MP002')).toMatchObject({ participationKind: 'both', participationPrice: null, amount: 1000 })
  })

  it('generates exactly the previewed amounts', async () => {
    const preview = await EventFeesService.preview(session, { eventId: 'evt_fee' })
    const previewById = new Map(preview.rows.map((row) => [row.skfId, row.finalAmount]))

    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })

    const rpcById = new Map(h.rpcCalls.map((call) => [call.args.p_skf_id, call]))
    expect(h.rpcCalls).toHaveLength(3)
    for (const [skfId, amount] of previewById) {
      expect(rpcById.get(skfId)).toMatchObject({
        name: 'ensure_event_fee_obligation',
        args: expect.objectContaining({ p_amount: amount, p_source_key: 'event:evt_fee' }),
      })
    }
  })

  it('is idempotent: a second generation reuses the same obligation key and amounts', async () => {
    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })
    const first = h.rpcCalls.map((call) => ({ ...call.args }))
    h.rpcCalls = []
    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })
    const second = h.rpcCalls.map((call) => ({ ...call.args }))

    expect(second).toEqual(first)
    // The (source_type, source_id, skf_id, fee_type, month, year) key is what
    // ensure_fee_record upserts on; the payload is stable across retries.
    for (const call of second) {
      expect(call.p_source_type).toBe('event')
      expect(call.p_source_id).toBe('evt_fee')
      expect(call.p_fee_type).toBe('tournament')
    }
  })

  it('reuses an existing obligation fee type, month and year instead of creating a second obligation', async () => {
    // A student already has an event obligation recorded under a different
    // canonical label. Switching the configuration must update that obligation,
    // not insert a parallel one under a new key.
    h.feeRows = [
      {
        id: 'fee_existing',
        skf_id: 'SKF26MP001',
        fee_type: 'monthly',
        amount: 1000,
        status: 'pending',
        receipt_id: null,
        branch_snapshot: 'M P Sports Club',
        source_id: 'evt_fee',
        month: 'June',
        year: 2025,
      },
    ]

    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })

    const bySkf = new Map(h.rpcCalls.map((call) => [call.args.p_skf_id, call.args]))
    expect(bySkf.get('SKF26MP001')).toMatchObject({
      p_fee_type: 'monthly',
      p_month: 'June',
      p_year: 2025,
    })
    // Once the event has obligations, its canonical fee type is fixed to the
    // existing one so a new student is never split into a parallel obligation
    // family; the new student keeps the event's own month/year.
    expect(bySkf.get('SKF26MP002')).toMatchObject({
      p_fee_type: 'monthly',
      p_month: 'July',
      p_year: 2026,
    })
  })

  it('uses the due date for the monthly obligation so events stay in their month', async () => {
    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })
    for (const call of h.rpcCalls) {
      expect(call.args.p_month).toBe('July')
      expect(call.args.p_year).toBe(2026)
    }
  })

  it('never overwrites a paid or pending-verification record when waiving', async () => {
    h.configRow = configRow({
      student_overrides: [{ skfId: 'SKF26MP001', waived: true, reason: 'Committee waiver' }],
    })
    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })

    const waiveUpdate = h.feeUpdates.find((update) => update.status === 'waived')
    expect(waiveUpdate).toBeTruthy()
    // The guard is what preserves an already-paid record.
    expect(h.notCalls).toContainEqual({ table: 'fee_records', args: ['status', 'in', '(paid,pending_verification)'] })
  })

  it('excludes withdrawn participants from both preview and generation', async () => {
    h.configRow = configRow({ targeting_mode: 'participants_only' })
    h.event = {
      ...h.event,
      participants: [
        { skfId: 'SKF26MP001', registrationCategories: ['kata-individual'], registrationStatus: 'withdrawn' },
        { skfId: 'SKF26MP002', registrationCategories: ['kata-individual', 'kumite-individual'] },
      ],
    }

    const preview = await EventFeesService.preview(session, { eventId: 'evt_fee' })
    expect(preview.rows.some((row) => row.skfId === 'SKF26MP001')).toBe(false)
    expect(preview.summary.excluded).toBeGreaterThanOrEqual(0)

    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })
    expect(h.rpcCalls.some((call) => call.args.p_skf_id === 'SKF26MP001')).toBe(false)
    expect(h.rpcCalls.some((call) => call.args.p_skf_id === 'SKF26MP002')).toBe(true)
  })

  it('uses the canonical obligation and ignores preserved duplicate rows', async () => {
    h.feeRows = [
      {
        id: 'fee_canonical',
        skf_id: 'SKF26MP001',
        fee_type: 'tournament',
        amount: 500,
        status: 'due',
        receipt_id: null,
        branch_snapshot: 'M P Sports Club',
        source_id: 'evt_fee',
        month: 'July',
        year: 2026,
        metadata: { canonical_obligation: true },
      },
      {
        id: 'fee_duplicate',
        skf_id: 'SKF26MP001',
        fee_type: 'monthly',
        amount: 9999,
        status: 'due',
        receipt_id: null,
        branch_snapshot: 'M P Sports Club',
        source_id: 'evt_fee',
        month: 'December',
        year: 2025,
        metadata: { duplicate_event_obligation: true },
      },
    ]

    await EventFeesService.generate(session, { eventId: 'evt_fee', overrides: [] })
    const calls = h.rpcCalls.filter((call) => call.args.p_skf_id === 'SKF26MP001')
    expect(calls).toHaveLength(1)
    expect(calls[0].args).toMatchObject({ p_fee_type: 'tournament', p_month: 'July', p_year: 2026 })
  })

  it('persists participation prices and merges a partial save key-by-key', async () => {
    await EventFeesService.upsertConfig(session, {
      eventId: 'evt_fee',
      feeCategory: 'tournament',
      targetingMode: 'branch_and_eligibility',
      pricingMode: 'fixed',
      defaultAmount: 1000,
      dueDate: '2026-07-20',
      branchScope: ['M P Sports Club', 'Herohalli'],
      beltScope: [],
      branchPrices: {},
      beltPrices: {},
      branchBeltPrices: {},
      participationPrices: { kata: 550 },
      studentOverrides: [],
      status: 'active',
    })

    const saved = h.upsertedConfigs.at(-1)
    // Stored kumite/both survive; only kata is updated.
    expect(saved?.participation_prices).toEqual({ kumite: 600, both: 900, kata: 550 })
  })
})
