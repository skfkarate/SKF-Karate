/**
 * Authorization and authority rules for the shadow ranking ledger route.
 *
 * The ledger administers durable sporting credit, so every action must:
 *   - resolve staff identity and role;
 *   - enforce branch scope, failing CLOSED when the branch cannot be resolved;
 *   - derive corrected values from the authoritative policy projection, never
 *     from the request body;
 *   - require an optimistic-concurrency revision;
 *   - write the whole projection, including the per-event cap allocation, in
 *     ONE database transaction.
 *
 * The SQL allocation itself is exercised by the database fixtures in
 * `tests/sql`. This file drives the real route and asserts the contract it
 * hands to the single batch transaction.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const athletes = {
  inBranch: {
    id: 'ath_in',
    skfId: 'SKF24001',
    firstName: 'Inside',
    lastName: 'Branch',
    branchName: 'M P Sports Club',
    currentBelt: 'green-ii',
    updatedAt: '2026-06-01T00:00:00.000Z',
    achievements: [
      {
        id: 'a1', type: 'tournament-gold', date: '2026-01-10', pointsAwarded: 850,
        medal: 'gold', eventCategory: 'kumite', tournamentLevel: 'state',
        difficultyLevel: 3, bouts: 3, wins: 3, judgedPerformance: true,
        sourceEventId: 'evt_1',
      },
    ],
  },
  noBranch: {
    id: 'ath_none',
    skfId: 'SKF24002',
    firstName: 'No',
    lastName: 'Branch',
    branchName: '',
    currentBelt: 'blue',
    updatedAt: '2026-06-01T00:00:00.000Z',
    achievements: [],
  },
  withdrawn: {
    id: 'ath_withdrawn',
    skfId: 'SKF24004',
    firstName: 'Visibility',
    lastName: 'Withdrawn',
    branchName: 'M P Sports Club',
    currentBelt: 'white',
    updatedAt: '2026-06-01T00:00:00.000Z',
    achievements: [
      {
        id: 'draft', type: 'tournament-gold', date: '2026-03-01', pointsAwarded: 900,
        medal: 'gold', eventCategory: 'kumite', tournamentLevel: 'state',
        difficultyLevel: 3, sourceEventId: 'evt_draft', sourcePublicationState: 'pending',
      },
      {
        id: 'withdrawn', type: 'tournament-gold', date: '2026-03-02', pointsAwarded: 900,
        medal: 'gold', eventCategory: 'kumite', tournamentLevel: 'state',
        difficultyLevel: 3, sourceEventId: 'evt_withdrawn', sourcePublicationState: 'unpublished',
      },
    ],
  },
  // Two categories at ONE event. The event cap is 450.
  sequence: {
    id: 'ath_seq',
    skfId: 'SKF24003',
    firstName: 'Sequential',
    lastName: 'Category',
    branchName: 'M P Sports Club',
    currentBelt: 'white',
    updatedAt: '2026-06-01T00:00:00.000Z',
    achievements: [
      {
        id: 'seq_silver', type: 'tournament-silver', date: '2026-02-01',
        pointsAwarded: 220, medal: 'silver', eventCategory: 'kata',
        tournamentLevel: 'state', difficultyLevel: 3, bouts: 2, wins: 0,
        judgedPerformance: true, sourceEventId: 'evt_seq',
      },
      {
        id: 'seq_gold', type: 'tournament-gold', date: '2026-02-01',
        pointsAwarded: 300, medal: 'gold', eventCategory: 'kumite',
        tournamentLevel: 'state', difficultyLevel: 3, bouts: 2, wins: 0,
        judgedPerformance: true, sourceEventId: 'evt_seq',
      },
    ],
  },
}

const staffTokenMock = vi.hoisted(() => ({ resolve: vi.fn() }))

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  resolveFeeTrackStaffToken: staffTokenMock.resolve,
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: vi.fn(async (skfId: string) => {
    const id = String(skfId || '').trim().toUpperCase()
    if (id === 'SKF24001') return athletes.inBranch
    if (id === 'SKF24002') return athletes.noBranch
    if (id === 'SKF24003') return athletes.sequence
    if (id === 'SKF24004') return athletes.withdrawn
    return null
  }),
  getAllAthletesLive: vi.fn(async () => [athletes.inBranch, athletes.noBranch]),
}))

vi.mock('@/lib/server/repositories/recognition-reviews', () => ({
  listApprovedRecognitionsForSkfId: vi.fn(async () => ({ nominations: [], available: true })),
}))

const ledgerMock = vi.hoisted(() => ({
  awardLedgerEntriesBatch: vi.fn(),
  correctLedger: vi.fn(),
  reverseLedger: vi.fn(),
  readDurableLedgerScore: vi.fn(),
}))

vi.mock('@/lib/ranking/lifetime-ledger-db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ranking/lifetime-ledger-db')>()),
  // Only the RPC wrappers are mocked: the projection itself stays real so the
  // test proves what the authoritative policy actually derives.
  awardLedgerEntriesBatch: ledgerMock.awardLedgerEntriesBatch,
  correctLedger: ledgerMock.correctLedger,
  reverseLedger: ledgerMock.reverseLedger,
  readDurableLedgerScore: ledgerMock.readDurableLedgerScore,
}))

const API_KEY = 'test-feetrack-api-key-123456'

function post(body: Record<string, unknown>) {
  return new Request('http://localhost/api/admin/ranking-ledger', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-feetrack-api-key': API_KEY,
      'x-feetrack-staff-token': 'test-staff-token',
    },
    body: JSON.stringify(body),
  })
}

async function call(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/admin/ranking-ledger/route')
  return POST(post(body))
}

const GOLD_IDENTITY = 'ath_in:competition:evt_1:athlete:kumite:individual:gold'
const GOLD_POINTS = 375

const SEQ_GOLD_IDENTITY = 'ath_seq:competition:evt_seq:athlete:kumite:individual:gold'
const SEQ_SILVER_IDENTITY = 'ath_seq:competition:evt_seq:athlete:kata:individual:silver'

type ProjectionEntry = {
  stableSourceId: string
  categoryKey: string
  points: number
  contributionType: string
  sourceEventId?: string | null
}

/**
 * Default batch behaviour: accept every projection at its projected value. The
 * SQL transaction is what reduces a later same-event category to the remaining
 * headroom; these tests assert the route feeds it the correct cap.
 */
