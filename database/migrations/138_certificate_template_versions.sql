-- SKF-CERTIFICATE-FINAL-01 Phase 2: immutable versions and explicit issuance.
-- PREPARED ONLY. Requires existing grading authority; changes no qualifications.
BEGIN;
CREATE TABLE certificate_template_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id UUID NOT NULL REFERENCES certificate_templates(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK(version > 0),
  config JSONB NOT NULL CHECK(jsonb_typeof(config) = 'object'),
  state TEXT NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','approved','retired')),
  created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by TEXT, approved_at TIMESTAMPTZ, approval_evidence JSONB,
  retired_at TIMESTAMPTZ,
  UNIQUE(family_id, version),
  CHECK(config->>'familyId' = family_id::text AND (config->>'version')::integer = version),
  CHECK(state = 'draft' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
ALTER TABLE certificate_template_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY template_versions_service ON certificate_template_versions FOR ALL
  USING(auth.role() = 'service_role') WITH CHECK(auth.role() = 'service_role');
CREATE TABLE IF NOT EXISTS certificate_template_assignments (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), program_id UUID NOT NULL REFERENCES programs(id),
 belt_level TEXT NOT NULL, template_id UUID NOT NULL REFERENCES certificate_templates(id),
 created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(), UNIQUE(program_id,belt_level)
);
ALTER TABLE certificate_template_assignments ADD COLUMN template_version_id UUID REFERENCES certificate_template_versions(id) ON DELETE RESTRICT;
ALTER TABLE certificates ADD COLUMN template_version_id UUID REFERENCES certificate_template_versions(id) ON DELETE RESTRICT,
 ADD COLUMN qualification_attempt_key TEXT,
 ADD COLUMN superseded_by UUID REFERENCES certificates(enrollment_id) ON DELETE RESTRICT;
ALTER TABLE certificates DROP CONSTRAINT IF EXISTS certificates_status_check;
ALTER TABLE certificates ADD CONSTRAINT certificates_status_check CHECK(status IN ('draft','issued','reissued','revoked','void','superseded'));

CREATE FUNCTION guard_certificate_template_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Template versions cannot be deleted'; END IF;
 IF OLD.state <> 'draft' AND
   (NEW.config IS DISTINCT FROM OLD.config OR NEW.family_id <> OLD.family_id OR NEW.version <> OLD.version
    OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
    OR NEW.approval_evidence IS DISTINCT FROM OLD.approval_evidence OR NEW.state <> 'retired') THEN
   RAISE EXCEPTION 'Approved template version is immutable';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER certificate_template_version_guard BEFORE UPDATE OR DELETE ON certificate_template_versions FOR EACH ROW EXECUTE FUNCTION guard_certificate_template_version();
CREATE FUNCTION guard_certificate_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Certificate registrations cannot be deleted'; END IF;
 IF (NEW.status IS DISTINCT FROM OLD.status OR NEW.template_version_id IS DISTINCT FROM OLD.template_version_id
   OR NEW.qualification_attempt_key IS DISTINCT FROM OLD.qualification_attempt_key OR NEW.superseded_by IS DISTINCT FROM OLD.superseded_by)
   AND current_setting('skf.certificate_workflow',true) IS DISTINCT FROM 'authorized' THEN
   RAISE EXCEPTION 'Explicit certificate lifecycle workflow required';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER certificate_lifecycle_guard BEFORE UPDATE OR DELETE ON certificates FOR EACH ROW EXECUTE FUNCTION guard_certificate_lifecycle();

-- SQL and application both fail closed on unspecified staff scope.
CREATE FUNCTION certificate_branch_key(p_value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE lower(regexp_replace(btrim(coalesce(p_value,'')), '[^a-zA-Z0-9]+',' ','g'))
  WHEN 'hero' THEN 'herohalli' WHEN 'hero martial arts club' THEN 'herohalli'
  WHEN 'hero martial arts' THEN 'herohalli' WHEN 'mp' THEN 'mp sports club'
  WHEN 'mpsc' THEN 'mp sports club' WHEN 'm p sports club' THEN 'mp sports club'
  ELSE lower(regexp_replace(btrim(coalesce(p_value,'')), '[^a-zA-Z0-9]+',' ','g')) END
$$;
CREATE FUNCTION assert_certificate_staff(p_actor text, p_skf_id text DEFAULT NULL, p_program_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_staff RECORD; v_branch text;
BEGIN
 SELECT * INTO v_staff FROM staff_accounts WHERE id::text = p_actor AND is_active = true;
 IF NOT FOUND OR v_staff.role NOT IN ('admin','instructor') OR btrim(coalesce(v_staff.branch_scope,'')) = '' THEN
   RAISE EXCEPTION 'Authorized certificate staff identity required';
 END IF;
 IF p_skf_id IS NOT NULL THEN SELECT branch_name INTO v_branch FROM athletes WHERE skf_id = p_skf_id;
 ELSE SELECT branch INTO v_branch FROM programs WHERE id = p_program_id; END IF;
 IF lower(v_staff.branch_scope) NOT IN ('all','global','both') AND
   (v_branch IS NULL OR certificate_branch_key(v_branch) <> certificate_branch_key(v_staff.branch_scope)) THEN
   RAISE EXCEPTION 'Certificate outside branch scope';
 END IF;
END $$;

CREATE FUNCTION create_certificate_template_version(p_family uuid, p_config jsonb, p_actor text)
RETURNS SETOF certificate_template_versions LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_program uuid; v_version integer;
BEGIN
 SELECT program_id INTO STRICT v_program FROM certificate_templates WHERE id = p_family FOR UPDATE;
 PERFORM assert_certificate_staff(p_actor, NULL, v_program);
 SELECT coalesce(max(version),0)+1 INTO v_version FROM certificate_template_versions WHERE family_id = p_family;
 IF (p_config->>'version')::integer <> v_version OR p_config->>'familyId' <> p_family::text THEN
   RAISE EXCEPTION 'Template version conflict: reload and create a new version';
 END IF;
 RETURN QUERY INSERT INTO certificate_template_versions(family_id,version,config,created_by)
 VALUES(p_family,v_version,p_config,p_actor) RETURNING *;
END $$;
CREATE FUNCTION approve_certificate_template_version(p_version uuid, p_actor text, p_evidence jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_version certificate_template_versions%ROWTYPE; v_program uuid;
BEGIN
 SELECT * INTO STRICT v_version FROM certificate_template_versions WHERE id=p_version FOR UPDATE;
 SELECT program_id INTO v_program FROM certificate_templates WHERE id=v_version.family_id;
 PERFORM assert_certificate_staff(p_actor,NULL,v_program);
 IF v_version.state <> 'draft' OR coalesce(p_evidence->>'compositionHash','') !~ '^[a-f0-9]{64}$'
    OR coalesce(p_evidence->>'reviewNote','') = '' THEN RAISE EXCEPTION 'Reviewed composition evidence required'; END IF;
 UPDATE certificate_template_versions SET state='approved', approved_by=p_actor, approved_at=now(), approval_evidence=p_evidence WHERE id=p_version;
END $$;

-- Requires existing approved AND applied qualification evidence. It never
-- creates/applies a grading attempt or alters a student's current qualification.
CREATE FUNCTION issue_certificate(p_enrollment uuid, p_version uuid, p_snapshot jsonb, p_actor text, p_attempt_key text)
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
 IF t.state <> 'approved' OR t.config->>'purpose' <> 'official' THEN RAISE EXCEPTION 'Approved official template required'; END IF;
 IF NOT EXISTS(SELECT 1 FROM certificate_template_assignments x WHERE x.program_id=e.program_id
    AND x.belt_level=p_snapshot->>'qualification' AND x.template_version_id=t.id AND x.template_id=t.family_id) THEN
   RAISE EXCEPTION 'Exact approved template assignment required';
 END IF;
 IF NOT (t.config->'qualificationKeys' ? (p_snapshot->>'qualification')) THEN RAISE EXCEPTION 'Template qualification mismatch'; END IF;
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
   OR p_snapshot->'template' IS DISTINCT FROM t.config OR p_snapshot->>'rendererVersion' <> 'skf-outline-1'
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

CREATE FUNCTION change_certificate_status(p_enrollment uuid, p_status text, p_actor text, p_reason text, p_replacement uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE c certificates%ROWTYPE; r certificates%ROWTYPE;
BEGIN
 -- Serialize lifecycle transitions to avoid opposing supersession deadlocks.
 PERFORM pg_advisory_xact_lock(hashtext('skf.certificate.lifecycle'));
 SELECT * INTO STRICT c FROM certificates WHERE enrollment_id=p_enrollment FOR UPDATE;
 PERFORM assert_certificate_staff(p_actor,c.skf_id);
 IF length(btrim(coalesce(p_reason,''))) < 5 THEN RAISE EXCEPTION 'Audited reason required'; END IF;
 IF NOT ((p_status='void' AND c.status='draft') OR (p_status IN ('revoked','superseded') AND c.status IN ('issued','reissued'))) THEN
   RAISE EXCEPTION 'Invalid certificate lifecycle transition';
 END IF;
 IF p_status='superseded' THEN
   SELECT * INTO STRICT r FROM certificates WHERE enrollment_id=p_replacement FOR UPDATE;
   IF r.skf_id<>c.skf_id OR r.status NOT IN ('issued','reissued') OR r.enrollment_id=c.enrollment_id THEN RAISE EXCEPTION 'Issued replacement for same recipient required'; END IF;
 ELSE
   IF p_replacement IS NOT NULL THEN RAISE EXCEPTION 'Unexpected replacement'; END IF;
 END IF;
 PERFORM set_config('skf.certificate_workflow','authorized',true);
 UPDATE certificates SET status=p_status, superseded_by=p_replacement,
   revoked_at=CASE WHEN p_status='revoked' THEN now() ELSE revoked_at END,
   revoked_reason=CASE WHEN p_status='revoked' THEN p_reason ELSE revoked_reason END WHERE enrollment_id=p_enrollment;
 INSERT INTO certificate_audit_events(enrollment_id,action,actor,reason,evidence)
 VALUES(p_enrollment,p_status,p_actor,p_reason,jsonb_build_object('replacement',p_replacement,'previousStatus',c.status));
END $$;

REVOKE ALL ON certificate_template_versions, certificate_template_assignments FROM anon, authenticated;
GRANT ALL ON certificate_template_versions, certificate_template_assignments TO service_role;
REVOKE ALL ON FUNCTION create_certificate_template_version(uuid,jsonb,text), approve_certificate_template_version(uuid,text,jsonb), issue_certificate(uuid,uuid,jsonb,text,text), change_certificate_status(uuid,text,text,text,uuid), assert_certificate_staff(text,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION create_certificate_template_version(uuid,jsonb,text), approve_certificate_template_version(uuid,text,jsonb), issue_certificate(uuid,uuid,jsonb,text,text), change_certificate_status(uuid,text,text,text,uuid), assert_certificate_staff(text,text,uuid) TO service_role;
COMMIT;
