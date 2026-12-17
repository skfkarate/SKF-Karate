-- 143: explicit event-driven Dan proposals. Requires effective 063/081/110/114/116/117/126 and 137-141. Retirement 142 is independent.
-- Does not award qualifications on enrollment, review or reservation.
-- Canonical new Dan storage: Shodan, Nidan, Sandan, Yondan, Godan.
-- Existing explicit aliases are interpreted, never rewritten; generic black is NOT Shodan.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE OR REPLACE FUNCTION canonical_dan_qualification(p_value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=public AS $$
 SELECT CASE regexp_replace(lower(btrim(coalesce(p_value,''))),'[ _-]+',' ','g')
 WHEN 'shodan' THEN 'Shodan' WHEN 'black dan i' THEN 'Shodan' WHEN 'dan 1' THEN 'Shodan' WHEN '1st dan' THEN 'Shodan' WHEN '1 dan' THEN 'Shodan'
 WHEN 'nidan' THEN 'Nidan' WHEN 'black dan ii' THEN 'Nidan' WHEN 'dan 2' THEN 'Nidan' WHEN '2nd dan' THEN 'Nidan' WHEN '2 dan' THEN 'Nidan'
 WHEN 'sandan' THEN 'Sandan' WHEN 'black dan iii' THEN 'Sandan' WHEN 'dan 3' THEN 'Sandan' WHEN '3rd dan' THEN 'Sandan' WHEN '3 dan' THEN 'Sandan'
 WHEN 'yondan' THEN 'Yondan' WHEN 'black dan iv' THEN 'Yondan' WHEN 'dan 4' THEN 'Yondan' WHEN '4th dan' THEN 'Yondan' WHEN '4 dan' THEN 'Yondan'
 WHEN 'godan' THEN 'Godan' WHEN 'black dan v' THEN 'Godan' WHEN 'dan 5' THEN 'Godan' WHEN '5th dan' THEN 'Godan' WHEN '5 dan' THEN 'Godan'
 ELSE NULL END;
$$;
ALTER TABLE events ADD COLUMN IF NOT EXISTS qualification_target text;
DO $$BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.events'::regclass AND conname='events_dan_target_143') THEN
  ALTER TABLE events ADD CONSTRAINT events_dan_target_143 CHECK(qualification_target IS NULL OR
   (certificate_category IS NOT DISTINCT FROM 'D' AND type='grading' AND
    qualification_target IN ('Shodan','Nidan','Sandan','Yondan','Godan')));
 END IF;
END$$;
CREATE TABLE IF NOT EXISTS grading_qualification_reviews(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), skf_id text NOT NULL REFERENCES athletes(skf_id),
 qualification text NOT NULL CHECK(qualification IN ('brown-i','Shodan','Nidan','Sandan','Yondan','Godan')),
 qualified_on date NOT NULL, evidence_reference text NOT NULL CHECK(length(btrim(evidence_reference)) BETWEEN 10 AND 1000),
 reviewed_by text NOT NULL, reviewed_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
ALTER TABLE grading_qualification_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON grading_qualification_reviews FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON grading_qualification_reviews TO service_role;
DROP POLICY IF EXISTS qualification_reviews_server_read ON grading_qualification_reviews;
CREATE POLICY qualification_reviews_server_read ON grading_qualification_reviews FOR SELECT TO service_role USING(true);
CREATE OR REPLACE FUNCTION review_prior_grading_qualification(p_skf_id text,p_qualification text,p_qualified_on date,p_evidence_reference text,p_actor text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_grade text; v_id uuid;
BEGIN
 PERFORM assert_certificate_staff(p_actor,p_skf_id);
 v_grade:=coalesce(canonical_dan_qualification(p_qualification),CASE WHEN lower(btrim(p_qualification))='brown-i' THEN 'brown-i' END);
 IF v_grade IS NULL OR p_qualified_on IS NULL OR p_qualified_on>current_date THEN RAISE EXCEPTION 'Explicit dated prior qualification evidence required'; END IF;
 INSERT INTO grading_qualification_reviews(skf_id,qualification,qualified_on,evidence_reference,reviewed_by)
 VALUES(p_skf_id,v_grade,p_qualified_on,p_evidence_reference,p_actor) RETURNING id INTO v_id;
 RETURN v_id;
END$$;
CREATE OR REPLACE FUNCTION grading_belt_rank(p_belt text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
 SELECT coalesce(CASE lower(btrim(coalesce(p_belt,'')))
 WHEN 'white' THEN 0 WHEN 'yellow' THEN 1 WHEN 'orange' THEN 2 WHEN 'green-ii' THEN 3 WHEN 'green-i' THEN 4
 WHEN 'blue' THEN 5 WHEN 'purple' THEN 6 WHEN 'brown-iii' THEN 7 WHEN 'brown-ii' THEN 8 WHEN 'brown-i' THEN 9 END,
 CASE canonical_dan_qualification(p_belt) WHEN 'Shodan' THEN 10 WHEN 'Nidan' THEN 11 WHEN 'Sandan' THEN 12 WHEN 'Yondan' THEN 13 WHEN 'Godan' THEN 14 END);
$$;
CREATE OR REPLACE FUNCTION grading_belt_rank_for_current(p_belt text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path=public AS $$ SELECT grading_belt_rank(p_belt) $$;
CREATE OR REPLACE FUNCTION permitted_promotion_target(p_previous_belt text,p_promotion_type text,p_proposed_belt text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path=public AS $$
DECLARE previous integer:=grading_belt_rank(p_previous_belt); proposed integer:=grading_belt_rank(p_proposed_belt);
BEGIN
 IF previous IS NULL OR proposed IS NULL THEN RETURN false; END IF;
 IF proposed>=10 OR previous>=10 THEN
  RETURN proposed>=10 AND lower(btrim(coalesce(p_promotion_type,'single')))='single' AND proposed=previous+1;
 END IF;
 RETURN CASE lower(btrim(coalesce(p_promotion_type,'single'))) WHEN 'single' THEN proposed=previous+1 WHEN 'double' THEN proposed=previous+2 WHEN 'triple' THEN proposed=previous+3 ELSE false END;
END$$;
-- A fixed event target takes precedence. Mixed examinations require exactly
-- one roster entry for this athlete with an explicit canonical intended grade.
CREATE OR REPLACE FUNCTION dan_roster_target(p_roster jsonb,p_skf_id text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path=public AS $$
 SELECT CASE WHEN count(*)=1 THEN canonical_dan_qualification(min(person->>'qualificationTarget')) END
 FROM jsonb_array_elements(p_roster) person WHERE person->>'skfId'=p_skf_id
$$;
-- Empty reason means eligible; this is a qualification check, never a registration gate.
CREATE OR REPLACE FUNCTION dan_grading_eligibility(p_attempt_key text) RETURNS text
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE a grading_attempts%ROWTYPE; ev events%ROWTYPE; target integer; previous integer;
BEGIN
 SELECT * INTO a FROM grading_attempts WHERE attempt_key=p_attempt_key;
 IF NOT FOUND THEN RETURN 'unknown_attempt'; END IF;
 SELECT * INTO ev FROM events WHERE id=a.event_id;
 target:=grading_belt_rank(a.awarded_belt); previous:=grading_belt_rank(a.previous_belt);
 IF coalesce(target,-1)<10 AND coalesce(previous,-1)<10 AND ev.certificate_category IS DISTINCT FROM 'D' THEN RETURN ''; END IF;
 IF ev.id IS NULL OR ev.type<>'grading' OR ev.certificate_category IS DISTINCT FROM 'D' THEN RETURN 'explicit_dan_event_required'; END IF;
 ev.qualification_target:=coalesce(ev.qualification_target,dan_roster_target(ev.participants,a.skf_id));
 IF ev.qualification_target IS NULL OR canonical_dan_qualification(a.awarded_belt) IS DISTINCT FROM ev.qualification_target
  OR canonical_dan_qualification(a.attempted_belt) IS DISTINCT FROM ev.qualification_target THEN RETURN 'explicit_dan_target_mismatch'; END IF;
 IF a.exam_date IS DISTINCT FROM ev.date THEN RETURN 'dan_exam_date_mismatch'; END IF;
 IF a.needs_review THEN RETURN 'assessment_review_required'; END IF;
 IF a.result_status<>'pass' THEN RETURN 'attempt_is_not_a_pass'; END IF;
 IF NOT permitted_promotion_target(a.previous_belt,a.promotion_type,a.awarded_belt) THEN RETURN 'unsupported_promotion_transition'; END IF;
 IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(ev.participants,'[]'::jsonb)) participant
  WHERE participant->>'skfId'=a.skf_id AND coalesce(participant->>'registrationStatus','')<>'withdrawn'
   AND coalesce(participant->>'withdrawn','false')<>'true' AND coalesce(participant->>'registrationWithdrawn','false')<>'true') THEN RETURN 'authorized_dan_roster_required'; END IF;
 -- No legacy belt-label inference. Exact predecessor must be established by a
 -- reviewed dated record or an independently approved applied earlier attempt.
 IF NOT EXISTS(SELECT 1 FROM grading_qualification_reviews r WHERE r.skf_id=a.skf_id AND r.revoked_at IS NULL
     AND r.qualified_on<=a.exam_date AND grading_belt_rank(r.qualification)=previous)
 AND NOT EXISTS(SELECT 1 FROM grading_attempts g WHERE g.skf_id=a.skf_id AND g.attempt_key<>a.attempt_key
     AND g.applied_to_qualification AND g.result_status='pass' AND g.exam_date<=a.exam_date
     AND grading_belt_rank(g.awarded_belt)=previous
     AND EXISTS(SELECT 1 FROM valid_grading_promotion_approval(g.attempt_key) v WHERE v.approved)) THEN
  RETURN 'verified_previous_qualification_required';
 END IF;
 RETURN '';
END$$;
CREATE OR REPLACE FUNCTION dan_approver_authorized(p_actor text,p_attempt_key text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=public AS $$
 SELECT EXISTS(SELECT 1 FROM grading_attempts a JOIN athletes student ON student.skf_id=a.skf_id
 JOIN events ev ON ev.id=a.event_id JOIN staff_accounts s ON s.id::text=p_actor
 WHERE a.attempt_key=p_attempt_key AND s.is_active AND s.role IN ('admin','instructor')
 AND p_actor IS DISTINCT FROM a.recorded_by AND btrim(coalesce(s.branch_scope,''))<>''
 AND (lower(s.branch_scope) IN ('all','global','both') OR
  (certificate_branch_key(s.branch_scope)=certificate_branch_key(student.branch_name) AND
   certificate_branch_key(s.branch_scope)=certificate_branch_key(ev.hosting_branch))));
$$;
CREATE OR REPLACE FUNCTION grading_assessment_revision(
  p_attempt_key TEXT
) RETURNS TEXT LANGUAGE plpgsql STABLE AS $$
DECLARE
  v RECORD;
BEGIN
  SELECT * INTO v FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF NOT FOUND THEN
    RETURN '';
  END IF;
  RETURN md5(concat_ws('|',
    v.skf_id,
    COALESCE(v.event_id, ''),
    COALESCE(v.previous_belt, ''),
    v.attempted_belt,
    COALESCE(v.awarded_belt, ''),
    COALESCE(v.examiner_name, ''),
    COALESCE(v.assessment_score::text, ''),
    COALESCE(v.grade, ''),
    COALESCE(v.remarks, ''),
    v.result_status,
    v.promotion_type
  ) || CASE WHEN grading_belt_rank(v.awarded_belt)>=10 OR EXISTS(SELECT 1 FROM events WHERE id=v.event_id AND certificate_category='D')
    THEN concat_ws('|','dan-policy-143',v.exam_date::text,(SELECT certificate_category||':'||coalesce(qualification_target,dan_roster_target(participants,v.skf_id),'') FROM events WHERE id=v.event_id)) ELSE '' END);
END;
$$;
CREATE OR REPLACE FUNCTION record_grading_attempt(
  p_attempt_key TEXT,
  p_skf_id TEXT,
  p_attempted_belt TEXT,
  p_result_status TEXT,
  p_event_id TEXT DEFAULT NULL,
  p_event_name TEXT DEFAULT '',
  p_exam_date DATE DEFAULT CURRENT_DATE,
  p_previous_belt TEXT DEFAULT NULL,
  p_awarded_belt TEXT DEFAULT NULL,
  p_examiner_name TEXT DEFAULT NULL,
  p_assessment_score NUMERIC DEFAULT NULL,
  p_grade TEXT DEFAULT NULL,
  p_remarks TEXT DEFAULT NULL,
  p_promotion_type TEXT DEFAULT 'single',
  p_multi_grade_authorized_by TEXT DEFAULT NULL,
  p_needs_review BOOLEAN DEFAULT FALSE,
  p_recorded_by TEXT DEFAULT 'system'
) RETURNS TABLE (
  recorded BOOLEAN,
  reason TEXT,
  attempt_id UUID,
  applied_to_qualification BOOLEAN
) LANGUAGE plpgsql AS $$
DECLARE
  v_existing RECORD;
  v_id UUID;
  v_order INTEGER;
  v_needs_review BOOLEAN;
BEGIN
  p_attempted_belt:=coalesce(canonical_dan_qualification(p_attempted_belt),p_attempted_belt);
  p_awarded_belt:=coalesce(canonical_dan_qualification(p_awarded_belt),p_awarded_belt);
  p_previous_belt:=coalesce(canonical_dan_qualification(p_previous_belt),p_previous_belt);
  IF p_attempt_key IS NULL OR btrim(p_attempt_key) = '' THEN
    RETURN QUERY SELECT FALSE, 'attempt_key_required'::TEXT, NULL::UUID, FALSE;
    RETURN;
  END IF;

  SELECT * INTO v_existing FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF FOUND THEN
    RETURN QUERY SELECT TRUE, 'already_recorded'::TEXT, v_existing.id, v_existing.applied_to_qualification;
    RETURN;
  END IF;

  -- A promoted qualification always needs an independent approval before it is
  -- applied, and an unsupported promotion type or belt never is.
  v_needs_review := COALESCE(p_needs_review, FALSE)
    OR p_result_status IN ('provisional', 'withheld', 'pending')
    OR COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), 'single') <> 'single'
    OR p_result_status = 'pass' AND NOT permitted_promotion_target(
         COALESCE(p_previous_belt, p_attempted_belt),
         COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), 'single'),
         p_awarded_belt);

  v_order := grading_belt_rank(COALESCE(p_awarded_belt, p_attempted_belt));

  INSERT INTO grading_attempts (
    attempt_key, skf_id, event_id, event_name, exam_date, previous_belt, attempted_belt,
    awarded_belt, belt_rank_order, examiner_name, assessment_score, grade, remarks,
    result_status, promotion_type, multi_grade_authorized_by, needs_review,
    applied_to_qualification, recorded_by
  ) VALUES (
    p_attempt_key, p_skf_id, p_event_id, p_event_name, COALESCE(p_exam_date, CURRENT_DATE),
    p_previous_belt, p_attempted_belt, p_awarded_belt, v_order, p_examiner_name,
    p_assessment_score, p_grade, p_remarks, p_result_status,
    COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), 'single'),
    p_multi_grade_authorized_by, v_needs_review,
    -- Proposals are never applied at record time. Publication applies an
    -- approved promotion exactly once through apply_grading_promotion.
    FALSE, p_recorded_by
  ) RETURNING id INTO v_id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id, FALSE;
