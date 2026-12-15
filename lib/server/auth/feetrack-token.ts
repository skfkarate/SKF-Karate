import crypto from 'node:crypto'

import { getActiveStaffById, type AuthUser } from './staff'

/**
 * Short-lived identity token issued by the SKF-Karate backend to FeeTrack.
 *
 * The integration API key proves "this request comes from FeeTrack". It does
 * not prove which staff member is acting, and it must never be treated as a
 * role grant. FeeTrack therefore stores this signed token in its own session
 * cookie and sends it on every backend call. The backend verifies the
 * signature, then reloads the staff account so role, branch scope, active
 * status and revocation are authoritative.
 *
 * Signing secret:
 *   FEETRACK_STAFF_TOKEN_SECRET only.
 *
 * The integration API key must never sign identity tokens. It proves the
 * caller is FeeTrack, not who the staff member is, and it may be shared with
 * other integration surfaces. A missing signing secret fails closed: no token
 * can be issued or verified until the deployment is configured correctly.
 */

export const FEETRACK_STAFF_TOKEN_TTL_MS = 8 * 60 * 60 * 1000
const TOKEN_VERSION = 1

type TokenPayload = {
  v: number
  sub: string
  iat: number
  exp: number
}

export type FeeTrackSessionPayload = Partial<AuthUser> & {
  sessionToken?: string
}

export function isFeeTrackTokenSigningConfigured() {
  return Boolean(process.env.FEETRACK_STAFF_TOKEN_SECRET)
}

function secret() {
  const value = process.env.FEETRACK_STAFF_TOKEN_SECRET || ''
  if (!value) {
    throw new Error(
      'FEETRACK_STAFF_TOKEN_SECRET is required to issue or verify FeeTrack staff tokens.'
    )
  }
  return value
}

function base64url(input: Buffer | string) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function fromBase64url(input: string) {
  const padded = `${input}${'='.repeat((4 - (input.length % 4)) % 4)}`
  return Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function sign(payload: string) {
  return base64url(crypto.createHmac('sha256', secret()).update(payload).digest())
}

function safeEqual(a: string, b: string) {
  const aBuffer = Buffer.from(a)
  const bBuffer = Buffer.from(b)
  return aBuffer.length === bBuffer.length && crypto.timingSafeEqual(aBuffer, bBuffer)
}

export function issueFeeTrackStaffToken(
  staffId: string,
  options: { now?: number; ttlMs?: number } = {}
) {
  const now = options.now ?? Date.now()
  const ttlMs = options.ttlMs ?? FEETRACK_STAFF_TOKEN_TTL_MS
  const payload: TokenPayload = {
    v: TOKEN_VERSION,
    sub: String(staffId),
    iat: now,
    exp: now + ttlMs,
  }
  const encoded = base64url(JSON.stringify(payload))
  return `${encoded}.${sign(encoded)}`
}

export function verifyFeeTrackStaffToken(
  token: unknown,
  options: { now?: number } = {}
): { staffId: string } | null {
  if (typeof token !== 'string' || !token) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [encoded, signature] = parts
  if (!encoded || !signature) return null

  let expected: string
  try {
    expected = sign(encoded)
  } catch {
    return null
  }
  if (!safeEqual(signature, expected)) return null

  try {
    const parsed = JSON.parse(fromBase64url(encoded).toString('utf8')) as Partial<TokenPayload>
    if (parsed.v !== TOKEN_VERSION || typeof parsed.sub !== 'string' || !parsed.sub) return null
    if (typeof parsed.exp !== 'number' || !Number.isFinite(parsed.exp) || parsed.exp <= (options.now ?? Date.now())) return null
    return { staffId: String(parsed.sub) }
  } catch {
    return null
  }
}

/**
 * Verify a token and reload the staff account. Returns null when the token is
 * invalid/expired or the account has been deactivated.
 */
export async function resolveFeeTrackStaffToken(
  token: unknown
): Promise<AuthUser | null> {
  const verified = verifyFeeTrackStaffToken(token)
  if (!verified) return null
  return getActiveStaffById(verified.staffId)
}
