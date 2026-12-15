import { canonicalBranchSlug } from '@/data/constants/branches'
import { AuthorizationError, ValidationError } from '@/src/server/lib/errors'

export function canAccessCandidateBranch(scope: string | undefined, branch: string | undefined) {
  const value = String(scope || '').trim().toLowerCase()
  if (['all', 'global', 'both'].includes(value)) return true
  if (!value || !branch) return false
  const normalize = (s: string) => canonicalBranchSlug(s) || s.trim().toLowerCase()
  return normalize(value) === normalize(branch)
}

export function assertCandidateOperator(role: string) {
  if (!['admin', 'instructor', 'fee_manager'].includes(role)) throw new AuthorizationError('Candidate management requires an operator account.')
}

const statuses: Record<string, string[]> = {
  first_aid_status: ['not_started', 'in_progress', 'completed'], marketing_status: ['in_progress', 'enrolled'],
  enrollment_fee_status: ['pending', 'verifying', 'paid'], tournament_kata_status: ['not_won', 'won'], tournament_kumite_status: ['not_won', 'won'],
  wkf_kumite_status: ['not_started', 'reading', 'quiz_passed'], wkf_kata_status: ['not_started', 'reading', 'quiz_passed'],
  wkf_referee_status: ['not_started', 'in_progress', 'reviewed'], weapon_status: ['not_started', 'in_progress', 'exam_ready'],
  bunkai_status: ['not_done', 'internal_demo', 'taught_to_kids'], teaching_status: ['active', 'ongoing', 'flagged'],
  readiness: ['on_track', 'attention_needed', 'exam_ready'], exam_result: ['pass', 'conditional', 'defer'],
}
const flags = new Set(['fitness_baseline_done', 'fitness_retest_done', 'mock_exam_done'])
const amounts = new Set(['video_count', 'teaching_hours', 'exam_score'])

export function validateCandidatePatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) throw new ValidationError({ updates: ['Choose a candidate field to update.'] })
  for (const [key, item] of Object.entries(value)) {
    let valid = false
    if (statuses[key]) valid = (typeof item === 'string' && statuses[key].includes(item)) || (key === 'exam_result' && item === null)
    else if (flags.has(key)) valid = typeof item === 'boolean'
    else if (amounts.has(key)) valid = (key === 'exam_score' && item === null) || (typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= (key === 'exam_score' ? 100 : 100_000) && (key !== 'video_count' || Number.isInteger(item)))
    else if (key === 'instructor_notes') valid = typeof item === 'string' && item.length <= 5000
    else if (key === 'self_defense_months') valid = !!item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length <= 24 && Object.entries(item).every(([month, checked]) => /^[A-Za-z0-9_-]{1,32}$/.test(month) && typeof checked === 'boolean')
    if (!valid) throw new ValidationError({ updates: [`Invalid or protected candidate field: ${key}`] })
  }
  return value as Record<string, unknown>
}
