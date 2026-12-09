import bcrypt from 'bcryptjs'

import { isSupabaseReady, supabaseAdmin } from '@/lib/server/supabase'
import { timingSafeStringEqual } from '@/src/server/lib/security'

export interface AuthUser {
  id: string
  name: string
  role: string
  branchScope?: string
}

function buildUser({
  id,
  name,
  role,
  branchScope = 'all',
}: {
  id: string
  name: string
  role: string
  branchScope?: string
}): AuthUser {
  return { id, name, role, branchScope }
}

async function findStaffAccount(username: string, password: string): Promise<AuthUser | null> {
  if (!isSupabaseReady()) return null

  const { data, error } = await supabaseAdmin
    .from('staff_accounts')
    .select('id, username, password_hash, display_name, role, branch_scope, is_active')
    .eq('username', username)
    .maybeSingle()

  if (error || !data?.is_active || !data.password_hash) {
    return null
  }

  const valid = await bcrypt.compare(password, String(data.password_hash))
  if (!valid) return null

  await supabaseAdmin
    .from('staff_accounts')
    .update({ last_login_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', data.id)

  // Preserve explicit scope only. Missing/blank scope must not silently become global.
  const rawScope = data.branch_scope
  const branchScope = rawScope === null || rawScope === undefined ? '' : String(rawScope).trim()
  return buildUser({
    id: String(data.id),
    name: String(data.display_name || data.username || 'Fee Staff'),
    role: String(data.role || 'fee_manager'),
    branchScope,
  })
}

export async function authorizeStaffCredentials(
  usernameInput: string,
  passwordInput: string
): Promise<AuthUser | null> {
  const username = String(usernameInput || '').trim()
  const password = String(passwordInput || '')
  if (!username || !password) return null

  const staffAccount = await findStaffAccount(username, password)
  if (staffAccount) {
    return staffAccount
  }

  if (
    timingSafeStringEqual(username, process.env.ADMIN_USERNAME || '') &&
    timingSafeStringEqual(password, process.env.ADMIN_PASSWORD || '')
  ) {
    return buildUser({
      id: 'admin-1',
      name: 'Admin',
      role: 'admin',
      branchScope: 'all',
    })
  }

  if (
    timingSafeStringEqual(username, process.env.INSTRUCTOR_USERNAME || '') &&
    timingSafeStringEqual(password, process.env.INSTRUCTOR_PASSWORD || '')
  ) {
    return buildUser({
      id: 'instructor-1',
      name: 'Instructor',
      role: 'instructor',
      branchScope: 'all',
    })
  }

  return null
}

function envFallbackStaff(staffId: string): AuthUser | null {
  // These accounts exist only through environment credentials, not the
  // staff_accounts table. Their id is stable and their role is fixed here.
  if (staffId === 'admin-1' && process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD) {
    return buildUser({ id: 'admin-1', name: 'Admin', role: 'admin', branchScope: 'all' })
  }
  if (
    staffId === 'instructor-1' &&
    process.env.INSTRUCTOR_USERNAME &&
    process.env.INSTRUCTOR_PASSWORD
  ) {
    return buildUser({ id: 'instructor-1', name: 'Instructor', role: 'instructor', branchScope: 'all' })
  }
  return null
}

/**
 * Authoritative staff lookup used by the FeeTrack integration.
 *
 * Identity comes from a signed token, never from caller-supplied role or branch
 * fields. Re-reading the account on every request makes deactivation and role
 * changes take effect immediately instead of waiting for the FeeTrack cookie to
 * expire.
 */
export async function getActiveStaffById(staffIdInput: string): Promise<AuthUser | null> {
  const staffId = String(staffIdInput || '').trim()
  if (!staffId) return null

  const fallback = envFallbackStaff(staffId)
  if (fallback) return fallback

  if (!isSupabaseReady()) return null

  const { data, error } = await supabaseAdmin
    .from('staff_accounts')
    .select('id, username, display_name, role, branch_scope, is_active')
    .eq('id', staffId)
    .maybeSingle()

  if (error || !data?.is_active) return null

  const rawScope = data.branch_scope
  const branchScope = rawScope === null || rawScope === undefined ? '' : String(rawScope).trim()
  return buildUser({
    id: String(data.id),
    name: String(data.display_name || data.username || 'Fee Staff'),
    role: String(data.role || 'fee_manager'),
    branchScope,
  })
}
