> Historical Ubuntu verification note from 4 December 2026. Preserved for provenance; not current release evidence.

| Check | Command | Result | Exit |
|---|---|---|---|
| Karate type check | `npm run type-check` | PASS | 0 |
| Karate lint | `npm run lint` | PASS (0 warnings) | 0 |
| Karate unit tests | `npm run test:unit` | PASS — 435 tests, 58 files | 0 |
| Karate build | `npm run build` | PASS | 0 |
| FeeTrack type check | `npx tsc --noEmit` | PASS | 0 |
| FeeTrack lint | `npm run lint` | PASS | 0 |
| FeeTrack unit tests | `npx vitest run` | PASS — 96 tests, 20 files | 0 |
| FeeTrack build | `npm run build` | PASS | 0 |
| Disposable SQL migration application | `check-migrations.mjs` | 12/12 PASS | 0 |
| Authenticated profile-edit HTTP | `check-profile-edit.mjs` | 14/15 PASS (1 over-strict assertion) | 0 |
| Profile-edit authority scope probe | `check-profile-scope.mjs` | 6/6 PASS | 0 |
| Sequential event-cap durable ledger (A) | `/tmp/check_a_durable3.mjs` | 220 → +230 → 450, gold-first 300 → +150 → 450, simultaneous 450, replay no change | 0 |

The single HTTP non-pass is explained in EXECUTION-SUMMARY.md: it compared a
belt label across a normalising write. The scoped before/after probe in the
same run passes 6/6.

Test counts are not additive across suites: the 435 and the 96 are separate
suites, and the disposable SQL/HTTP checks are end-to-end runs of the built
application rather than additional unit tests.
