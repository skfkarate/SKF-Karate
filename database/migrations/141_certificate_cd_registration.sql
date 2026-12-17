-- RC-FINAL. PREPARED ONLY. Requires 137-140; owner approval before hosted application.
BEGIN;
LOCK TABLE certificates IN ACCESS EXCLUSIVE MODE;
-- Explicit classification can be reviewed by staff without asserting a grade.
ALTER TABLE events ADD COLUMN certificate_category text CHECK (certificate_category IN ('C','D'));
CREATE FUNCTION certificate_category_for_program(p_program uuid) RETURNS text
LANGUAGE plpgsql STABLE SET search_path=public AS $$
DECLARE p programs%ROWTYPE; ev events%ROWTYPE; label text;
BEGIN
 SELECT * INTO STRICT p FROM programs WHERE id=p_program;
 IF p.type IS NULL THEN RAISE EXCEPTION 'Authoritative programme classification required'; END IF;
 IF p.type <> 'belt_exam' THEN RETURN 'C'; END IF;
 IF p.source_event_id IS NULL THEN RETURN 'C'; END IF;
 SELECT * INTO STRICT ev FROM events WHERE id=p.source_event_id;
 IF ev.certificate_category IS NOT NULL THEN RETURN ev.certificate_category; END IF;
 label := lower(coalesce(ev.name,'') || ' ' || coalesce(ev.type,''));
 -- Word boundaries prevent unrelated words such as dance from authorizing Dan.
 IF label ~ '\m(black[ -]+belt|dan)\M' THEN RETURN 'D'; END IF;
 IF lower(coalesce(ev.type,'')) IN ('grading','examination','belt_exam') OR label ~ '\m(kyu|colour[ -]+belt|color[ -]+belt|belt[ -]+exam)\M' THEN RETURN 'C'; END IF;
 RAISE EXCEPTION 'Authoritative examination category required';
