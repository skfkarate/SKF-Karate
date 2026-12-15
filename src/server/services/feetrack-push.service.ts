import { canonicalBranchSlug } from '@/data/constants/branches'
import { createHash } from 'node:crypto'
import webPush, { type PushSubscription } from 'web-push'
import { supabaseAdmin, isSupabaseReady } from '@/lib/server/supabase'
import { getActiveStaffById } from '@/lib/server/auth/staff'
import { AppError, AuthorizationError, ValidationError } from '@/src/server/lib/errors'
import { logger } from '@/src/server/lib/logger'

export const pushCategories = [
  'admissions',
  'shop',
  'communication',
  'payments',
  'birthdays',
  'events',
  'dues',
] as const
type Category = (typeof pushCategories)[number]
type Staff = { id?: string; role?: string; branchScope?: string }
type Preferences = { categories: Category[]; quietStart: number; quietEnd: number }
type Device = {
  id: string
  staff_id: string
  subscription: PushSubscription
  team_preferences: Preferences | null
}
type Notice = {
  title: string
  body: string
  url: string
  tag: string
  category: Category
  branch?: string
}
const defaultPrefs: Preferences = { categories: [...pushCategories], quietStart: 22, quietEnd: 7 }

export function pushPreferences(value?: unknown): Preferences {
  if (value === undefined) return defaultPrefs
  const p = value as Partial<Preferences> | null
  if (
    !p ||
    !Array.isArray(p.categories) ||
    !p.categories.every((c) => pushCategories.includes(c)) ||
    ![p.quietStart, p.quietEnd].every(
      (h) => typeof h === 'number' && Number.isInteger(h) && h >= 0 && h < 24
    )
  )
    throw new ValidationError({ preferences: ['Invalid notification preferences.'] })
  return {
    categories: [...new Set(p.categories)],
    quietStart: p.quietStart!,
    quietEnd: p.quietEnd!,
  }
}

export function validDevice(value: unknown): value is PushSubscription {
  const s = value as PushSubscription | null
  if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 2048) return false
  try {
    const url = new URL(s.endpoint)
    const supported = [
      'web.push.apple.com',
      'fcm.googleapis.com',
      'updates.push.services.mozilla.com',
      'push.services.mozilla.com',
    ]
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      !supported.some(
        (host) =>
          url.hostname === host ||
          (host === 'web.push.apple.com' && url.hostname.endsWith('.' + host))
      )
    )
      return false
    const key = (text: unknown, length: number) =>
      typeof text === 'string' &&
      /^[\w-]+={0,2}$/.test(text) &&
      text.length <= 90 &&
      Buffer.from(text, 'base64url').length === length
    return (
      key(s.keys?.auth, 16) &&
      key(s.keys?.p256dh, 65) &&
      Buffer.from(s.keys.p256dh, 'base64url')[0] === 4
    )
  } catch {
    return false
  }
}

export function pushAllowed(staff: Staff, category: Category, branch?: string) {
  const normalize = (value?: string) => canonicalBranchSlug(value || '') || (value || '').trim().toLowerCase()
  const scope = normalize(staff.branchScope)
  const global = ['all', 'global', 'both'].includes(scope)
  if (!scope || (!global && (!branch || normalize(branch) !== scope))) return false
  if (['shop', 'communication'].includes(category)) return staff.role === 'admin'
  return ['admin', 'instructor', 'fee_manager'].includes(staff.role || '')
}

export function inQuietHours(p: Preferences, now: Date) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now)
  )
  return p.quietStart > p.quietEnd
    ? hour >= p.quietStart || hour < p.quietEnd
    : hour >= p.quietStart && hour < p.quietEnd
}

export function getFeeTrackPushPublicKey() {
  if (!(process.env.FEETRACK_WEB_PUSH_PRIVATE_KEY || process.env.WEB_PUSH_PRIVATE_KEY)) return ''
  return process.env.FEETRACK_WEB_PUSH_PUBLIC_KEY || process.env.WEB_PUSH_PUBLIC_KEY || ''
}

