import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ schemaError: null as { code: string } | null, send: vi.fn(), claim: vi.fn(), release: vi.fn(), from: vi.fn() }))
vi.mock('web-push', () => ({ default: { setVapidDetails: vi.fn(), sendNotification: mocks.send } }))
vi.mock('@/lib/server/supabase', () => ({ isSupabaseReady: () => true, supabaseAdmin: { from: mocks.from, rpc: vi.fn() } }))
vi.mock('@/src/server/lib/logger', () => ({ logger: { warn: vi.fn() } }))
import { deviceAction, getFeeTrackNotificationReadiness, readNoticeState } from '@/src/server/services/feetrack-push.service'

const device = { id: 'device', staff_id: 'staff', team_preferences: { categories: ['payments'], quietStart: 22, quietEnd: 7 }, subscription: { endpoint: 'https://web.push.apple.com/test', keys: { auth: Buffer.alloc(16, 1).toString('base64url'), p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url') } } }
beforeEach(() => {
  vi.clearAllMocks(); mocks.schemaError = null
  vi.stubEnv('FEETRACK_WEB_PUSH_PUBLIC_KEY', 'public-key')
  vi.stubEnv('FEETRACK_WEB_PUSH_PRIVATE_KEY', 'private-key')
  vi.stubEnv('FEETRACK_TEAM_PUSH_ROLLOUT', '')
  mocks.claim.mockResolvedValue({ error: null }); mocks.release.mockResolvedValue({ error: null }); mocks.send.mockResolvedValue({ statusCode: 201 })
  mocks.from.mockImplementation(() => {
    const query: Record<string, unknown> = {}
    for (const name of ['select', 'eq', 'order', 'delete']) query[name] = () => query
    query.limit = async () => ({ data: [], error: mocks.schemaError })
    query.maybeSingle = async () => ({ data: device, error: mocks.schemaError })
    query.insert = mocks.claim; query.match = mocks.release
    return query
  })
})

afterEach(() => vi.unstubAllEnvs())

describe('Device readiness and recoverable delivery', () => {
  it('distinguishes server readiness from broad notification rollout', async () => {
    expect(await getFeeTrackNotificationReadiness()).toMatchObject({ available: true, deliveryEnabled: false, publicKey: 'public-key' })
  })
  it('does not advertise registration when notification tables are absent', async () => {
    mocks.schemaError = { code: 'PGRST205' }
    expect(await getFeeTrackNotificationReadiness()).toMatchObject({ available: false, deliveryEnabled: false, publicKey: '' })
    await expect(readNoticeState({ id: 'staff' })).rejects.toMatchObject({ code: 'NOTIFICATIONS_SETUP_REQUIRED', statusCode: 503 })
  })
  it.each([undefined, 408, 425, 429, 503])('releases the delivery claim after transient provider failure %s', async statusCode => {
    mocks.send.mockRejectedValueOnce(Object.assign(new Error('Provider failure'), { statusCode }))
    expect(await deviceAction({ id: 'staff', role: 'admin' }, device.subscription.endpoint, 'test')).toEqual({ accepted: false })
    expect(mocks.release).toHaveBeenCalledWith(expect.objectContaining({ subscription_id: 'device', staff_id: 'staff' }))
  })
  it('does not transmit a duplicate device test', async () => {
    mocks.claim.mockResolvedValueOnce({ error: { code: '23505' } })
    expect(await deviceAction({ id: 'staff', role: 'admin' }, device.subscription.endpoint, 'test')).toEqual({ accepted: false })
    expect(mocks.send).not.toHaveBeenCalled()
  })
  it('requires administrator authority for a device test', async () => {
    await expect(deviceAction({ id: 'staff', role: 'instructor' }, device.subscription.endpoint, 'test')).rejects.toThrow()
    expect(mocks.send).not.toHaveBeenCalled()
  })
})
