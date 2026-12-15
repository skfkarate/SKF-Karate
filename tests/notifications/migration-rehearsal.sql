\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE TABLE public.push_subscriptions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), skf_id text NOT NULL UNIQUE,
 subscription jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
\ir ../../database/migrations/028_feetrack_staff_push_notifications.sql
\ir ../../database/migrations/135_team_push.sql
\ir ../../database/migrations/135_team_push.sql

DO $$ BEGIN
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.team_notice_reads'::regclass) THEN RAISE EXCEPTION 'Read-state RLS is missing'; END IF;
 IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.team_push_deliveries'::regclass) THEN RAISE EXCEPTION 'Delivery RLS is missing'; END IF;
 IF has_table_privilege('anon','public.team_notice_reads','SELECT') OR has_function_privilege('authenticated','public.register_team_device(text,jsonb,jsonb)','EXECUTE') THEN RAISE EXCEPTION 'Anonymous/authenticated access leaked'; END IF;
 IF NOT has_function_privilege('service_role','public.register_team_device(text,jsonb,jsonb)','EXECUTE') THEN RAISE EXCEPTION 'Service enrollment unavailable'; END IF;
END $$;

INSERT INTO push_subscriptions(skf_id,endpoint,subscription,audience) VALUES('student','https://web.push.apple.com/student','{}','student');
SELECT register_team_device('staff-a','{"endpoint":"https://web.push.apple.com/device","keys":{"auth":"synthetic","p256dh":"synthetic"}}','{"categories":["payments"],"quietStart":22,"quietEnd":7}');
SELECT register_team_device('staff-b','{"endpoint":"https://web.push.apple.com/device","keys":{"auth":"synthetic","p256dh":"synthetic"}}','{"categories":["dues"],"quietStart":22,"quietEnd":7}');
SELECT register_team_device('staff-b','{"endpoint":"https://web.push.apple.com/student"}','{}');
DO $$ BEGIN
 IF (SELECT count(*) FROM push_subscriptions WHERE endpoint='https://web.push.apple.com/device')<>1 OR NOT EXISTS(SELECT 1 FROM push_subscriptions WHERE endpoint='https://web.push.apple.com/device' AND staff_id='staff-b') THEN RAISE EXCEPTION 'Account-bound enrollment failed'; END IF;
 IF NOT EXISTS(SELECT 1 FROM push_subscriptions WHERE endpoint='https://web.push.apple.com/student' AND audience='student' AND staff_id IS NULL) THEN RAISE EXCEPTION 'Student subscription was reassigned'; END IF;
END $$;
INSERT INTO team_notice_reads(staff_id,notice_key) VALUES('staff-a','proof:synthetic'),('staff-b','proof:synthetic');
DO $$ DECLARE device_id uuid; BEGIN
 SELECT id INTO STRICT device_id FROM push_subscriptions WHERE endpoint='https://web.push.apple.com/device';
 INSERT INTO team_push_deliveries(subscription_id,staff_id,event_key) VALUES(device_id,'staff-b','test');
 BEGIN
   INSERT INTO team_push_deliveries(subscription_id,staff_id,event_key) VALUES(device_id,'staff-b','test');
   RAISE EXCEPTION 'Duplicate delivery was accepted';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
 DELETE FROM push_subscriptions WHERE id=device_id;
 IF EXISTS(SELECT 1 FROM team_push_deliveries WHERE subscription_id=device_id) THEN RAISE EXCEPTION 'Expired device deliveries were retained'; END IF;
END $$;
SELECT 'PASS notification schema, migration repeat, account transfer, legacy device protection, read isolation, delivery deduplication, RLS and cascade cleanup' AS qualification;
