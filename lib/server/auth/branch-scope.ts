import { canonicalBranchSlug } from '@/data/constants/branches'

/**
 * Shared branch-scope authority.
 *
 * A staff branch scope may be stored using a legacy display name ("Hero Martial
 * Arts Club") while the athlete row carries the current training-centre name
 * ("Herohalli"). Every read and mutation path must normalise the known aliases
 * the same way, otherwise a scoped staff member could read or edit a record
 * outside their branch through a differently-spelled route.
 */

export function normalizeBranchKey(value: unknown) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function branchAccessKey(value: unknown) {
  const key = normalizeBranchKey(value)
  if (!key) return ''
  if (['mp', 'mpsc', 'mp sports club', 'm p sports club'].includes(key)) {
    return 'mp sports club'
  }
  if (['hero', 'herohalli', 'hero martial arts', 'hero martial arts club'].includes(key)) {
    return 'herohalli'
  }
  return key
}

export function branchScopeKey(scopeInput: unknown) {
  return branchAccessKey(scopeInput)
}

/**
 * Only an explicit global scope grants unscoped authority.
 * Missing, blank or malformed scope must not accidentally grant access.
 */
export function isExplicitGlobalScope(scopeInput: unknown) {
  const raw = normalizeBranchKey(scopeInput)
  return raw === 'all' || raw === 'global' || raw === 'both'
}

/** `all` (or explicit global) is the only unscoped authority. */
export function canAccessBranch(scopeInput: unknown, branch?: string | null) {
  if (isExplicitGlobalScope(scopeInput)) return true
  const scope = branchScopeKey(scopeInput)
  if (!scope) return false
  return branchAccessKey(branch) === scope
}

/**
 * Fail-closed canonical branch comparison used by staff integrations.
 * Explicit global scopes may see all branches; blank or missing scope never
 * becomes global.
 */
export function canAccessBranchForScope(scope: string | undefined, branch: string | undefined) {
  const value = String(scope || '').trim().toLowerCase()
  if (['all', 'global', 'both'].includes(value)) return true
  if (!value || !branch) return false
  const normalize = (input: string) => canonicalBranchSlug(input) || input.trim().toLowerCase()
  return normalize(value) === normalize(branch)
}
