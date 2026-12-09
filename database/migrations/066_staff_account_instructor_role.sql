-- Allow the `instructor` staff role.
--
-- STATUS: PREPARED, NOT APPLIED.
--
-- Found during local release qualification: the application's FeeTrack
-- integration treats `instructor` as an event-write role and as the only
-- non-admin recognition approver (`FEE_TRACK_EVENT_WRITE_ROLES` and
-- `RECOGNITION_APPROVER_ROLES`), but `staff_accounts.role` only permitted
-- ('admin', 'fee_manager', 'fee_viewer'). No account could ever hold the role
-- the application requires, so recognition approval was unreachable in
-- practice.
--
-- This widens the allowed set. No existing role value is removed or rewritten.

ALTER TABLE staff_accounts DROP CONSTRAINT IF EXISTS staff_accounts_role_check;
ALTER TABLE staff_accounts ADD CONSTRAINT staff_accounts_role_check
  CHECK (role IN ('admin', 'instructor', 'fee_manager', 'fee_viewer'));