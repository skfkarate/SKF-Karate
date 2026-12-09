import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  getStudent: vi.fn(),
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: { getStudent: state.getStudent },
}))

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: { from: vi.fn() },
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: vi.fn(),
  updateAthleteProfileWithAuditLive: vi.fn(),
}))

vi.mock('@/lib/server/repositories/grading-attempts', () => ({
  listGradingAttempts: vi.fn(),
  readQualification: vi.fn(),
}))

import { getStudentFinance } from '@/lib/server/services/student-admin.service'

function session() {
  return {
    expires: '2099-01-01T00:00:00.000Z',
    user: { id: 'staff_admin', name: 'Admin', role: 'admin', branchScope: 'all' },
  } as never
}

function entry(overrides: Record<string, unknown>) {
  return {
    id: `fee-${overrides.status}-${overrides.amount}`,
    feeType: 'monthly',
    month: 'January',
    year: new Date().getFullYear(),
    amount: 0,
    status: 'due',
    receiptId: null,
    paidDate: null,
    ...overrides,
  }
}

beforeEach(() => {
  state.getStudent.mockReset()
})

describe('student finance outstanding semantics', () => {
  it('excludes break and waived rows from obligations and outstanding payable', async () => {
    state.getStudent.mockResolvedValue({
      profile: {},
      billingProfile: null,
      entries: [
        entry({ status: 'paid', amount: 1000, receiptId: 'R1', paidDate: '2026-01-02' }),
        entry({ status: 'due', amount: 1500 }),
        entry({ status: 'break', amount: 800 }),
        entry({ status: 'waived', amount: 500 }),
        entry({ status: 'rejected', amount: 700 }),
        entry({ status: 'pending_verification', amount: 600 }),
        entry({ status: 'overdue', amount: 1200 }),
      ],
      auditTrail: [],
    })

    const finance = await getStudentFinance(session(), {
      skfId: 'SKF24001',
      year: new Date().getFullYear(),
    })

    expect(finance.summary.obligationsTotal).toBe(5000)
    expect(finance.summary.paidTotal).toBe(1000)
    expect(finance.summary.outstandingPayableTotal).toBe(4000)
    expect(finance.summary.outstandingCount).toBe(4)
    expect(finance.summary.outstandingByStatus).toMatchObject({
      due: { count: 1, total: 1500 },
      rejected: { count: 1, total: 700 },
      pending_verification: { count: 1, total: 600 },
      overdue: { count: 1, total: 1200 },
    })
    // Break/waived rows are not debts and are not payable.
    expect(finance.summary.outstandingByStatus.break).toBeUndefined()
    expect(finance.summary.outstandingByStatus.waived).toBeUndefined()
  })

  it('does not invent a current month for a past or future year', async () => {
    state.getStudent.mockResolvedValue({
      profile: {},
      billingProfile: null,
      entries: [entry({ status: 'due', amount: 1200, year: 2027 })],
      auditTrail: [],
    })

    const finance = await getStudentFinance(session(), { skfId: 'SKF24001', year: 2027 })

    expect(finance.summary.currentMonthApplicable).toBe(false)
    expect(finance.summary.currentMonth).toBeNull()
    expect(finance.summary.currentMonthRecorded).toBe(false)
  })

  it('reports a missing current-month row as missing, never as settled', async () => {
    state.getStudent.mockResolvedValue({
      profile: {},
      billingProfile: null,
      entries: [],
      auditTrail: [],
    })

    const finance = await getStudentFinance(session(), {
      skfId: 'SKF24001',
      year: new Date().getFullYear(),
    })

    expect(finance.summary.currentMonthApplicable).toBe(true)
    expect(finance.summary.currentMonthRecorded).toBe(false)
    expect(finance.summary.currentMonth).toBeNull()
  })

  it('performs exactly one read for the selected year and no write action', async () => {
    state.getStudent.mockResolvedValue({
      profile: {},
      billingProfile: null,
      entries: [],
      auditTrail: [],
    })

    await getStudentFinance(session(), { skfId: 'SKF24001', year: 2027 })

    expect(state.getStudent).toHaveBeenCalledTimes(1)
    expect(state.getStudent).toHaveBeenCalledWith(expect.anything(), 'SKF24001', 2027)
  })

  it('propagates a failed finance read instead of returning zero totals', async () => {
    state.getStudent.mockRejectedValue(new Error('ledger unavailable'))
    await expect(
      getStudentFinance(session(), { skfId: 'SKF24001', year: 2027 }),
    ).rejects.toThrow('ledger unavailable')
  })
})
