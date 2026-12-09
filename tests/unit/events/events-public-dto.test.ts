/**
 * Public event DTO allowlist (INT website defect closure).
 *
 * Value: the public events API must never copy a nested participant/result
 * object wholesale. Adding a private column to an internal record must not make
 * it public. Fails when: a non-allowlisted field (guardian phone, date of birth,
 * examiner remarks, assessment notes) survives projection.
 */

import { describe, expect, it } from 'vitest'

import { toPublicEvent, toPublicEvents } from '@/lib/server/events-public'

function publishedEvent() {
  return {
    id: 'evt_1',
    slug: 'evt-1',
    name: 'Synthetic Championship',
    type: 'tournament',
    isResultsPublished: true,
    examinerNotes: 'private examiner note',
    internalBudget: 12345,
    participants: [
      {
        id: 'p_1',
        skfId: 'SKF26PUB001',
        athleteName: 'Synthetic Athlete',
        branchName: 'M P Sports Club',
        belt: 'green',
        photoUrl: '/api/profile-photos/SKF26PUB001',
        phone: '9000000000',
        parentPhone: '9000000001',
        dateOfBirth: '2014-01-01',
        guardianName: 'Private Guardian',
        medicalNotes: 'private medical note',
        registrationNotes: 'private coach note',
      },
    ],
    results: [
      {
        id: 'r_1',
        participantId: 'p_1',
        athleteName: 'Synthetic Athlete',
        medal: 'gold',
        category: 'kata',
        notes: 'private result note',
        remarks: 'private examiner remark',
        assessmentRemarks: 'private assessment',
        examinerName: 'Private Examiner',
      },
    ],
    winners: [
      {
        id: 'w_1',
        athleteName: 'Synthetic Athlete',
        position: 1,
        medal: 'gold',
        phone: '9000000000',
        internalScore: 9.9,
      },
    ],
  }
}

describe('toPublicEvent allowlist', () => {
  it('drops private top-level fields', () => {
    const projected = toPublicEvent(publishedEvent())
    expect(projected).not.toHaveProperty('examinerNotes')
    expect(projected).not.toHaveProperty('internalBudget')
    expect(projected.name).toBe('Synthetic Championship')
  })

  it('projects only allowlisted participant fields', () => {
    const [participant] = toPublicEvent(publishedEvent()).participants as Record<string, unknown>[]
    expect(participant).toMatchObject({ skfId: 'SKF26PUB001', branchName: 'M P Sports Club' })
    for (const forbidden of [
      'phone',
      'parentPhone',
      'dateOfBirth',
      'guardianName',
      'medicalNotes',
      'registrationNotes',
    ]) {
      expect(participant).not.toHaveProperty(forbidden)
    }
  })

  it('projects only allowlisted result fields', () => {
    const [result] = toPublicEvent(publishedEvent()).results as Record<string, unknown>[]
    expect(result).toMatchObject({ medal: 'gold', category: 'kata' })
    for (const forbidden of ['notes', 'remarks', 'assessmentRemarks', 'examinerName']) {
      expect(result).not.toHaveProperty(forbidden)
    }
  })

  it('projects only allowlisted winner fields', () => {
    const [winner] = toPublicEvent(publishedEvent()).winners as Record<string, unknown>[]
    expect(winner).toMatchObject({ position: 1, medal: 'gold' })
    expect(winner).not.toHaveProperty('phone')
    expect(winner).not.toHaveProperty('internalScore')
  })

  it('withholds participants and results until results are published', () => {
    const event = publishedEvent()
    event.isResultsPublished = false
    const projected = toPublicEvent(event)
    expect(projected.resultsPublished).toBe(false)
    expect(projected.participants).toEqual([])
    expect(projected.results).toEqual([])
    expect(projected.winners).toEqual([])
  })

  it('maps a list and ignores non-object entries', () => {
    const list = toPublicEvents([publishedEvent(), null, 'nope', 42])
    expect(list).toHaveLength(1)
    expect(list[0].slug).toBe('evt-1')
  })
})
