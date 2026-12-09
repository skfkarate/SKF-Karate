/**
 * Durable guest identity for shop checkout.
 *
 * A guest has no portal session, so the old checkout used `skfId = null` as the
 * actor identity. That meant every guest shared one identity and an idempotency
 * key was effectively transferable between customers.
 *
 * This helper issues an opaque, high-entropy token in an HttpOnly cookie. The
 * token is the guest's durable actor key:
 *
 *   guest:<32-byte hex token>
 *
 * The token is a bearer capability, so it is HttpOnly, SameSite=Lax and Secure
 * in production. It is never derived from user input and never placed in a URL.
 * An attacker cannot guess another guest's 256-bit token, so a replay token
 * cannot be transferred to a different customer.
 *
 * The cookie is created lazily on the first checkout and reused thereafter.
 */

import crypto from 'node:crypto'

export const GUEST_COOKIE_NAME = 'skf_guest_token'
export const GUEST_ACTOR_PREFIX = 'guest:'

const GUEST_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30 // 30 days
const TOKEN_PATTERN = /^[a-f0-9]{64}$/

export interface GuestCheckoutIdentity {
  actorKey: string
  /** Set-Cookie header to emit when a new guest token was issued. */
  setCookie: string | null
}

function readCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get('cookie') || ''
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))
  return match ? decodeURIComponent(match[1]) : null
}

function isSecure(): boolean {
  return process.env.NODE_ENV === 'production'
}

function buildGuestCookie(token: string): string {
  const secure = isSecure() ? '; Secure' : ''
  return [
    `${GUEST_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${GUEST_COOKIE_MAX_AGE_SECONDS}`,
  ].join('; ') + secure
}

/** Returns the actor key from a well-formed existing guest cookie, if any. */
export function getGuestActorKey(request: Request): string | null {
  const token = readCookie(request, GUEST_COOKIE_NAME)
  if (!token || !TOKEN_PATTERN.test(token)) return null
  return `${GUEST_ACTOR_PREFIX}${token}`
}

/** Reuses a valid guest cookie or issues a new durable guest identity. */
export function ensureGuestActorKey(request: Request): GuestCheckoutIdentity {
  const existing = getGuestActorKey(request)
  if (existing) {
    return { actorKey: existing, setCookie: null }
  }

  const token = crypto.randomBytes(32).toString('hex')
  return {
    actorKey: `${GUEST_ACTOR_PREFIX}${token}`,
    setCookie: buildGuestCookie(token),
  }
}
