import { describe, expect, it } from 'vitest'

import {
  applyLedgerEntry,
  buildShadowComparison,
  buildStableSourceId,
  captureBenchmark,
  computeLedgerScore,
  createLedgerState,
  reverseLedgerEntry,
  type LedgerState,
} from '@/lib/ranking/v3-ledger'
import { RANKING_POLICY_VERSION_V3 } from '@/lib/ranking/v3-policy'

const ACTOR = 'staff_instructor_1'

function seed(): LedgerState {
  const start = createLedgerState()
  const competition = {
    id: 'le_competition_1',
    athleteId: 'ath_1',
    policyVersion: RANKING_POLICY_VERSION_V3,
    contributionType: 'competition' as const,
    stableSourceId: buildStableSourceId('evt_nat_2024', 'ath_1', 'kumite'),
    categoryKey: 'kumite',
    points: 300,
    sourceEventId: 'evt_nat_2024',
    occurredOn: '2024-03-01',
    recordedAt: '2024-03-02T00:00:00.000Z',
    recordedBy: ACTOR,
    explanation: 'National moderate gold',
    idempotencyKey: 'req-competition-1',
  }
  const qualification = {
    ...competition,
    // Must come after the spread, otherwise the spread's id and key override them.
    id: 'le_qualification_1',
    idempotencyKey: 'req-qualification-1',
    stableSourceId: buildStableSourceId('ath_1', 'qualification', 'blue'),
    categoryKey: 'qualification',
    contributionType: 'qualification' as const,
    points: 310,
    sourceEventId: undefined,
    explanation: 'Incremental credential to Blue',
  }
  const first = applyLedgerEntry(start, competition)
  expect(first.applied).toBe(true)
  const second = applyLedgerEntry(first.state, qualification)
  expect(second.applied).toBe(true)
  return second.state
}

