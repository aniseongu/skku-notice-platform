-- 관리자 화면: 수집에 실패한 게시판에 마지막 성공 시각과 회복 여부(recovered)를 더한다.
-- 마지막 실패보다 늦은 성공이 있으면 recovered=true라서 화면이 '확인 필요'로 세지 않는다. 그 밖의 필드는 그대로다.
begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

-- 관리자 상태 함수가 느린 원인(운영 EXPLAIN ANALYZE, 무료 Nano): 졸업요건 PENDING 개수가 표 전체(26k행, 5490쪽) 순차 읽기로 5.8초,
-- 24시간 판정 개수가 19.8k행 순차 읽기로 1.1초. 색인이 없어서 첫 호출이 8초 제한에 가까웠다.
-- 부분 색인은 PENDING 행만 담고(대부분 0건), 상태가 바뀔 때만 색인이 갱신된다(다른 갱신은 HOT 유지).
-- created_at은 한 번 쓰고 바뀌지 않아 HOT을 깨지 않는다.
create index if not exists user_notice_graduation_assessments_pending_idx
  on public.user_notice_graduation_assessments (status) where status = 'PENDING';
create index if not exists user_notice_judgments_created_at_idx
  on public.user_notice_judgments (created_at);

create or replace function public.admin_ops_more() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  snapshot jsonb;
  utc_today date := (now() at time zone 'UTC')::date;
