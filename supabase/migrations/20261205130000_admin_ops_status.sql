-- 관리자 화면의 "운영" 쪽: 서버가 5분마다 남기는 상태 한 줄과 DB 대기열 숫자.
-- 서버 상태는 skku-notice-status 타이머(service_role)만 쓴다. 관리자 함수는 읽기만 한다.
begin;

create table if not exists public.admin_server_snapshots (
  id smallint primary key default 1 check (id = 1),
  collected_at timestamptz not null default now(),
  snapshot jsonb not null default '{}'::jsonb
);
alter table public.admin_server_snapshots enable row level security;
revoke all on public.admin_server_snapshots from public, anon, authenticated;
grant select, insert, update on public.admin_server_snapshots to service_role;

-- 그래프용 이력(1분마다 한 점, 3일만 남긴다). 숫자만 두어 한 점이 100바이트 안쪽이다.
create table if not exists public.admin_server_history (
  collected_at timestamptz primary key,
  mem_used_pct real,
  swap_used_pct real,
  load1 real
);
alter table public.admin_server_history enable row level security;
revoke all on public.admin_server_history from public, anon, authenticated;
grant select, insert, delete on public.admin_server_history to service_role;

-- 서버 워커가 부르는 유일한 쓰기 함수: 최신 상태를 덮어쓰고 이력 한 점을 더하고 3일 지난 점을 지운다.
create or replace function public.admin_record_server_status(p_snapshot jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  mem jsonb := coalesce(p_snapshot->'memory_kb', '{}'::jsonb);
  total numeric := nullif((mem->>'total')::numeric, 0);
  swap_total numeric := nullif((mem->>'swap_total')::numeric, 0);
begin
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object' or length(p_snapshot::text) > 20000 then
    raise exception 'invalid_snapshot' using errcode = '22023';
  end if;
  insert into public.admin_server_snapshots(id, collected_at, snapshot) values (1, now(), p_snapshot)
    on conflict (id) do update set collected_at = excluded.collected_at, snapshot = excluded.snapshot;
  insert into public.admin_server_history(collected_at, mem_used_pct, swap_used_pct, load1) values (
    now(),
    round((100 * (total - (mem->>'available')::numeric) / total)::numeric, 1),
    round((100 * (swap_total - (mem->>'swap_free')::numeric) / swap_total)::numeric, 1),
    (p_snapshot->'load'->>0)::real
  ) on conflict (collected_at) do nothing;
  delete from public.admin_server_history where collected_at < now() - interval '3 days';
end $$;
revoke all on function public.admin_record_server_status(jsonb) from public, anon, authenticated;
grant execute on function public.admin_record_server_status(jsonb) to service_role;

create or replace function public.admin_ops_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.admin_require();
  select jsonb_build_object(
    'server', (select jsonb_build_object('collected_at', s.collected_at, 'snapshot', s.snapshot)
               from public.admin_server_snapshots s where s.id = 1),
    'ocr', jsonb_build_object(
      'pending', (select count(*) from public.platform_notice_images i where i.status = 'pending'),
      'failed', (select count(*) from public.platform_notice_images i where i.status = 'failed'),
      'ready', (select count(*) from public.platform_notice_images i where i.status = 'ready'),
      -- 영구 실패한 그림은 last_attempt_at을 먼 미래로 두므로 지금 이후 시각은 세지 않는다.
      'tried_1h', (select count(*) from public.platform_notice_images i where i.last_attempt_at > now() - interval '1 hour' and i.last_attempt_at <= now())),
    'ai', jsonb_build_object(
      'judged_1h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '1 hour'),
      'judged_24h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '24 hours'),
      'graduation_pending', (select count(*) from public.user_notice_graduation_assessments g where g.status = 'PENDING'),
      'key_errors_24h', (select count(*) from public.user_ai_keys k where k.disabled_at is null and k.error_at > now() - interval '24 hours'),
      'keys_active', (select count(*) from public.user_ai_keys k where k.disabled_at is null)),
    'push', jsonb_build_object(
      'sent_24h', (select count(*) from public.user_notification_history h where h.status = 'sent' and h.updated_at > now() - interval '24 hours'),
      'not_sent_24h', (select count(*) from public.user_notification_history h where h.status <> 'sent' and h.updated_at > now() - interval '24 hours')),
    'notices', jsonb_build_object(
      'new_24h', (select count(*) from public.platform_notices n where n.first_seen > now() - interval '24 hours'),
      'total', (select count(*) from public.platform_notices)),
    -- 구독자가 있거나 외부 공고인데 3시간 넘게 수집에 성공하지 못한 게시판.
    'stale_sources', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'last_success_at', s.last_success_at) order by s.last_success_at nulls first)
      from public.platform_sources s
      where (s.external or exists (select 1 from public.user_source_subscriptions u where u.source_id = s.id))
        and not coalesce(s.coop, false)
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_status() from public, anon;
grant execute on function public.admin_ops_status() to authenticated;

-- 그래프: 서버 이력은 고른 기간을 최대 180칸으로 묶어 평균, 처리량은 시간마다 센다(최근 24시간 또는 고른 기간).
create or replace function public.admin_ops_timeseries(p_hours integer default 6) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  hours integer := least(greatest(coalesce(p_hours, 6), 1), 72);
  since timestamptz := now() - make_interval(hours => hours);
  bucket interval := greatest(make_interval(secs => hours * 3600 / 180), interval '1 minute');
  hour_since timestamptz := date_trunc('hour', now() - make_interval(hours => greatest(hours, 24) - 1));
  result jsonb;
begin
  perform public.admin_require();
  select jsonb_build_object(
    'hours', hours,
    'server', coalesce((
      select jsonb_agg(jsonb_build_array(extract(epoch from b.t)::bigint, b.mem, b.swap, b.load) order by b.t)
      from (
        select date_bin(bucket, h.collected_at, timestamptz '2000-01-01 00:00:00+00') as t,
               round(avg(h.mem_used_pct)::numeric, 1) as mem, round(avg(h.swap_used_pct)::numeric, 1) as swap,
               round(avg(h.load1)::numeric, 2) as load
        from public.admin_server_history h where h.collected_at >= since group by 1
      ) b), '[]'::jsonb),
    -- 표마다 한 번만 읽어 시간별로 묶는다.
    'hourly', coalesce((
      with g as (select generate_series(hour_since, date_trunc('hour', now()), interval '1 hour') as h),
      j as (select date_trunc('hour', x.created_at) as h, count(*) as c from public.user_notice_judgments x
            where x.created_at >= hour_since group by 1),
      o as (select date_trunc('hour', x.last_attempt_at) as h, count(*) as c from public.platform_notice_images x
            where x.last_attempt_at >= hour_since and x.last_attempt_at <= now() group by 1),
      p as (select date_trunc('hour', x.updated_at) as h, count(*) as c from public.user_notification_history x
            where x.status = 'sent' and x.updated_at >= hour_since group by 1),
      n as (select date_trunc('hour', x.first_seen) as h, count(*) as c from public.platform_notices x
            where x.first_seen >= hour_since group by 1)
      select jsonb_agg(jsonb_build_array(extract(epoch from g.h)::bigint,
               coalesce(j.c, 0), coalesce(o.c, 0), coalesce(p.c, 0), coalesce(n.c, 0)) order by g.h)
      from g left join j on j.h = g.h left join o on o.h = g.h left join p on p.h = g.h left join n on n.h = g.h
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_timeseries(integer) from public, anon;
grant execute on function public.admin_ops_timeseries(integer) to authenticated;

commit;