describe('v3 permanent ledger', () => {
  it('records stable source identities and idempotency keys', () => {
    const state = seed()
    const source = state.entries[0].stableSourceId
    expect(source).toBe('evt_nat_2024:ath_1:kumite')

    const replay = applyLedgerEntry(state, {
      athleteId: 'ath_1',
      policyVersion: RANKING_POLICY_VERSION_V3,
      contributionType: 'competition',
      stableSourceId: source,
      categoryKey: 'kumite',
      points: 300,
      occurredOn: '2024-03-01',
      recordedAt: '2024-03-02T00:00:00.000Z',
      recordedBy: ACTOR,
      idempotencyKey: 'req-competition-1',
      explanation: 'National moderate gold',
    })

    expect(replay.applied).toBe(false)
    if (!replay.applied) {
      expect(replay.code).toBe('duplicate_idempotency_key')
      expect(replay.state.entries).toHaveLength(state.entries.length)
    }
  })

  it('refuses a different credit for the same source identity', () => {
    const state = seed()
    const result = applyLedgerEntry(state, {
      athleteId: 'ath_1',
      policyVersion: RANKING_POLICY_VERSION_V3,
      contributionType: 'competition',
      stableSourceId: buildStableSourceId('evt_nat_2024', 'ath_1', 'kumite'),
      categoryKey: 'kumite',
      points: 999,
      occurredOn: '2024-03-01',
      recordedAt: '2024-03-02T00:00:00.000Z',
      recordedBy: ACTOR,
      explanation: 'Attempted double credit',
      idempotencyKey: 'req-other',
    })

    expect(result.applied).toBe(false)
    if (!result.applied) expect(result.code).toBe('duplicate_source')
    expect(computeLedgerScore(state, 'ath_1').totalPoints).toBe(610)
  })

  it('rejects a financial, reward or enrollment source', () => {
    for (const categoryKey of ['fee_payment', 'shop_redemption', 'reward_redemption', 'enrollment', 'attendance', 'registration']) {
      const result = applyLedgerEntry(createLedgerState(), {
        athleteId: 'ath_1',
        policyVersion: RANKING_POLICY_VERSION_V3,
        contributionType: 'competition',
        stableSourceId: `src:${categoryKey}`,
        categoryKey,
        points: 50,
        occurredOn: '2024-01-01',
        recordedAt: '2024-01-02T00:00:00.000Z',
        recordedBy: ACTOR,
        explanation: 'Must never score',
      })
      expect(result.applied).toBe(false)
      if (!result.applied) expect(result.code).toBe('non_scoring_source')
    }
  })

  it('refuses an entry scoped to another policy version', () => {
    const state = createLedgerState()
    const result = applyLedgerEntry(state, {
      athleteId: 'ath_1',
      policyVersion: 'v4-something-else',
      contributionType: 'competition',
      stableSourceId: 'src',
      categoryKey: 'kumite',
      points: 10,
      occurredOn: '2024-01-01',
      recordedAt: '2024-01-02T00:00:00.000Z',
      recordedBy: ACTOR,
      explanation: 'wrong version',
    })
    expect(result.applied).toBe(false)
    if (!result.applied) expect(result.code).toBe('wrong_policy_version')
  })

  it('refuses a negative original entry (reversals are the only negative source)', () => {
    const result = applyLedgerEntry(createLedgerState(), {
      athleteId: 'ath_1',
      policyVersion: RANKING_POLICY_VERSION_V3,
      contributionType: 'competition',
      stableSourceId: 'src',
      categoryKey: 'kumite',
      points: -10,
      occurredOn: '2024-01-01',
      recordedAt: '2024-01-02T00:00:00.000Z',
      recordedBy: ACTOR,
      explanation: 'must be rejected',
    })
    expect(result.applied).toBe(false)
    if (!result.applied) expect(result.code).toBe('negative_original')
  })

  it('reversal subtracts exactly once, never twice', () => {
    const state = seed()
    const target = state.entries[0]

    const reversal = reverseLedgerEntry(state, {
      entryId: target.id,
      reason: 'Confirmed invalid result — duplicate publication',
      authorizedBy: 'staff_admin_1',
      occurredOn: '2024-06-01',
    })
    expect(reversal.applied).toBe(true)

    const after = reversal.applied ? reversal.state : state
    const score = computeLedgerScore(after, 'ath_1')

    expect(score.totalPoints).toBe(310)
    expect(score.byContributionType.reversal).toBe(-300)
    expect(score.reversedEntryIds).toContain(target.id)
    // The original positive entry is still present in the sum and has its own
    // entry id; excluding it would double-subtract.
    expect(after.entries).toHaveLength(state.entries.length + 1)
    expect(after.entries.some((entry) => entry.id === target.id)).toBe(true)
  })

  it('refuses to reverse the same source twice', () => {
    let state = seed()
    const target = state.entries[0]
    const first = reverseLedgerEntry(state, {
      entryId: target.id,
      reason: 'invalid',
      authorizedBy: 'admin_1',
      occurredOn: '2024-06-01',
    })
    expect(first.applied).toBe(true)
    state = first.applied ? first.state : state

    const second = reverseLedgerEntry(state, {
      entryId: target.id,
      reason: 'again',
      authorizedBy: 'admin_1',
      occurredOn: '2024-07-01',
    })
    expect(second.applied).toBe(false)
    if (!second.applied) expect(second.code).toBe('duplicate_reversal')
  })

  it('refuses an unknown or over-large reversal', () => {
    const state = seed()
    const unknown = reverseLedgerEntry(state, {
      entryId: 'does-not-exist',
      reason: 'x',
      authorizedBy: 'admin_1',
      occurredOn: '2024-06-01',
    })
    expect(unknown.applied).toBe(false)

    const tooBig = reverseLedgerEntry(state, {
      entryId: state.entries[0].id,
      reason: 'x',
      authorizedBy: 'admin_1',
      occurredOn: '2024-06-01',
      amount: 400,
    })
    expect(tooBig.applied).toBe(false)
  })

  it('keeps withdrawal of visibility separate from invalidation of credit', () => {
    // Hiding an event removes nothing from the ledger until an authorized
    // reversal with a reason exists.
    const state = seed()
    const hidden = { ...state, entries: state.entries.filter((entry) => entry.categoryKey !== 'kumite') }
    const scoreHidden = computeLedgerScore(hidden, 'ath_1')
    expect(scoreHidden.totalPoints).toBe(310)
    expect(scoreHidden.activeEntryIds).toEqual(['le_qualification_1'])

    const withReversal = reverseLedgerEntry(state, {
      entryId: state.entries[0].id,
      reason: 'event published in error, reversed with authorization',
      authorizedBy: 'admin_1',
      occurredOn: '2024-06-01',
    })
    const scoreReversed = computeLedgerScore(withReversal.applied ? withReversal.state : state, 'ath_1')
    expect(scoreReversed.totalPoints).toBe(310)
    expect(scoreReversed.explanation.at(-1)?.reason).toContain('reversed with authorization')
  })
})

describe('v3 shadow comparison against the legacy ranking', () => {
  it('reports ordering movement rather than correlation', () => {
    const legacy = [
      { athleteId: 'a1', skfId: 'SKF24001', athleteName: 'A One', totalPoints: 10_000 },
      { athleteId: 'a2', skfId: 'SKF24002', athleteName: 'A Two', totalPoints: 9_000 },
      { athleteId: 'a3', skfId: 'SKF24003', athleteName: 'A Three', totalPoints: 8_000 },
    ]
    const shadow = [
      { athleteId: 'a3', totalPoints: 3_000 },
      { athleteId: 'a2', totalPoints: 2_000 },
      { athleteId: 'a1', totalPoints: 500 },
    ]
    const comparison = buildShadowComparison({ legacy, shadow })

    expect(comparison.activation).toBe('not_activated')
    // Rows are listed by athlete id so the comparison is stable; ordering is
    // asserted through the rank fields, not the array order.
    const three = comparison.rows.find((row) => row.athleteId === 'a3')!
    expect(three.legacyRank).toBe(3)
    expect(three.shadowRank).toBe(1)
    expect(three.rankMovement).toBe(2)
    expect(three.divergenceFlag).toBe('major')
    expect(comparison.topCorrelationNote).toContain('not the success metric')
  })

  it('captures historical benchmarks without overwriting them', () => {
    const state = seed()
    const after = captureBenchmark(state, 'shadow-run-1', new Map([['ath_1', 610]]))
    const later = captureBenchmark(after, 'shadow-run-2', new Map([['ath_1', 700]]))
    expect(after.benchmarks).toHaveLength(1)
    expect(later.benchmarks).toHaveLength(2)
    expect(later.benchmarks[0].rows[0].totalPoints).toBe(610)
  })
})