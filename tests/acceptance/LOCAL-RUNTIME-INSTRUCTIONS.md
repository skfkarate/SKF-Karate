# Finance lane — local runtime + acceptance instructions

Everything here is **synthetic, disposable and loopback-only**. It never reads a
hosted endpoint, production record, or real credential. The runtime lives under
`finance/.runtime/`, which is lane-private and excluded from exports.

## Reserved ports (finance lane)

| Service | Address |
|---|---|
| PostgreSQL 16 | `127.0.0.1:55541` (db `skf_finance_lane`) |
| PostgREST | `127.0.0.1:55542` |
| Supabase-compatible REST proxy | `127.0.0.1:55543` |
| Karate app | `127.0.0.1:4301` |
| FeeTrack app | `127.0.0.1:4302` |

Do not stop or reuse another lane's processes. The setup script only starts
services when its own port is free, and it never signals anything it did not
start.

## 1. Build / refresh the runtime

```bash
cd finance/SKF-Karate
./tests/acceptance/runtime/setup-finance-runtime.sh          # create or reuse
./tests/acceptance/runtime/setup-finance-runtime.sh --fresh  # drop + rebuild the DB
```

The script:

1. starts a private PostgreSQL cluster (`pgdata/`, `pgsock/`) on `55541`;
2. creates synthetic roles `authenticator`, `anon`, `authenticated`,
   `service_role` (NOLOGIN, `BYPASSRLS` for service role);
3. applies `database/schema.sql` then **every** migration `004…093` in order;
4. installs minimal `auth.*` / `storage.*` stubs (the canonical schema references
   them; a bare cluster has neither);
5. seeds only synthetic athletes, reward balances and products (`SKF90FIN…`,
   `prd_fin_…`);
6. generates a lane-local JWT secret + `service_role`/`anon` tokens;
7. starts PostgREST `55542` and the REST proxy `55543`;
8. writes `finance/.runtime/lane.env` and links `finance/SKF-Karate/.env.local`
   to it.

The heavy-validation lock (`coordination/heavy-validation.lock`) is held only
around DB mutation. It is **released before** the long-lived PostgREST/proxy are
spawned, so those daemons do not inherit and strand the flock.

## 2. Start the built app (only needed for HTTP acceptance)

```bash
cd finance/SKF-Karate
./tests/acceptance/runtime/start-karate-app.sh            # builds if needed, starts on 4301
./tests/acceptance/runtime/start-karate-app.sh --stop    # stop this lane's server
```

This is a **separate step** because the app must be built first, and because it
must load the *current* `lane.env`. It is started from that env so its
`JWT_SECRET` matches the service-role tokens PostgREST was started with.
`npm run start` detaches into its own `next-server` process, so the pid file
records *that* pid — killing the npm wrapper alone leaves the server alive.
Restart the app after any `lane.env` regeneration.

## 3. Run acceptance

```bash
cd finance/SKF-Karate
./tests/acceptance/runtime/run-acceptance.sh
```

This runs, and writes a timestamped transcript under
`tests/acceptance/runtime/evidence/`:

| Stage | File | Covers |
|---|---|---|
| 1 | `finance-acceptance.sql` | F2 guest checkout, F3 reward debit + rollback, F4 cancellation, F5 outbox, F7 event-cap batch |
| 2 | `verify-privileges.sql` | F6: no PUBLIC/anon/authenticated EXECUTE on money/publication functions, RLS on ledgers |
| 3 | `concurrency-checkout.sh` | F8: real two-session last-unit race and same-key serialization |
| 4 | `http-acceptance.mjs` | F8 HTTP through the real route (skipped automatically if the app is not up) |

The SQL acceptance runs inside one transaction and ends in `ROLLBACK`, so it is
repeatable and leaves no committed fixtures behind.

## 3. Read the results

- Exit code `0` means every stage passed.
- Human-readable `PASS …` lines are emitted as PostgreSQL `NOTICE`s and echoed to
  the evidence log.
- Per-scenario concurrency output is saved as
  `evidence/concurrency-{A,B}-<timestamp>.txt`.

## 4. What is intentionally NOT exercised

- Hosted Supabase / production data / real payment capture.
- Real Telegram/push/email notification delivery (no provider credentials are
  present; the outbox enqueues and dispatches are exercised structurally).
- Ranking activation: the ledger is exercised in shadow mode only.
