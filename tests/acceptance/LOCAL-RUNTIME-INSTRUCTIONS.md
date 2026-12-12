| | Area | Status |
|---|---|---|
| A | Sequential tournament accumulation (event cap) | Implemented and verified |
| B | Qualification baseline via authoritative resolver | Implemented and verified |
| C | Actual tournament synchronization → durable projection | Implemented and verified |
| D | Visibility / legacy authority | Implemented and verified |

## A — sequential accumulation

Real durable ledger evidence (`/tmp/check_a_durable3.mjs`, portable equivalent
in `tests/acceptance/`):

| Order | Result |
|---|---|
| Silver first, then gold at the same event | 220 durable → +230 → **450** (never 520) |
| Gold first, then silver at the same event | 300 durable → +150 → **450** |
| Both categories published together | **450** in one write |
| Identical replay | no new credit; `already_recorded` |

Exam and qualification equivalents are verified in
`tests/unit/athletes/ranking-v3-simulation.test.ts`:
- ordinary assessment +20, then a later authorized distinction +40 → 60, not 80;
- verified Brown I 900 + approved Shodan +350 → 1250, credited once each.

## B — qualification baseline

- Unverified Black Belt label: **no qualification credit**, rejected with
  "is not verified".
- Verified historical Black Belt: **1250** with no fabricated examination.
- Verified Brown I: **900**; approved Shodan increment **+350**.
- Failed / absent / provisional / withheld assessments: **0** qualification.
- An unsupported current-belt label (e.g. `crimson-sash`) is retained for
  display but forces `reviewRequired`, so it can never become a floor.
- Dan 2–5 remain unresolved: they map to no belt and stay review-required.

## C — source stability

`tests/unit/events/event-athlete-sync.test.ts` runs the real
`syncTournamentResultsToAthletes` twice with an intervening unpublish and
re-publish, then runs the real `projectShadowAwards` against each
synchronisation in turn. Both projections are asserted deep-equal, and the
achievement identity stays
`ach:tourstable1:pstable:tournament:gold-kumite-individual` — no second ledger
entry and no additional credit on republish. The identity derives from
`sourceEventId` + `sourceParticipantId`, never from a regenerated UUID.

## D — visibility and legacy authority

- A withdrawn (unpublished) result never reverses existing durable credit, and
  draft/pending results produce no new award
  (`tests/unit/athletes/ranking-ledger-route.test.ts`).
- Age-category transition / inactivity does not erase earned competition credit
  (`tests/unit/athletes/ranking-v3-simulation.test.ts`).
- The real canonical legacy engine is exercised, not mocked
  (`tests/unit/athletes/ranking-legacy-characterization.test.ts`).
- Stored achievement points, legacy ranking, calculated shadow and persisted
  durable shadow are separately labelled and distinct
  (`tests/unit/athletes/ranking-v3-preview-route.test.ts`).