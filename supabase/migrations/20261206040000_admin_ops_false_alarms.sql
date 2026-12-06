-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
begin;

-- 구독에 따라 수집하는 게시판 표시(수집 워커가 설정 파일 기준으로 맞춘다). 공유 게시판은 항상 구독 기반이다.
alter table public.platform_sources add column if not exists on_demand boolean not null default false;
update public.platform_sources set on_demand = true where shared_board and not on_demand;

-- 공유 게시판은 게시 요청을 처리하는 트랜잭션에서 바로 구독 기반으로 표시한다.
create or replace function public.mark_shared_source_on_demand() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.on_demand := true;
  return new;
end $$;
revoke all on function public.mark_shared_source_on_demand() from public, anon, authenticated;

create or replace trigger mark_shared_source_on_demand
before insert or update of shared_board, on_demand on public.platform_sources
for each row when (new.shared_board and not new.on_demand)
execute function public.mark_shared_source_on_demand();

alter table public.admin_ops_run_events
  add column if not exists detail_failures jsonb not null default '{}'::jsonb,
  add column if not exists recheck_failures jsonb not null default '{}'::jsonb;

create or replace function public.admin_ops_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb;
  dormant_ids uuid[] := '{}';
begin
  perform public.admin_require();
  -- 휴면 사용자 조회(auth.sessions 집계)는 구독에 따라 수집하는 게시판이 늦음 후보일 때만 하고,
  -- 실패하면 모두 활성으로 보고 계속한다(이 함수 전체가 실패하지 않게).
  if exists (
    select 1 from public.platform_sources s
    where s.on_demand and not s.external and not coalesce(s.coop, false)
      and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
      and exists (select 1 from public.user_source_subscriptions u where u.source_id = s.id)
  ) then
    begin
      dormant_ids := array(select public.dormant_user_ids(21));
    exception when query_canceled or others then
      dormant_ids := '{}';
      raise warning 'admin ops dormant lookup failed';
    end;
  end if;
  select jsonb_build_object(
    'server', (select jsonb_build_object('collected_at', s.collected_at, 'snapshot', s.snapshot)
               from public.admin_server_snapshots s where s.id = 1),
    'ocr', jsonb_build_object(
      'pending', (select count(*) from public.platform_notice_images i where i.status = 'pending'),
      'failed', (select count(*) from public.platform_notice_images i where i.status = 'failed'),
      -- 영구 건너뜀은 last_attempt_at을 먼 미래로 둔다(허용 안 된 주소, 너무 큰 그림, 글자 없는 그림).
      'failed_permanent', (select count(*) from public.platform_notice_images i where i.status = 'failed' and i.last_attempt_at > now() + interval '1 year'),
      'failed_retry', (select count(*) from public.platform_notice_images i where i.status = 'failed' and coalesce(i.last_attempt_at, now()) <= now() + interval '1 year'),
      -- 본문 글이 거의 없고(공백·개행 빼고 40자 미만) 읽은 그림도 하나 없는 최근 7일 공고: AI가 제목만 보고 판정한다.
      'image_only_7d', (select count(distinct n.id) from public.platform_notice_images i
                          join public.platform_notices n on n.id = i.notice_id
                          where i.status = 'failed' and n.first_seen > now() - interval '7 days'
                            and length(regexp_replace(coalesce(n.body, ''), '\s', '', 'g')) < 40
                            and not exists (select 1 from public.platform_notice_images r
                                            where r.notice_id = n.id and r.status = 'ready')),
      'ready', (select count(*) from public.platform_notice_images i where i.status = 'ready'),
      'tried_1h', (select count(*) from public.platform_notice_images i where i.last_attempt_at > now() - interval '1 hour' and i.last_attempt_at <= now())),
    'ai', jsonb_build_object(
      'judged_1h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '1 hour'),
      'judged_24h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '24 hours'),
      'graduation_pending', (select count(*) from public.user_notice_graduation_assessments g where g.status = 'PENDING'),
      'key_errors_24h', (select count(*) from public.admin_active_keys() k where k.error_at > now() - interval '24 hours'),
      'keys_active', (select count(*) from public.admin_active_keys())),
    'push', jsonb_build_object(
      'sent_24h', (select count(*) from public.user_notification_history h where h.status = 'sent' and h.updated_at > now() - interval '24 hours'),
      'not_sent_24h', (select count(*) from public.user_notification_history h where h.status <> 'sent' and h.updated_at > now() - interval '24 hours')),
    'notices', jsonb_build_object(
      'new_24h', (select count(*) from public.platform_notices n where n.first_seen > now() - interval '24 hours'),
      'total', (select count(*) from public.platform_notices)),
    'stale_sources', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'last_success_at', s.last_success_at) order by s.last_success_at nulls first)
      from public.platform_sources s
      -- 구독에 따라 수집하는(on_demand) 게시판만 활성 구독자가 있어야 한다. 상시 수집 게시판은 늘 대상이다.
      where (s.external or not s.on_demand or exists (
        select 1 from public.user_source_subscriptions u
        where u.source_id = s.id
          and u.user_id <> all (dormant_ids)
      ))
        and not coalesce(s.coop, false)
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_status() from public, anon;
grant execute on function public.admin_ops_status() to authenticated;

