import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

import { AppError } from '@/src/server/lib/errors'

export type CertificateUploadKind = 'artwork' | 'font'

export type CertificateUploadTicket = {
  v: 1
  path: string
  familyId: string
  kind: CertificateUploadKind
  bytes: number
  contentType: string
  staffId: string
  expiresAt: number
  postscriptName?: string
}

const TICKET_TTL_MS = 30 * 60 * 1000
const STAGING_PATH = /^staging\/[a-f0-9]{48}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uploadSecret() {
  // A dedicated secret lets upload tickets rotate independently of the
  // service-role key. The service-role fallback keeps existing deployments
  // working; it never leaves the server.
  const secret = process.env.CERTIFICATE_UPLOAD_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!secret) throw new AppError('UPLOAD_NOT_CONFIGURED', 'Certificate upload signing is not configured.', 503)
  return secret
}

function signature(payload: string) {
  return createHmac('sha256', uploadSecret()).update(payload).digest('base64url')
}

function encode(ticket: CertificateUploadTicket) {
  return Buffer.from(JSON.stringify(ticket), 'utf8').toString('base64url')
}

export function issueCertificateUploadTicket(
  input: Omit<CertificateUploadTicket, 'v' | 'expiresAt'>,
  now = Date.now()
): { ticket: string; expiresAt: number } {
  if (!STAGING_PATH.test(input.path) || !UUID.test(input.familyId) || !input.staffId || input.staffId.length > 120) {
    throw new AppError('UPLOAD_TICKET_INVALID', 'Certificate upload request is invalid.', 400)
  }
  const expiresAt = now + TICKET_TTL_MS
  const payload = encode({ ...input, v: 1, expiresAt })
  return { ticket: `${payload}.${signature(payload)}`, expiresAt }
}

export function verifyCertificateUploadTicket(ticket: string, now = Date.now()): CertificateUploadTicket {
  const [payload, supplied, extra] = String(ticket || '').split('.')
  if (!payload || !supplied || extra) throw new AppError('UPLOAD_TICKET_INVALID', 'Certificate upload permission is invalid.', 400)
  const expected = signature(payload)
  const suppliedBytes = Buffer.from(supplied)
  const expectedBytes = Buffer.from(expected)
  if (suppliedBytes.length !== expectedBytes.length || !timingSafeEqual(suppliedBytes, expectedBytes)) {
    throw new AppError('UPLOAD_TICKET_INVALID', 'Certificate upload permission is invalid.', 400)
  }
  let parsed: CertificateUploadTicket
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as CertificateUploadTicket
  } catch {
    throw new AppError('UPLOAD_TICKET_INVALID', 'Certificate upload permission is invalid.', 400)
  }
  if (
    parsed?.v !== 1 ||
    !STAGING_PATH.test(parsed.path) ||
    !UUID.test(parsed.familyId) ||
    !parsed.staffId ||
    parsed.staffId.length > 120 ||
    !['artwork', 'font'].includes(parsed.kind) ||
    !Number.isSafeInteger(parsed.bytes) ||
    parsed.bytes < 1 ||
    !Number.isSafeInteger(parsed.expiresAt) ||
    parsed.expiresAt <= now
  ) {
    throw new AppError('UPLOAD_TICKET_EXPIRED', 'Certificate upload permission has expired. Start the upload again.', 410)
  }
  return parsed
}

export function certificateStagingPath() {
  return `staging/${randomBytes(24).toString('hex')}`
}