export async function getFeeTrackNotificationReadiness() {
  const publicKey = getFeeTrackPushPublicKey()
  const deliveryEnabled = process.env.FEETRACK_TEAM_PUSH_ROLLOUT === 'enabled'
  if (!publicKey || !isSupabaseReady()) {
    return { publicKey: '', available: false, deliveryEnabled: false, reason: 'Device notifications are not configured yet.' }
  }
  // Use real zero-row GETs. PostgREST HEAD responses alone do not reliably
  // establish whether a table or a newly added column exists.
  const checks = await Promise.all([
    supabaseAdmin.from('push_subscriptions').select('team_preferences').limit(0),
    supabaseAdmin.from('team_push_deliveries').select('subscription_id,staff_id,event_key').limit(0),
    supabaseAdmin.from('team_notice_reads').select('staff_id,notice_key,read_at').limit(0),
  ])
  if (checks.some(result => result.error)) {
    return { publicKey: '', available: false, deliveryEnabled: false, reason: 'Device notifications are awaiting server setup. You can still review updates in the app.' }
  }
  return { publicKey, available: true, deliveryEnabled, reason: deliveryEnabled ? '' : 'Automatic device alerts are awaiting rollout. Registered administrators can test their own device.' }
}

function storageFailure(error: { code?: string } | null, message: string): never {
  const setup = ['PGRST205', '42703', '42883'].includes(error?.code || '')
  throw new AppError(setup ? 'NOTIFICATIONS_SETUP_REQUIRED' : 'NOTIFICATIONS_UNAVAILABLE',
    setup ? 'Notification preferences and read status are awaiting server setup. Operational updates are still available in the app.' : message, 503)
}

function configure() {
  const pub = getFeeTrackPushPublicKey()
  if (!pub || !isSupabaseReady()) return false
  webPush.setVapidDetails(
    process.env.FEETRACK_WEB_PUSH_SUBJECT ||
      process.env.WEB_PUSH_SUBJECT ||
      'mailto:admin@skfkarate.com',
    pub,
    (process.env.FEETRACK_WEB_PUSH_PRIVATE_KEY || process.env.WEB_PUSH_PRIVATE_KEY)!
  )
  return true
}

export async function saveFeeTrackPushSubscription(input: {
  staff: Staff
  subscription: PushSubscription
  preferences?: unknown
}) {
  if (!input.staff.id || !validDevice(input.subscription))
    throw new ValidationError({ subscription: ['Unsupported device subscription.'] })
  if (!['admin', 'instructor', 'fee_manager'].includes(input.staff.role || ''))
    throw new AuthorizationError('This account cannot register device alerts.')
  const readiness = await getFeeTrackNotificationReadiness()
  if (!readiness.available) throw new AppError('NOTIFICATIONS_SETUP_REQUIRED', readiness.reason, 503)
  const { error } = await supabaseAdmin.rpc('register_team_device', {
    p_staff: input.staff.id,
    p_subscription: input.subscription,
    p_preferences: pushPreferences(input.preferences),
  })
  if (error) storageFailure(error, 'Device registration is temporarily unavailable.')
  return { saved: Boolean(await ownDevice(input.staff, input.subscription.endpoint)) }
}

async function ownDevice(staff: Staff, endpoint: unknown) {
  if (!staff.id || typeof endpoint !== 'string' || endpoint.length > 2048) return null
  const { data, error } = await supabaseAdmin
    .from('push_subscriptions')
    .select('id,staff_id,subscription,team_preferences')
    .eq('audience', 'feetrack_staff')
    .eq('staff_id', staff.id)
    .eq('endpoint', endpoint)
    .maybeSingle()
  if (error) storageFailure(error, 'Device status is temporarily unavailable.')
  return data as Device | null
}