END $$;
REVOKE ALL ON FUNCTION certificate_category_for_program(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION certificate_category_for_program(uuid) TO service_role;

-- Fail on ambiguous identities. 137 reconciles historical serial 1-16 to 10001-10016
-- with audit evidence; this migration never rewrites any visible number or evidence.
ALTER TABLE certificates ADD CONSTRAINT certificate_numeric_identity CHECK (
 certificate_number IS NOT NULL AND certificate_serial IS NOT NULL AND
 certificate_number ~ '^SKF-[CD]-[0-9]{6,}$' AND certificate_serial > 10000 AND
 certificate_serial <= 9007199254740991 AND
 substring(certificate_number FROM 7) = lpad(certificate_serial::text,greatest(6,length(certificate_serial::text)),'0')
);
REVOKE ALL ON SEQUENCE certificate_registration_seq FROM PUBLIC,anon,authenticated;
GRANT USAGE,SELECT ON SEQUENCE certificate_registration_seq TO service_role;
CREATE UNIQUE INDEX certificate_global_numeric_suffix ON certificates ((substring(certificate_number FROM 7)::bigint));
DO $$ DECLARE n bigint; old bigint; BEGIN
 SELECT greatest(coalesce(max(certificate_serial),10016),10016) INTO n FROM certificates;
 SELECT last_value INTO old FROM certificate_registration_seq;
 PERFORM setval('certificate_registration_seq',greatest(n,old),true);
END $$;
CREATE OR REPLACE FUNCTION assign_certificate_registration_number()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
DECLARE category text; expected_type text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.certificate_type IS DISTINCT FROM OLD.certificate_type
       OR NEW.certificate_number IS DISTINCT FROM OLD.certificate_number
       OR NEW.certificate_serial IS DISTINCT FROM OLD.certificate_serial
       OR NEW.verification_code IS DISTINCT FROM OLD.verification_code
       OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
       OR NEW.skf_id IS DISTINCT FROM OLD.skf_id
       OR NEW.program_id IS DISTINCT FROM OLD.program_id THEN
      RAISE EXCEPTION 'Certificate registration identity is immutable';
    END IF;
    IF OLD.status IN ('issued', 'reissued', 'revoked', 'void', 'superseded') AND
       (NEW.issued_snapshot IS DISTINCT FROM OLD.issued_snapshot
        OR NEW.render_hash IS DISTINCT FROM OLD.render_hash
        OR NEW.template_id IS DISTINCT FROM OLD.template_id
        OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
        OR NEW.certificate_type IS DISTINCT FROM OLD.certificate_type) THEN
      IF current_setting('skf.certificate_recovery', true) IS DISTINCT FROM 'reviewed' THEN
        RAISE EXCEPTION 'Issued certificate evidence is immutable';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.certificate_number IS NOT NULL OR NEW.certificate_serial IS NOT NULL THEN
    RAISE EXCEPTION 'Database allocates certificate identities';
  END IF;
  category := certificate_category_for_program(NEW.program_id);
  expected_type := CASE category WHEN 'D' THEN 'black_belt_exam' ELSE (SELECT type FROM programs WHERE id=NEW.program_id) END;
  IF NEW.certificate_type IS DISTINCT FROM expected_type THEN
    RAISE EXCEPTION 'Certificate type must match authoritative examination category';
  END IF;
  NEW.certificate_serial := nextval('certificate_registration_seq');
  NEW.certificate_number := 'SKF-' || category || '-' || lpad(NEW.certificate_serial::text, greatest(6, length(NEW.certificate_serial::text)), '0');
  NEW.verification_code := encode(gen_random_bytes(16), 'hex');
  RETURN NEW;
END $$;


-- Every allocation, including internal reservations, has immutable numeric audit evidence.
CREATE FUNCTION audit_certificate_allocation() RETURNS trigger LANGUAGE plpgsql SET search_path=public AS $$
BEGIN
 INSERT INTO certificate_audit_events(enrollment_id,action,actor,evidence)
 VALUES(NEW.enrollment_id,'identity_allocated',coalesce(nullif(current_setting('skf.certificate_actor',true),''),'database:reservation'),
 jsonb_build_object('certificateNumber',NEW.certificate_number,'serial',NEW.certificate_serial,'category',substring(NEW.certificate_number FROM 5 FOR 1)));
 RETURN NEW;
END $$;
CREATE TRIGGER certificate_allocation_audit AFTER INSERT ON certificates FOR EACH ROW EXECUTE FUNCTION audit_certificate_allocation();
CREATE OR REPLACE FUNCTION reserve_certificate(p_enrollment_id uuid, p_type text)
RETURNS SETOF certificates LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_enrollment enrollments%ROWTYPE;
BEGIN
  SELECT * INTO STRICT v_enrollment FROM enrollments WHERE id = p_enrollment_id FOR UPDATE;
  IF p_type IS DISTINCT FROM (CASE certificate_category_for_program(v_enrollment.program_id) WHEN 'D' THEN 'black_belt_exam' ELSE (SELECT type FROM programs WHERE id=v_enrollment.program_id) END) THEN
    RAISE EXCEPTION 'Certificate type must match authoritative examination category';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM certificates WHERE enrollment_id = p_enrollment_id) THEN
    INSERT INTO certificates(enrollment_id, skf_id, program_id, certificate_type, status)
      VALUES(p_enrollment_id, v_enrollment.skf_id, v_enrollment.program_id, p_type, 'draft');
  END IF;
  RETURN QUERY SELECT * FROM certificates WHERE enrollment_id = p_enrollment_id;
