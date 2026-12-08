-- Team recruit pushes (new application -> owner, decision -> applicant). Worker-only data; browser access is via preferences only.
-- No names, messages or contacts of applicants are returned by any function here.
begin;

alter table public.user_preferences
  add column if not exists notify_team_activity boolean not null default true;

-- team_decide already records decided_at. Reapplication reuses the original row and created_at,
-- so preserve that public creation time and track the latest submission separately.
alter table public.team_applications add column if not exists submitted_at timestamptz;
update public.team_applications set submitted_at = created_at where submitted_at is null;
alter table public.team_applications alter column submitted_at set default statement_timestamp();
alter table public.team_applications alter column submitted_at set not null;
create or replace function public.team_application_submission_time()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'pending' and old.status <> 'pending' then
    new.submitted_at := statement_timestamp();
  end if;
  return new;
end $$;
drop trigger if exists team_application_submission_time on public.team_applications;
create trigger team_application_submission_time before update of status on public.team_applications
  for each row execute function public.team_application_submission_time();
revoke all on function public.team_application_submission_time() from public, anon, authenticated, service_role;

do $$
begin
  -- 처음 적용할 때만: 이미 있던 신청·결정은 새 알림이 아니므로 처리 끝으로 채운다.
  if to_regclass('public.team_activity_push_history') is null then
    create table public.team_activity_push_history (
      subscription_id uuid not null,
      user_id uuid not null,
      application_id uuid not null references public.team_applications(id) on delete cascade,
      event_kind text not null check (event_kind in ('application', 'approved', 'rejected')),
      event_at timestamptz not null,
      claim_token uuid not null,
      status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
      attempt_count integer not null default 1 check (attempt_count between 1 and 3),
      updated_at timestamptz not null default statement_timestamp(),
      primary key (subscription_id, application_id, event_kind, event_at),
      foreign key (subscription_id, user_id) references public.user_push_subscriptions(id, user_id) on delete cascade
    );
    insert into public.team_activity_push_history
      (subscription_id, user_id, application_id, event_kind, event_at, claim_token, status)
    select d.id, p.owner_id, a.id, 'application', a.submitted_at, gen_random_uuid(), 'sent'
    from public.team_applications a
    join public.team_posts p on p.id = a.post_id
    join public.user_push_subscriptions d on d.user_id = p.owner_id
    where a.applicant_id <> p.owner_id
    on conflict do nothing;
    insert into public.team_activity_push_history
      (subscription_id, user_id, application_id, event_kind, event_at, claim_token, status)
    select d.id, a.applicant_id, a.id, a.status, a.decided_at, gen_random_uuid(), 'sent'
    from public.team_applications a
    join public.user_push_subscriptions d on d.user_id = a.applicant_id
    where a.status in ('approved', 'rejected') and a.decided_at is not null
    on conflict do nothing;
  end if;
end $$;

create table if not exists public.team_activity_push_history (
  subscription_id uuid not null,
  user_id uuid not null,
  application_id uuid not null references public.team_applications(id) on delete cascade,
  event_kind text not null check (event_kind in ('application', 'approved', 'rejected')),
  event_at timestamptz not null,
  claim_token uuid not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempt_count integer not null default 1 check (attempt_count between 1 and 3),
  updated_at timestamptz not null default statement_timestamp(),
  primary key (subscription_id, application_id, event_kind, event_at),
  foreign key (subscription_id, user_id) references public.user_push_subscriptions(id, user_id) on delete cascade
);
create index if not exists team_activity_push_history_claim_idx on public.team_activity_push_history(claim_token);
alter table public.team_activity_push_history enable row level security;
revoke all on public.team_activity_push_history from public, anon, authenticated, service_role;

-- Shared eligibility for listing and claiming. Returns recipient-side data only (no applicant identity).
create or replace function public.team_activity_push_ready(p_now timestamptz default statement_timestamp())
returns table (
  event_kind text, user_id uuid, subscription_id uuid, post_id uuid, application_id uuid, event_at timestamptz,
  notice_id text, title text, endpoint text, p256dh text, auth_secret text
) language sql stable security definer set search_path = '' as $$
  select 'application'::text, p.owner_id, d.id, p.id, a.id, a.submitted_at, n.id, n.title, d.endpoint, d.p256dh, d.auth_secret
  from public.team_applications a
  join public.team_posts p on p.id = a.post_id
  join public.platform_notices n on n.id = p.notice_id
  join public.user_push_subscriptions d on d.user_id = p.owner_id
  left join public.user_preferences pref on pref.user_id = p.owner_id
  left join public.team_activity_push_history h on h.subscription_id = d.id and h.application_id = a.id
    and h.event_kind = 'application' and h.event_at = a.submitted_at
  where a.status = 'pending' and p.deleted_at is null and p.hidden_at is null
    and a.applicant_id <> p.owner_id
    and not public.team_blocked(p.owner_id, a.applicant_id)
    and a.submitted_at >= p_now - interval '24 hours' and a.submitted_at <= p_now
    and a.submitted_at >= d.created_at
    and coalesce(pref.notify_team_activity, true)
    and not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
    and (h.application_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
      and h.updated_at < statement_timestamp() - interval '30 minutes'))
  union all
  select a.status, a.applicant_id, d.id, p.id, a.id, a.decided_at, n.id, n.title, d.endpoint, d.p256dh, d.auth_secret
  from public.team_applications a
  join public.team_posts p on p.id = a.post_id
  join public.platform_notices n on n.id = p.notice_id
  join public.user_push_subscriptions d on d.user_id = a.applicant_id
  left join public.user_preferences pref on pref.user_id = a.applicant_id
  left join public.team_activity_push_history h on h.subscription_id = d.id and h.application_id = a.id
    and h.event_kind = a.status and h.event_at = a.decided_at
  where a.status in ('approved', 'rejected') and a.decided_at is not null
    and p.deleted_at is null and p.hidden_at is null
    and a.applicant_id <> p.owner_id
    and not public.team_blocked(p.owner_id, a.applicant_id)
    and a.decided_at >= p_now - interval '24 hours' and a.decided_at <= p_now
    and a.decided_at >= d.created_at
    and coalesce(pref.notify_team_activity, true)
    and not public.push_quiet_now(pref.quiet_start, pref.quiet_end, p_now)
    and (h.application_id is null or (h.status in ('pending', 'failed') and h.attempt_count < 3
      and h.updated_at < statement_timestamp() - interval '30 minutes'));