END;
$$;
CREATE OR REPLACE FUNCTION approve_grading_promotion(
  p_attempt_key TEXT,
  p_approved_by TEXT,
  p_promotion_type TEXT DEFAULT NULL,
  p_proposed_belt TEXT DEFAULT NULL,
  p_assessment_revision TEXT DEFAULT NULL,
  p_reason TEXT DEFAULT NULL
) RETURNS TABLE (
  approved BOOLEAN,
  reason TEXT,
  approval_id UUID
) LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt RECORD;
  v_staff RECORD;
  v_type TEXT;
  v_proposed TEXT;
  v_revision TEXT;
  v_current_revision TEXT;
  v_id UUID;
  v_staff_scope TEXT;
  v_athlete_branch TEXT;
  v_existing RECORD;
  v_dan_reason text;
BEGIN
  IF p_attempt_key IS NULL OR btrim(p_attempt_key) = '' THEN
    RETURN QUERY SELECT FALSE, 'attempt_key_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;
  IF p_approved_by IS NULL OR btrim(p_approved_by) = '' THEN
    RETURN QUERY SELECT FALSE, 'authenticated_approver_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Serialize approval against reassessment/approval of the same attempt.
  PERFORM pg_advisory_xact_lock(hashtext('grading_attempt|' || p_attempt_key));

  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  SELECT * INTO v_staff FROM staff_accounts s
   WHERE s.id::text = p_approved_by AND s.is_active = TRUE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_approver'::TEXT, NULL::UUID;
    RETURN;
  END IF;
  IF lower(btrim(COALESCE(v_staff.role, ''))) NOT IN ('admin', 'instructor') THEN
    RETURN QUERY SELECT FALSE, 'approver_role_not_permitted'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- Branch authority: scoped approvers may only approve athletes in their
  -- branch. Missing/blank scope is NOT global.
  v_staff_scope := lower(btrim(COALESCE(v_staff.branch_scope, '')));
  IF v_staff_scope <> '' AND v_staff_scope NOT IN ('all', 'global', 'both') THEN
    SELECT a.branch_name INTO v_athlete_branch FROM athletes a WHERE a.skf_id = v_attempt.skf_id;
    IF v_athlete_branch IS NULL OR lower(btrim(v_athlete_branch)) = '' THEN
      RETURN QUERY SELECT FALSE, 'branch_scope_unverifiable'::TEXT, NULL::UUID;
      RETURN;
    END IF;
    IF NOT (
      (v_staff_scope IN ('mpsc','mp sports club','m p sports club','mp') AND lower(btrim(v_athlete_branch)) IN ('m p sports club','mp sports club','mpsc','mp'))
      OR (v_staff_scope IN ('herohalli','hero','hero martial arts','hero martial arts club') AND lower(btrim(v_athlete_branch)) IN ('herohalli','hero martial arts club','hero','hero martial arts'))
      OR lower(btrim(v_athlete_branch)) = v_staff_scope
    ) THEN
      RETURN QUERY SELECT FALSE, 'branch_scope_not_permitted'::TEXT, NULL::UUID;
      RETURN;
    END IF;
  END IF;

  IF COALESCE(v_attempt.recorded_by, '') = p_approved_by THEN
    RETURN QUERY SELECT FALSE, 'self_approval_rejected'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_attempt.result_status <> 'pass' THEN
    RETURN QUERY SELECT FALSE, 'attempt_is_not_a_pass'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_type := COALESCE(NULLIF(btrim(COALESCE(p_promotion_type, '')), ''), v_attempt.promotion_type, 'single');
  v_proposed := COALESCE(NULLIF(btrim(COALESCE(p_proposed_belt, '')), ''), v_attempt.awarded_belt, '');
  IF canonical_dan_qualification(v_attempt.awarded_belt) IS NOT NULL AND
     canonical_dan_qualification(v_proposed)=canonical_dan_qualification(v_attempt.awarded_belt) THEN
    v_proposed:=v_attempt.awarded_belt; -- exact existing evidence identity; new attempts are canonical
  ELSE v_proposed:=coalesce(canonical_dan_qualification(v_proposed),v_proposed); END IF;
  v_revision := NULLIF(btrim(COALESCE(p_assessment_revision, '')), '');
  IF v_revision IS NULL THEN
    RETURN QUERY SELECT FALSE, 'assessment_revision_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_current_revision := grading_assessment_revision(p_attempt_key);
  IF v_revision <> v_current_revision THEN
    RETURN QUERY SELECT FALSE, 'stale_assessment_revision'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_proposed = '' THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_required'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_attempt.awarded_belt IS NOT NULL
     AND btrim(v_attempt.awarded_belt) <> ''
     AND btrim(v_attempt.awarded_belt) <> v_proposed THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF COALESCE(NULLIF(btrim(COALESCE(v_attempt.promotion_type, '')), ''), 'single') <> v_type THEN
    RETURN QUERY SELECT FALSE, 'promotion_type_mismatch'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF NOT permitted_promotion_target(
      COALESCE(v_attempt.previous_belt, v_attempt.attempted_belt), v_type, v_proposed) THEN
    RETURN QUERY SELECT FALSE, 'unsupported_promotion_transition'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  v_dan_reason:=dan_grading_eligibility(p_attempt_key);
  IF v_dan_reason<>'' THEN RETURN QUERY SELECT false,v_dan_reason,NULL::uuid; RETURN; END IF;
  IF grading_belt_rank(v_proposed)>=10 AND NOT dan_approver_authorized(p_approved_by,p_attempt_key) THEN
    RETURN QUERY SELECT false,'dan_approver_scope_not_permitted'::text,NULL::uuid; RETURN;
  END IF;

  -- A1: authoritative idempotent outcome for the SAME revision.
  SELECT * INTO v_existing
    FROM grading_promotion_approvals a
   WHERE a.attempt_key = p_attempt_key
     AND a.status = 'approved'
   ORDER BY a.approved_at DESC, a.id DESC
   LIMIT 1;

  IF FOUND THEN
    IF v_existing.assessment_revision = v_revision
       AND btrim(COALESCE(v_existing.proposed_belt, '')) = v_proposed
       AND btrim(COALESCE(v_existing.promotion_type, 'single')) = v_type THEN
      IF btrim(COALESCE(v_existing.approved_by, '')) = btrim(p_approved_by) THEN
        -- Identical authorized retry: no new row, same authoritative outcome.
        RETURN QUERY SELECT TRUE, 'idempotent_retry'::TEXT, v_existing.id;
        RETURN;
      END IF;
      -- A different approver for an already-approved identical revision is a
      -- conflict, not a second authoritative approval.
      RETURN QUERY SELECT FALSE, 'already_approved_by_other_approver'::TEXT, v_existing.id;
      RETURN;
    END IF;

    IF v_existing.assessment_revision = v_revision THEN
      -- Same revision but a different proposed outcome: conflicting request.
      RETURN QUERY SELECT FALSE, 'conflicting_approval'::TEXT, v_existing.id;
      RETURN;
    END IF;
  END IF;

  -- Re-approval after a genuine reassessment supersedes the earlier revision.
  UPDATE grading_promotion_approvals a
     SET status = 'superseded'
   WHERE a.attempt_key = p_attempt_key
     AND a.status = 'approved'
     AND a.assessment_revision <> v_revision;

  BEGIN
    INSERT INTO grading_promotion_approvals (
      attempt_key, skf_id, event_id, previous_belt, attempted_belt,
      proposed_belt, promotion_type, assessment_revision,
      approved_by, approved_by_name, approved_by_role, reason
    ) VALUES (
      p_attempt_key, v_attempt.skf_id, v_attempt.event_id,
      v_attempt.previous_belt, v_attempt.attempted_belt, v_proposed, v_type,
      v_revision, p_approved_by, v_staff.display_name, v_staff.role,
      p_reason
    ) RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent identical request won the insert. Resolve it as the same
    -- authoritative outcome (or a named conflict) instead of a raw DB error.
    SELECT * INTO v_existing
      FROM grading_promotion_approvals a
     WHERE a.attempt_key = p_attempt_key
       AND a.status = 'approved'
     ORDER BY a.approved_at DESC, a.id DESC
     LIMIT 1;
    IF FOUND
       AND v_existing.assessment_revision = v_revision
       AND btrim(COALESCE(v_existing.approved_by, '')) = btrim(p_approved_by) THEN
      RETURN QUERY SELECT TRUE, 'idempotent_retry'::TEXT, v_existing.id;
      RETURN;
    END IF;
    RETURN QUERY SELECT FALSE, 'concurrent_approval_conflict'::TEXT,
                        CASE WHEN FOUND THEN v_existing.id ELSE NULL::UUID END;
    RETURN;
  END;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_id;
