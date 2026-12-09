import { NextResponse } from 'next/server'
import { checkRateLimit } from './rate-limit-redis'
import { logger } from '@/src/server/lib/logger'

export class ApiError extends Error {
  status: number
  details?: unknown
  headers: HeadersInit

  constructor(status: number, message: string, options: { details?: unknown; headers?: HeadersInit } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.details = options.details
    this.headers = options.headers || {}
  }
}

/**
 * The record changed between this request's read and its write. The caller
 * must reload and reapply the change; overwriting would discard the other
 * administrator's edit.
 */
export class ConflictError extends ApiError {
  constructor(message = 'This record was changed by someone else. Reload and retry.') {
    super(409, message)
    this.name = 'ConflictError'
  }
}

export async function readJsonBody(request: Request) {
  try {
    return await request.json()
  } catch {
    throw new ApiError(400, 'Invalid request format.')
  }
}

export function getClientIp(request: Request) {
  const forwardedFor = request.headers.get('x-forwarded-for')
  if (forwardedFor) {
    return forwardedFor.split(',')[0].trim()
  }

  return request.headers.get('x-real-ip')?.trim() || 'unknown'
}

export async function enforceRateLimit(
  request: Request,
  options: { name: string; limit: number; windowMs: number }
) {
  const result = await checkRateLimit(options.name, getClientIp(request), {
    limit: options.limit,
    windowMs: options.windowMs,
  })

  if (!result.allowed) {
    throw new ApiError(429, 'Too many requests. Please try again shortly.', {
      headers: {
        'Retry-After': String(result.retryAfter),
      },
    })
  }

  return result
}

export function createErrorResponse(error: unknown, fallbackMessage = 'Something went wrong.') {
  if (error instanceof ApiError) {
    return NextResponse.json(
      {
        error: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
      {
        status: error.status,
        headers: error.headers,
      }
    )
  }

  logger.error('api.legacy_error_response', { error })
  return NextResponse.json({ error: fallbackMessage }, { status: 500 })
}
