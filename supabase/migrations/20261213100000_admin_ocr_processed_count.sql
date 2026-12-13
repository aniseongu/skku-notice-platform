-- 관리자 그래프 "OCR 처리"가 계속 40으로 나왔다. 기존 값은 platform_notice_images.last_attempt_at이 그 시간에
-- 찍힌 그림 수라서, 24시간마다 하는 재점검(내려받아 해시만 비교, 캐시 적중)도 세었다.
-- 이제 글자를 실제로 새로 읽어 OCR 캐시에 넣은 수(platform_ocr_cache.processed_at)만 센다.
-- 재점검(읽지 않고 다시 확인만 한 시도)은 여섯 번째 값으로 따로 내려 준다: 시도 수 - 새로 읽은 수, 0 미만은 0.
begin;

create index if not exists platform_ocr_cache_processed_at_idx on public.platform_ocr_cache (processed_at);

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
      a as (select date_trunc('hour', x.last_attempt_at) as h, count(*) as c from public.platform_notice_images x
            where x.last_attempt_at >= hour_since and x.last_attempt_at <= now() group by 1),
      o as (select date_trunc('hour', x.processed_at) as h, count(*) as c from public.platform_ocr_cache x
            where x.processed_at >= hour_since and x.processed_at <= now() group by 1),
      p as (select date_trunc('hour', x.updated_at) as h, count(*) as c from public.user_notification_history x
            where x.status = 'sent' and x.updated_at >= hour_since group by 1),
      n as (select date_trunc('hour', x.first_seen) as h, count(*) as c from public.platform_notices x
            where x.first_seen >= hour_since group by 1)
      select jsonb_agg(jsonb_build_array(extract(epoch from g.h)::bigint,
               coalesce(j.c, 0), coalesce(o.c, 0), coalesce(p.c, 0), coalesce(n.c, 0),
               greatest(coalesce(a.c, 0) - coalesce(o.c, 0), 0)) order by g.h)
      from g left join j on j.h = g.h left join o on o.h = g.h left join p on p.h = g.h left join n on n.h = g.h left join a on a.h = g.h
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_timeseries(integer) from public, anon;
grant execute on function public.admin_ops_timeseries(integer) to authenticated;

commit;