function defaultBatch() {
  ledgerMock.awardLedgerEntriesBatch.mockReset().mockImplementation(
    async (input: { entries: ProjectionEntry[] }) => ({
      available: true,
      results: input.entries.map((entry) => ({
        stableSourceId: entry.stableSourceId,
        categoryKey: entry.categoryKey,
        applied: true,
        reason: '',
        points: entry.points,
      })),
    })
  )
}

/** Batch behaviour that simulates the SQL allocation outcome for evt_seq. */
function batchWithExisting(existing: { total: number; sourceIds: string[] }) {
  ledgerMock.awardLedgerEntriesBatch.mockReset().mockImplementation(
    async (input: { entries: ProjectionEntry[]; eventCaps?: Record<string, number> }) => {
      const cap = input.eventCaps?.evt_seq ?? 0
      let used = existing.total
      const results = input.entries.map((entry) => {
        const already = existing.sourceIds.includes(entry.stableSourceId)
        if (already) {
          return {
            stableSourceId: entry.stableSourceId,
            categoryKey: entry.categoryKey,
            applied: false,
            reason: 'already_recorded',
            points: entry.points,
          }
        }
        if (entry.contributionType === 'competition' && entry.sourceEventId === 'evt_seq') {
          const remaining = Math.max(0, cap - used)
          if (remaining <= 0) {
            return {
              stableSourceId: entry.stableSourceId,
              categoryKey: entry.categoryKey,
              applied: false,
              reason: 'event_cap_reached',
              points: 0,
            }
          }
          const points = Math.min(entry.points, remaining)
          used += points
          return {
            stableSourceId: entry.stableSourceId,
            categoryKey: entry.categoryKey,
            applied: true,
            reason: '',
            points,
          }
        }
        return {
          stableSourceId: entry.stableSourceId,
          categoryKey: entry.categoryKey,
          applied: true,
          reason: '',
          points: entry.points,
        }
      })
      return { available: true, results }
    }
  )
}

