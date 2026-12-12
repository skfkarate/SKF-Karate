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
  return branchAccessKey(scopeInput || 'all')
}

/** `all` (or an empty scope) is the only unscoped authority. */
export function canAccessBranch(scopeInput: unknown, branch?: string | null) {
  const scope = branchScopeKey(scopeInput)
  if (!scope || scope === 'all') return true
  return branchAccessKey(branch) === scope
}
