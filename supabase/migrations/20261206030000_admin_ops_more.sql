-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
begin;

create table public.admin_ops_workers (
  worker text primary key,
  started_at timestamptz not null,
  finished_at timestamptz not null,
  duration_ms bigint,
  candidate_ms bigint,
  last_success_at timestamptz,
  failure_started_at timestamptz,
  last_failure jsonb,
  invocation_id text check (invocation_id ~ '^[0-9a-f]{32}$'),
  prev_success_at timestamptz
);
create table public.admin_ops_run_events (
  worker text not null,
  started_at timestamptz not null,
  finished_at timestamptz not null,
  expired_404 integer not null,
  expired_410 integer not null,
  board_failures jsonb not null,
  primary key (worker, started_at)
);
create index on public.admin_ops_run_events (finished_at);
create table public.admin_ops_storage (
  id integer primary key check (id = 1),
  measured_at timestamptz,
  bytes bigint,
  purged_at timestamptz not null,
  purge_result jsonb not null
);
create table public.admin_ops_ai_days (
  day date not null,
  provider text not null check (provider in ('gemini', 'groq')),
  http_429 bigint not null,
  local_cap bigint not null,
  primary key (day, provider)
);

alter table public.admin_ops_workers enable row level security;
alter table public.admin_ops_run_events enable row level security;
alter table public.admin_ops_storage enable row level security;
alter table public.admin_ops_ai_days enable row level security;
revoke all on public.admin_ops_workers, public.admin_ops_run_events, public.admin_ops_storage,
  public.admin_ops_ai_days from public, anon, authenticated, service_role;