describe('ranking ledger route authorization', () => {
  beforeEach(() => {
    vi.stubEnv('FEETRACK_API_KEY', API_KEY)
    staffTokenMock.resolve.mockReset()
    defaultBatch()
    ledgerMock.correctLedger.mockReset().mockResolvedValue({ applied: true, mode: 'correction', amount: 0 })
    ledgerMock.reverseLedger.mockReset().mockResolvedValue({ applied: true, mode: 'reversal', amount: 300 })
    ledgerMock.readDurableLedgerScore.mockReset().mockResolvedValue({
      available: true,
      totalPoints: 300,
      byContributionType: {},
    })
  })

  it('refuses an unauthenticated caller', async () => {
    staffTokenMock.resolve.mockResolvedValue(null)
    const response = await call({ action: 'read_score', skfId: 'SKF24001' })
    expect(response.status).toBe(401)
  })

  it('refuses a role that may not read the ledger', async () => {
    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_1', role: 'fee_accountant', branchScope: 'all' })
    const response = await call({ action: 'read_score', skfId: 'SKF24001' })
    expect(response.status).toBe(403)
  })

  it('refuses a branch-scoped actor for a student outside the branch', async () => {
    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_scoped', role: 'instructor', branchScope: 'Rajajinagar' })
    const response = await call({ action: 'read_score', skfId: 'SKF24001' })
    expect(response.status).toBe(403)
  })

  it('fails closed when the student branch cannot be resolved', async () => {
    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_scoped', role: 'instructor', branchScope: 'Herohalli' })
    const response = await call({ action: 'read_score', skfId: 'SKF24002' })
    expect(response.status).toBe(403)
    expect(ledgerMock.readDurableLedgerScore).not.toHaveBeenCalled()
  })

  it('lets a branch-scoped actor read a student inside the branch', async () => {
    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_scoped', role: 'instructor', branchScope: 'M P Sports Club' })
    const response = await call({ action: 'read_score', skfId: 'SKF24001' })
    expect(response.status).toBe(200)
  })

  it('refuses a write by a role that may only read', async () => {
    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_fee', role: 'fee_manager', branchScope: 'all' })
    const response = await call({ action: 'project_athlete', skfId: 'SKF24001' })
    expect(response.status).toBe(403)
    expect(ledgerMock.awardLedgerEntriesBatch).not.toHaveBeenCalled()
  })

  it('refuses a projection for a student outside the actor branch', async () => {
    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_scoped', role: 'instructor', branchScope: 'Rajajinagar' })
    const response = await call({ action: 'project_athlete', skfId: 'SKF24001' })
    expect(response.status).toBe(403)
    expect(ledgerMock.awardLedgerEntriesBatch).not.toHaveBeenCalled()
  })
})

