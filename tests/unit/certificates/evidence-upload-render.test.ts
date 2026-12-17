import { afterEach, describe, expect, it, vi } from 'vitest'

import { certificateDisplayValues, certificateRenderEvidence } from '@/lib/certificates/evidence'
import { certificateStagingPath, issueCertificateUploadTicket, verifyCertificateUploadTicket } from '@/lib/certificates/upload-ticket'
import { RenderLimiter } from '@/lib/certificates/render-safety'

const familyId = '00000000-0000-4000-8000-000000000001'
const staffId = '00000000-0000-4000-8000-000000000099'

afterEach(() => {
  vi.unstubAllEnvs()
  delete process.env.CERTIFICATE_UPLOAD_SECRET
})

describe('historical certificate evidence selection', () => {
  const issued = {
    version: 1,
    fieldValues: { student_name: 'Original Name', belt_level: 'Shodan' },
  }
  const reconstruction = {
    version: 2,
    templateVersionId: 'template-version',
    compositionHash: 'b'.repeat(64),
    fieldValues: { student_name: 'Reconstructed Name', belt_level: 'Shodan' },
  }

  it('prefers reviewed reconstruction for rendering but preserves original display evidence', () => {
    const row = {
      issued_snapshot: issued,
      reconstruction_snapshot: reconstruction,
      render_hash: null,
      reconstruction_hash: 'b'.repeat(64),
      template_version_id: null,
    }
    expect(certificateRenderEvidence(row)).toMatchObject({
      reconstructed: true,
      hash: 'b'.repeat(64),
      templateVersionId: 'template-version',
    })
    expect(certificateDisplayValues(row)).toMatchObject({ student_name: 'Original Name' })
  })

  it('falls back to reconstruction display values only when the original snapshot has none', () => {
    expect(certificateDisplayValues({
      issued_snapshot: {},
      reconstruction_snapshot: reconstruction,
    })).toMatchObject({ student_name: 'Reconstructed Name' })
  })

  it('keeps normal issued evidence authoritative', () => {
    expect(certificateRenderEvidence({
      issued_snapshot: reconstruction,
      render_hash: 'b'.repeat(64),
      template_version_id: 'template-version',
    })).toMatchObject({ reconstructed: false, hash: 'b'.repeat(64) })
  })
})

describe('short-lived direct upload tickets', () => {
  it('signs one staging path and rejects tampering and expiry', () => {
    process.env.CERTIFICATE_UPLOAD_SECRET = 'synthetic-upload-secret'
    const path = certificateStagingPath()
    expect(path).toMatch(/^staging\/[a-f0-9]{48}$/)
    const { ticket, expiresAt } = issueCertificateUploadTicket({
      path,
      familyId,
      kind: 'artwork',
      bytes: 1024,
      contentType: 'image/png',
      staffId,
    })
    expect(verifyCertificateUploadTicket(ticket)).toMatchObject({ path, familyId, kind: 'artwork', staffId })

    const [payload, signature] = ticket.split('.')
    expect(() => verifyCertificateUploadTicket(`${payload}.${signature.slice(0, -1)}A`)).toThrow(/invalid/i)
    expect(() => verifyCertificateUploadTicket(`${ticket}.extra`)).toThrow(/invalid/i)
    expect(() => verifyCertificateUploadTicket(ticket, expiresAt)).toThrow(/expired/i)
  })

  it('refuses arbitrary storage paths and unsupported ticket shapes', () => {
    process.env.CERTIFICATE_UPLOAD_SECRET = 'synthetic-upload-secret'
    expect(() => issueCertificateUploadTicket({
      path: '../sha256/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
      familyId,
      kind: 'artwork',
      bytes: 10,
      contentType: 'image/png',
      staffId,
    })).toThrow(/invalid/i)
  })
})

describe('certificate render limiter', () => {
  it('fails closed on unqualified production rendering without affecting registration', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('CERTIFICATE_RENDERING_ENABLED', 'false')
    await expect(new RenderLimiter().run(100, async () => null)).rejects.toMatchObject({ code: 'RENDER_NOT_QUALIFIED' })
  })
  it('releases slots after a failed render', async () => {
    const limiter = new RenderLimiter(100, 1, 1, 100)
    await expect(limiter.run(50, async () => { throw new Error('synthetic render failure') })).rejects.toThrow('synthetic')
    await expect(limiter.run(50, async () => 'next')).resolves.toBe('next')
    expect(limiter.stats().activeJobs).toBe(0)
  })
  it('serialises heavy renders and bounds the wait queue', async () => {
    const limiter = new RenderLimiter(100, 1, 1, 2_000)
    let release!: () => void
    const first = limiter.run(60, () => new Promise<void>((resolve) => { release = resolve }))
    await new Promise<void>((resolve) => setImmediate(resolve))
    const second = limiter.run(40, async () => 'second')
    await expect(limiter.run(10, async () => 'third')).rejects.toMatchObject({ code: 'RENDER_BUSY' })
    release()
    await first
    await expect(second).resolves.toBe('second')
    expect(limiter.stats()).toMatchObject({ activeJobs: 0, activePixels: 0, queued: 0 })
  })

  it('rejects renders above the pixel limit before queueing', async () => {
    const limiter = new RenderLimiter(100, 1, 1, 10)
    await expect(limiter.run(101, async () => null)).rejects.toMatchObject({ code: 'RENDER_TOO_LARGE', statusCode: 413 })
  })

  it('times out a job that cannot start', async () => {
    const limiter = new RenderLimiter(100, 1, 2, 10)
    let release!: () => void
    const first = limiter.run(60, () => new Promise<void>((resolve) => { release = resolve }))
    await new Promise<void>((resolve) => setImmediate(resolve))
    await expect(limiter.run(40, async () => 'late')).rejects.toMatchObject({ code: 'RENDER_BUSY', statusCode: 429 })
    release()
    await first
  })
})
