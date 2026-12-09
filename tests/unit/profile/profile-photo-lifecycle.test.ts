/**
 * C4 route-level synthetic storage acceptance.
 *
 * The real upload and delivery route handlers are exercised against one
 * in-memory private storage interface. This verifies the actual mapping
 * (uploaded object path -> athlete photo reference -> consent-gated delivery),
 * not merely helper functions.
 *
 * No hosted storage, CDN, public bucket, or real athlete data is used.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

// Environment validation runs when the route's logger module is first imported.
// Set a contract-valid key before any import is evaluated.
vi.hoisted(() => {
  process.env.FEETRACK_API_KEY = 'synthetic-feetrack-api-key-0001'
})

const mocks = vi.hoisted(() => {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>()
  const storage = {
    download: vi.fn(async (path: string) => {
      const object = objects.get(path)
      if (!object) return { data: null, error: { message: 'not found' } }
      return {
        data: {
          type: object.type,
          arrayBuffer: async () => object.bytes.buffer.slice(
            object.bytes.byteOffset,
            object.bytes.byteOffset + object.bytes.byteLength
          ),
        },
        error: null,
      }
    }),
    upload: vi.fn(async (path: string, bytes: Uint8Array, options: { contentType?: string }) => {
      objects.set(path, {
        bytes: new Uint8Array(bytes),
        type: String(options?.contentType || 'application/octet-stream'),
      })
      return { data: { path }, error: null }
    }),
    getBucket: vi.fn(async () => ({ data: null, error: { message: 'not found' } })),
    createBucket: vi.fn(async () => ({ data: { name: 'athlete-profile-photos' }, error: null })),
    list: vi.fn(async () => ({ data: [{ name: 'old.png' }], error: null })),
    remove: vi.fn(async () => ({ data: [], error: null })),
    from: vi.fn(),
  }
  storage.from.mockImplementation(() => storage)
  return {
    objects,
    storage,
    athlete: null as Record<string, unknown> | null,
    portal: null as { session?: { skfId?: string } } | null,
    staff: null as Record<string, unknown> | null,
    localPhoto: null as { filePath: string; contentType: string } | null,
    updatePhoto: vi.fn(),
    revalidateAthlete: vi.fn(),
    revalidatePortal: vi.fn(),
  }
})

vi.mock('@/lib/server/supabase', () => ({
  isSupabaseReady: () => true,
  supabaseAdmin: { storage: mocks.storage },
}))

vi.mock('@/lib/server/repositories/athletes-live', () => ({
  getAthleteBySkfIdLive: vi.fn(async () => mocks.athlete),
  updateAthletePhotoFieldLive: mocks.updatePhoto,
}))

vi.mock('@/lib/server/profile-photos', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/server/profile-photos')>()
  return { ...original, getLocalProfilePhotoFile: vi.fn(() => mocks.localPhoto) }
})

vi.mock('@/lib/server/auth/feetrack-token', () => ({
  resolveFeeTrackStaffToken: vi.fn(async () => mocks.staff),
}))

vi.mock('@/lib/server/auth/require-portal-athlete', () => ({
  getPortalAthleteFromCookies: vi.fn(async () => mocks.portal),
}))

vi.mock('@/lib/server/rate-limit', () => ({
  checkRateLimit: vi.fn(() => ({ allowed: true })),
}))

vi.mock('@/lib/server/revalidation', () => ({
  revalidateAthleteSitePaths: mocks.revalidateAthlete,
  revalidatePortalSitePaths: mocks.revalidatePortal,
}))

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}))

vi.mock('@/src/server/services/fee-operations.service', () => ({
  FeeOperationsService: { roles: ['admin', 'instructor', 'fee_manager', 'fee_viewer'] },
}))

const SKF_ID = 'SKF26PH001'
const OTHER_SKF_ID = 'SKF26PH002'
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])

function athlete(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ath_photo_1',
    skfId: SKF_ID,
    firstName: 'Photo',
    lastName: 'Test',
    branchName: 'M P Sports Club',
    status: 'active',
    gender: 'female',
    isPublic: true,
    photoConsent: true,
    photoUrl: '',
    ...overrides,
  }
}

function getPhoto(path = SKF_ID) {
  return new Request(`http://localhost/api/profile-photos/${path}`, { method: 'GET' })
}

function uploadRequest(options: {
  staffToken?: string
  mime?: string
  skfId?: string
} = {}) {
  const form = new FormData()
  form.set('skfId', options.skfId ?? SKF_ID)
  form.set('staffToken', options.staffToken ?? 'synthetic-staff-token')
  form.set('photo', new File([PNG_BYTES], 'photo.png', { type: options.mime ?? 'image/png' }))
  return new Request('http://localhost/api/integrations/feetrack/profile-photo', {
    method: 'POST',
    headers: { 'x-feetrack-api-key': 'synthetic-feetrack-api-key-0001' },
    body: form,
  })
}

describe('C4 profile-photo upload and delivery', () => {
  const previousApiKey = process.env.FEETRACK_API_KEY

  beforeEach(() => {
    process.env.FEETRACK_API_KEY = 'synthetic-feetrack-api-key-0001'
    mocks.objects.clear()
    mocks.athlete = athlete()
    mocks.portal = null
    mocks.localPhoto = null
    mocks.staff = {
      id: 'staff_photo_1',
      name: 'Photo Admin',
      role: 'admin',
      branchScope: 'all',
    }
    mocks.storage.getBucket.mockResolvedValue({ data: null, error: { message: 'not found' } })
    mocks.storage.upload.mockClear()
    mocks.storage.download.mockClear()
    mocks.storage.createBucket.mockClear()
    mocks.storage.list.mockClear()
    mocks.storage.remove.mockClear()
    mocks.updatePhoto.mockReset()
    mocks.updatePhoto.mockImplementation(async (_id: string, photoUrl: string) => {
      mocks.athlete = { ...(mocks.athlete || athlete()), photoUrl }
      return mocks.athlete
    })
  })

  afterEach(() => {
    if (previousApiKey === undefined) delete process.env.FEETRACK_API_KEY
    else process.env.FEETRACK_API_KEY = previousApiKey
  })

  it('uploads to the private bucket, persists only the object path, and delivers the same object through the consent gate', async () => {
    const { POST } = await import('@/app/api/integrations/feetrack/profile-photo/route')
    const upload = await POST(uploadRequest())
    const uploadBody = await upload.json()

    expect(upload.status).toBe(200)
    expect(uploadBody).toMatchObject({
      success: true,
      data: {
        skfId: SKF_ID,
        photoUrl: `${SKF_ID}/${SKF_ID}.png`,
        storagePath: `${SKF_ID}/${SKF_ID}.png`,
      },
    })
    expect(mocks.storage.createBucket).toHaveBeenCalledWith('athlete-profile-photos', expect.objectContaining({
      public: false,
      fileSizeLimit: 8 * 1024 * 1024,
    }))
    expect(mocks.storage.upload).toHaveBeenCalledWith(
      `${SKF_ID}/${SKF_ID}.png`,
      Buffer.from(PNG_BYTES),
      expect.objectContaining({ contentType: 'image/png', upsert: true })
    )
    expect(mocks.storage.remove).toHaveBeenCalledWith([`${SKF_ID}/old.png`])
    expect(mocks.updatePhoto).toHaveBeenCalledWith('ath_photo_1', `${SKF_ID}/${SKF_ID}.png`)
    // No public URL is stored or returned.
    expect(uploadBody.data.photoUrl).not.toMatch(/^https?:\/\//)

    const { GET } = await import('@/app/api/profile-photos/[skfId]/route')
    const delivered = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })

    expect(delivered.status).toBe(200)
    expect(delivered.headers.get('content-type')).toBe('image/png')
    expect(delivered.headers.get('cache-control')).toBe('private, no-store, must-revalidate')
    expect(delivered.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await delivered.arrayBuffer())).toEqual(PNG_BYTES)
    expect(mocks.storage.download).toHaveBeenCalledWith(`${SKF_ID}/${SKF_ID}.png`)
  })

  it('denies public delivery when consent is absent or withdrawn and never reads storage', async () => {
    mocks.athlete = athlete({ photoConsent: false, photoUrl: `${SKF_ID}/${SKF_ID}.png` })

    const { GET } = await import('@/app/api/profile-photos/[skfId]/route')
    const withdrawn = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })

    expect(withdrawn.status).toBe(404)
    expect(withdrawn.headers.get('cache-control')).toBe('private, no-store, must-revalidate')
    expect(mocks.storage.download).not.toHaveBeenCalled()
  })

  it('denies hidden and inactive athletes, but allows the same authenticated student to view their own photo', async () => {
    mocks.athlete = athlete({ isPublic: false, photoConsent: false, photoUrl: `${SKF_ID}/${SKF_ID}.png` })
    mocks.storage.download.mockResolvedValueOnce({
      data: { type: 'image/png', arrayBuffer: async () => PNG_BYTES.buffer.slice(0) },
      error: null,
    })

    const { GET } = await import('@/app/api/profile-photos/[skfId]/route')

    const hidden = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })
    expect(hidden.status).toBe(404)
    expect(hidden.headers.get('cache-control')).toBe('private, no-store, must-revalidate')
    expect(mocks.storage.download).not.toHaveBeenCalled()

    mocks.portal = { session: { skfId: SKF_ID } }
    const own = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })
    expect(own.status).toBe(200)
    expect(own.headers.get('cache-control')).toBe('private, no-store, must-revalidate')

    mocks.portal = { session: { skfId: OTHER_SKF_ID } }
    const cross = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })
    expect(cross.status).toBe(404)
    expect(cross.headers.get('cache-control')).toBe('private, no-store, must-revalidate')

    mocks.portal = null
    mocks.athlete = athlete({ status: 'inactive', photoConsent: false, photoUrl: `${SKF_ID}/${SKF_ID}.png` })
    const inactive = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })
    expect(inactive.status).toBe(404)
  })

  it('rejects cross-student, traversal, and arbitrary external photo references without reading another object', async () => {
    const { GET } = await import('@/app/api/profile-photos/[skfId]/route')

    for (const photoUrl of [
      `${OTHER_SKF_ID}/${OTHER_SKF_ID}.png`,
      `${SKF_ID}/../${OTHER_SKF_ID}/${OTHER_SKF_ID}.png`,
      'https://evil.example/athlete.png',
    ]) {
      mocks.athlete = athlete({ photoUrl })
      mocks.storage.download.mockClear()
      const response = await GET(getPhoto(), { params: Promise.resolve({ skfId: SKF_ID }) })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(mocks.storage.download).not.toHaveBeenCalled()
    }
  })

  it('refuses a scoped staff member uploading for a student outside their branch', async () => {
    mocks.staff = {
      id: 'staff_photo_2',
      name: 'Other Branch',
      role: 'instructor',
      branchScope: 'Some Other Branch',
    }
    mocks.athlete = athlete({ branchName: 'M P Sports Club' })

    const { POST } = await import('@/app/api/integrations/feetrack/profile-photo/route')
    const response = await POST(uploadRequest())
    const body = await response.json()

    expect(response.status).toBe(403)
    expect(body.success).toBe(false)
    expect(mocks.storage.upload).not.toHaveBeenCalled()
    expect(mocks.updatePhoto).not.toHaveBeenCalled()
  })

  it('rejects an unsupported upload MIME type before touching storage', async () => {
    const { POST } = await import('@/app/api/integrations/feetrack/profile-photo/route')
    const response = await POST(uploadRequest({ mime: 'text/plain' }))
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.success).toBe(false)
    expect(mocks.storage.upload).not.toHaveBeenCalled()
    expect(mocks.updatePhoto).not.toHaveBeenCalled()
  })
})
