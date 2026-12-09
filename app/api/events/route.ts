import { NextResponse } from 'next/server'
import { getAllEventsLive } from '@/lib/server/repositories/events-live'
import { toPublicEvents } from '@/lib/server/events-public'
import { isSupabaseReady } from '@/lib/server/supabase'
import { withRoute } from '@/src/server/lib/route'

/**
 * Public events endpoint — returns all published events (standalone + tournaments).
 * Used by the portal events page and any client-side event consumers.
 *
 * Event results and participant lists are only included when the event's
 * results have been explicitly published. A published event listing does not
 * authorise unpublished provisional results, examiner notes or assessment
 * remarks.
 */
export const GET = withRoute(
  { rateLimit: { tier: 'public' }, cacheControl: 'public, max-age=300' },
  async () => {
    const events = await getAllEventsLive()
    return NextResponse.json({ events: toPublicEvents(events), isLiveData: isSupabaseReady() })
  }
)