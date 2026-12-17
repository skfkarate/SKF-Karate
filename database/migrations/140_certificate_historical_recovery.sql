-- SKF-CERTIFICATE-FINAL-01 RC02: historical digital recovery only.
-- PREPARED ONLY. This never changes a registration number, issued date,
-- awarded grade, recipient, status, examination date or the original issued
-- snapshot. It attaches reviewed composition evidence beside the historical
-- record so a legacy snapshot can never be silently replaced.
BEGIN;

-- `issued_snapshot` remains the evidence that existed at issuance. Recovery
-- writes these separate columns only. Keeping both values also lets the
-- renderer and public registry choose the original evidence first and fall
-- back to reconstruction only when the original snapshot cannot render.
ALTER TABLE certificates
  ADD COLUMN IF NOT EXISTS reconstruction_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS reconstruction_hash text,
  ADD COLUMN IF NOT EXISTS reconstruction_at timestamptz;

CREATE OR REPLACE FUNCTION reconstruct_historical_certificate(
  p_enrollment uuid,
  p_version uuid,
  p_snapshot jsonb,
  p_actor text,
  p_reason text
) RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  c certificates%ROWTYPE;
  e enrollments%ROWTYPE;
  t certificate_template_versions%ROWTYPE;
  v_name text;
  v_event text;
  v_original_name text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('skf.certificate.lifecycle'));
  SELECT * INTO STRICT c FROM certificates WHERE enrollment_id = p_enrollment FOR UPDATE;
  PERFORM assert_certificate_staff(p_actor, c.skf_id);

  IF c.status NOT IN ('issued', 'reissued') THEN
    RAISE EXCEPTION 'Historical recovery requires an already-issued registration';
  END IF;
  IF c.reconstruction_snapshot IS NOT NULL THEN
    RAISE EXCEPTION 'Digital reconstruction evidence already exists; use an audited correction workflow';
  END IF;
  -- A complete frozen composition is already digital evidence. A legacy v1
  -- snapshot, an empty snapshot, a missing render hash or a missing template
  -- link is exactly the historical state this RPC exists to repair.
  IF c.issued_snapshot IS NOT NULL
     AND c.issued_snapshot->>'version' = '2'
     AND coalesce(c.issued_snapshot->>'compositionHash', '') <> ''
     AND c.render_hash IS NOT NULL THEN
    RAISE EXCEPTION 'Digital evidence already exists; use an audited correction workflow';
  END IF;
  IF length(btrim(coalesce(p_reason, ''))) < 10 THEN
    RAISE EXCEPTION 'Audited reconstruction reason required';
  END IF;

  SELECT * INTO STRICT t FROM certificate_template_versions WHERE id = p_version FOR SHARE;
  IF t.state IS DISTINCT FROM 'approved' OR t.config->>'purpose' IS DISTINCT FROM 'official' THEN
    RAISE EXCEPTION 'Approved official template required';
  END IF;
  IF t.family_id::text IS DISTINCT FROM p_snapshot->'template'->>'familyId'
     OR coalesce((p_snapshot->>'templateVersionId'), '') IS DISTINCT FROM t.id::text
     OR p_snapshot->'template' IS DISTINCT FROM t.config
     OR p_snapshot->>'rendererVersion' IS DISTINCT FROM 'skf-outline-1' THEN
    RAISE EXCEPTION 'Frozen template evidence mismatch';
  END IF;

  SELECT * INTO STRICT e FROM enrollments WHERE id = p_enrollment FOR SHARE;
  SELECT source_event_id INTO v_event FROM programs WHERE id = c.program_id;
  IF e.skf_id IS DISTINCT FROM c.skf_id OR e.program_id IS DISTINCT FROM c.program_id
     OR e.belt_level IS NULL OR e.completion_date IS NULL
     OR e.belt_level IS DISTINCT FROM p_snapshot->>'qualification'
     OR e.completion_date::text IS DISTINCT FROM p_snapshot->>'examinationDate'
     OR p_snapshot#>>'{fieldValues,belt_level}' IS DISTINCT FROM e.belt_level
     OR p_snapshot#>>'{fieldValues,examination_date}' IS DISTINCT FROM e.completion_date::text THEN
    RAISE EXCEPTION 'Original awarded grade and examination date evidence mismatch';
  END IF;
  IF NOT (t.config->'qualificationKeys' ? (p_snapshot->>'qualification')) THEN
    RAISE EXCEPTION 'Template qualification mismatch';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM certificate_template_assignments a
    WHERE a.program_id = c.program_id
      AND a.belt_level = p_snapshot->>'qualification'
      AND a.template_id = t.family_id
      AND a.template_version_id = t.id
  ) THEN
    RAISE EXCEPTION 'Exact approved template assignment for the original grade required';
  END IF;

  SELECT btrim(concat_ws(' ', first_name, last_name)) INTO v_name FROM athletes WHERE skf_id = c.skf_id;

  -- Preserve the historical recipient and reject a repair that quietly swaps
  -- the person. A legacy snapshot name, when present, is authoritative. Only
  -- a snapshot with no name falls back to the current athlete record.
  v_original_name := nullif(btrim(c.issued_snapshot#>>'{fieldValues,student_name}'), '');
  IF v_original_name IS NOT NULL THEN
    IF p_snapshot#>>'{fieldValues,student_name}' IS DISTINCT FROM v_original_name THEN
      RAISE EXCEPTION 'Original recipient evidence mismatch';
    END IF;
  ELSIF p_snapshot#>>'{fieldValues,student_name}' IS DISTINCT FROM v_name THEN
    RAISE EXCEPTION 'Original recipient evidence mismatch';
  END IF;

  -- A legacy snapshot is preserved byte-for-byte. Validate only the identity
  -- fields it actually carries; historical records often have a partial shape.
  IF c.issued_snapshot IS NOT NULL AND c.issued_snapshot <> '{}'::jsonb THEN
    IF c.issued_snapshot#>>'{fieldValues,certificate_number}' IS NOT NULL
       AND c.issued_snapshot#>>'{fieldValues,certificate_number}' IS DISTINCT FROM c.certificate_number THEN
      RAISE EXCEPTION 'Original snapshot registration number mismatch';
    END IF;
    IF c.issued_snapshot#>>'{fieldValues,skf_id}' IS NOT NULL
       AND c.issued_snapshot#>>'{fieldValues,skf_id}' IS DISTINCT FROM c.skf_id THEN
      RAISE EXCEPTION 'Original snapshot recipient identity mismatch';
    END IF;
    IF c.issued_snapshot#>>'{fieldValues,belt_level}' IS NOT NULL
       AND c.issued_snapshot#>>'{fieldValues,belt_level}' IS DISTINCT FROM e.belt_level THEN
      RAISE EXCEPTION 'Original snapshot awarded grade mismatch';
    END IF;
    IF c.issued_snapshot->>'qualification' IS NOT NULL
       AND c.issued_snapshot->>'qualification' IS DISTINCT FROM e.belt_level THEN
      RAISE EXCEPTION 'Original snapshot awarded grade mismatch';
    END IF;
    IF c.issued_snapshot#>>'{fieldValues,issue_date}' IS NOT NULL
       AND c.issued_snapshot#>>'{fieldValues,issue_date}' IS DISTINCT FROM c.issued_at::date::text THEN
      RAISE EXCEPTION 'Original snapshot issue date mismatch';
    END IF;
  END IF;

  IF p_snapshot->>'version' IS DISTINCT FROM '2'
     OR p_snapshot#>>'{fieldValues,certificate_number}' IS DISTINCT FROM c.certificate_number
     OR p_snapshot#>>'{fieldValues,skf_id}' IS DISTINCT FROM c.skf_id
     OR p_snapshot#>>'{fieldValues,student_name}' IS DISTINCT FROM coalesce(v_original_name, v_name)
     OR p_snapshot->>'issuer' IS DISTINCT FROM 'Sports Karate-Do Fitness & Self Defence Association'
     OR p_snapshot->>'verifyUrl' IS DISTINCT FROM 'https://www.skfkarate.org/verify/c/' || c.certificate_number
     OR p_snapshot->>'issueDate' IS DISTINCT FROM c.issued_at::date::text
     OR p_snapshot#>>'{fieldValues,issue_date}' IS DISTINCT FROM c.issued_at::date::text
     OR coalesce(p_snapshot->>'compositionHash', '') !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Original registration number, issue date or recipient evidence mismatch';
  END IF;

  -- New columns are not protected identity evidence. The original snapshot,
  -- render hash and template link stay exactly as they were.
  UPDATE certificates
  SET reconstruction_snapshot = p_snapshot,
      reconstruction_hash = p_snapshot->>'compositionHash',
      reconstruction_at = now(),
      published_at = coalesce(published_at, now()),
      published_by = coalesce(published_by, p_actor)
  WHERE enrollment_id = p_enrollment;

  INSERT INTO certificate_audit_events(enrollment_id, action, actor, reason, evidence)
  VALUES (
    p_enrollment,
    'historical_reconstructed',
    p_actor,
    p_reason,
    jsonb_build_object(
      'templateVersionId', t.id,
      'compositionHash', p_snapshot->>'compositionHash',
      'preservedIssuedAt', c.issued_at,
      'preservedCertificateNumber', c.certificate_number,
      'preservedQualification', e.belt_level,
      'preservedIssuedSnapshotVersion', c.issued_snapshot->>'version',
      'preservedIssuedSnapshotSha256', encode(digest(coalesce(c.issued_snapshot::text, ''), 'sha256'), 'hex'),
      'preservedRenderHash', c.render_hash,
      'preservedTemplateVersionId', c.template_version_id,
      'reconstructionHash', p_snapshot->>'compositionHash',
      'eventId', v_event
    )
  );
END $$;

REVOKE ALL ON FUNCTION reconstruct_historical_certificate(uuid, uuid, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reconstruct_historical_certificate(uuid, uuid, jsonb, text, text) TO service_role;
COMMIT;
