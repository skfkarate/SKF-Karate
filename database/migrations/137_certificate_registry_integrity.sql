-- SKF-CERTIFICATE-FINAL-01 / Phase 1. PREPARED ONLY: never apply automatically.
-- Review against a restored database first. No visible numbers are changed.
BEGIN;
LOCK TABLE certificates IN ACCESS EXCLUSIVE MODE;

CREATE TABLE certificate_audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id UUID NOT NULL REFERENCES certificates(enrollment_id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT,
  evidence JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE certificate_audit_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY certificate_audit_service ON certificate_audit_events FOR ALL
  USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');

-- Fail rather than guess at noncanonical identities or ambiguous serials.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM certificates WHERE certificate_number IS NULL
      OR certificate_number !~ '^SKF-C-[0-9]{6,}$') THEN
    RAISE EXCEPTION 'Review noncanonical certificate numbers before migration 137';
  END IF;
END $$;
INSERT INTO certificate_audit_events(enrollment_id, action, actor, evidence)
SELECT enrollment_id, 'serial_reconciled', 'migration:137',
  jsonb_build_object('old_serial', certificate_serial, 'number', certificate_number)
FROM certificates WHERE certificate_serial IS DISTINCT FROM substring(certificate_number FROM 7)::bigint;

-- Remove serial uniqueness only inside the locked transaction to avoid
-- transient collisions when historical serials cross each other.
DROP INDEX IF EXISTS idx_certificates_serial;
UPDATE certificates SET certificate_serial = substring(certificate_number FROM 7)::bigint
WHERE certificate_serial IS DISTINCT FROM substring(certificate_number FROM 7)::bigint;
CREATE UNIQUE INDEX idx_certificates_serial ON certificates(certificate_serial);
DO $$ DECLARE v_max bigint; v_last bigint; BEGIN
  SELECT greatest(coalesce(max(certificate_serial), 10000), 10000) INTO v_max FROM certificates;
  SELECT last_value INTO v_last FROM certificate_registration_seq;
  -- Never rewind, even if a previous reservation rolled back or was deleted.
  PERFORM setval('certificate_registration_seq', greatest(v_max, v_last), true);
END $$;

CREATE OR REPLACE FUNCTION assign_certificate_registration_number()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.certificate_number IS DISTINCT FROM OLD.certificate_number
       OR NEW.certificate_serial IS DISTINCT FROM OLD.certificate_serial
       OR NEW.verification_code IS DISTINCT FROM OLD.verification_code
       OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
       OR NEW.skf_id IS DISTINCT FROM OLD.skf_id
       OR NEW.program_id IS DISTINCT FROM OLD.program_id THEN
      RAISE EXCEPTION 'Certificate registration identity is immutable';
    END IF;
    IF OLD.status IN ('issued', 'reissued', 'revoked', 'void') AND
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
  NEW.certificate_serial := nextval('certificate_registration_seq');
  NEW.certificate_number := 'SKF-C-' || lpad(NEW.certificate_serial::text, greatest(6, length(NEW.certificate_serial::text)), '0');
  NEW.verification_code := encode(gen_random_bytes(16), 'hex');
  RETURN NEW;
END $$;

-- One row lock per enrollment: concurrent and retried reservation requests
-- return the same permanent identity. No result or qualification is created.
CREATE OR REPLACE FUNCTION reserve_certificate(p_enrollment_id uuid, p_type text)
RETURNS SETOF certificates LANGUAGE plpgsql SET search_path = public AS $$
DECLARE v_enrollment enrollments%ROWTYPE;
BEGIN
  SELECT * INTO STRICT v_enrollment FROM enrollments WHERE id = p_enrollment_id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM certificates WHERE enrollment_id = p_enrollment_id) THEN
    INSERT INTO certificates(enrollment_id, skf_id, program_id, certificate_type, status)
      VALUES(p_enrollment_id, v_enrollment.skf_id, v_enrollment.program_id, p_type, 'draft');
  END IF;
  RETURN QUERY SELECT * FROM certificates WHERE enrollment_id = p_enrollment_id;
END $$;
REVOKE ALL ON FUNCTION reserve_certificate(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reserve_certificate(uuid, text) TO service_role;
-- Access goes through server-side authorization and public-safe DTOs only.
REVOKE ALL ON certificates, certificate_templates, enrollments, certificate_audit_events FROM anon, authenticated;
GRANT ALL ON certificates, certificate_templates, enrollments, certificate_audit_events TO service_role;
COMMIT;
