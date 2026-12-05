-- 관리자 화면(별도 사이트)이 쓰는 읽기 함수와 신고 숨김 함수.
-- 관리자는 admin_users 표에 있는 계정뿐이며, 이 표는 service_role만 고친다(이메일 같은 개인 값은 이 파일에 넣지 않는다).
-- 모든 함수는 security definer이고 첫 줄에서 관리자인지 확인한다. 기존 표의 RLS·권한은 바꾸지 않는다.
begin;

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.admin_users enable row level security;
revoke all on public.admin_users from public, anon, authenticated;
grant all on public.admin_users to service_role;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.admin_users where user_id = (select auth.uid()))
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated, service_role;

create or replace function public.admin_require() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.admin_users where user_id = (select auth.uid())) then
    raise exception 'admin_only' using errcode = '42501';
  end if;
end $$;
revoke all on function public.admin_require() from public, anon, authenticated;

-- 사용자별 마지막 사용 시각: 로그인 상태가 갱신된 시각(앱을 연 시각에 가깝다)과 마지막 로그인 중 늦은 것.
-- 세션은 로그아웃하면 지워지므로 마지막 로그인으로 보완한다. refreshed_at은 UTC 기준 timestamp다.
create or replace function public.admin_activity()
returns table (user_id uuid, last_active_at timestamptz)
-- plpgsql: 만들 때 auth.sessions를 확인하지 않아 auth 표가 없는 시험 DB에서도 migration이 적용된다.
language plpgsql stable security definer set search_path = '' as $$
begin
  return query
  select u.id,
         greatest(u.last_sign_in_at, s.at)
  from auth.users u
  left join (
    select ss.user_id as uid, max(greatest(ss.refreshed_at at time zone 'UTC', ss.updated_at, ss.created_at)) as at
    from auth.sessions ss group by ss.user_id
  ) s on s.uid = u.id
  where u.deleted_at is null;
end $$;
revoke all on function public.admin_activity() from public, anon, authenticated;

create or replace function public.admin_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.admin_require();
  with active as (select a.user_id, a.last_active_at as at from public.admin_activity() a)
  select jsonb_build_object(
    'users_total', (select count(*) from auth.users u where u.deleted_at is null),
    'users_new_7d', (select count(*) from auth.users u where u.deleted_at is null and u.created_at > now() - interval '7 days'),
    'active_1d', (select count(*) from active where at > now() - interval '1 day'),
    'active_7d', (select count(*) from active where at > now() - interval '7 days'),
    'active_30d', (select count(*) from active where at > now() - interval '30 days'),
    'onboarded', (select count(*) from public.user_profiles p where p.onboarded_at is not null),
    'push_users', (select count(distinct d.user_id) from public.user_push_subscriptions d),
    'push_devices', (select count(*) from public.user_push_subscriptions),
    'ai_key_users', (select count(distinct k.user_id) from public.user_ai_keys k where k.disabled_at is null),
    'reported_posts', (
      (select count(distinct r.post_id) from public.qe_reports r
         join public.qe_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)
      + (select count(distinct r.post_id) from public.team_reports r
         join public.team_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)),
    'board_requests_open', (select count(*) from public.shared_board_requests b where b.status in ('pending', 'review')),
    'feedback_7d', (select count(*) from public.user_feedback f where f.created_at > now() - interval '7 days')
  ) into result;
  return result;
end $$;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