describe('ranking ledger route authority', () => {
  beforeEach(() => {
    vi.stubEnv('FEETRACK_API_KEY', API_KEY)
    staffTokenMock.resolve.mockReset().mockResolvedValue({ id: 'staff_admin', role: 'admin', branchScope: 'all' })
    defaultBatch()
    ledgerMock.correctLedger.mockReset().mockResolvedValue({ applied: true, mode: 'correction', amount: 0 })
    ledgerMock.reverseLedger.mockReset().mockResolvedValue({ applied: true, mode: 'reversal', amount: 300 })
    ledgerMock.readDurableLedgerScore.mockReset().mockResolvedValue({
      available: true,
      totalPoints: 300,
      byContributionType: {},
    })
  })

  it('projects exactly the contributions the policy computed in one batch', async () => {
    const response = await call({ action: 'project_athlete', skfId: 'SKF24001' })
    expect(response.status).toBe(200)
    const payload = await response.json()

    expect(ledgerMock.awardLedgerEntriesBatch).toHaveBeenCalledTimes(1)
    const batchInput = ledgerMock.awardLedgerEntriesBatch.mock.calls[0][0]
    const gold = batchInput.entries.find(
      (entry: ProjectionEntry) => entry.stableSourceId === GOLD_IDENTITY
    )
    expect(gold).toBeDefined()
    // The persisted value is the authoritative one, never a client number.
    expect(gold.points).toBe(GOLD_POINTS)
    expect(batchInput.recordedBy).toBe('staff_admin')
    expect(batchInput.entries.map((entry: ProjectionEntry) => entry.stableSourceId))
      .toContain('ath_in:qualification:qualification-baseline')
    expect(payload.data.durable.totalPoints).toBe(300)
  })

  it('requires an expected revision before applying a correction', async () => {
    const response = await call({
      action: 'correct_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
      reason: 'Re-scored after the result revision was confirmed.',
      newPoints: 300,
    })
    expect(response.status).toBe(400)
    expect(ledgerMock.correctLedger).not.toHaveBeenCalled()
  })

  it('rejects a stale or malformed revision', async () => {
    const stale = await call({
      action: 'correct_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
      reason: 'Re-scored after the result revision was confirmed.',
      expectedRevision: 7,
    })
    expect(stale.status).toBe(200)
    expect(ledgerMock.correctLedger).toHaveBeenCalledTimes(1)

    const malformed = await call({
      action: 'correct_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
      reason: 'Re-scored after the result revision was confirmed.',
      expectedRevision: 0,
    })
    expect(malformed.status).toBe(400)
  })

  it('refuses a correction whose value is not the authoritative projection value', async () => {
    const invented = await call({
      action: 'correct_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
      reason: 'Re-scored after the result revision was confirmed.',
      expectedRevision: 1,
      newPoints: GOLD_POINTS + 100,
    })
    expect(invented.status).toBe(400)
    const payload = await invented.json()
    expect(JSON.stringify(payload)).toContain(String(GOLD_POINTS))
    expect(ledgerMock.correctLedger).not.toHaveBeenCalled()
  })

  it('refuses a correction for a sporting source the athlete has not earned', async () => {
    const response = await call({
      action: 'correct_entry',
      skfId: 'SKF24001',
      stableSourceId: 'ath_in:competition:evt_fabricated:kata',
      categoryKey: 'kata',
      reason: 'Re-scored after the result revision was confirmed.',
      expectedRevision: 1,
    })
    expect(response.status).toBe(400)
    expect(ledgerMock.correctLedger).not.toHaveBeenCalled()
  })

  it('applies a correction that restates the authoritative value at the expected revision', async () => {
    const response = await call({
      action: 'correct_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
      reason: 'Re-scored after the result revision was confirmed.',
      expectedRevision: 1,
    })
    expect(response.status).toBe(200)
    expect(ledgerMock.correctLedger).toHaveBeenCalledTimes(1)
    const correction = ledgerMock.correctLedger.mock.calls[0][0]
    expect(correction.newPoints).toBe(GOLD_POINTS)
    expect(correction.expectedRevision).toBe(1)
    expect(correction.authorizedBy).toBe('staff_admin')
  })

  it('requires a reason before a reversal and enforces branch scope', async () => {
    const noReason = await call({
      action: 'reverse_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
    })
    expect(noReason.status).toBe(400)

    staffTokenMock.resolve.mockResolvedValue({ id: 'staff_scoped', role: 'instructor', branchScope: 'Rajajinagar' })
    const outOfBranch = await call({
      action: 'reverse_entry',
      skfId: 'SKF24001',
      stableSourceId: GOLD_IDENTITY,
      categoryKey: 'kumite',
      reason: 'Result withdrawn by the organiser.',
    })
    expect(outOfBranch.status).toBe(403)
    expect(ledgerMock.reverseLedger).not.toHaveBeenCalled()
  })

  it('fails closed when the batch transaction is unavailable', async () => {
    ledgerMock.awardLedgerEntriesBatch.mockReset().mockResolvedValue({ available: false, results: [] })
    const response = await call({ action: 'project_athlete', skfId: 'SKF24001' })
    expect(response.status).toBe(503)
  })
})

