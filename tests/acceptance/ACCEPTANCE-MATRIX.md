# Finance-lane acceptance matrix (F1–F8)

Scope: the financial and sporting-ledger transaction-integrity requirements
(F1–F8). This matrix is **evidence-backed**: every "verified" row points at a
command or artifact that was actually executed against the lane-private
disposable runtime (`127.0.0.1:55541`, database `skf_finance_lane`) or the full
unit suite. No hosted endpoint, production data, or original student-admin repo
was touched.

Runtime: `tests/acceptance/runtime/setup-finance-runtime.sh` builds an isolated
PostgreSQL 16 cluster on `127.0.0.1:55541`, applies `database/schema.sql` plus
every migration through `093`, seeds only synthetic fixtures, and serves it via
PostgREST `55542` / REST proxy `55543`. All services are loopback-only; real
notifications are disabled (no provider credentials in `lane.env`).
`tests/acceptance/runtime/start-karate-app.sh` builds and serves the app on
`127.0.0.1:4301` for stage 4.

One-command re-run: `tests/acceptance/runtime/run-acceptance.sh`
(logs under `tests/acceptance/runtime/evidence/`).

| # | Requirement | Status | Evidence |
|---|---|---|---|
| F1 | One authoritative operation map for money/ledger/reward/publication flows | Verified (source) | `docs/finance-integrity/F1-OPERATION-MAP.md` |
| F2 | One authoritative, transactional shop checkout for **every** actor (guest, zero-reward, reward-redeeming) | Verified (runtime + HTTP) | `finance-acceptance.sql` F2 block: guest stock `5→4`, one order, committed idempotency, replay no-op, cross-actor refusal; `concurrency-checkout.sh` A; `http-acceptance.mjs` A.guest.* (POST 200, HttpOnly `skf_guest_token=[a-f0-9]{64}`, stock `10→9`, one order, one job) |
| F3 | Actor-bound idempotency + canonical request fingerprint; reward debit atomic with the order | Verified (runtime + HTTP) | `finance-acceptance.sql` F3 block: 100-point debit, `REDEEM` txn, durable recovery row, replay no re-debit; insufficient points/stock roll back with zero side effects; `concurrency-checkout.sh` B; `http-acceptance.mjs` B.* (minted portal JWT, balance `1000→900`, one `REDEEM` row, durable recovery row, replay no second debit, redemption clamped so the balance never goes negative) |
| F4 | Cancellation/reversal restores stock **and** reward points exactly once, with durable evidence | Verified (runtime) | `finance-acceptance.sql` F4 block: points `900→1000`, stock `9→10`, `REDEMPTION_REVERSAL` row, recovery `reversed`, second cancel is a no-op, guest stock restored |
| F5 | Durable post-commit outbox (notification + fee reconciliation) that cannot be lost on crash | Verified (runtime) | `finance-acceptance.sql` F5 block: claim→`processing`, success→`completed`, failure reschedules into the future, stale `processing` reclaimed with `attempts=2`; orders enqueue the expected jobs |
| F6 | Money/publication functions are service-role only; ranking ledgers are RLS-protected | Verified (runtime) | `verify-privileges.sql`: **23** functions not executable by `anon`/`authenticated` (so not by `PUBLIC`), `service_role` retains EXECUTE, money functions are `SECURITY DEFINER` with pinned `search_path`, **8** ledger tables have RLS, ranking tables unreachable by unprivileged roles |
| F7 | Per-event ranking cap applied in a single transaction without changing scores | Verified (runtime) | `finance-acceptance.sql` F7 block: same-event entries share a 300 cap, later event adds 150, capped total **450**, duplicate/capped entry reported not-applied |
| F8 | Runtime acceptance: real two-session concurrency + failure injection, then full HTTP acceptance through the built route | Verified (runtime + HTTP) | `concurrency-checkout.sh` A (last unit: exactly one commit, one `insufficient_stock`, stock `0`, one order, one job) and B (same key: one order, stock `5→4`, one job, one original + one replay); `http-acceptance.mjs` **17/17** — oversell refused 4xx with DB byte-identical before/after (orders, ledger, stock, jobs); cross-actor key reuse refused 403 with no order created |

## Supporting checks

| Check | Result |
|---|---|
| Full unit suite | **PASS** — 58 files / 437 tests |
| TypeScript type-check | **PASS** — exit 0 |
| ESLint | **PASS** — 0 warnings |
| SQL migrations 090–093 on a bare schema+migration replay | **PASS** — 0 migration errors |
| Recovered 29/31 harness discrepancy | **Explained, not "fixed"** — see `runtime/EVIDENCE-29-31-HARNESS.md` |
| HTTP acceptance (built route, real runtime) | **PASS** — 17/17 (`http-acceptance.mjs`, stage 4) |

## Explicitly out of this lane's acceptance scope

These were **not** re-verified in this lane and are not claimed as verified here;
they belong to the events/website lanes or to product areas outside F1–F8:

- tournament/examination/student **workspaces** and ranking-admin **UI**;
- category-based **event pricing** and event publication policy behaviour;
- Aurora Glass usability / mobile responsiveness;
- student photo private-storage decision (still a known blocker elsewhere).

## Known limitations

- Acceptance runs against a **synthetic, disposable, loopback-only** cluster.
  It proves transaction semantics and privilege posture; it does not exercise
  hosted Supabase, real payment capture, or real notification delivery.
- `verify-lane.sh` baseline-divergence warnings are expected now that the lane
  has diverged from the frozen pristine baseline. The permanent gate is
  `coordination/scripts/lane-integrity.sh`.
