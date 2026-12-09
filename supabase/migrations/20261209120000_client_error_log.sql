-- 클라이언트 오류 기록. 사용자·기기·IP를 저장하지 않고 오류 종류, 짧은 메시지, 화면, 앱 버전, 브라우저 종류만 남긴다.
-- 같은 오류(종류+메시지+스택 둘째 줄)는 같은 날 한 줄로 묶고 횟수만 올린다(하루 500 상한). 14일 뒤 지운다.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

create table if not exists public.client_error_log (
  id bigint generated always as identity primary key,
  fingerprint text not null,
  day date not null,
  kind text not null check (kind in ('error', 'rejection', 'react', 'handled')),
  message text not null check (char_length(message) <= 300),
  stack text check (stack is null or char_length(stack) <= 1500),
  route text check (route is null or char_length(route) <= 60),
  version text check (version is null or char_length(version) <= 40),
  ua_family text check (ua_family is null or char_length(ua_family) <= 40),
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  count integer not null default 1 check (count between 1 and 500),
  unique (fingerprint, day)
);
create index if not exists client_error_log_last_seen_idx on public.client_error_log (last_seen);
create index if not exists client_error_log_day_idx on public.client_error_log (day);
alter table public.client_error_log enable row level security;
revoke all on table public.client_error_log from public, anon, authenticated;

-- 전역 빈도 제한용 분 단위 호출 수(사용자 식별 없음).
create table if not exists public.client_error_rate (
  minute timestamptz primary key,
  n integer not null default 0
);
alter table public.client_error_rate enable row level security;
revoke all on table public.client_error_rate from public, anon, authenticated;

-- 열린 입력이므로 DB에서도 한 번 더 정리한다: 주소의 쿼리·해시, 이메일, JWT, 긴 토큰 모양 글자를 가린 뒤 자른다.
create or replace function public.client_error_clean(p_text text, p_max integer)
returns text language sql immutable set search_path = '' as $$
  -- 정규식 전에 먼저 자른다(긴 입력으로 CPU를 쓰게 하지 못하도록). 4배로 자르는 건 가림 뒤 줄어드는 몫이다.
  select left(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(
              regexp_replace(left(coalesce(p_text, ''), greatest(p_max, 1) * 4),
                '(chrome|moz|safari|ms-browser)-extension://[^\s)''"]*', '[extension]', 'g'),
              '(https?://[^\s?#)''"]*)[?#][^\s)''"]*', '\1', 'g'),
            '(/[A-Za-z0-9._/-]*)[?#][^\s)''"]*', '\1', 'g'),
          '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email]', 'g'),
        'eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*', '[token]', 'g'),
      '[A-Za-z0-9_-]{32,}', '[token]', 'g'),
    p_max)
$$;
revoke all on function public.client_error_clean(text, integer) from public, anon, authenticated;