create or replace function public.admin_record_ops_run(
  p_worker text, p_started_at timestamptz, p_finished_at timestamptz, p_run jsonb
) returns void
language plpgsql security definer set search_path = '' set lock_timeout = '500ms' as $$
declare
  stage text := p_run->>'stage';
  kind text := p_run->>'kind';
  sqlstate_code text := p_run->>'sqlstate';
  duration bigint := (p_run->>'duration_ms')::bigint;
  candidate bigint := (p_run->>'candidate_ms')::bigint;
  invocation text := case when p_run->>'invocation_id' ~ '^[0-9a-f]{32}$' then p_run->>'invocation_id' end;
  failure jsonb;
  boards jsonb;
  details jsonb;
  rechecks jsonb;
  gone_404 integer := 0;
  gone_410 integer := 0;
  cleaned jsonb;
  purge jsonb := p_run->'purge';
  purge_at timestamptz;
  sqlstates constant text[] := array['22023', '23503', '23505', '25006', '40001', '40P01', '42501',
    '53300', '55P03', '57014', '57P01', '08000', '08003', '08006'];
  error_kinds constant text[] := array['StoreError', 'StoreTimeout', 'StoreTransportError',
    'FetchError', 'ParseError', 'BoardProbeError', 'ValueError', 'TypeError', 'KeyError', 'OSError',
    'YAMLError', 'OtherError'];
