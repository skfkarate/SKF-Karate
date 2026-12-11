import { supabaseAdmin } from '@/lib/server/supabase'
import { getAllEventsAdminLive } from '@/lib/server/repositories/events-live'
import { sendFeeTrackPushNotification } from './feetrack-push.service'

type Birthday = { branch: string; dateKey: string; daysUntil: number }

/** Runs inside the existing authenticated daily reminder job at 09:00 IST. */
export async function sendTeamScheduledPush(
  today: string,
  birthdays: Birthday[],
  posters: Array<{
    fromDatabase: boolean
    poster: string
    daysUntil: number
    dateKey: string
    name: string
  }> = []
) {
  if (process.env.FEETRACK_TEAM_PUSH_ROLLOUT !== 'enabled') return
  const date = new Date(today + 'T00:00:00Z')
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  const day = date.getUTCDate()
  for (const poster of posters.filter(
    (item) => item.fromDatabase && item.poster.startsWith('Yes') && item.daysUntil <= 1
  )) {
    await sendFeeTrackPushNotification({
      title: 'Team SKF',
      body: 'A scheduled poster is ready for review.',
      category: 'events',
      url: '/notification-timeline',
      tag: 'poster-' + poster.dateKey + '-' + poster.name + '-' + today,
    })
  }
  const branches = new Set(birthdays.filter((b) => b.daysUntil === 0).map((b) => b.branch))
  for (const branch of branches) {
    await sendFeeTrackPushNotification({
      title: 'Team SKF',
      body: 'Birthday wishes are ready to prepare.',
      category: 'birthdays',
      branch,
      url: '/birthdays?branch=' + encodeURIComponent(branch),
      tag: 'birthday-' + today + '-' + branch,
    })
  }
  const { data, error } = await supabaseAdmin
    .from('fee_records')
    .select('branch_snapshot,fee_type,month,year,source_type')
    .in('status', ['due', 'overdue', 'rejected'])
    .lte('year', year)
    .gte('year', year - 1)
  if (error) throw new Error('Scheduled fee queues could not be read.')
  const monthName = date.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' })
  const groups = new Map<string, { branch: string; scope: string }>()
  for (const row of data || []) {
    const branch = String(row.branch_snapshot || '')
    if (!branch) continue
    const current = row.year === year && row.month === monthName
    const previous = new Date(row.month + ' 1, ' + row.year).getTime() < date.getTime()
    let scope = ''
    if (row.fee_type === 'monthly' && current && [5, 10, 15, 20, 25].includes(day)) scope = 'month'
    if (row.fee_type === 'monthly' && !current && previous && date.getUTCDay() === 1)
      scope = 'overdue'
    if (row.source_type === 'manual_student_fee' && current && [5, 15, 25].includes(day))
      scope = 'additional'
    if (
      ['tournament', 'belt_exam', 'event'].includes(row.fee_type) &&
      current &&
      [5, 15, 25].includes(day)
    )
      scope = 'events'
    if (scope) groups.set(branch + ':' + scope, { branch, scope })
  }
  for (const { branch, scope } of groups.values()) {
    await sendFeeTrackPushNotification({
      title: 'Team SKF',
      body: 'Outstanding obligations are ready for review.',
      category: 'dues',
      branch,
      tag: 'dues-' + today + '-' + branch + '-' + scope,
      url: `/pending-fees?scope=${scope}&month=${month}&year=${year}&branch=${encodeURIComponent(branch)}`,
    })
  }
  const tomorrow = new Date(date.getTime() + 86400000).toISOString().slice(0, 10)
  for (const event of await getAllEventsAdminLive()) {
    if (/cancel|archiv|draft/i.test(event.status || '')) continue
    const eventDay = event.date?.slice(0, 10)
    const yesterday = new Date(date.getTime() - 86400000).toISOString().slice(0, 10)
    const hasResults = Boolean(event.results?.length)
    const attended = event.participants?.some(
      (participant) =>
        'registrationAttendance' in participant && participant.registrationAttendance === 'present'
    )
    if (eventDay === yesterday && !event.isResultsPublished && (hasResults || attended)) {
      await sendFeeTrackPushNotification({
        title: 'Team SKF',
        body: 'Event results are awaiting review.',
        category: 'events',
        branch: 'hostingBranch' in event ? event.hostingBranch || undefined : undefined,
        url: '/events?event=' + encodeURIComponent(event.id) + '&view=results',
        tag: 'results-' + event.id + '-' + today,
      })
    }
    if (eventDay !== tomorrow) continue
    await sendFeeTrackPushNotification({
      title: 'Team SKF',
      body: 'An academy event is scheduled for tomorrow.',
      category: 'events',
      branch: 'hostingBranch' in event ? event.hostingBranch || undefined : undefined,
      url: '/events?event=' + encodeURIComponent(event.id),
      tag: 'event-' + event.id + '-' + today,
    })
  }
}
