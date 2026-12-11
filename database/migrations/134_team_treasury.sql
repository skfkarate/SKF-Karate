-- Keep each staff request, its accounting entry and the audit in one transaction.
create table if not exists public.team_treasury_requests (
  actor_id text not null,
  request_id uuid not null,
  operation text not null,
  payload jsonb not null,
  result jsonb,
  primary key (actor_id, request_id)
);
alter table public.team_treasury_requests enable row level security;
revoke all on public.team_treasury_requests from public, anon, authenticated;
grant select, insert, update on public.team_treasury_requests to service_role;

create or replace function public.record_team_treasury(
  p_actor text, p_name text, p_role text, p_key uuid, p_kind text, p_payload jsonb
) returns jsonb language plpgsql security invoker set search_path = public as $$
declare
  prior public.team_treasury_requests;
  entry jsonb;
  entry_id uuid := gen_random_uuid();
  value numeric := (p_payload->>'amount')::numeric;
  source text := 'manual_' || entry_id::text;
begin
  if p_actor is null or trim(p_actor) = '' or p_kind not in ('charge','out') or
     value is null or value <> trunc(value) or value not between 1 and 1000000 then
    raise exception 'Invalid Treasury request' using errcode='22023';
  end if;
  insert into public.team_treasury_requests(actor_id,request_id,operation,payload)
    values(p_actor,p_key,p_kind,p_payload) on conflict do nothing;
  if not found then
    select * into strict prior from public.team_treasury_requests where actor_id=p_actor and request_id=p_key;
    if prior.operation <> p_kind or prior.payload <> p_payload then
      raise exception 'This request was already used for a different entry' using errcode='22023';
    end if;
    return jsonb_build_object('entry',prior.result,'replayed',true);
  end if;
  if p_kind='charge' then
    insert into public.fee_records as f(id,skf_id,fee_type,month,year,amount,status,source_key,source_type,source_id,source_label,due_date,branch_snapshot)
      values(entry_id,p_payload->>'skfId','other',p_payload->>'month',(p_payload->>'year')::integer,value,'due',
        'manual_fee:'||source,'manual_student_fee',source,p_payload->>'title',(p_payload->>'dueDate')::date,p_payload->>'scope')
      returning to_jsonb(f.*) into entry;
  else
    insert into public.fee_removals as r(id,removal_code,month,year,title,description,scope,amount,created_by)
      values(entry_id,'RMV-'||entry_id,p_payload->>'month',(p_payload->>'year')::integer,p_payload->>'title',
        p_payload->>'description',p_payload->>'scope',value,p_name) returning to_jsonb(r.*) into entry;
  end if;
  insert into public.fee_audit_logs(actor_id,actor_name,actor_role,action,skf_id,fee_record_id,after,metadata)
    values(p_actor,p_name,p_role,case when p_kind='charge' then 'manual_student_fee_created' else 'fee_removal_created' end,
      p_payload->>'skfId',case when p_kind='charge' then entry_id end,entry,jsonb_build_object('requestId',p_key));
  update public.team_treasury_requests set result=entry where actor_id=p_actor and request_id=p_key;
  return jsonb_build_object('entry',entry,'replayed',false);
end $$;
revoke all on function public.record_team_treasury(text,text,text,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.record_team_treasury(text,text,text,uuid,text,jsonb) to service_role;
create or replace function public.void_team_treasury(p_id uuid,p_actor text,p_name text,p_role text,p_reason text)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare before_row public.fee_removals; after_row public.fee_removals;
begin
  select * into strict before_row from public.fee_removals where id=p_id for update;
  if before_row.deleted_at is not null then return to_jsonb(before_row); end if;
  if p_role <> 'admin' and (before_row.created_at < now()-interval '24 hours' or before_row.created_at > now()) then
    raise exception 'Correction window has expired' using errcode='22023';
  end if;
  update public.fee_removals set deleted_at=now(),updated_at=now() where id=p_id returning * into after_row;
  insert into public.fee_audit_logs(actor_id,actor_name,actor_role,action,before,after,metadata)
    values(p_actor,p_name,p_role,'fee_removal_deleted',to_jsonb(before_row),to_jsonb(after_row),
      jsonb_build_object('reason',left(p_reason,500)));
  return to_jsonb(after_row);
end $$;
revoke all on function public.void_team_treasury(uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.void_team_treasury(uuid,text,text,text,text) to service_role;
