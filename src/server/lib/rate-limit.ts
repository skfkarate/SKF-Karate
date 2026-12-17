import { checkRateLimit as checkMemoryRateLimit } from '@/lib/server/rate-limit'
import { checkRateLimit as checkRedisRateLimit } from '@/lib/server/rate-limit-redis'
import { env, hasEnv } from '@/src/server/config/env'

let warnedMissingRedis = false

type RateLimitWindow = `${number}${'s' | 'm' | 'h'}`

type RateLimitTier = {
  name: string
  limit: number
  window: RateLimitWindow
}

const RATE_LIMITS = {
  public: { name: 'public', limit: 60, window: '1m' },
  vitals: { name: 'vitals', limit: 30, window: '1m' },
  portalSession: { name: 'portalSession', limit: 1200, window: '1m' },
  authed: { name: 'authed', limit: 300, window: '1m' },
  write: { name: 'write', limit: 30, window: '1m' },
  contact: { name: 'contact', limit: 3, window: '15m' },
  lookup: { name: 'lookup', limit: 5, window: '1m' },
  certificateRender: { name: 'certificateRender', limit: 6, window: '5m' },
  certificateLookup: { name: 'certificateLookup', limit: 20, window: '5m' },
  // Portal login has two guards: a generous shared-network cap for class/dojo bursts,
  // plus a stricter per-SKF-ID cap to slow credential guessing.
  portalAuthIp: { name: 'portalAuthIp', limit: 300, window: '1m' },
  portalAuthStudent: { name: 'portalAuthStudent', limit: 12, window: '15m' },
  auth: { name: 'auth', limit: 5, window: '15m' },
  sensitive: { name: 'sensitive', limit: 3, window: '1h' },
  upload: { name: 'upload', limit: 10, window: '1h' },
} as const satisfies Record<string, RateLimitTier>

function windowToMs(window: RateLimitWindow): number {
  const amount = Number.parseInt(window, 10)

  if (window.endsWith('h')) return amount * 60 * 60 * 1000
  if (window.endsWith('m')) return amount * 60 * 1000
  return amount * 1000
}

export function getClientIp(request: Request): string {
  const forwardedFor = request.headers.get('x-forwarded-for')

  if (forwardedFor) {
    const [ip] = forwardedFor.split(',')
    return ip?.trim() || 'unknown'
  }

  return request.headers.get('x-real-ip')?.trim() || 'unknown'
}

export async function applyRateLimit(
  request: Request,
  tier: keyof typeof RATE_LIMITS,
  keySuffix?: string
) {
  const key = `${getClientIp(request)}${keySuffix ? `:${keySuffix}` : ''}`
  return applyRateLimitForKey(tier, key)
}

export async function applyRateLimitForKey(
  tier: keyof typeof RATE_LIMITS,
  key: string
) {
  const config = RATE_LIMITS[tier]
  const params = {
    limit: config.limit,
    windowMs: windowToMs(config.window),
  }
  const hasPersistentRateLimit = hasEnv('UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN')

  if (env.NODE_ENV === 'production' && !hasPersistentRateLimit) {
    // Warn once per process that Redis is not configured (in-memory fallback is per-instance only)
    if (!warnedMissingRedis) {
      warnedMissingRedis = true
      console.warn(
        '[rate-limit] UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set in production. ' +
        'Falling back to in-memory rate limiting (not shared across instances).'
      )
    }
  }

  const result = hasPersistentRateLimit
    ? await checkRedisRateLimit(config.name, key, params)
    : checkMemoryRateLimit(config.name, key, params)

  return {
    allowed: result.allowed,
    headers: {
      'X-RateLimit-Limit': String(config.limit),
      'X-RateLimit-Remaining': String(result.remaining),
      'X-RateLimit-Reset': String(result.resetAt),
      'Retry-After': String(result.retryAfter),
    },
  }
}