$$;

create or replace function public.list_team_activity_push_candidates(
  p_limit integer default 20, p_now timestamptz default statement_timestamp()
) returns table (event_kind text, user_id uuid, subscription_id uuid, post_id uuid, event_count integer)
language sql stable security definer set search_path = '' as $$
  select r.event_kind, r.user_id, r.subscription_id, r.post_id, count(*)::integer
  from public.team_activity_push_ready(p_now) r
  group by r.event_kind, r.user_id, r.subscription_id, r.post_id
  order by r.post_id, r.subscription_id, r.event_kind
  limit least(greatest(coalesce(p_limit, 20), 1), 100);
$$;

create or replace function public.claim_team_activity_push(
  p_user_id uuid, p_subscription_id uuid, p_post_id uuid, p_event_kind text,
  p_now timestamptz default statement_timestamp()
) returns jsonb language sql volatile security definer set search_path = '' as $$
  with candidate as materialized (
    select r.* from public.team_activity_push_ready(p_now) r
    where r.user_id = p_user_id and r.subscription_id = p_subscription_id
      and r.event_kind = p_event_kind and r.post_id = p_post_id
  ), token as materialized (
    select gen_random_uuid() as id
  ), claimed as (
    insert into public.team_activity_push_history as h
      (user_id, subscription_id, application_id, event_kind, event_at, claim_token, updated_at)
    select c.user_id, c.subscription_id, c.application_id, c.event_kind, c.event_at, t.id, statement_timestamp()
    from candidate c cross join token t
    order by c.application_id
    on conflict (subscription_id, application_id, event_kind, event_at) do update
      set status = 'pending', attempt_count = h.attempt_count + 1,
          claim_token = excluded.claim_token, updated_at = statement_timestamp()
      where h.user_id = excluded.user_id and h.status in ('pending', 'failed') and h.attempt_count < 3
        and h.updated_at < statement_timestamp() - interval '30 minutes'
    returning h.application_id, h.event_kind, h.event_at, h.claim_token
  )
  select jsonb_build_object(
    'claim_token', claimed.claim_token, 'event_kind', c.event_kind, 'user_id', c.user_id,
    'subscription_id', c.subscription_id, 'post_id', c.post_id, 'notice_id', c.notice_id,
    'title', c.title,
    'endpoint', c.endpoint, 'p256dh', c.p256dh, 'auth_secret', c.auth_secret,
    'event_count', count(*)::integer
  )
  from candidate c join claimed on claimed.application_id = c.application_id
    and claimed.event_kind = c.event_kind and claimed.event_at = c.event_at
  group by claimed.claim_token, c.event_kind, c.user_id, c.subscription_id, c.post_id, c.notice_id, c.title,
           c.endpoint, c.p256dh, c.auth_secret;
$$;

create or replace function public.mark_team_activity_push(p_claim_token uuid, p_status text)
returns void language sql volatile security definer set search_path = '' as $$
  update public.team_activity_push_history set status = p_status, updated_at = statement_timestamp()
  where claim_token = p_claim_token and status = 'pending' and p_status in ('sent', 'failed');
$$;

revoke all on function public.team_activity_push_ready(timestamptz),
  public.list_team_activity_push_candidates(integer, timestamptz),
  public.claim_team_activity_push(uuid, uuid, uuid, text, timestamptz),
  public.mark_team_activity_push(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.team_activity_push_ready(timestamptz),
  public.list_team_activity_push_candidates(integer, timestamptz),
  public.claim_team_activity_push(uuid, uuid, uuid, text, timestamptz),
  public.mark_team_activity_push(uuid, text) to service_role;

do $$
declare f regprocedure;
begin
  foreach f in array array[
    'public.team_activity_push_ready(timestamptz)'::regprocedure,
    'public.list_team_activity_push_candidates(integer,timestamptz)'::regprocedure,
    'public.claim_team_activity_push(uuid,uuid,uuid,text,timestamptz)'::regprocedure,
    'public.mark_team_activity_push(uuid,text)'::regprocedure
  ] loop
    if has_function_privilege('anon', f, 'EXECUTE')
       or has_function_privilege('authenticated', f, 'EXECUTE')
       or not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'team activity push function privileges are unsafe: %', f;
    end if;
  end loop;
end $$;

commit;
