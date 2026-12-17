import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], error: null as unknown }))

vi.mock('@/lib/server/supabase', () => {
  const query: Record<string, unknown> = {}
  query.select = vi.fn(() => query)
  query.eq = vi.fn(() => query)
  query.in = vi.fn(() => query)
  query.order = vi.fn(() => query)
  query.limit = vi.fn(async () => ({ data: state.rows, error: state.error }))
  return { supabaseAdmin: { from: vi.fn(() => query) } }
})

import { listPublicCertificationsForAthlete } from '@/lib/certificates/registry'
import robots from '@/app/robots'

describe('public certification records', () => {
  beforeEach(() => {
    state.rows = []
    state.error = null
  })

  it('returns registry-only fields and never artwork or private identifiers', async () => {
    state.rows = [
      {
        certificate_number: 'SKF-C-010001',
        status: 'issued',
        issued_at: '2026-07-03T00:00:00Z',
        issued_snapshot: {
          template: { artwork: { path: 'sha256/private-master.png', sha256: 'a'.repeat(64) }, fonts: [] },
          fieldValues: { student_name: 'Public Athlete', belt_level: 'Shodan', skf_id: 'SKF00AA001' },
          compositionHash: 'b'.repeat(64),
        },
      },
    ]

    const records = await listPublicCertificationsForAthlete('SKF00AA001')
    expect(records).toEqual([
      {
        certificateNumber: 'SKF-C-010001',
        qualification: 'Shodan',
        issueDate: '2026-07-03',
        status: 'issued',
        verifyHref: '/verify/c/SKF-C-010001',
      },
    ])
    expect(JSON.stringify(records)).not.toContain('sha256')
    expect(JSON.stringify(records)).not.toContain('a'.repeat(64))
    expect(JSON.stringify(records)).not.toContain('Public Athlete')
  })

  it('fails closed without taking the profile offline', async () => {
    state.error = new Error('registry unavailable')
    await expect(listPublicCertificationsForAthlete('SKF00AA001')).resolves.toEqual([])
    await expect(listPublicCertificationsForAthlete('')).resolves.toEqual([])
  })
})

describe('athlete discoverability directives', () => {
  it('allows approved athlete profiles without exposing private endpoints', () => {
    const result = robots()
    const rule = result.rules[0]
    expect(rule.allow).toContain('/athlete/')
    expect(rule.disallow).toContain('/portal')
    expect(rule.disallow).toContain('/api')
    expect(rule.disallow).toContain('/verify')
    expect(rule.disallow).not.toContain('/athlete')
    expect(result.sitemap).toBe('https://www.skfkarate.org/sitemap.xml')
  })
})
