import { AuthorizationError } from '@/src/server/lib/errors'

// These are shared academy management records, not branch-owned records.
// Match Team SKF's administrator-only management navigation on the server.
export const GLOBAL_MANAGEMENT_ACTIONS = new Set([
  'get_shop_orders', 'upsert_shop_product', 'update_shop_order_status',
  'get_website_notifications', 'mark_website_notification_contacted',
  'get_website_analytics', 'get_staff_activity',
  'get_portal_videos', 'get_home_practice_analytics', 'upsert_practice_folder', 'delete_practice_folder',
  'delete_practice_photo', 'upsert_portal_video', 'delete_portal_video', 'reorder_practice_content',
  'get_gallery_photos', 'upsert_gallery_photo', 'delete_gallery_photo',
])

export function assertFeeTrackActionAccess(action: string, staff: { role?: string; branchScope?: string }) {
  if (!GLOBAL_MANAGEMENT_ACTIONS.has(action)) return
  if (staff.role !== 'admin' || !['all', 'global', 'both'].includes(String(staff.branchScope || '').trim().toLowerCase())) {
    throw new AuthorizationError('This academy management action requires global administrator access.')
  }
}
