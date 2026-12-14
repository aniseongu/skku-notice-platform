-- 수정 배포를 확인한 운영자가 오류 지문과 마지막 발생 시각을 지정한다.
-- 해결한 줄도 기존 14일 정리와 일별 제한에 포함한다. 당일 재발하면 같은 줄을 새로 집계한다.
alter table public.client_error_log add column if not exists resolved_at timestamptz;

create or replace function public.resolve_client_error(p_fingerprint text, p_observed_at timestamptz)
returns integer language plpgsql security definer set search_path = '' as $$
declare affected integer;
begin
  -- 최신 발생 시각이 바뀌었으면 오래된 확인 결과로 새 오류를 닫지 않는다.
  perform 1 from public.client_error_log
    where fingerprint = p_fingerprint and resolved_at is null
    order by day for update;
  if p_observed_at is null or p_observed_at is distinct from (
    select max(last_seen) from public.client_error_log
    where fingerprint = p_fingerprint and resolved_at is null
  ) then return 0; end if;
  update public.client_error_log set resolved_at = clock_timestamp()
    where fingerprint = p_fingerprint and resolved_at is null and last_seen <= p_observed_at;
  get diagnostics affected = row_count;
  return affected;
end $$;
revoke all on function public.resolve_client_error(text,timestamptz) from public, anon, authenticated;
grant execute on function public.resolve_client_error(text,timestamptz) to service_role;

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
    set count = case when l.resolved_at is null then least(l.count + 1, 500) else 1 end,
        first_seen = case when l.resolved_at is null then l.first_seen else greatest(l.last_seen + interval '1 microsecond', excluded.last_seen) end,
        route = case when l.resolved_at is null then l.route else excluded.route end,
        version = case when l.resolved_at is null then l.version else excluded.version end,
        ua_family = case when l.resolved_at is null then l.ua_family else excluded.ua_family end,
        stack = case when l.resolved_at is null then l.stack else excluded.stack end,
        last_seen = greatest(l.last_seen + interval '1 microsecond', excluded.last_seen),
        resolved_at = null;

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
      where c.resolved_at is null and c.last_seen >= now() - make_interval(hours => v_hours)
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
