-- 관리자 화면에서 에브리타임 로그인 세션을 다시 연결한다(SSH 없이).
-- 암호문은 Edge Function `ops`가 service_role로만 쓰고, 수집 워커가 service_role로만 읽는다. 앱 사용자는 어떤 경로로도 읽지 못한다.
begin;
set local lock_timeout = '3s';

create table if not exists public.ops_secrets (
  name text primary key check (name ~ '^[a-z][a-z0-9_-]{0,39}$'),
  ciphertext text not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.ops_secrets enable row level security;
revoke all on public.ops_secrets from public, anon, authenticated;
grant all on public.ops_secrets to service_role;

-- 관리자 작업 호출 횟수 제한용 기록(Edge Function이 service_role로 호출).
create table if not exists public.ops_action_log (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  action text not null,
  at timestamptz not null default now()
);
create index if not exists ops_action_log_user_action_at on public.ops_action_log (user_id, action, at desc);
alter table public.ops_action_log enable row level security;
revoke all on public.ops_action_log from public, anon, authenticated;
grant all on public.ops_action_log to service_role;

create or replace function public.ops_rate_limit_hit(p_user uuid, p_action text, p_limit int, p_window interval)
returns boolean language plpgsql security definer set search_path = '' as $$
declare used int;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || ':' || p_action, 0));
  delete from public.ops_action_log where at < now() - interval '1 day';
  select count(*) into used from public.ops_action_log
    where user_id = p_user and action = p_action and at > now() - p_window;
  if used >= p_limit then return false; end if;
  insert into public.ops_action_log(user_id, action) values (p_user, p_action);
  return true;
end $$;
revoke all on function public.ops_rate_limit_hit(uuid, text, int, interval) from public, anon, authenticated;
grant execute on function public.ops_rate_limit_hit(uuid, text, int, interval) to service_role;

-- 실패 종류를 함께 적는다(세션 만료 session, 그 밖 error). 성공 시각은 기존 열을 그대로 쓴다.
alter table public.club_collection_state add column if not exists detail text;

-- 관리자가 보는 연결 상태. 암호문은 돌려주지 않는다.
create or replace function public.admin_everytime_status()
returns table (connected boolean, updated_at timestamptz, last_success_at timestamptz,
               last_failure_at timestamptz, last_failure_kind text, backoff_until timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select
    exists (select 1 from public.ops_secrets where name = 'everytime'),
    (select s.updated_at from public.ops_secrets s where s.name = 'everytime'),
    (select c.last_success_at from public.club_collection_state c where c.key = 'everytime-club'),
    (select c.last_success_at from public.club_collection_state c where c.key = 'everytime-club-failure'),
    (select c.detail from public.club_collection_state c where c.key = 'everytime-club-failure'),
    -- 워커는 로그인이 풀리면 6시간 쉰다(CLUB_EVERYTIME_BACKOFF). 지난 시각은 null.
    (select b.last_success_at + interval '6 hours' from public.club_collection_state b
      where b.key = 'everytime-club-backoff' and b.last_success_at + interval '6 hours' > now());
end $$;
revoke all on function public.admin_everytime_status() from public, anon;
grant execute on function public.admin_everytime_status() to authenticated, service_role;

commit;
