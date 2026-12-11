-- A recoverable approval claim reserves one athlete identity per application.
create table if not exists public.admission_approval_claims (
  application_id uuid primary key references public.admission_applications(id),
  athlete_id uuid not null unique default gen_random_uuid(),
  fingerprint text not null,
  lease_token uuid,
  lease_until timestamptz
);
alter table public.admission_approval_claims enable row level security;
revoke all on public.admission_approval_claims from public,anon,authenticated;
grant select,insert,update on public.admission_approval_claims to service_role;
create or replace function public.claim_admission_approval(p_application uuid,p_fingerprint text,p_token uuid)
returns uuid language plpgsql security invoker set search_path=public as $$
declare claim public.admission_approval_claims;
begin
  perform 1 from admission_applications where id=p_application and status='pending' for update;
  if not found then raise exception 'Only pending admissions can be approved' using errcode='22023'; end if;
  insert into admission_approval_claims(application_id,fingerprint) values(p_application,p_fingerprint) on conflict do nothing;
  select * into strict claim from admission_approval_claims where application_id=p_application for update;
  if claim.fingerprint <> p_fingerprint then raise exception 'An earlier approval attempt requires recovery before changing its fields' using errcode='22023'; end if;
  if claim.lease_until > now() then raise exception 'Approval is already processing' using errcode='55P03'; end if;
  update admission_approval_claims set lease_token=p_token,lease_until=now()+interval '10 minutes' where application_id=p_application;
  return claim.athlete_id;
end $$;
create or replace function public.release_admission_approval(p_application uuid,p_token uuid)
returns void language sql security invoker set search_path=public as $$
  update admission_approval_claims set lease_token=null,lease_until=null where application_id=p_application and lease_token=p_token;
$$;
-- Reject cannot race an approval that has reserved an athlete identity.
create or replace function public.guard_claimed_admission()
returns trigger language plpgsql security invoker set search_path=public as $$
begin
  if new.status='rejected' and old.status='pending' and exists(select 1 from admission_approval_claims where application_id=old.id) then
    raise exception 'Recover the existing approval attempt before rejecting this application' using errcode='22023';
  end if;
  return new;
end $$;
drop trigger if exists admission_claim_guard on public.admission_applications;
create trigger admission_claim_guard before update of status on admission_applications
  for each row execute function guard_claimed_admission();
revoke all on function public.claim_admission_approval(uuid,text,uuid),public.release_admission_approval(uuid,uuid),public.guard_claimed_admission() from public,anon,authenticated;
grant execute on function public.claim_admission_approval(uuid,text,uuid),public.release_admission_approval(uuid,uuid),public.guard_claimed_admission() to service_role;
alter table public.athletes add column if not exists admission_pending boolean not null default false;
create or replace function public.create_claimed_athlete(p_application uuid,p_id text,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare columns_sql text; record_sql text; result jsonb;
begin
  if not exists(select 1 from admission_approval_claims where application_id=p_application and athlete_id::text=p_id and lease_until>now()) then
    raise exception 'An active admission claim is required' using errcode='22023';
  end if;
  p_payload := p_payload || jsonb_build_object('id',p_id,'status','inactive','is_public',false,'admission_pending',true);
  select string_agg(format('%I',key),','),string_agg(format('r.%I',key),',')
    into columns_sql,record_sql from jsonb_object_keys(p_payload) key
    where exists(select 1 from pg_attribute where attrelid='public.athletes'::regclass and attname=key and attnum>0 and not attisdropped);
  execute format('insert into public.athletes (%s) select %s from jsonb_populate_record(null::public.athletes,$1) r returning to_jsonb(athletes.*)',columns_sql,record_sql)
    using p_payload into result;
  return result;
end $$;
create or replace function public.finish_claimed_admission(p_application uuid,p_token uuid,p_patch jsonb,p_public boolean)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare claim public.admission_approval_claims; result jsonb;
begin
  select * into strict claim from admission_approval_claims where application_id=p_application and lease_token=p_token for update;
  update athletes set admission_pending=false,status='active',is_public=p_public where id::text=claim.athlete_id::text;
  if not found then raise exception 'The reserved student was not created'; end if;
  update admission_applications a set
    status='approved', reviewed_by=p_patch->>'reviewed_by',reviewed_at=now(),updated_at=now(),
    review_note=p_patch->>'review_note', approved_skf_id=p_patch->>'approved_skf_id',
    final_photo_url=p_patch->>'final_photo_url',fee_setup=p_patch->'fee_setup',duplicate_warnings=p_patch->'duplicate_warnings'
    where a.id=p_application and status='pending' returning to_jsonb(a.*) into result;
  if result is null then raise exception 'The application is no longer pending'; end if;
  return result;
end $$;
revoke all on function public.create_claimed_athlete(uuid,text,jsonb),public.finish_claimed_admission(uuid,uuid,jsonb,boolean) from public,anon,authenticated;
grant execute on function public.create_claimed_athlete(uuid,text,jsonb),public.finish_claimed_admission(uuid,uuid,jsonb,boolean) to service_role;