END;
$$;
CREATE OR REPLACE FUNCTION valid_grading_promotion_approval(
  p_attempt_key TEXT
) RETURNS TABLE (
  approved BOOLEAN,
  reason TEXT,
  approval_id UUID,
  approved_by TEXT,
  approved_by_name TEXT,
  promotion_type TEXT,
  proposed_belt TEXT,
  assessment_revision TEXT,
  approved_at TIMESTAMPTZ
) LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_attempt RECORD;
  v_approval RECORD;
  v_dan_reason text;
BEGIN
  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  SELECT * INTO v_approval FROM grading_promotion_approvals a
   WHERE a.attempt_key = p_attempt_key AND a.status = 'approved'
   ORDER BY a.approved_at DESC LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'approval_required'::TEXT, NULL::UUID, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  -- Stale approval after an assessment change must block application.
  IF v_approval.assessment_revision <> grading_assessment_revision(p_attempt_key) THEN
    RETURN QUERY SELECT FALSE, 'stale_assessment_revision'::TEXT, v_approval.id, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_attempt.result_status <> 'pass' THEN
    RETURN QUERY SELECT FALSE, 'attempt_is_not_a_pass'::TEXT, v_approval.id, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  IF v_attempt.awarded_belt IS NOT NULL AND v_attempt.awarded_belt <> v_approval.proposed_belt THEN
    RETURN QUERY SELECT FALSE, 'proposed_belt_changed'::TEXT, v_approval.id, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TIMESTAMPTZ;
    RETURN;
  END IF;

  v_dan_reason:=dan_grading_eligibility(p_attempt_key);
  IF v_dan_reason='' AND grading_belt_rank(v_attempt.awarded_belt)>=10
    AND NOT dan_approver_authorized(v_approval.approved_by,p_attempt_key) THEN v_dan_reason:='dan_approver_scope_not_permitted'; END IF;
  IF v_dan_reason<>'' THEN
    RETURN QUERY SELECT false,v_dan_reason,v_approval.id,NULL::text,NULL::text,NULL::text,NULL::text,NULL::text,NULL::timestamptz; RETURN;
  END IF;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_approval.id, v_approval.approved_by,
    v_approval.approved_by_name, v_approval.promotion_type, v_approval.proposed_belt,
    v_approval.assessment_revision, v_approval.approved_at;
