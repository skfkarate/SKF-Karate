/**
 * Public event DTO.
 *
 * Event `results` and `participants` payloads routinely hold examiner notes,
 * assessment remarks, guardian contact details and unpublished provisional
 * entries. They are only public once the event's results have been explicitly
 * published; a published event listing on its own does not authorise them.
 *
 * The top-level record and every nested participant/result object are
 * allowlisted. Copying a nested object wholesale would leak any private column
 * added later, which is exactly how phone numbers and assessment remarks used
 * to reach the public API.
 */

/** Fields of an event that are always safe to publish. */
const PUBLIC_EVENT_FIELDS = [
  'id',
  'slug',
  'name',
  'shortName',
  'type',
  'status',
  'level',
  'date',
  'endDate',
  'venue',
  'city',
  'state',
  'description',
  'coverImageUrl',
  'affiliatedBody',
  'isPublished',
  'isFeatured',
  'showInJourney',
  'hostingBranch',
  'sourceKind',
  'createdAt',
  'updatedAt',
  'resultsAppliedAt',
] as const

/**
 * Participant fields that may reach the public API. Contact details, date of
 * birth, guardian names, medical notes and registration commentary are
 * deliberately absent.
 */
const PUBLIC_PARTICIPANT_FIELDS = [
  'id',
  'skfId',
  'athleteId',
  'athleteName',
  'name',
  'branchName',
  'belt',
  'beltAtEvent',
  'photoUrl',
  'ageGroup',
  'registrationAgeGroup',
  'registrationAgeAtEvent',
  'registrationWeightCategory',
  'registrationCategories',
  'registrationApproved',
  'registrationAttendance',
  'registrationWithdrawn',
] as const

/**
 * Result fields that may reach the public API. `notes`, `remarks` and the
 * examiner's private commentary are excluded; `recognitionStatus` is included
 * so an unapproved award is never rendered as if it had been granted.
 */
const PUBLIC_RESULT_FIELDS = [
  'id',
  'participantId',
  'athleteId',
  'athleteName',
  'name',
  'skfId',
  'branchName',
  'belt',
  'category',
  'medal',
  'result',
  'position',
  'specialAward',
  'award',
  'awardRank',
  'recognitionType',
  'recognitionStatus',
  'beltAwarded',
  'promotion',
  'promotionType',
  'pointsAwarded',
  'date',
  'eventName',
] as const

const PUBLIC_WINNER_FIELDS = [
  'id',
  'participantId',
  'athleteId',
  'athleteName',
  'skfId',
  'branchName',
  'position',
  'medal',
  'category',
  'points',
  'result',
] as const

export type PublicEvent = Record<string, unknown>

function pickAllowed(
  value: unknown,
  fields: readonly string[]
): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const field of fields) {
    if (field in source && source[field] !== undefined) {
      projected[field] = source[field]
    }
  }
  return projected
}

function pickAllowedList(
  value: unknown,
  fields: readonly string[]
): Record<string, unknown>[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => pickAllowed(entry, fields))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
}

/**
 * Build the public projection of one event.
 *
 * `participants` and `results` are attached only when the event's results are
 * published. For tournaments the publication flag lives on the tournament
 * record; for standalone events on the event record.
 */
export function toPublicEvent(event: Record<string, unknown>): PublicEvent {
  const publicEvent: PublicEvent = {}

  for (const field of PUBLIC_EVENT_FIELDS) {
    if (field in event && event[field] !== undefined) {
      publicEvent[field] = event[field]
    }
  }

  const resultsPublished = event.isResultsPublished === true

  publicEvent.resultsPublished = resultsPublished

  if (resultsPublished) {
    publicEvent.participants = pickAllowedList(
      event.participants,
      PUBLIC_PARTICIPANT_FIELDS
    )
    publicEvent.results = pickAllowedList(event.results, PUBLIC_RESULT_FIELDS)
    publicEvent.winners = pickAllowedList(event.winners, PUBLIC_WINNER_FIELDS)
  } else {
    // Provisional results, examiner notes and assessment remarks stay private.
    publicEvent.participants = []
    publicEvent.results = []
    publicEvent.winners = []
  }

  return publicEvent
}

/** Map a list of events to their public projection. */
export function toPublicEvents(events: unknown): PublicEvent[] {
  return (Array.isArray(events) ? events : [])
    .filter((event): event is Record<string, unknown> => Boolean(event) && typeof event === 'object')
    .map(toPublicEvent)
}