END $$;
CREATE OR REPLACE FUNCTION reserve_event_certificates(p_event_id text, p_skf_ids text[], p_actor text, p_allocation_approved boolean)
RETURNS SETOF certificates LANGUAGE plpgsql SET search_path=public AS $$
DECLARE ev RECORD; staff RECORD; student text; program_uuid uuid; enrollment_uuid uuid; kind text; existed boolean;
BEGIN
 IF p_allocation_approved IS NOT TRUE THEN RAISE EXCEPTION 'Separate registration allocation approval required'; END IF;
 IF coalesce(cardinality(p_skf_ids),0) < 1 OR cardinality(p_skf_ids)>200 OR
   (SELECT count(DISTINCT upper(btrim(x))) FROM unnest(p_skf_ids) x) <> cardinality(p_skf_ids) THEN
   RAISE EXCEPTION 'Select 1 to 200 distinct authorized roster identities';
 END IF;
 SELECT * INTO STRICT ev FROM events WHERE id=p_event_id FOR SHARE;
 SELECT * INTO STRICT staff FROM staff_accounts WHERE id::text=p_actor AND is_active=true;
 IF staff.role NOT IN ('admin','instructor') OR coalesce(btrim(staff.branch_scope),'')='' OR
   (lower(staff.branch_scope) NOT IN ('all','global','both') AND
    certificate_branch_key(staff.branch_scope) <> certificate_branch_key(ev.hosting_branch)) THEN
   RAISE EXCEPTION 'Authorized examination branch scope required';
 END IF;
 -- Validate every candidate before any allocation. No implicit six-person
 -- black-belt roster, date, pass, target grade, or consent is manufactured.
 FOR student IN SELECT upper(btrim(x)) FROM unnest(p_skf_ids) x ORDER BY 1 LOOP
   IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(coalesce(ev.participants,'[]'::jsonb)) participant
     WHERE upper(btrim(participant->>'skfId'))=student
       AND coalesce(participant->>'registrationStatus','') <> 'withdrawn'
       AND coalesce(participant->>'registrationWithdrawn','false') <> 'true'
       AND coalesce(participant->>'withdrawn','false') <> 'true') THEN RAISE EXCEPTION 'Candidate is not on authorized examination roster'; END IF;
   PERFORM assert_certificate_staff(p_actor,student);
 END LOOP;
 INSERT INTO programs(name,type,branch,source_event_id,has_belt_subtypes,is_active)
 VALUES(ev.name,'belt_exam',ev.hosting_branch,p_event_id,true,true)
 ON CONFLICT(source_event_id) WHERE source_event_id IS NOT NULL DO NOTHING;
 SELECT id INTO STRICT program_uuid FROM programs WHERE source_event_id=p_event_id;
 kind := CASE certificate_category_for_program(program_uuid) WHEN 'D' THEN 'black_belt_exam' ELSE 'belt_exam' END;
 PERFORM set_config('skf.certificate_actor',p_actor,true);
 FOR student IN SELECT upper(btrim(x)) FROM unnest(p_skf_ids) x ORDER BY 1 LOOP
   INSERT INTO enrollments(skf_id,program_id,status,certificate_unlocked)
     VALUES(student,program_uuid,'enrolled',false) ON CONFLICT(program_id,skf_id) DO NOTHING;
   SELECT id INTO STRICT enrollment_uuid FROM enrollments WHERE program_id=program_uuid AND skf_id=student FOR UPDATE;
   SELECT EXISTS(SELECT 1 FROM certificates WHERE enrollment_id=enrollment_uuid) INTO existed;
   RETURN QUERY SELECT * FROM reserve_certificate(enrollment_uuid,kind);
   IF NOT existed THEN INSERT INTO certificate_audit_events(enrollment_id,action,actor,evidence)
    VALUES(enrollment_uuid,'reserved',p_actor,jsonb_build_object('eventId',p_event_id,'allocationApproved',true)); END IF;
 END LOOP;
END $$;
CREATE OR REPLACE FUNCTION issue_certificate(p_enrollment uuid, p_version uuid, p_snapshot jsonb, p_actor text, p_attempt_key text)
RETURNS SETOF certificates LANGUAGE plpgsql SET search_path = public AS $$
DECLARE c certificates%ROWTYPE; e enrollments%ROWTYPE; t certificate_template_versions%ROWTYPE;
 a RECORD; approval RECORD; v_event text; v_name text;
