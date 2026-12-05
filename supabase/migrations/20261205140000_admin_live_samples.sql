-- 실시간 그래프: 서버 샘플러(10초)가 메모리·스왑·부하 한 점을 남기고, 관리자 화면은 마지막으로 받은 시각 뒤의 점만 가져간다.
-- 1분 워커(admin_record_server_status)는 최신 상태를 덮어쓰고, 샘플러 점이 30초 넘게 없을 때만 이력 한 점을 대신 남긴다
-- (샘플러가 멈춰도 그래프가 비지 않게).
begin;

create or replace function public.admin_record_server_status(p_snapshot jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  mem jsonb := coalesce(p_snapshot->'memory_kb', '{}'::jsonb);
  total numeric;
  swap_total numeric;
begin
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object' or length(p_snapshot::text) > 20000 then
    raise exception 'invalid_snapshot' using errcode = '22023';
  end if;
  insert into public.admin_server_snapshots(id, collected_at, snapshot) values (1, now(), p_snapshot)
    on conflict (id) do update set collected_at = excluded.collected_at, snapshot = excluded.snapshot;
  if not exists (select 1 from public.admin_server_history h where h.collected_at > now() - interval '30 seconds') then
    total := nullif((mem->>'total')::numeric, 0);
    swap_total := nullif((mem->>'swap_total')::numeric, 0);
    insert into public.admin_server_history(collected_at, mem_used_pct, swap_used_pct, load1) values (
      now(),
      round((100 * (total - (mem->>'available')::numeric) / total)::numeric, 1),
      round((100 * (swap_total - (mem->>'swap_free')::numeric) / swap_total)::numeric, 1),
      (p_snapshot->'load'->>0)::real
    ) on conflict (collected_at) do nothing;
  end if;
  perform public.admin_trim_server_history();
end $$;
revoke all on function public.admin_record_server_status(jsonb) from public, anon, authenticated;
grant execute on function public.admin_record_server_status(jsonb) to service_role;

-- 3일 지난 점 지우기: 가장 오래된 점(기본 키 첫 줄)이 3일 5분을 넘었을 때만 지운다. 평소엔 인덱스 한 줄만 읽는다.
create or replace function public.admin_trim_server_history() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if (select min(h.collected_at) from public.admin_server_history h) < now() - interval '3 days 5 minutes' then
    delete from public.admin_server_history where collected_at < now() - interval '3 days';
  end if;
end $$;
revoke all on function public.admin_trim_server_history() from public, anon, authenticated;

-- 샘플러가 부르는 쓰기 함수. 값 범위를 확인한다.
create or replace function public.admin_record_server_sample(p_mem_used_pct real, p_swap_used_pct real, p_load1 real)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_mem_used_pct is null or p_mem_used_pct < 0 or p_mem_used_pct > 100
     or (p_swap_used_pct is not null and (p_swap_used_pct < 0 or p_swap_used_pct > 100))
     or p_load1 is null or p_load1 < 0 or p_load1 > 1000 then
    raise exception 'invalid_sample' using errcode = '22023';
  end if;
  insert into public.admin_server_history(collected_at, mem_used_pct, swap_used_pct, load1)
    values (now(), round(p_mem_used_pct::numeric, 1), round(p_swap_used_pct::numeric, 1), round(p_load1::numeric, 2))
    on conflict (collected_at) do nothing;
  perform public.admin_trim_server_history();
end $$;
revoke all on function public.admin_record_server_sample(real, real, real) from public, anon, authenticated;
grant execute on function public.admin_record_server_sample(real, real, real) to service_role;

-- 관리자 화면이 10초마다 부른다: p_since 뒤의 점(최대 360개, 1시간 분량)을 오래된 순으로.
create or replace function public.admin_server_recent(p_since timestamptz) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.admin_require();
  select coalesce(jsonb_agg(jsonb_build_array(extract(epoch from r.collected_at)::bigint, r.mem_used_pct, r.swap_used_pct, r.load1) order by r.collected_at), '[]'::jsonb)
  into result
  from (
    select h.collected_at, h.mem_used_pct, h.swap_used_pct, h.load1
    from public.admin_server_history h
    where h.collected_at > greatest(coalesce(p_since, now() - interval '1 hour'), now() - interval '1 hour')
    order by h.collected_at desc limit 360
  ) r;
  return result;
end $$;
revoke all on function public.admin_server_recent(timestamptz) from public, anon;
grant execute on function public.admin_server_recent(timestamptz) to authenticated;

commit;