export async function deviceAction(
  staff: Staff,
  endpoint: unknown,
  action: 'status' | 'disable' | 'test'
) {
  const device = await ownDevice(staff, endpoint)
  if (action === 'status')
    return {
      registered: Boolean(device?.team_preferences),
      preferences: device?.team_preferences || defaultPrefs,
    }
  if (action === 'disable') {
    if (device) {
      const { error } = await supabaseAdmin
        .from('push_subscriptions')
        .delete()
        .eq('id', device.id)
        .eq('staff_id', staff.id)
      if (error) throw new Error('Device could not be disabled.')
    }
    return { disabled: true }
  }
  if (!device?.team_preferences || staff.role !== 'admin')
    throw new AuthorizationError('Enable this administrator device first.')
  if (!configure()) throw new Error('Web Push is unavailable.')
  const result = await deliver(
    device,
    {
      title: 'Team SKF',
      body: 'Your device notification test is ready.',
      url: '/notification-settings',
      tag: 'test-' + Math.floor(Date.now() / 60000),
    },
    true
  )
  return { accepted: result === 'sent' }
}

async function deliver(
  device: Device,
  notice: Pick<Notice, 'title' | 'body' | 'url' | 'tag'>,
  test = false
) {
  if (!validDevice(device.subscription)) return 'skipped'
  const identity = { subscription_id: device.id, staff_id: device.staff_id, event_key: notice.tag }
  const claim = await supabaseAdmin.from('team_push_deliveries').insert(identity)
  if (claim.error) return claim.error.code === '23505' ? 'skipped' : 'failed'
  const topic = createHash('sha256').update(notice.tag).digest('base64url').slice(0, 32)
  try {
    await webPush.sendNotification(
      device.subscription,
      JSON.stringify({ title: 'Team SKF', body: notice.body, url: notice.url, tag: topic }),
      { TTL: test ? 120 : 3600, urgency: test ? 'normal' : 'low', topic, timeout: 7500 }
    )
    return 'sent'
  } catch (err) {
    const status = Number((err as { statusCode?: number }).statusCode)
    if (status === 404 || status === 410)
      await supabaseAdmin
        .from('push_subscriptions')
        .delete()
        .eq('id', device.id)
        .eq('staff_id', device.staff_id)
    else if (!status || [408, 425, 429].includes(status) || status >= 500)
      await supabaseAdmin.from('team_push_deliveries').delete().match(identity)
    logger.warn('feetrack_push.delivery_failed', { status })
    return 'failed'
  }
}

export async function sendFeeTrackPushNotification(input: Notice) {
  const result = { sent: 0, failed: 0, skipped: true }
  if (process.env.FEETRACK_TEAM_PUSH_ROLLOUT !== 'enabled' || !configure()) return result
  const { data, error } = await supabaseAdmin
    .from('push_subscriptions')
    .select('id,staff_id,subscription,team_preferences')
    .eq('audience', 'feetrack_staff')
    .not('team_preferences', 'is', null)
  if (error) return { ...result, failed: 1 }
  for (const device of (data || []) as Device[]) {
    const prefs = device.team_preferences
    if (!prefs?.categories.includes(input.category) || inQuietHours(prefs, new Date())) continue
    const staff = await getActiveStaffById(device.staff_id)
    if (!staff || !pushAllowed(staff, input.category, input.branch)) continue
    const state = await deliver(device, input)
    if (state === 'sent' || state === 'failed') result[state]++
  }
  return { ...result, skipped: false }
}

export async function readNoticeState(staff: Staff, noticeKey?: unknown) {
  if (!staff.id) throw new AuthorizationError('A staff account is required.')
  if (noticeKey !== undefined) {
    if (typeof noticeKey !== 'string' || !/^[a-zA-Z0-9:_-]{1,160}$/.test(noticeKey))
      throw new ValidationError({ noticeKey: ['Invalid notification identity.'] })
    const { error } = await supabaseAdmin
      .from('team_notice_reads')
      .upsert({ staff_id: staff.id, notice_key: noticeKey, read_at: new Date().toISOString() }, { onConflict: 'staff_id,notice_key' })
    if (error) storageFailure(error, 'Read status could not be saved.')
  }
  const { data, error } = await supabaseAdmin
    .from('team_notice_reads')
    .select('notice_key,read_at')
    .eq('staff_id', staff.id)
    .order('read_at', { ascending: false })
    .limit(500)
  if (error) storageFailure(error, 'Read status is temporarily unavailable.')
  return data || []
}
