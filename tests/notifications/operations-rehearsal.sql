\set ON_ERROR_STOP on
CREATE TABLE fee_records(id uuid primary key,skf_id text,fee_type text,month text,year integer,amount numeric,status text,source_key text,source_type text,source_id text,source_label text,due_date date,branch_snapshot text);
CREATE TABLE fee_removals(id uuid primary key,removal_code text unique,month text,year integer,title text,description text,scope text,amount numeric,created_by text,deleted_at timestamptz,created_at timestamptz default now(),updated_at timestamptz default now());
CREATE TABLE fee_audit_logs(id uuid default gen_random_uuid(),actor_id text,actor_name text,actor_role text,action text,skf_id text,fee_record_id uuid,before jsonb,after jsonb,metadata jsonb);
CREATE TABLE athletes(id uuid primary key,first_name text,status text,is_public boolean);
CREATE TABLE admission_applications(id uuid primary key,status text,reviewed_by text,reviewed_at timestamptz,updated_at timestamptz,review_note text,approved_skf_id text,final_photo_url text,fee_setup jsonb,duplicate_warnings jsonb);
\ir ../../database/migrations/134_team_treasury.sql
\ir ../../database/migrations/136_admission_claims.sql
\ir ../../database/migrations/134_team_treasury.sql
\ir ../../database/migrations/136_admission_claims.sql
DO $$ DECLARE payload jsonb := '{"skfId":"synthetic","month":"December","year":2026,"amount":500,"title":"Synthetic test","description":"Synthetic test","scope":"Herohalli"}'; first jsonb; repeated jsonb; BEGIN
 first := record_team_treasury('test','Synthetic staff','admin','00000000-0000-0000-0000-000000000001','charge',payload);
 repeated := record_team_treasury('test','Synthetic staff','admin','00000000-0000-0000-0000-000000000001','charge',payload);
 IF first->'entry' <> repeated->'entry' OR (repeated->>'replayed')::boolean <> true OR (SELECT count(*) FROM fee_records)<>1 OR (SELECT count(*) FROM fee_audit_logs)<>1 THEN RAISE EXCEPTION 'Treasury replay was not exactly-once'; END IF;
 BEGIN
 PERFORM record_team_treasury('test','Synthetic staff','admin','00000000-0000-0000-0000-000000000001','charge',payload||'{"amount":600}');
 RAISE EXCEPTION 'Different request payload was accepted';
 EXCEPTION WHEN invalid_parameter_value THEN NULL;
 END;
END $$;
INSERT INTO admission_applications(id,status) VALUES('00000000-0000-0000-0000-000000000002','pending');
DO $$ DECLARE reserved uuid; repeated uuid; result jsonb; BEGIN
 reserved := claim_admission_approval('00000000-0000-0000-0000-000000000002','synthetic-fingerprint','00000000-0000-0000-0000-000000000003');
 BEGIN
 PERFORM claim_admission_approval('00000000-0000-0000-0000-000000000002','synthetic-fingerprint','00000000-0000-0000-0000-000000000004');
 RAISE EXCEPTION 'Concurrent admission lease was accepted';
 EXCEPTION WHEN lock_not_available THEN NULL;
 END;
 PERFORM release_admission_approval('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000003');
 repeated := claim_admission_approval('00000000-0000-0000-0000-000000000002','synthetic-fingerprint','00000000-0000-0000-0000-000000000004');
 IF repeated <> reserved THEN RAISE EXCEPTION 'Admission recovery changed athlete identity'; END IF;
 PERFORM create_claimed_athlete('00000000-0000-0000-0000-000000000002',reserved::text,'{"first_name":"Synthetic test"}');
 IF NOT EXISTS(SELECT 1 FROM athletes WHERE id=reserved AND admission_pending AND status='inactive' AND NOT is_public) THEN RAISE EXCEPTION 'Unfinished admission was publicly active'; END IF;
 result := finish_claimed_admission('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000004','{"approved_skf_id":"SYNTHETIC-TEST"}',false);
 IF result->>'status' <> 'approved' OR NOT EXISTS(SELECT 1 FROM athletes WHERE id=reserved AND NOT admission_pending AND status='active') THEN RAISE EXCEPTION 'Admission finalization failed'; END IF;
END $$;
SELECT 'PASS Treasury exactly-once requests, payload binding, repeat migration, admission lease exclusion, stable recovery identity and private staged activation' AS qualification;
