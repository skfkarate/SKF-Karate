-- 070 — atomic student profile update with audit
--
-- Ordinary profile editing previously committed the athlete row and then wrote
-- the audit row on a best-effort basis. If the audit insert failed the caller
-- still received success, leaving a durable change with no record of who made
-- it or what it replaced.
--
-- This migration moves both writes into one transaction. The compare-and-swap
-- guard is evaluated inside the same statement, so a concurrent correction is
-- still refused, and the audit row is committed only when the athlete update
-- committed. A failed audit insert rolls the athlete change back.
--
-- Additive only: no existing table, function or policy is replaced.

CREATE OR REPLACE FUNCTION public.update_student_profile_with_audit(
  p_athlete_id text,
  p_patch jsonb,
  p_expected jsonb,
  p_expected_branch text,
  p_actor_id text,
  p_actor_name text,
  p_actor_role text,
  p_skf_id text,
  p_before jsonb,
  p_after jsonb,
  p_metadata jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.athletes%ROWTYPE;
BEGIN
  UPDATE public.athletes
     SET first_name = CASE
           WHEN p_patch ? 'first_name' THEN p_patch->>'first_name'
           ELSE first_name END,
         last_name = CASE
           WHEN p_patch ? 'last_name' THEN COALESCE(p_patch->>'last_name', '')
           ELSE last_name END,
         parent_name = CASE
           WHEN p_patch ? 'parent_name' THEN NULLIF(p_patch->>'parent_name', '')
           ELSE parent_name END,
         phone = CASE
           WHEN p_patch ? 'phone' THEN NULLIF(p_patch->>'phone', '')
           ELSE phone END,
         email = CASE
           WHEN p_patch ? 'email' THEN NULLIF(p_patch->>'email', '')
           ELSE email END,
         date_of_birth = CASE
           WHEN p_patch ? 'date_of_birth' THEN (p_patch->>'date_of_birth')::date
           ELSE date_of_birth END,
         gender = CASE
           WHEN p_patch ? 'gender' THEN p_patch->>'gender'
           ELSE gender END,
         updated_at = now()
   WHERE id = p_athlete_id
     AND (p_expected_branch IS NULL OR branch_name IS NOT DISTINCT FROM p_expected_branch)
     AND (NOT (p_expected ? 'first_name')
          OR COALESCE(first_name, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'first_name', ''))
     AND (NOT (p_expected ? 'last_name')
          OR COALESCE(last_name, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'last_name', ''))
     AND (NOT (p_expected ? 'parent_name')
          OR COALESCE(parent_name, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'parent_name', ''))
     AND (NOT (p_expected ? 'phone')
          OR COALESCE(phone, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'phone', ''))
     AND (NOT (p_expected ? 'email')
          OR COALESCE(email, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'email', ''))
     AND (NOT (p_expected ? 'date_of_birth')
          OR COALESCE(date_of_birth::text, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'date_of_birth', ''))
     AND (NOT (p_expected ? 'gender')
          OR COALESCE(gender, '') IS NOT DISTINCT FROM COALESCE(p_expected->>'gender', ''))
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.fee_audit_logs (
    actor_id,
    actor_name,
    actor_role,
    action,
    skf_id,
    before,
    after,
    metadata
  ) VALUES (
    p_actor_id,
    p_actor_name,
    p_actor_role,
    'student_profile_updated',
    p_skf_id,
    p_before,
    p_after,
    COALESCE(p_metadata, '{}'::jsonb)
  );

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.update_student_profile_with_audit(
  text, jsonb, jsonb, text, text, text, text, text, jsonb, jsonb, jsonb
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.update_student_profile_with_audit(
  text, jsonb, jsonb, text, text, text, text, text, jsonb, jsonb, jsonb
) TO service_role;
