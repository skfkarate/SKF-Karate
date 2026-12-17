-- 142: final legacy Black Belt contract, NOT an application compatibility shim.
-- Apply ONLY after BOTH applications without bb_* access are deployed and old
-- workers/draining requests are stopped. Owner-approved ID correction FIRST.
-- Snapshot all legacy data privately, then remove only these three exact tables.
-- No fee, payment, receipt, athlete, qualification or certificate is rewritten.
-- Unexpected shapes/owners/triggers/dependencies fail the whole transaction.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $retire$
DECLARE
 core_owner oid; existing_archive oid; spec record; rel oid; actual text[];
 present integer; payload jsonb; n bigint; financial_before jsonb='{}'; financial_after jsonb='{}';
 financial text; signature text; archived boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('SKF:legacy-retirement:142'));
 SELECT relowner INTO STRICT core_owner FROM pg_class WHERE oid='public.athletes'::regclass;
 SELECT count(*) INTO present FROM pg_class WHERE relnamespace='public'::regnamespace
  AND relname IN ('bb_programs','bb_candidates','bb_progress_entries');
 existing_archive:=to_regclass('skf_legacy_archive.blackbelt_retirement_142');
 IF existing_archive IS NOT NULL THEN
  IF (SELECT relowner<>core_owner OR relkind<>'r' FROM pg_class WHERE oid=existing_archive) THEN
   RAISE EXCEPTION '142: unexpected archive ownership/type';
  END IF;
  IF present<>0 THEN RAISE EXCEPTION '142: legacy tables reappeared after archival; manual review required'; END IF;
  EXECUTE $check$SELECT count(*)=3 AND bool_and(source_table IN ('bb_programs','bb_candidates','bb_progress_entries')
   AND jsonb_typeof(rows)='array' AND row_count=jsonb_array_length(rows) AND row_hash=md5(rows::text))
   FROM skf_legacy_archive.blackbelt_retirement_142$check$ INTO archived;
  IF archived IS DISTINCT FROM true THEN RAISE EXCEPTION '142: incomplete/corrupt archive'; END IF;
  RETURN; -- true repeat; do not overwrite preserved evidence
 END IF;
 IF present NOT IN (0,3) THEN RAISE EXCEPTION '142: partial legacy schema; expected all three tables or none'; END IF;
 IF EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='skf_legacy_archive') THEN
  RAISE EXCEPTION '142: pre-existing archive namespace without manifest requires owner review';
 END IF;
 IF present=3 THEN
  LOCK TABLE public.bb_programs,public.bb_candidates,public.bb_progress_entries IN ACCESS EXCLUSIVE MODE;
  FOR spec IN SELECT * FROM (VALUES
('bb_programs',ARRAY['config:jsonb','created_at:timestamp with time zone','exam_components:jsonb','exam_date:date','id:uuid','program_end:date','program_start:date','slug:text','status:text','tagline:text','title:text','updated_at:timestamp with time zone','wkf_documents:jsonb']::text[]),
('bb_candidates',ARRAY['bunkai_group:text','bunkai_status:text','created_at:timestamp with time zone','display_code:text','display_name:text','enrolled_student_date:date','enrolled_student_name:text','exam_component_scores:jsonb','exam_result:text','exam_score:numeric','first_aid_cert_date:date','first_aid_status:text','fitness_baseline_data:jsonb','fitness_baseline_done:boolean','fitness_improved:boolean','fitness_retest_data:jsonb','fitness_retest_done:boolean','id:uuid','instructor_notes:text','marketing_status:text','mock_exam_done:boolean','photo_url:text','program_id:uuid','readiness:text','self_defense_day:text','self_defense_months:jsonb','skf_id:text','sort_order:integer','teaching_status:text','tournament_kata_date:date','tournament_kata_event:text','tournament_kata_status:text','tournament_kumite_date:date','tournament_kumite_event:text','tournament_kumite_status:text','updated_at:timestamp with time zone','video_count:integer','video_target:integer','weapon_group:text','weapon_status:text','wkf_kata_status:text','wkf_kumite_status:text','wkf_referee_status:text']::text[]),
('bb_progress_entries',ARRAY['candidate_id:uuid','created_at:timestamp with time zone','description:text','entry_date:date','entry_type:text','id:uuid','is_private:boolean','metadata:jsonb','month_number:integer','title:text']::text[])
  ) s(name,columns) LOOP
   rel:=to_regclass('public.'||spec.name);
   IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=rel AND relowner=core_owner AND relkind='r' AND NOT relispartition) OR
      EXISTS(SELECT 1 FROM pg_inherits WHERE inhrelid=rel OR inhparent=rel) THEN
    RAISE EXCEPTION '142: unexpected ownership/table kind for %',spec.name;
   END IF;
   SELECT array_agg(attname||':'||format_type(atttypid,atttypmod) ORDER BY attname COLLATE "C") INTO actual
    FROM pg_attribute WHERE attrelid=rel AND attnum>0 AND NOT attisdropped;
   -- Owner preflight captured 2026-12-15: production also carries this exact
   -- integer extension. Accept the original 018 shape or that reviewed shape;
   -- the complete JSON snapshot below retains teaching_hours and its values.
   IF actual IS DISTINCT FROM spec.columns AND NOT
      (spec.name='bb_candidates' AND array_remove(actual,'teaching_hours:integer')=spec.columns) THEN
    RAISE EXCEPTION '142: unexpected column signature for %',spec.name;
   END IF;
   IF EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_proc f ON f.oid=t.tgfoid
    WHERE t.tgrelid=rel AND NOT t.tgisinternal AND NOT
      (t.tgname='set_'||spec.name||'_updated_at' AND f.pronamespace='public'::regnamespace
       AND f.proname IN ('touch_updated_at','update_updated_at_column') AND t.tgtype=19)) THEN
    RAISE EXCEPTION '142: unexpected user trigger on %',spec.name;
   END IF;
  END LOOP;
  -- Text-body SQL/PLpgSQL references do not always have catalog dependencies.
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
    WHERE ns.nspname NOT IN ('pg_catalog','information_schema') AND ns.nspname !~ '^pg_toast'
     AND p.prokind IN ('f','p') AND p.prosrc ~ '\mbb_(programs|candidates|progress_entries)\M') THEN
   RAISE EXCEPTION '142: function/procedure still references legacy tables; inspect preflight';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_constraint WHERE contype='f'
    AND confrelid IN ('public.bb_programs'::regclass,'public.bb_candidates'::regclass,'public.bb_progress_entries'::regclass)
    AND conrelid NOT IN ('public.bb_programs'::regclass,'public.bb_candidates'::regclass,'public.bb_progress_entries'::regclass)) THEN
   RAISE EXCEPTION '142: external foreign key references legacy data';
  END IF;
 END IF;
 -- Financial fingerprints checked under write-blocking locks; no financial DML.
 FOREACH financial IN ARRAY ARRAY['fee_records','fee_receipts','fee_payment_proofs','fee_credits'] LOOP
  IF to_regclass('public.'||financial) IS NOT NULL THEN
   EXECUTE format('LOCK TABLE public.%I IN SHARE MODE',financial);
   EXECUTE format($fingerprint$SELECT jsonb_build_object('count',count(*),'hash',md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),''))) FROM public.%I t$fingerprint$,financial) INTO payload;
   financial_before:=financial_before||jsonb_build_object(financial,payload);
  END IF;
 END LOOP;
 EXECUTE format('CREATE SCHEMA skf_legacy_archive AUTHORIZATION %I',pg_get_userbyid(core_owner));
 CREATE TABLE skf_legacy_archive.blackbelt_retirement_142(
  source_table text PRIMARY KEY CHECK(source_table IN ('bb_programs','bb_candidates','bb_progress_entries')),
  source_oid oid, row_count bigint NOT NULL, rows jsonb NOT NULL CHECK(jsonb_typeof(rows)='array'),
  row_hash text NOT NULL, archived_at timestamptz NOT NULL DEFAULT now(),
  financial_baseline jsonb NOT NULL
 );
 EXECUTE format('ALTER TABLE skf_legacy_archive.blackbelt_retirement_142 OWNER TO %I',pg_get_userbyid(core_owner));
 ALTER TABLE skf_legacy_archive.blackbelt_retirement_142 ENABLE ROW LEVEL SECURITY;
 REVOKE ALL ON SCHEMA skf_legacy_archive FROM PUBLIC;
 REVOKE ALL ON skf_legacy_archive.blackbelt_retirement_142 FROM PUBLIC;
 FOREACH financial IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=financial) THEN
   EXECUTE format('REVOKE ALL ON SCHEMA skf_legacy_archive FROM %I',financial);
   EXECUTE format('REVOKE ALL ON skf_legacy_archive.blackbelt_retirement_142 FROM %I',financial);
  END IF;
 END LOOP;
 FOREACH financial IN ARRAY ARRAY['bb_programs','bb_candidates','bb_progress_entries'] LOOP
  rel:=to_regclass('public.'||financial);
  IF rel IS NULL THEN payload:='[]';n:=0;
  ELSE
   EXECUTE format('SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY id),''[]''::jsonb),count(*) FROM public.%I t',financial) INTO payload,n;
  END IF;
  INSERT INTO skf_legacy_archive.blackbelt_retirement_142(source_table,source_oid,row_count,rows,row_hash,financial_baseline)
   VALUES(financial,rel,n,payload,md5(payload::text),financial_before);
 END LOOP;
 IF present=3 THEN
  -- RESTRICT is deliberate: catalog-tracked views, functions, and other unknown
  -- dependencies abort and roll back the archive as well as all removals.
  DROP TABLE public.bb_progress_entries,public.bb_candidates,public.bb_programs RESTRICT;
 END IF;
 FOREACH financial IN ARRAY ARRAY['fee_records','fee_receipts','fee_payment_proofs','fee_credits'] LOOP
  IF to_regclass('public.'||financial) IS NOT NULL THEN
   EXECUTE format($fingerprint$SELECT jsonb_build_object('count',count(*),'hash',md5(coalesce(string_agg(md5(to_jsonb(t)::text),'' ORDER BY md5(to_jsonb(t)::text)),''))) FROM public.%I t$fingerprint$,financial) INTO payload;
   financial_after:=financial_after||jsonb_build_object(financial,payload);
  END IF;
 END LOOP;
 IF financial_before IS DISTINCT FROM financial_after THEN RAISE EXCEPTION '142: financial preservation check failed'; END IF;
END;
$retire$;
COMMIT;
