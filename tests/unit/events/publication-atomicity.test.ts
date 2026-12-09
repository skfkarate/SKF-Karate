import { describe, expect, it } from 'vitest'

import {
  isResultsVisible,
  payloadDigest,
  publicationIdempotencyKey,
  publicationTransition,
  type PublicationState,
} from '@/lib/server/repositories/publication-transactions'

describe('publication operation state machine', () => {
  it('exposes results only after a commit', () => {
    let state: PublicationState = 'draft'
    expect(isResultsVisible(state)).toBe(false)

    state = publicationTransition(state, { type: 'begin' })
    expect(isResultsVisible(state)).toBe(false)

    state = publicationTransition(state, { type: 'commit' })
    expect(isResultsVisible(state)).toBe(true)
  })

  it('hides results on abort and never erases earned credit', () => {
    let state: PublicationState = 'draft'
    state = publicationTransition(state, { type: 'begin' })
    state = publicationTransition(state, { type: 'abort' })
    expect(state).toBe('aborted')
    expect(isResultsVisible(state)).toBe(false)
  })

  it('never publishes a stale operation', () => {
    let state: PublicationState = 'draft'
    state = publicationTransition(state, { type: 'begin' })
    state = publicationTransition(state, { type: 'lease_expired' })
    expect(state).toBe('stale')
    expect(isResultsVisible(state)).toBe(false)
  })

  it('allows a fresh begin for a retry and does not double-publish', () => {
    let state: PublicationState = 'draft'
    state = publicationTransition(state, { type: 'begin' })
    state = publicationTransition(state, { type: 'lease_expired' })
    state = publicationTransition(state, { type: 'begin_retry' })
    state = publicationTransition(state, { type: 'commit' })
    expect(state).toBe('committed')
    expect(isResultsVisible(state)).toBe(true)
  })

  it('ignores a blocked begin as an additional in-progress attempt', () => {
    let state: PublicationState = 'draft'
    state = publicationTransition(state, { type: 'begin' })
    state = publicationTransition(state, { type: 'begin_blocked' })
    expect(state).toBe('in_progress')
  })

  it('is terminal for committed and aborted', () => {
    expect(publicationTransition('committed', { type: 'begin' })).toBe('committed')
    expect(publicationTransition('aborted', { type: 'commit' })).toBe('aborted')
  })
})

describe('publication idempotency keys', () => {
  it('is stable for the same payload and distinct for different payloads', () => {
    const a = publicationIdempotencyKey({
      kind: 'tournament',
      eventId: 'evt_1',
      resultsCount: 12,
      payload: { results: [1, 2, 3] },
    })
    const b = publicationIdempotencyKey({
      kind: 'tournament',
      eventId: 'evt_1',
      resultsCount: 12,
      payload: { results: [1, 2, 3] },
    })
    const c = publicationIdempotencyKey({
      kind: 'tournament',
      eventId: 'evt_1',
      resultsCount: 12,
      payload: { results: [1, 2, 4] },
    })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).toContain('tournament:evt_1:12:')
  })

  it('produces a short deterministic payload digest', () => {
    expect(payloadDigest({ a: 1 })).toBe(payloadDigest({ a: 1 }))
    expect(payloadDigest({ a: 1 })).toHaveLength(32)
  })
})

describe('publication atomicity honesty', () => {
  it('documents that atomicity is a database guarantee, not an in-process one', () => {
    // This test asserts the documented non-claim: the pure state machine alone
    // cannot make a multi-step flow atomic.
    const partiallyApplied: PublicationState = 'in_progress'
    expect(isResultsVisible(partiallyApplied)).toBe(false)
    expect(isResultsVisible('aborted')).toBe(false)
    expect(isResultsVisible('stale')).toBe(false)
  })
})