begin
  perform public.admin_require();
  select s.snapshot->'units' into snapshot from public.admin_server_snapshots s where s.id = 1;

  return (
    with worker_periods(worker, seconds) as (values
      ('crawl', 1800), ('jasoseol', 3600), ('ocr', 600), ('judge', 600), ('push', 1800),
      ('canvas', 1800), ('gcal', 1800), ('indexnow', 3600), ('api', null), ('status', 60), ('sampler', 10)
    ), worker_runs as (
      select p.*, w.finished_at, w.duration_ms, w.candidate_ms, w.last_success_at, w.last_failure,
        case when p.worker = 'sampler' then w.last_success_at
             else greatest(w.started_at, (snapshot->p.worker->>'started_at')::timestamptz) end as last_run_at
      from worker_periods p left join public.admin_ops_workers w using (worker)
    ), expiry_counts as (
      select floor(extract(epoch from now() - e.finished_at) / 86400)::integer as age,
        sum(e.expired_404) as e404, sum(e.expired_410) as e410
      from public.admin_ops_run_events e
      where e.worker = 'push' and e.finished_at > now() - interval '168 hours' and e.finished_at <= now()
      group by 1
    ), board_errors as (
      select b.key as source_id, count(*) as count, max(e.finished_at) as last_failure_at,
        (array_agg(b.value order by e.finished_at desc, e.started_at desc, e.worker))[1] as kind
      from public.admin_ops_run_events e cross join lateral jsonb_each_text(e.board_failures) b
      where e.finished_at > now() - interval '24 hours' and e.finished_at <= now() and e.worker in ('crawl', 'jasoseol')
      group by b.key
    ), notice_errors as (
      select b.key as source_id, sum(b.value::bigint) as detail_failures_24h, 0::bigint as recheck_failures_24h
      from public.admin_ops_run_events e cross join lateral jsonb_each_text(e.detail_failures) b
      where e.finished_at > now() - interval '24 hours' and e.finished_at <= now() and e.worker in ('crawl', 'jasoseol')
      group by b.key
      union all
      select b.key, 0, sum(b.value::bigint)
      from public.admin_ops_run_events e cross join lateral jsonb_each_text(e.recheck_failures) b
      where e.finished_at > now() - interval '24 hours' and e.finished_at <= now() and e.worker in ('crawl', 'jasoseol')
      group by b.key
    ), ai_usage as (
      select 'gemini' as provider, coalesce(sum(used_today), 0) as calls,
        count(*) filter (where used_today >= 60 and disabled_at is null) as at_cap
      from public.user_byok_keys where used_on = utc_today
      union all
      select 'groq', coalesce(sum(used_today), 0), count(*) filter (where used_today >= 60 and disabled_at is null)
      from public.user_ai_keys where used_on = utc_today and provider = 'groq'
      -- 60 matches the judge's current daily per-key cap. The graduation cap is tracked as block events.
    )
    select jsonb_build_object(
      'workers', (select jsonb_object_agg(w.worker, jsonb_build_object(
        'interval_seconds', w.seconds, 'last_run_at', w.last_run_at, 'last_finished_at', w.finished_at,
        'duration_ms', w.duration_ms, 'candidate_ms', w.candidate_ms,
        'last_success_at', w.last_success_at, 'last_failure', w.last_failure,
        'overdue', case when w.seconds is not null
             then coalesce(w.last_run_at, (snapshot->w.worker->>'timer_started_at')::timestamptz,
                    case when w.worker = 'sampler' then (snapshot->'sampler'->>'started_at')::timestamptz end)
               < now() - make_interval(secs => greatest(w.seconds * 2, 90)) end))
        from worker_runs w),
      'push', jsonb_build_object(
        'failed_24h', (select count(*) from public.user_notification_history h
                       where h.status = 'failed' and h.updated_at > now() - interval '24 hours'),
        'expired_404_24h', coalesce((select e.e404 from expiry_counts e where e.age = 0), 0),
        'expired_410_24h', coalesce((select e.e410 from expiry_counts e where e.age = 0), 0),
        'expired_404_7d', coalesce((select sum(e.e404) from expiry_counts e), 0),
        'expired_410_7d', coalesce((select sum(e.e410) from expiry_counts e), 0),
        'expiry_daily', (select jsonb_agg(jsonb_build_array(
          now() - make_interval(hours => 24 * (d.age + 1)), coalesce(e.e404, 0), coalesce(e.e410, 0)) order by d.age desc)
          from generate_series(0, 6) d(age) left join expiry_counts e using (age))),
      'boards', coalesce((select jsonb_agg(jsonb_build_object('source_id', b.source_id,
        'failures_24h', b.count, 'last_failure_at', b.last_failure_at, 'last_failure_kind', b.kind,
        'last_success_at', s.last_success_at, 'recovered', coalesce(s.last_success_at > b.last_failure_at, false))
        order by b.count desc, b.source_id) from board_errors b left join public.platform_sources s on s.id = b.source_id), '[]'::jsonb),
      'notice_failures', coalesce((select jsonb_agg(jsonb_build_object('source_id', n.source_id,
        'detail_failures_24h', n.detail, 'recheck_failures_24h', n.recheck) order by n.detail + n.recheck desc, n.source_id)
        from (select e.source_id, sum(e.detail_failures_24h)::bigint as detail, sum(e.recheck_failures_24h)::bigint as recheck
              from notice_errors e group by e.source_id) n), '[]'::jsonb),
      'database', jsonb_build_object('limit_bytes', 500000000,
        'bytes', (select s.bytes from public.admin_ops_storage s where s.id = 1),
        'measured_at', (select s.measured_at from public.admin_ops_storage s where s.id = 1)),
      'purge', (select jsonb_build_object('at', s.purged_at) || s.purge_result from public.admin_ops_storage s where s.id = 1),
      'ai', jsonb_build_object('day_utc', utc_today,
        'providers', (select jsonb_object_agg(a.provider, jsonb_build_object('calls_today', a.calls,
          'http_429_today', coalesce(d.http_429, 0), 'local_cap_blocks_today', coalesce(d.local_cap, 0),
          'keys_at_judge_cap_today', a.at_cap))
          from ai_usage a left join public.admin_ops_ai_days d on d.day = utc_today and d.provider = a.provider))
    )
  );
end $$;
revoke all on function public.admin_ops_more() from public, anon, authenticated, service_role;
grant execute on function public.admin_ops_more() to authenticated;

commit;
