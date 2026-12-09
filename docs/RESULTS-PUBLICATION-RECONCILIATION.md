# Results publication reconciliation (Wave 02)

## What changed

- Tournament rows now expose results only when `is_results_published = true`.
- A `NULL` value (every row that pre-dates migration `055`) is treated as
  **not published**. Being published/completed, or having result rows, is no
  longer accepted as evidence that results were approved.
- Achievements copied from an event carry `sourcePublicationState`:
  `pending` while the sync is in flight, `published` after the event is
  exposed, `unpublished` after an explicit withdrawal. Public rankings,
  profiles, certificates and the student journey filter out anything that is
  not `published` (legacy achievements without the field stay visible).
- Publishing is two-phase and retry-safe. A failed publish reverts the event to
  hidden and marks the synced achievements `unpublished`.
- `unpublish_event_results` keeps the records as history but hides them from
  public routes until a later re-publish.

## Why historical rows need a decision

The old code inferred publication from `is_published && results.length > 0`.
That inference cannot distinguish:

- a tournament whose results were reviewed and approved, from
- a tournament that was merely marked completed, or whose sync failed partway.

Automatically backfilling `true` would therefore publish unapproved results.
Automatically backfilling `false` would hide legitimately approved history.
Wave 02 chooses the safe default (`NULL` = hidden) and requires an explicit
review.

## Reconciliation procedure (future, not run in Wave 02)

For each tournament that should be public:

1. Confirm the result list was reviewed by an authorised official.
2. Confirm the athletes' copied achievements exist and are the intended final
   set (no duplicates, no missing athletes).
3. Set `is_results_published = true` for that tournament **and** set the
   matching achievements to `sourcePublicationState = 'published'`.
4. Spot-check the public results page, rankings and the affected athlete
   profiles.
5. Leave anything that cannot be verified as `NULL`/hidden.

Never bulk-update every `NULL` row. The reconciliation is a review workflow,
not a migration.

## Verification in Wave 02

- `tests/unit/events/tournament-results-publication.test.ts` asserts `NULL`
  never reads as published, including when `is_published = true` and results
  exist.
- `tests/unit/events/achievement-publication-visibility.test.ts` asserts
  pending/unpublished achievements are excluded from public rankings and
  legacy achievements remain visible.
- No hosted database was read or written. Migration `055` remains prepared but
  not applied.