begin
  if p_worker is null or p_worker not in
       ('crawl', 'jasoseol', 'ocr', 'judge', 'push', 'canvas', 'gcal', 'indexnow', 'api', 'status', 'sampler')
     or p_started_at is null or p_finished_at is null or p_finished_at < p_started_at
     or not isfinite(p_started_at) or not isfinite(p_finished_at)
     or jsonb_typeof(p_run) is distinct from 'object' or octet_length(p_run::text) > 16000 then
    raise exception 'invalid_ops_run' using errcode = '22023';
  end if;
  if kind is not null then
    if stage is null or stage not in ('configuration', 'board_collection', 'candidate_lookup', 'claim',
         'notice_delivery', 'delivery_record', 'deferred', 'canvas', 'required', 'saved_deadline', 'feedback',
         'snapshot_collect', 'snapshot_save', 'systemd', 'sample', 'canvas_send', 'feedback_mail') then
      stage := null;
    end if;
    if not (kind = any(error_kinds))
       and kind not in ('BoardFailures', 'DeliveryFailed', 'Timeout', 'Killed', 'ExitCode', 'UnitFailure', 'SampleMissing') then
      kind := 'OtherError';
    end if;
    failure := jsonb_build_object('at', p_finished_at, 'stage', stage, 'kind', kind,
      'sqlstate', case when sqlstate_code = any(sqlstates) then sqlstate_code end,
      'duration_ms', duration, 'candidate_ms', candidate);
    if p_run->>'partial' = 'true' then
      failure := failure || '{"partial":true}'::jsonb;
    end if;
  end if;

  insert into public.admin_ops_workers as w
    (worker, started_at, finished_at, duration_ms, candidate_ms, last_success_at, failure_started_at, last_failure,
     invocation_id)
  values (p_worker, p_started_at, p_finished_at, duration, candidate,
          case when kind is null then p_finished_at end,
          case when kind is not null then p_started_at end, failure, invocation)
  on conflict (worker) do update set
    started_at = greatest(w.started_at, excluded.started_at),
    finished_at = case when excluded.started_at >= w.started_at then excluded.finished_at else w.finished_at end,
    duration_ms = case when excluded.started_at >= w.started_at then excluded.duration_ms else w.duration_ms end,
    candidate_ms = case when excluded.started_at >= w.started_at then excluded.candidate_ms else w.candidate_ms end,
    prev_success_at = case when excluded.last_success_at > coalesce(w.last_success_at, '-infinity')
                           and excluded.started_at > w.started_at then w.last_success_at else w.prev_success_at end,
    invocation_id = case when excluded.started_at >= w.started_at then excluded.invocation_id else w.invocation_id end,
    last_success_at = greatest(w.last_success_at, excluded.last_success_at),
    failure_started_at = greatest(w.failure_started_at, excluded.failure_started_at),
    last_failure = case when w.failure_started_at is null or excluded.failure_started_at > w.failure_started_at
                        then coalesce(excluded.last_failure, w.last_failure) else w.last_failure end
  where excluded.started_at > w.started_at
     or (coalesce(p_run->>'stage', '') <> 'systemd' and (
          excluded.last_success_at > coalesce(w.last_success_at, '-infinity')
          or excluded.failure_started_at > coalesce(w.failure_started_at, '-infinity')));

  if p_worker = 'push' then
    gone_404 := greatest((p_run->>'expired_404')::integer, 0);
    gone_410 := greatest((p_run->>'expired_410')::integer, 0);
  elsif p_worker in ('crawl', 'jasoseol') and jsonb_typeof(p_run->'board_failures') = 'object' then
    -- The keys are public board slugs and the values are fixed exception names.
    select jsonb_object_agg(b.key, b.value) into boards
    from jsonb_each_text(p_run->'board_failures') b
    where b.key ~ '^[a-z0-9][a-z0-9-]{0,79}$' and b.value = any(error_kinds);
  end if;
  if p_worker in ('crawl', 'jasoseol') then
    -- Notice body/recheck failure counts per public board slug (counts only, bounded).
    if jsonb_typeof(p_run->'detail_failures') = 'object' then
      select jsonb_object_agg(b.key, least(b.value::bigint, 100000)) into details
      from jsonb_each_text(p_run->'detail_failures') b
      where b.key ~ '^[a-z0-9][a-z0-9-]{0,79}$' and b.value ~ '^[0-9]{1,9}$' and b.value::bigint > 0;
    end if;
    if jsonb_typeof(p_run->'recheck_failures') = 'object' then
      select jsonb_object_agg(b.key, least(b.value::bigint, 100000)) into rechecks
      from jsonb_each_text(p_run->'recheck_failures') b
      where b.key ~ '^[a-z0-9][a-z0-9-]{0,79}$' and b.value ~ '^[0-9]{1,9}$' and b.value::bigint > 0;
    end if;
  end if;
  if gone_404 > 0 or gone_410 > 0 or boards is not null or details is not null or rechecks is not null then
    insert into public.admin_ops_run_events
      (worker, started_at, finished_at, expired_404, expired_410, board_failures, detail_failures, recheck_failures)
    values (p_worker, p_started_at, p_finished_at, gone_404, gone_410, coalesce(boards, '{}'::jsonb),
            coalesce(details, '{}'::jsonb), coalesce(rechecks, '{}'::jsonb))
    on conflict (worker, started_at) do nothing;
  end if;

  if p_worker = 'crawl' and jsonb_typeof(purge->'ok') = 'boolean' then
    purge_at := (purge->>'at')::timestamptz;
    if (purge->>'ok')::boolean then
      select coalesce(jsonb_object_agg(c.key, c.value), '{}'::jsonb) into cleaned
      from jsonb_each(coalesce(purge->'counts', '{}'::jsonb)) c
      where c.key in ('notices', 'expired', 'ocr_cache', 'canvas_alerts', 'old_tombstones', 'team', 'qe',
                      'saved_deadline_reminders', 'ops_run_events', 'ops_ai_days')
        and jsonb_typeof(c.value) = 'number' and c.value::text ~ '^[0-9]{1,10}$';
      cleaned := jsonb_build_object('ok', true, 'counts', cleaned,
        'deleted', (select coalesce(sum(c.value::text::bigint), 0) from jsonb_each(cleaned) c));
    else
      cleaned := jsonb_build_object('ok', false, 'kind', case when purge->>'kind' = any(error_kinds)
        then purge->>'kind' else 'OtherError' end,
        'sqlstate', case when purge->>'sqlstate' = any(sqlstates) then purge->>'sqlstate' end);
    end if;
    insert into public.admin_ops_storage as s (id, purged_at, purge_result) values (1, purge_at, cleaned)
    on conflict (id) do update set purged_at = excluded.purged_at, purge_result = excluded.purge_result
      where excluded.purged_at > s.purged_at;

    -- Called by the regular crawl (twice an hour). Never run this from a dashboard or sample poll.
    begin
      update public.admin_ops_storage
        set measured_at = clock_timestamp(), bytes = pg_database_size(current_database())
        where id = 1 and (measured_at is null or measured_at <= now() - interval '1 hour');
    exception when query_canceled or others then
      raise warning 'admin ops database size recording failed';
    end;
  end if;
end $$;
revoke all on function public.admin_record_ops_run(text, timestamptz, timestamptz, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_record_ops_run(text, timestamptz, timestamptz, jsonb) to service_role;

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
        'failures_24h', b.count, 'last_failure_at', b.last_failure_at, 'last_failure_kind', b.kind)
        order by b.count desc, b.source_id) from board_errors b), '[]'::jsonb),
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
