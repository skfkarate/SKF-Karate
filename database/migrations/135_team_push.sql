alter table public.push_subscriptions add column if not exists team_preferences jsonb;
-- Null preferences are legacy subscriptions. Explicit enrollment enables this rollout.
create table if not exists public.team_push_deliveries (
  subscription_id uuid not null references public.push_subscriptions(id) on delete cascade,
  staff_id text not null, event_key text not null, created_at timestamptz not null default now(),
  primary key(subscription_id,staff_id,event_key)
);
alter table public.team_push_deliveries enable row level security;
revoke all on public.team_push_deliveries from public, anon, authenticated;
grant select, insert, delete on public.team_push_deliveries to service_role;
create or replace function public.register_team_device(p_staff text,p_subscription jsonb,p_preferences jsonb)
returns void language sql security invoker set search_path=public as $$
  insert into public.push_subscriptions(endpoint,subscription,staff_id,skf_id,audience,team_preferences,last_seen_at)
  values(p_subscription->>'endpoint',p_subscription,p_staff,'feetrack:'||p_staff,'feetrack_staff',p_preferences,now())
  on conflict (endpoint) where endpoint is not null do update set
    staff_id=excluded.staff_id, skf_id=excluded.skf_id, audience=excluded.audience,
    subscription=excluded.subscription, team_preferences=excluded.team_preferences, last_seen_at=now(),updated_at=now()
  where push_subscriptions.audience='feetrack_staff';
$$;
revoke all on function public.register_team_device(text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.register_team_device(text,jsonb,jsonb) to service_role;
-- Reading a notice is separate from resolving its underlying operational task.
create table if not exists public.team_notice_reads (
  staff_id text not null, notice_key text not null, read_at timestamptz not null default now(),
  primary key(staff_id,notice_key)
);
alter table public.team_notice_reads enable row level security;
revoke all on public.team_notice_reads from public,anon,authenticated;
grant select,insert,update on public.team_notice_reads to service_role;