BEGIN
 SELECT * INTO STRICT e FROM enrollments WHERE id=p_enrollment FOR UPDATE;
 SELECT * INTO STRICT c FROM certificates WHERE enrollment_id=p_enrollment FOR UPDATE;
 PERFORM assert_certificate_staff(p_actor,c.skf_id);
 IF c.status IN ('issued','reissued') THEN
   IF c.issued_snapshot = p_snapshot AND c.template_version_id = p_version THEN RETURN NEXT c; RETURN; END IF;
   RAISE EXCEPTION 'Issued evidence cannot be overwritten';
 END IF;
 IF c.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft reservation may be issued'; END IF;
 SELECT * INTO STRICT t FROM certificate_template_versions WHERE id=p_version FOR SHARE;
 IF t.state IS DISTINCT FROM 'approved' OR t.config->>'purpose' IS DISTINCT FROM 'official' THEN RAISE EXCEPTION 'Approved official template required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM certificate_template_assignments x WHERE x.program_id=e.program_id
    AND x.belt_level=p_snapshot->>'qualification' AND x.template_version_id=t.id AND x.template_id=t.family_id) THEN
   RAISE EXCEPTION 'Exact approved template assignment required';
 END IF;
 IF (t.config->'qualificationKeys' ? (p_snapshot->>'qualification')) IS NOT TRUE THEN RAISE EXCEPTION 'Template qualification mismatch'; END IF;
 SELECT source_event_id INTO v_event FROM programs WHERE id=e.program_id;
 SELECT * INTO STRICT a FROM grading_attempts WHERE attempt_key=p_attempt_key FOR UPDATE;
 PERFORM 1 FROM grading_promotion_approvals WHERE attempt_key=p_attempt_key FOR SHARE;
 SELECT * INTO approval FROM valid_grading_promotion_approval(p_attempt_key);
 IF a.skf_id <> c.skf_id OR a.event_id IS DISTINCT FROM v_event OR a.result_status <> 'pass'
   OR a.applied_to_qualification IS NOT TRUE OR a.needs_review IS TRUE
   OR approval.approved IS NOT TRUE OR approval.proposed_belt IS DISTINCT FROM a.awarded_belt
   OR a.awarded_belt IS DISTINCT FROM p_snapshot->>'qualification' THEN
   RAISE EXCEPTION 'Current approved applied qualification for this exact examination required';
 END IF;
 IF c.certificate_type='black_belt_exam' AND (coalesce(p_snapshot->>'danGrade','') = ''
    OR lower(a.awarded_belt) = 'black' OR p_snapshot->>'danGrade' IS DISTINCT FROM a.awarded_belt) THEN
   RAISE EXCEPTION 'Explicit authoritative Dan grade required';
 END IF;
 SELECT btrim(concat_ws(' ',first_name,last_name)) INTO v_name FROM athletes WHERE skf_id=c.skf_id;
 IF p_snapshot->>'version' IS DISTINCT FROM '2' OR p_snapshot->>'templateVersionId' IS DISTINCT FROM t.id::text
   OR p_snapshot->'template' IS DISTINCT FROM t.config OR p_snapshot->>'rendererVersion' IS DISTINCT FROM 'skf-outline-1'
   OR p_snapshot->>'issuer' IS DISTINCT FROM 'Sports Karate-Do Fitness & Self Defence Association'
   OR p_snapshot->>'verifyUrl' IS DISTINCT FROM 'https://www.skfkarate.org/verify/c/' || c.certificate_number
   OR p_snapshot#>>'{fieldValues,certificate_number}' IS DISTINCT FROM c.certificate_number
   OR p_snapshot#>>'{fieldValues,skf_id}' IS DISTINCT FROM c.skf_id
   OR p_snapshot#>>'{fieldValues,student_name}' IS DISTINCT FROM v_name
   OR p_snapshot#>>'{fieldValues,belt_level}' IS DISTINCT FROM a.awarded_belt
   OR p_snapshot->>'examinationDate' IS DISTINCT FROM a.exam_date::text
   OR p_snapshot#>>'{fieldValues,examination_date}' IS DISTINCT FROM a.exam_date::text
   OR coalesce(p_snapshot->>'issueDate','') !~ '^\d{4}-\d{2}-\d{2}$'
   OR p_snapshot#>>'{fieldValues,issue_date}' IS DISTINCT FROM p_snapshot->>'issueDate'
   OR coalesce(p_snapshot->>'compositionHash','') !~ '^[a-f0-9]{64}$' THEN
   RAISE EXCEPTION 'Frozen certificate identity or evidence mismatch';
 END IF;
 PERFORM set_config('skf.certificate_workflow','authorized',true);
 UPDATE certificates SET status='issued', issued_snapshot=p_snapshot, render_hash=p_snapshot->>'compositionHash',
   template_id=t.family_id, template_version_id=t.id, qualification_attempt_key=p_attempt_key,
   issued_at=(p_snapshot->>'issueDate')::date::timestamptz, published_at=now(), published_by=p_actor
 WHERE enrollment_id=p_enrollment;
 UPDATE enrollments SET certificate_unlocked=true, status='completed', completion_date=a.exam_date,
   belt_level=a.awarded_belt, updated_at=now() WHERE id=p_enrollment;
 INSERT INTO certificate_audit_events(enrollment_id,action,actor,evidence)
 VALUES(p_enrollment,'issued',p_actor,jsonb_build_object('templateVersionId',t.id,'attemptKey',p_attempt_key,'compositionHash',p_snapshot->>'compositionHash'));
 RETURN QUERY SELECT * FROM certificates WHERE enrollment_id=p_enrollment;
END $$;

COMMIT;
