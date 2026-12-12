# Ubuntu source reconciliation — 12 December 2026

The owner transferred local commits and stashed tracked/untracked changes from Ubuntu.
The comparison uses a temporary snapshot combining the stash tree with its untracked-file parent;
no stash was applied over the release and no original backup or stash was deleted.

Qualified release before reconciliation: `0f515352e833ce6d1eaa78d915858f264df0bdd1`.

Ubuntu backup: `5dc221f3341f814ef10290048468b97fee33c0e0`. Ubuntu stash: `aa9ea47395d2c44ee62abe55d8109ece96f3b196`.

The local stash affected 41 paths. 24 are already byte-identical to the release. The other differences belong to subsequent release refinements or stronger safeguards described below. `file-comparison.json` records blob IDs for every path touched by the local feature commits and stash.

## Retained fixes and superseding implementations

- `25aa4b2`: the fee-resume base-fee resolver and its regression tests are byte-identical. Month-specific edits still cannot silently become the student's recurring base fee.
- `3dfc63c` and `5dc221f`: event publication, grading attempts, recognition, lifetime-ledger foundations, inventory-aware checkout and actor-bound FeeTrack integration are present. The release additionally uses the publication v2 transaction, durable recovery, SQL-scoped achievement changes, atomic inventory/reward/order writes and committed-checkout replay.
- Dormant V3 policy/adapters and their policy/simulation tests are byte-identical to the Ubuntu saved work. Existing active ranking policy is retained; no V3 activation is introduced.
- Student search, profile allowlists, field-scoped writes, finance, documents and the ordinary profile-edit service are present. The release requires a complete optimistic-concurrency snapshot and resolves sporting history from authoritative event records.
- Keep explicit branch authorization; the earlier empty-scope-to-global fallback is superseded. Keep private profile-photo object paths, revocable no-store delivery and public DTO allowlists. Keep hidden pending-admission records and the approved claim workflow.
- Keep event registration identity validation, independent grading approval, authoritative recognition status and an atomic ranking projection batch rather than the older per-entry read/write loop.
- Keep Team SKF treasury request keys, atomic audit/entry writes, branch-aware finance access and account-bound notification preferences.

The two older execution-note files absent from the release are archived under `legacy/` with an explicit historical label. Their December 4 test results are not represented as current verification.

## History and verification

The reconciliation commit retains the qualified application tree and joins the original Ubuntu stash as a second parent, which also preserves its backup commits and untracked-file parent in Git history. This is a deliberate history reconciliation after code comparison, not an automatic application of the older tree. The only new working-tree files are this record, the comparison manifest and (backend only) archived notes.

The previously qualified mobile screenshots and builds remain representative because application source, styles, dependencies and database migrations are unchanged. Refreshed test/check results are shipped with the reconciliation transfer. No production database operation, real message or production deployment was performed by this reconciliation.
