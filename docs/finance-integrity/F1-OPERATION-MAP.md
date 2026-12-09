# F1 — Financial and sporting-ledger operation map

Lane: `finance` (SKF-PARALLEL-FINANCE-01)
Scope: reward points, shop inventory/orders, fee reconciliation, durable ranking ledger.
This document records what the checkout actually does **before** the F2–F7 changes,
and the exact gaps each change closes. It is evidence, not a plan for new policy.

## 1. Entry points

| Surface | File | What it does today |
|---|---|---|
| Shop checkout | `app/api/shop/orders/route.ts` (`POST`) | Validates body, derives order id, sends Telegram, places order, records fee |
| Shop catalog | `app/api/shop/catalog/route.ts` | Read-only product listing |
| FeeTrack order status | `app/api/integrations/feetrack/route.ts` (`updateShopOrderStatusFromFeeTrack`) | Sets `skf_shop_orders.status` directly |
| Ranking ledger admin | `app/api/admin/ranking-ledger/route.ts` (`project_athlete`, `correct_entry`, `reverse_entry`) | Shadow-only durable ledger writes |
| Ranking v3 preview | `app/api/admin/ranking-v3-preview/route.ts` | Shadow projection read |

## 2. Checkout — guest vs authenticated

| Actor | Rewards | Path today | Transaction boundary |
|---|---|---|---|
| Guest | none | `placeShopOrder()` → `reserveInventoryAtomic()` (REST update) → `place_shop_order()` RPC | **Two separate stock writes.** The REST update decrements stock, then `place_shop_order` decrements again. A crash after the first write leaks stock; a failure in the RPC leaves an order-less decrement. |
| Athlete | points = 0 | same as guest | same double-reservation defect |
| Athlete | points > 0 | `redeemAndPlaceOrder()` → `redeem_points_and_create_order` (061/065) | Correct: price check, stock reservation, debit, order, durable debit evidence are one statement. |

`place_shop_order` (021) is `SECURITY DEFINER`, validates stock and decrements it, but
does **not** validate `unitPrice` against the product price and does **not** debit
reward points. The atomic function (065) does both, but the route only calls it for
authenticated actors with an athlete id.

## 3. Idempotency

- The route derives `order_id` from `sha256(idempotencyKey)`, looks up an existing order,
  and compares a **partial** payload (points, promo, item count/ids/quantities).
- Actor binding is `actorSfkId === existingOrder.skfId`; **both are `null` for two
  different guests**, so one guest can replay another guest's order.
- The check-then-act is not serialized. The RPC’s existing-order branch is the only
  database guard, and it does not compare a fingerprint.
- No operation type is stored, so the same key could be reused across operation types.

## 4. Cancellation / reversal

- `reverse_shop_redemption(order_id)` exists (061/065) and restores points only when
  durable debit evidence exists, restores stock exactly once, and cancels the order.
- **It is never called by any application path.** `updateShopOrderStatus()` writes the
  status column directly, so cancelling an order in FeeTrack restores neither points nor
  stock and writes no audit evidence.
- There is no durable cancellation record and no reconciliation queue for an order whose
  debit evidence is missing.

## 5. Post-commit notification and fee reconciliation

- `finishShopOrder()` sends a push/Telegram notification and calls
  `FeeOperationsService.recordPaidSourcePayment({ sourceKey: 'shop:<orderId>' })` after
  the order commits.
- Both are best-effort `try/catch`. A crash after commit and before the fee call leaves
  a paid shop order with **no fee obligation**; a retry of the same request does not
  re-run the fee call because the order already exists (replay returns early).
- `ensure_fee_record` is idempotent on `(skf_id, fee_type, month, year, source_key)`
  (023), so a stable processing identity can safely retry the fee write.

## 6. Ranking ledger and event cap

- `award_ranking_entry` is idempotent on `(athlete_id, stable_source_id, category_key)`
  and serializes mutations with `pg_advisory_xact_lock(hashtext(...))` (068).
- The admin projection computes a per-event cap in TypeScript, reads the existing event
  total with a **separate REST query**, then calls `award_ranking_entry` once per
  contribution. Each call is its own transaction.
- Two concurrent projections for the same athlete/event can both read the same existing
  total and both allocate the remaining headroom, so the event cap can be exceeded.
- `readActiveEventCompetitionTotal` only sums the current repository’s visible rows and
  is not part of the award transaction.

## 7. Privilege surface

- 068 revokes `PUBLIC` on the five ranking-ledger functions.
- `tests/acceptance/MIGRATION-INVENTORY.md` records 16 other `public` functions that
  still grant `PUBLIC` EXECUTE, including `redeem_points_and_create_order`,
  `reverse_shop_redemption`, `cancel_order_and_restore_stock`, `place_shop_order`,
  `ensure_fee_record` and the publication RPCs.
- New financial tables added by this lane must be RLS-enabled and service-role only.

## 8. Gaps closed by this lane

| Requirement | Gap | Correction |
|---|---|---|
| F2 atomic checkout | Guest and zero-point checkouts double-reserve and are not atomic | One authoritative `checkout_shop_order` RPC for every actor; route fails closed if unavailable |
| F3 actor-bound idempotency | Guest actor identity is `null`; partial fingerprint; no operation type | `checkout_operations` with operation type, actor key, canonical fingerprint, committed result; guest signed session |
| F4 cancellation/reversal | Direct status write bypasses reversal; no durable evidence | `cancel_shop_order` RPC + `shop_order_cancellations` evidence + reconciliation view |
| F5 post-commit recovery | Best-effort inline calls; crash loses the fee obligation | Durable outbox written in the checkout transaction; idempotent processor with stable keys |
| F6 privileges | 16 functions grant `PUBLIC`; new tables need RLS | Explicit revoke/grant migration + RLS |
| F7 event cap | Cap read and awards span multiple transactions | `award_ranking_entries_batch` serializes per athlete/event and allocates inside one statement |
