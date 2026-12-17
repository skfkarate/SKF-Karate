-- Phase 3. PREPARED ONLY. Reserves identities without creating results/grades.
BEGIN;
CREATE FUNCTION reserve_event_certificates(p_event_id text, p_skf_ids text[], p_actor text, p_allocation_approved boolean)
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
     WHERE upper(btrim(participant->>'skfId'))=student) THEN RAISE EXCEPTION 'Candidate is not on authorized examination roster'; END IF;
   PERFORM assert_certificate_staff(p_actor,student);
 END LOOP;
 kind := CASE WHEN lower(ev.name || ' ' || ev.type) ~ '(black|dan)' THEN 'black_belt_exam' ELSE 'belt_exam' END;
 INSERT INTO programs(name,type,branch,source_event_id,has_belt_subtypes,is_active)
 VALUES(ev.name,'belt_exam',ev.hosting_branch,p_event_id,true,true)
 ON CONFLICT(source_event_id) WHERE source_event_id IS NOT NULL DO NOTHING;
 SELECT id INTO STRICT program_uuid FROM programs WHERE source_event_id=p_event_id;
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
REVOKE ALL ON FUNCTION reserve_event_certificates(text,text[],text,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION reserve_event_certificates(text,text[],text,boolean) TO service_role;
COMMIT;