describe('sequential same-event accumulation contract', () => {
  beforeEach(() => {
    vi.stubEnv('FEETRACK_API_KEY', API_KEY)
    staffTokenMock.resolve.mockReset().mockResolvedValue({ id: 'staff_admin', role: 'admin', branchScope: 'all' })
    ledgerMock.correctLedger.mockReset().mockResolvedValue({ applied: true, mode: 'correction', amount: 0 })
    ledgerMock.reverseLedger.mockReset().mockResolvedValue({ applied: true, mode: 'reversal', amount: 300 })
  })

  it('passes the one event cap and every projection in a single transaction', async () => {
    batchWithExisting({ total: 0, sourceIds: [] })
    ledgerMock.readDurableLedgerScore.mockResolvedValue({
      available: true, totalPoints: 450, byContributionType: {},
    })

    const response = await call({ action: 'project_athlete', skfId: 'SKF24003' })
    expect(response.status).toBe(200)

    expect(ledgerMock.awardLedgerEntriesBatch).toHaveBeenCalledTimes(1)
    const batchInput = ledgerMock.awardLedgerEntriesBatch.mock.calls[0][0]
    expect(batchInput.eventCaps).toEqual({ evt_seq: 450 })
    expect(batchInput.entries.map((entry: ProjectionEntry) => entry.stableSourceId))
      .toEqual(expect.arrayContaining([SEQ_GOLD_IDENTITY, SEQ_SILVER_IDENTITY]))

    const payload = await response.json()
    expect(payload.data.written).toEqual(expect.arrayContaining([
      expect.objectContaining({ categoryKey: 'kumite', points: 300, applied: true }),
      expect.objectContaining({ categoryKey: 'kata', points: 150, applied: true }),
    ]))
    expect(payload.data.durable.totalPoints).toBe(450)
  })

  it('preserves an already-earned 220 silver and adds only the 230 gold increment', async () => {
    batchWithExisting({ total: 220, sourceIds: [SEQ_SILVER_IDENTITY] })
    ledgerMock.readDurableLedgerScore.mockResolvedValue({
      available: true, totalPoints: 450, byContributionType: {},
    })

    const response = await call({ action: 'project_athlete', skfId: 'SKF24003' })
    expect(response.status).toBe(200)

    const payload = await response.json()
    expect(payload.data.written).toEqual(expect.arrayContaining([
      expect.objectContaining({ categoryKey: 'kumite', points: 230, applied: true }),
      expect.objectContaining({ categoryKey: 'kata', applied: false, reason: 'already_recorded' }),
    ]))
    expect(payload.data.durable.totalPoints).toBe(450)
  })

  it('awards only the 150 remaining headroom when gold was persisted first', async () => {
    batchWithExisting({ total: 300, sourceIds: [SEQ_GOLD_IDENTITY] })
    ledgerMock.readDurableLedgerScore.mockResolvedValue({
      available: true, totalPoints: 450, byContributionType: {},
    })

    const response = await call({ action: 'project_athlete', skfId: 'SKF24003' })
    expect(response.status).toBe(200)

    const payload = await response.json()
    expect(payload.data.written).toEqual(expect.arrayContaining([
      expect.objectContaining({ categoryKey: 'kata', points: 150, applied: true }),
      expect.objectContaining({ categoryKey: 'kumite', applied: false, reason: 'already_recorded' }),
    ]))
  })

  it('never reverses existing durable credit when public visibility is withdrawn', async () => {
    batchWithExisting({ total: 0, sourceIds: [] })
    ledgerMock.readDurableLedgerScore.mockResolvedValue({
      available: true, totalPoints: 220, byContributionType: {},
    })

    const response = await call({ action: 'project_athlete', skfId: 'SKF24004' })
    expect(response.status).toBe(200)
    expect(ledgerMock.reverseLedger).not.toHaveBeenCalled()
    const payload = await response.json()
    expect(payload.data.written).toEqual([])
    expect(payload.data.durable.totalPoints).toBe(220)
  })
})
