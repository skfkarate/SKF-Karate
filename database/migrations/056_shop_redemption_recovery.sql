-- Durable recovery log for shop reward-point redemptions.
--
-- FeeTrack's shop uses reward points (not sporting or fee balances). A
-- redemption is applied before the order row is placed. An in-process
-- compensation call cannot survive a process crash, so this table records the
-- intent and lets a later request reconcile orphaned redemptions.
--
-- Status flow:
--   pending   -> redemption applied, order not yet confirmed
--   completed -> order confirmed; nothing to reverse
--   reversing -> a reconciler has claimed this row for reversal
--   reversed  -> points restored
--   failed    -> order failed before redemption was applied, or reversal needs
--                manual review
--
-- The table is service-role only. No history is backfilled.

CREATE TABLE IF NOT EXISTS shop_redemption_recovery (
  order_id TEXT PRIMARY KEY,
  skf_id TEXT NOT NULL,
  points INTEGER NOT NULL CHECK (points > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'reversing', 'reversed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_shop_redemption_recovery_pending
  ON shop_redemption_recovery (created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_shop_redemption_recovery_skf
  ON shop_redemption_recovery (skf_id, created_at DESC);

ALTER TABLE shop_redemption_recovery ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "service_role_full_shop_redemption_recovery"
  ON shop_redemption_recovery;
CREATE POLICY "service_role_full_shop_redemption_recovery"
  ON shop_redemption_recovery
  FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');