create function public.admin_record_ops_run(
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
  if gone_404 > 0 or gone_410 > 0 or boards is not null then
    insert into public.admin_ops_run_events values
      (p_worker, p_started_at, p_finished_at, gone_404, gone_410, coalesce(boards, '{}'::jsonb))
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

create function public.admin_record_ops_ai_limits(p_counts jsonb) returns void
language plpgsql security definer set search_path = '' set lock_timeout = '500ms' as $$
begin
  if jsonb_typeof(p_counts) is distinct from 'array' or octet_length(p_counts::text) > 4000 then
    raise exception 'invalid_ops_ai_counts' using errcode = '22023';
  end if;
  insert into public.admin_ops_ai_days as d (day, provider, http_429, local_cap)
  select c.day, c.provider, sum(greatest(c.http_429, 0)), sum(greatest(c.local_cap, 0))
  from jsonb_to_recordset(p_counts) as c(day date, provider text, http_429 integer, local_cap integer)
  where c.provider in ('gemini', 'groq') and c.day between (now() at time zone 'UTC')::date - 1
                                                           and (now() at time zone 'UTC')::date
  group by c.day, c.provider
  on conflict (day, provider) do update set
    http_429 = d.http_429 + excluded.http_429, local_cap = d.local_cap + excluded.local_cap;
end $$;
revoke all on function public.admin_record_ops_ai_limits(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.admin_record_ops_ai_limits(jsonb) to service_role;

-- Keep real sampler points distinguishable from the status worker's fallback graph points.
alter table public.admin_server_history add column from_sampler boolean not null default false;
create index on public.admin_server_history (collected_at desc) where from_sampler;

create function public.admin_observe_ops_workers(p_units jsonb) returns void
language plpgsql set search_path = '' as $$
declare
  unit record;
  started timestamptz;
  finished timestamptz;
  latest_sample timestamptz;
  sample_baseline timestamptz;
  kind text;
  invocation text;
begin
  for unit in
    select u.key, u.value from jsonb_each(p_units) u
    where u.key in ('crawl', 'jasoseol', 'ocr', 'judge', 'push', 'canvas', 'gcal', 'indexnow', 'api')
  loop
    started := (unit.value->>'started_at')::timestamptz;
    finished := (unit.value->>'finished_at')::timestamptz;
    invocation := case when unit.value->>'invocation_id' ~ '^[0-9a-f]{32}$' then unit.value->>'invocation_id' end;
    if invocation is not null and started is not null and finished >= started
       and unit.value->>'active' in ('inactive', 'failed') and unit.value->>'result' <> 'success' then
      -- A final systemd failure replaces success or partial failure from the same invocation.
      kind := case unit.value->>'result'
        when 'timeout' then 'Timeout' when 'signal' then 'Killed' when 'exit-code' then 'ExitCode'
        else 'UnitFailure' end;
      update public.admin_ops_workers w set
        last_failure = jsonb_build_object('at', finished, 'stage', 'systemd', 'kind', kind, 'sqlstate', null,
          'duration_ms', (extract(epoch from finished - w.started_at) * 1000)::bigint),
        failure_started_at = greatest(w.failure_started_at, w.started_at),
        last_success_at = case when w.last_success_at >= w.started_at then w.prev_success_at else w.last_success_at end
      where w.worker = unit.key and w.invocation_id = invocation
        and (w.last_success_at >= w.started_at
          or (w.failure_started_at = w.started_at and w.last_failure @> '{"partial":true}'::jsonb))
        and w.last_failure is distinct from jsonb_build_object('at', finished, 'stage', 'systemd', 'kind', kind,
          'sqlstate', null, 'duration_ms', (extract(epoch from finished - w.started_at) * 1000)::bigint);
    end if;
    if started is null or started <= (select w.started_at from public.admin_ops_workers w where w.worker = unit.key) then
      continue;
    end if;
    if unit.key = 'api' and unit.value->>'active' = 'active' then
      finished := started;
      kind := null;
    elsif finished >= started and unit.value->>'active' in ('inactive', 'failed') then
      kind := case unit.value->>'result'
        when 'success' then case when unit.value->>'active' = 'failed' then 'UnitFailure' end
        when 'timeout' then 'Timeout' when 'signal' then 'Killed' when 'exit-code' then 'ExitCode'
        else 'UnitFailure' end;
    else
      continue;
    end if;
    perform public.admin_record_ops_run(unit.key, started, finished, jsonb_build_object(
      'stage', 'systemd', 'kind', kind,
      'duration_ms', (extract(epoch from finished - started) * 1000)::bigint));
  end loop;

  perform public.admin_record_ops_run('status', now(), now(), '{}'::jsonb);
  select h.collected_at into latest_sample
    from public.admin_server_history h where h.from_sampler order by h.collected_at desc limit 1;
  if latest_sample is not null then
    perform public.admin_record_ops_run('sampler', latest_sample, latest_sample, '{}'::jsonb);
  end if;
  sample_baseline := coalesce(latest_sample, (p_units->'sampler'->>'started_at')::timestamptz);
  if sample_baseline < now() - interval '90 seconds' then
    -- Deterministic timestamp: one failure per observed gap, even across many status ticks.
    finished := sample_baseline + interval '90 seconds';
    perform public.admin_record_ops_run('sampler', finished, finished,
      '{"stage":"sample","kind":"SampleMissing"}'::jsonb);
  end if;
end $$;
revoke all on function public.admin_observe_ops_workers(jsonb) from public, anon, authenticated, service_role;

create function public.admin_ops_more() returns jsonb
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
  begin
    perform public.admin_observe_ops_workers(coalesce(p_snapshot->'units', '{}'::jsonb));
  exception when query_canceled or others then
    raise warning 'admin ops worker observation failed';
  end;
end $$;
revoke all on function public.admin_record_server_status(jsonb) from public, anon, authenticated;
grant execute on function public.admin_record_server_status(jsonb) to service_role;

create or replace function public.admin_record_server_sample(p_mem_used_pct real, p_swap_used_pct real, p_load1 real)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_mem_used_pct is null or p_mem_used_pct < 0 or p_mem_used_pct > 100
     or (p_swap_used_pct is not null and (p_swap_used_pct < 0 or p_swap_used_pct > 100))
     or p_load1 is null or p_load1 < 0 or p_load1 > 1000 then
    raise exception 'invalid_sample' using errcode = '22023';
  end if;
  insert into public.admin_server_history(collected_at, mem_used_pct, swap_used_pct, load1, from_sampler)
    values (now(), round(p_mem_used_pct::numeric, 1), round(p_swap_used_pct::numeric, 1), round(p_load1::numeric, 2), true)
    on conflict (collected_at) do nothing;
  perform public.admin_trim_server_history();
end $$;
revoke all on function public.admin_record_server_sample(real, real, real) from public, anon, authenticated;
grant execute on function public.admin_record_server_sample(real, real, real) to service_role;

create or replace function public.purge_expired_data(
  p_closed_days integer default 30, p_stale_days integer default 90, p_limit integer default 500
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  gone text[];
  notices integer := 0;
  coop integer := 0;
  ocr integer := 0;
  alerts integer := 0;
  marks integer := 0;
  team integer := 0;
  qe integer := 0;
  saved_reminders integer := 0;
  ops_events integer := 0;
  ops_ai integer := 0;
begin
  -- expires_at이 지난 공지는 저장한 사용자가 있어도 지운다(딸린 사용자 행은 on delete cascade). 번호는 기록하지 않는다.
  delete from public.platform_notices where id in (
    select n.id from public.platform_notices n
    where n.expires_at is not null and n.expires_at < now()
    order by n.expires_at
    limit greatest(p_limit, 0));
  get diagnostics coop = row_count;

  select coalesce(array_agg(x.id), '{}') into gone from (
    select n.id from public.platform_notices n
    where ((n.deadline is not null and n.deadline < now() - make_interval(days => p_closed_days))
        or (n.deadline is null and n.first_seen < now() - make_interval(days => p_stale_days)))
      and n.expires_at is null
      and not exists (select 1 from public.user_notice_states s where s.notice_id = n.id and s.is_saved)
    order by n.first_seen
    limit greatest(p_limit, 0)
  ) x;
  insert into public.platform_notice_tombstones (id) select unnest(gone) on conflict do nothing;
  delete from public.platform_notices where id = any(gone);
  get diagnostics notices = row_count;

  with orphan as (
    select c.content_sha256, c.engine_version from public.platform_ocr_cache c
    where c.processed_at < now() - interval '7 days'
      and not exists (select 1 from public.platform_notice_images i
                      where i.content_sha256 = c.content_sha256 and i.engine_version = c.engine_version)
    limit greatest(p_limit, 0)
  )
  delete from public.platform_ocr_cache c using orphan o
   where c.content_sha256 = o.content_sha256 and c.engine_version = o.engine_version;
  get diagnostics ocr = row_count;

  delete from public.user_canvas_alerts where status = 'sent' and updated_at < now() - interval '30 days';
  get diagnostics alerts = row_count;

  delete from public.platform_notice_tombstones where deleted_at < now() - interval '400 days';
  get diagnostics marks = row_count;

  -- 팀 모집: 마감 30일·삭제 7일 지난 글과 2일 지난 빈도 기록(team_purge_expired는 security definer, 지운 글 수를 돌려준다).
  team := public.team_purge_expired();
  qe := public.qe_purge();
  delete from public.saved_deadline_reminder_history where id in (
    select h.id from public.saved_deadline_reminder_history h
    where h.updated_at < now() - interval '90 days'
    order by h.updated_at, h.id
    limit greatest(p_limit, 0));
  get diagnostics saved_reminders = row_count;

  begin
    delete from public.admin_ops_run_events where finished_at < now() - interval '14 days';
    get diagnostics ops_events = row_count;

    delete from public.admin_ops_ai_days where day < (now() at time zone 'UTC')::date - 14;
    get diagnostics ops_ai = row_count;
  exception when query_canceled or others then
    ops_events := 0;
    ops_ai := 0;
    raise warning 'admin ops retention cleanup failed';
  end;

  return jsonb_build_object('notices', notices, 'expired', coop, 'ocr_cache', ocr, 'canvas_alerts', alerts, 'old_tombstones', marks, 'team', team, 'qe', qe,
                            'saved_deadline_reminders', saved_reminders, 'ops_run_events', ops_events, 'ops_ai_days', ops_ai);
end $$;
revoke all on function public.purge_expired_data(integer, integer, integer) from public, anon, authenticated;
grant execute on function public.purge_expired_data(integer, integer, integer) to service_role;

commit;