create or replace function public.report_client_error(
  p_kind text, p_message text, p_stack text default null, p_route text default null,
  p_version text default null, p_ua text default null
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_msg text; v_stack text; v_fp text; v_calls integer; v_day date := (now() at time zone 'Asia/Seoul')::date;
  v_minute timestamptz := date_trunc('minute', now());
begin
  if p_kind is null or p_kind not in ('error', 'rejection', 'react', 'handled') then
    raise exception 'invalid_kind' using errcode = '22023';
  end if;
  v_msg := public.client_error_clean(p_message, 300);
  if v_msg = '' then return; end if;

  -- 이 분에 이미 120회가 들어왔으면 아무것도 쓰지 않고 돌아간다(공개 입구가 표를 채우거나 같은 줄을 잠그지 못하게).
  select n into v_calls from public.client_error_rate where minute = v_minute;
  if coalesce(v_calls, 0) >= 120 then return; end if;
  insert into public.client_error_rate as r (minute, n) values (v_minute, 1)
    on conflict (minute) do update set n = r.n + 1;

  v_stack := nullif(public.client_error_clean(p_stack, 1500), '');
  v_fp := md5(p_kind || '|' || v_msg || '|' || left(split_part(coalesce(v_stack, ''), E'\n', 2), 200));

  -- 하루에 새로 만드는 서로 다른 오류 줄은 1500개까지. 넘으면 이미 있는 오류의 횟수만 올린다.
  if not exists (select 1 from public.client_error_log where fingerprint = v_fp and day = v_day)
     and (select count(*) from (select 1 from public.client_error_log where day = v_day limit 1500) c) >= 1500 then
    return;
  end if;

  insert into public.client_error_log as l (fingerprint, day, kind, message, stack, route, version, ua_family)
  values (v_fp, v_day, p_kind, v_msg, v_stack,
          nullif(public.client_error_clean(p_route, 60), ''), nullif(public.client_error_clean(p_version, 40), ''),
          nullif(public.client_error_clean(p_ua, 40), ''))
  on conflict (fingerprint, day) do update
    set count = least(l.count + 1, 500), last_seen = now();

  -- 정리 일꾼이 없어도 쌓이지 않게 가끔(약 1%) 오래된 줄을 함께 지운다.
  if random() < 0.01 then
    delete from public.client_error_log where id in (
      select id from public.client_error_log where last_seen < now() - interval '14 days' order by last_seen limit 200);
    delete from public.client_error_rate where minute in (
      select minute from public.client_error_rate where minute < now() - interval '1 day' limit 200);
  end if;
end $$;
revoke all on function public.report_client_error(text, text, text, text, text, text) from public, anon, authenticated, service_role;
grant execute on function public.report_client_error(text, text, text, text, text, text) to anon, authenticated;

create or replace function public.purge_client_errors() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_deleted integer;
begin
  delete from public.client_error_log where last_seen < now() - interval '14 days';
  get diagnostics v_deleted = row_count;
  delete from public.client_error_rate where minute < now() - interval '1 day';
  return v_deleted;
end $$;
revoke all on function public.purge_client_errors() from public, anon, authenticated;
grant execute on function public.purge_client_errors() to service_role;

-- 관리자 목록: 최근 p_hours 안에 다시 나온 오류를 같은 오류끼리 합쳐(날짜가 달라도) 횟수 많은 순으로.
create or replace function public.admin_list_client_errors(p_hours integer default 72, p_limit integer default 50)
returns table (
  kind text, message text, stack text, route text, version text, ua_family text,
  count integer, first_seen timestamptz, last_seen timestamptz
)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare v_hours integer := least(greatest(coalesce(p_hours, 72), 1), 336);
        v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
begin
  perform public.admin_require();
  return query
  select t.kind, t.message, t.stack, t.route, t.version, t.ua_family,
         t.total::integer, t.first_at, t.last_at
  from (
    select distinct on (l.fingerprint) l.kind, l.message, l.stack, l.route, l.version, l.ua_family,
           sum(l.count) over (partition by l.fingerprint) as total,
           min(l.first_seen) over (partition by l.fingerprint) as first_at,
           max(l.last_seen) over (partition by l.fingerprint) as last_at
    from (
      -- 후보 줄 수에 상한: 최근 것부터 2000줄까지만 모아 센다.
      select * from public.client_error_log c
      where c.last_seen >= now() - make_interval(hours => v_hours)
      order by c.last_seen desc limit 2000
    ) l
    order by l.fingerprint, l.last_seen desc
  ) t
  order by t.total desc, t.last_at desc
  limit v_limit;
end $$;
revoke all on function public.admin_list_client_errors(integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.admin_list_client_errors(integer, integer) to authenticated;

notify pgrst, 'reload schema';
commit;

-- 되돌리기(필요할 때만 수동으로):
--   drop function if exists public.admin_list_client_errors(integer, integer);
--   drop function if exists public.purge_client_errors();
--   drop function if exists public.report_client_error(text, text, text, text, text, text);
--   drop function if exists public.client_error_clean(text, integer);
--   drop table if exists public.client_error_rate;
--   drop table if exists public.client_error_log;
