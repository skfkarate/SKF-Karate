| # | File | Status |
|---|---|---|
| 004 | atomic_points_rpc.sql | tracked |
| 005 | certificates_lookup_table.sql | tracked |
| 006 | add_athlete_data_consent.sql | tracked |
| 007 | private_training_videos_storage.sql | tracked |
| 008 | fee_records.sql | tracked |
| 009 | portal_videos_youtube_id.sql | tracked |
| … | (through 067) | tracked |
| 063 | grading_attempts.sql | tracked |
| 064 | publication_single_transaction.sql | tracked |
| 065 | shop_redemption_stock.sql | tracked |
| 066 | staff_account_instructor_role.sql | tracked |
| 067 | ranking_ledger_athlete_id_text.sql | tracked |
| 068 | ranking_ledger_net_reversal.sql | new (untracked) |
| 069 | recognition_nomination_metadata.sql | new (untracked) |

Total: 66 migration files, 64 tracked in HEAD, 2 created during this work.

## 068 — ranking ledger net reversal

Adds the signed entry-point: `award_ranking_entry`, `reverse_ranking_entry`,
`replace_ranking_entry`, plus `net_amount` / `reversed_entry_id` columns and a
`ranking_athlete_score` / `ranking_contribution_breakdown` hardening pass.
Grants EXECUTE to `service_role` only and revokes PUBLIC.

Verified on a disposable copy of the supported pre-068 baseline:
- applies cleanly and is idempotent (safe to re-apply on an upgraded database);
- after application the five named functions carry **no** PUBLIC EXECUTE and
  `service_role` retains EXECUTE on all five;
- the functions remain SECURITY INVOKER, which is why RLS must stay enabled
  and `anon`/`authenticated` must have no direct SELECT on
  `ranking_ledger_entries` (both confirmed);
- `reverse_ranking_entry` exists after the upgrade.

## 069 — recognition nomination metadata

Purely additive: `event_level`, `event_difficulty_band`, `recognition_kind`,
`occurred_on` on `recognition_nominations`. Existing rows stay NULL and are
reported as review-required rather than scored with a default.

## Open hardening item

16 other `public`-schema functions still grant PUBLIC EXECUTE — all of them
pre-068 publication / shop RPCs (`commit_publication*`, `begin_publication`,
`abort_publication`, `bind_publication_signature`, `stale_publication_sweep`,
`cancel_order_and_restore_stock`, `reverse_shop_redemption`,
`redeem_points_and_create_order`, `publication_reconciliation_queue`,
`update_updated_at_column`, `ensure_fee_record`, `normalize_phone`,
`phone_last10`, `publish_event_results_tx`). They are reachable only through
PostgREST with a signed JWT, and the anon/authenticated direct table grant
check is clean, so this is a defence-in-depth item rather than an open hole.
A follow-up privilege-hardening migration is recommended before any real
deployment, and is recorded in REMAINING-BLOCKERS.md.