create or replace function public.admin_list_users(p_query text default '', p_limit integer default 50, p_offset integer default 0)
returns table (
  user_id uuid, email text, name text, created_at timestamptz, last_sign_in_at timestamptz,
  last_active_at timestamptz, onboarded boolean, department text, subscriptions integer,
  devices integer, saved integer, has_ai_key boolean, total bigint
)
language plpgsql stable security definer set search_path = '' as $$
declare q text := nullif(btrim(coalesce(p_query, '')), '');
begin
  perform public.admin_require();
  return query
  with page as (
    select u.id, u.email::text as email,
           coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name') as name,
           u.created_at, u.last_sign_in_at, a.last_active_at,
           count(*) over () as total
    from auth.users u
    join public.admin_activity() a on a.user_id = u.id
    where u.deleted_at is null
      and (q is null
           or strpos(lower(coalesce(u.email, '')), lower(q)) > 0
           or strpos(lower(coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), lower(q)) > 0)
    order by a.last_active_at desc nulls last, u.created_at desc, u.id
    limit least(greatest(coalesce(p_limit, 50), 1), 100)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  -- 구독·기기·저장 수는 이 쪽에 보일 사용자만 센다.
  select e.id, e.email, e.name, e.created_at, e.last_sign_in_at, e.last_active_at,
         (p.onboarded_at is not null),
         p.programs->0->>'department',
         (select count(*)::integer from public.user_source_subscriptions s where s.user_id = e.id),
         (select count(*)::integer from public.user_push_subscriptions d where d.user_id = e.id),
         (select count(*)::integer from public.user_notice_states n where n.user_id = e.id and n.is_saved),
         exists (select 1 from public.user_ai_keys k where k.user_id = e.id and k.disabled_at is null),
         e.total
  from page e
  left join public.user_profiles p on p.user_id = e.id
  order by e.last_active_at desc nulls last, e.created_at desc, e.id;
end $$;
revoke all on function public.admin_list_users(text, integer, integer) from public, anon;
grant execute on function public.admin_list_users(text, integer, integer) to authenticated;

-- 신고가 1건 이상 있거나 숨겨진 글. kind는 moderation_set_hidden과 같은 이름을 쓴다.
create or replace function public.admin_list_reports()
returns table (
  kind text, post_id uuid, body text, notice_title text, reports integer,
  last_reported_at timestamptz, created_at timestamptz, hidden_at timestamptz
)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select * from (
    select case when p.kind = 'question' and p.parent_id is not null then 'answer' else p.kind end as k,
           p.id as pid, left(p.body, 500) as b,
           coalesce(p.notice_title_snapshot, n.title) as t,
           (select count(*)::integer from public.qe_reports r where r.post_id = p.id) as n_reports,
           (select max(r.created_at) from public.qe_reports r where r.post_id = p.id) as reported_at,
           p.created_at as made_at, p.hidden_at as hid_at
    from public.qe_posts p
    left join public.platform_notices n on n.id = p.question_notice_id
    where p.deleted_at is null
      and (p.hidden_at is not null or exists (select 1 from public.qe_reports r where r.post_id = p.id))
    union all
    select 'team', t.id, left(concat_ws(' · ', t.role, t.intro), 500), t.notice_title,
           (select count(*)::integer from public.team_reports r where r.post_id = t.id),
           (select max(r.created_at) from public.team_reports r where r.post_id = t.id),
           t.created_at, t.hidden_at
    from public.team_posts t
    where t.deleted_at is null
      and (t.hidden_at is not null or exists (select 1 from public.team_reports r where r.post_id = t.id))
  ) x
  order by (x.hid_at is null) desc, x.reported_at desc nulls last, x.made_at desc
  limit 200;
end $$;
revoke all on function public.admin_list_reports() from public, anon;
grant execute on function public.admin_list_reports() to authenticated;

create or replace function public.admin_set_hidden(p_kind text, p_post_id uuid, p_hidden boolean)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.admin_require();
  perform public.moderation_set_hidden(p_kind, p_post_id, p_hidden);
end $$;
revoke all on function public.admin_set_hidden(text, uuid, boolean) from public, anon;
grant execute on function public.admin_set_hidden(text, uuid, boolean) to authenticated;

create or replace function public.admin_list_board_requests()
returns table (
  id uuid, name text, url text, status text, source_id text,
  created_at timestamptz, processed_at timestamptz, requester_email text
)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select b.id, b.name, b.url, b.status, b.source_id, b.created_at, b.processed_at, u.email::text
  from public.shared_board_requests b
  left join auth.users u on u.id = b.user_id
  order by b.created_at desc
  limit 200;
end $$;
revoke all on function public.admin_list_board_requests() from public, anon;
grant execute on function public.admin_list_board_requests() to authenticated;

create or replace function public.admin_list_feedback()
returns table (id uuid, kind text, body text, reply_email text, created_at timestamptz, user_email text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select f.id, f.kind, left(f.body, 2000), f.reply_email, f.created_at, u.email::text
  from public.user_feedback f
  left join auth.users u on u.id = f.user_id
  order by f.created_at desc
  limit 200;
end $$;
revoke all on function public.admin_list_feedback() from public, anon;
grant execute on function public.admin_list_feedback() to authenticated;

commit;