END;
$$;
CREATE OR REPLACE FUNCTION apply_grading_promotion(
  p_attempt_key TEXT
) RETURNS TABLE (
  applied BOOLEAN,
  reason TEXT,
  attempt_id UUID
) LANGUAGE plpgsql AS $$
DECLARE
  v_attempt RECORD;
  v_valid RECORD;
  v_results_published BOOLEAN;
BEGIN
  SELECT * INTO v_attempt FROM grading_attempts g WHERE g.attempt_key = p_attempt_key FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT FALSE, 'unknown_attempt'::TEXT, NULL::UUID;
    RETURN;
  END IF;

  IF v_attempt.applied_to_qualification THEN
    RETURN QUERY SELECT TRUE, 'already_applied'::TEXT, v_attempt.id;
    RETURN;
  END IF;

  -- A qualification is public sporting history. It may not change before the
  -- examination that produced it has published its results.
  IF v_attempt.event_id IS NOT NULL THEN
    SELECT e.is_results_published INTO v_results_published
    FROM events e
    WHERE e.id = v_attempt.event_id;

    IF v_results_published IS NOT TRUE THEN
      RETURN QUERY SELECT FALSE, 'event_results_not_published'::TEXT, v_attempt.id;
      RETURN;
    END IF;
  END IF;

  SELECT * INTO v_valid FROM valid_grading_promotion_approval(p_attempt_key);
  IF v_valid.approved IS NOT TRUE THEN
    RETURN QUERY SELECT FALSE, COALESCE(v_valid.reason, 'approval_required')::TEXT, v_attempt.id;
    RETURN;
  END IF;

  -- Idempotent outcome: the same awarded belt for the same student was already
  -- applied by another valid attempt. Do not violate uq_grading_applied_qualification
  -- and do not create a competing qualification record.
  IF EXISTS (
    SELECT 1
    FROM grading_attempts g2
    WHERE g2.skf_id = v_attempt.skf_id
      AND coalesce(canonical_dan_qualification(g2.awarded_belt),g2.awarded_belt) = coalesce(canonical_dan_qualification(COALESCE(v_attempt.awarded_belt, v_valid.proposed_belt)),COALESCE(v_attempt.awarded_belt, v_valid.proposed_belt))
      AND g2.applied_to_qualification = true
      AND g2.id <> v_attempt.id
  ) THEN
    RETURN QUERY SELECT TRUE, 'already_applied'::TEXT, v_attempt.id;
    RETURN;
  END IF;

  UPDATE grading_attempts g
     SET applied_to_qualification = TRUE,
         awarded_belt = COALESCE(g.awarded_belt, v_valid.proposed_belt),
         multi_grade_authorized_by = v_valid.approved_by_name,
         updated_at = NOW()
   WHERE g.id = v_attempt.id;

  RETURN QUERY SELECT TRUE, ''::TEXT, v_attempt.id;
END;
$$;
-- Equivalent explicit aliases may never establish competing applied identities.
CREATE UNIQUE INDEX IF NOT EXISTS uq_grading_applied_dan_143 ON grading_attempts(skf_id,canonical_dan_qualification(awarded_belt))
 WHERE applied_to_qualification AND canonical_dan_qualification(awarded_belt) IS NOT NULL;
-- No new function or helper is callable from browser JWT roles.
DO $$DECLARE signature text; BEGIN
 FOREACH signature IN ARRAY ARRAY[
 'canonical_dan_qualification(text)','review_prior_grading_qualification(text,text,date,text,text)',
 'dan_roster_target(jsonb,text)','dan_grading_eligibility(text)','dan_approver_authorized(text,text)',
 'grading_belt_rank(text)','grading_belt_rank_for_current(text)','permitted_promotion_target(text,text,text)',
 'grading_assessment_revision(text)','record_grading_attempt(text,text,text,text,text,text,date,text,text,text,numeric,text,text,text,text,boolean,text)',
 'approve_grading_promotion(text,text,text,text,text,text)','valid_grading_promotion_approval(text)','apply_grading_promotion(text)'] LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated',signature);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',signature);
 END LOOP;
END$$;
COMMIT;
