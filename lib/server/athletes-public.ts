/**
 * Public athlete summary DTO.
 *
 * Public list surfaces (honours board, rankings, athlete search, event
 * spotlights) previously received whole athlete records. React Server Components
 * serialise every prop they pass to a client component, so a single record
 * shipped the parent's phone number, e-mail, private achievements and internal
 * notes to the browser.
 *
 * These helpers build an explicit public summary. Anything not listed is never
 * included, so a new private column cannot leak by omission.
 */

/** Fields a public athlete summary may contain. */
const PUBLIC_ATHLETE_SUMMARY_FIELDS = [
  'id',
  'skfId',
  'firstName',
  'lastName',
  'branchName',
  'currentBelt',
  'status',
  'isPublic',
  'isFeatured',
  'gender',
  'photoUrl',
] as const

export type PublicAthleteSummary = {
  id: string
  skfId: string
  firstName: string
  lastName: string
  name: string
  branchName: string
  currentBelt: string
  status: string
  isPublic: boolean
  gender: string
  photoUrl: string
}

/**
 * Build the public summary of one athlete.
 *
 * `photoUrl` is resolved through the consent-aware profile-photo route, never as
 * a direct storage URL.
 */
export function toPublicAthleteSummary(athlete: Record<string, unknown> | null | undefined): PublicAthleteSummary | null {
  if (!athlete || typeof athlete !== 'object') return null

  const summary: Record<string, unknown> = {}
  for (const field of PUBLIC_ATHLETE_SUMMARY_FIELDS) {
    if (field in athlete && athlete[field] !== undefined && athlete[field] !== null) {
      summary[field] = athlete[field]
    }
  }

  const firstName = String(athlete.firstName || '')
  const lastName = String(athlete.lastName || '')
  const skfId = String(athlete.skfId || '')
  const gender = String(athlete.gender || '')

  return {
    id: String(athlete.id || ''),
    skfId,
    firstName,
    lastName,
    name: `${firstName} ${lastName}`.trim(),
    branchName: String(athlete.branchName || ''),
    currentBelt: String(athlete.currentBelt || ''),
    status: String(athlete.status || 'active'),
    isPublic: athlete.isPublic === true,
    gender,
    // Resolved lazily by the renderer through the consent-aware route.
    photoUrl: '',
  } as PublicAthleteSummary
}

/** Map a list of athletes to public summaries, dropping non-object entries. */
export function toPublicAthleteSummaries(athletes: unknown): PublicAthleteSummary[] {
  return (Array.isArray(athletes) ? athletes : [])
    .map((athlete) => toPublicAthleteSummary(athlete as Record<string, unknown>))
    .filter((athlete): athlete is PublicAthleteSummary => Boolean(athlete))
}