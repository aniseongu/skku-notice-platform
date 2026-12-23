-- 신고 처리 단순화 (2026-12-23, 사용자 결정).
--  * 학생 제보: 3명 신고 시 숨김(그대로). 공식·블로그 글: 신고는 기록만 하고 보임·숨김을 자동으로 바꾸지 않는다.
--    마지막 검토 이후 3건이 되면 관리자 검토 표(club_report_review)에 올리고 admin_ops_status의 club_reports에 보인다.
--  * 처리는 관리자만, 한 방향: dismiss(신고 무시, 이후 신고만 다시 센다) / close / hide. 되살리기는 admin_restore_club_post로 게시판을 직접 정한다.
--  * 자동 숨김(8건)·72시간 정리·keep 복원은 없앤다. 운영진 경로와 정리 작업은 숨긴 글을 다시 보이게 하지 않는다.
begin;
set local lock_timeout = '3s';

drop function if exists public.club_auto_hide_reported(text, uuid);

create or replace function public.club_hide(p_id text, p_via text default 'report') returns void
language sql security definer set search_path = '' as $$
  update public.platform_notices set source_id = 'club-flagged' where id = p_id and source_id <> 'club-flagged';
  update public.club_submissions set hidden_at = coalesce(hidden_at, now()) where notice_id = p_id;
  update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, p_via) where notice_id = p_id;
$$;
revoke all on function public.club_hide(text, text) from public, anon, authenticated;

create or replace function public.club_report(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); owner uuid; m public.notice_club_meta; rv public.club_report_review; fresh int;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('club_user:' || u::text, 0));
  if exists (select 1 from public.club_reports where notice_id = p_notice_id and reporter_id = u) then
    return;
  end if;
  select mm.* into m from public.notice_club_meta mm join public.platform_notices n on n.id = mm.notice_id
   where mm.notice_id = p_notice_id and n.source_id in ('club-campus', 'club-federation');
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  select s.submitted_by into owner from public.club_submissions s where s.notice_id = p_notice_id and s.hidden_at is null;
  if (m.origin = 'submitted' and not m.official and owner is null) or owner = u then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_rate(u, 'report', 20);
  insert into public.club_reports(notice_id, reporter_id) values (p_notice_id, u);
  if m.origin = 'submitted' and not m.official then
    if (select count(*) from public.club_reports where notice_id = p_notice_id) >= 3 then
      perform public.club_hide(p_notice_id);
      perform public.club_audit('hide_reports', m.club_id, p_notice_id, u);
    end if;
    return;
  end if;
  select * into rv from public.club_report_review where notice_id = p_notice_id;
  select count(*) into fresh from public.club_reports c
   where c.notice_id = p_notice_id and c.created_at > coalesce(rv.reviewed_at, '-infinity'::timestamptz);
  if fresh >= 3 and not coalesce(rv.needs_review, false) then
    insert into public.club_report_review(notice_id, needs_review, flagged_at) values (p_notice_id, true, now())
    on conflict (notice_id) do update set needs_review = true, flagged_at = now();
    perform public.club_audit('review_flagged', m.club_id, p_notice_id, u);
  end if;
end $$;
revoke all on function public.club_report(text) from public, anon;
grant execute on function public.club_report(text) to authenticated, service_role;

create or replace function public.admin_resolve_club_report(p_notice_id text, p_action text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta; actor uuid := (select auth.uid());
begin
  perform public.admin_require();
  if p_action is null or p_action not in ('dismiss', 'close', 'hide') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into m from public.notice_club_meta where notice_id = p_notice_id for update;
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if p_action = 'close' then
    update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, 'admin') where notice_id = p_notice_id;
  elsif p_action = 'hide' then
    perform public.club_hide(p_notice_id, 'admin');
  end if;
  insert into public.club_report_review(notice_id, needs_review, reviewed_at, flagged_at)
  values (p_notice_id, false, now(), null)
  on conflict (notice_id) do update set needs_review = false, reviewed_at = now(), flagged_at = null;
  perform public.club_audit('report_' || p_action, m.club_id, p_notice_id, actor);
end $$;
revoke all on function public.admin_resolve_club_report(text, text) from public, anon;
grant execute on function public.admin_resolve_club_report(text, text) to authenticated, service_role;

-- 숨긴 글을 관리자가 게시판을 직접 골라 되살린다. 표시 검사에 걸리면 그대로 두고, 닫기 상태는 건드리지 않는다. 되살렸으면 true.
create or replace function public.admin_restore_club_post(p_notice_id text, p_source_id text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta; n public.platform_notices; flag text; actor uuid := (select auth.uid());
begin
  perform public.admin_require();
  if p_source_id is null or p_source_id not in ('club-campus', 'club-federation') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into m from public.notice_club_meta where notice_id = p_notice_id for update;
  select * into n from public.platform_notices where id = p_notice_id for update;
  if m.notice_id is null or n.id is null or n.source_id <> 'club-flagged' then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  flag := coalesce(
    public.club_flag_reason(coalesce(n.title, '') || ' ' || coalesce(n.body, '') || ' ' ||
      coalesce((select c.name || ' ' || coalesce(c.op_summary, '') from public.clubs c where c.id = m.club_id), '')),
    m.flagged, (select c.flagged from public.clubs c where c.id = m.club_id));
  if flag is not null then
    update public.notice_club_meta set flagged = flag where notice_id = p_notice_id;
    perform public.club_audit('restore_blocked_flag', m.club_id, p_notice_id, actor);
    return false;
  end if;
  update public.platform_notices set source_id = p_source_id where id = p_notice_id;
  update public.club_submissions set hidden_at = null where notice_id = p_notice_id;
  perform public.club_audit('restore', m.club_id, p_notice_id, actor);
  return true;
end $$;
revoke all on function public.admin_restore_club_post(text, text) from public, anon;
grant execute on function public.admin_restore_club_post(text, text) to authenticated, service_role;

create or replace function public.club_sweep_open_posts() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare closed int := 0; asked int := 0; r record;
begin
  for r in
    select m.notice_id, m.club_id from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id
     where m.always_open and m.closed_at is null and coalesce(m.confirmed_at, n.first_seen) <= now() - interval '60 days'
  loop
    update public.notice_club_meta set closed_at = now(), closed_via = 'deadline' where notice_id = r.notice_id;
    perform public.club_audit('auto_close', r.club_id, r.notice_id, null);
    closed := closed + 1;
  end loop;
  -- 마감일도 상시 표시도 없는 글(블로그·학교 공지)은 처음 본 지 60일이 지나면 닫는다.
  for r in
    select m.notice_id, m.club_id from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id
     where not m.always_open and m.ends_at is null and m.closed_at is null and n.first_seen <= now() - interval '60 days'
  loop
    update public.notice_club_meta set closed_at = now(), closed_via = 'deadline' where notice_id = r.notice_id;
    perform public.club_audit('auto_close', r.club_id, r.notice_id, null);
    closed := closed + 1;
  end loop;
  with due as (
    select m.notice_id, m.club_id from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id
     where m.always_open and m.closed_at is null and m.official and m.club_id is not null
       and coalesce(m.confirmed_at, n.first_seen) <= now() - interval '30 days'
       and (m.confirm_notified_at is null or m.confirm_notified_at <= now() - interval '30 days')
  ), ins as (
    insert into public.club_confirm_requests(notice_id, user_id, created_at, pushed_at)
    select d.notice_id, o.user_id, now(), null from due d join public.club_operators o on o.club_id = d.club_id
    on conflict (notice_id, user_id) do update set created_at = now(), pushed_at = null
    returning 1
  ), mark as (
    update public.notice_club_meta m set confirm_notified_at = now() where m.notice_id in (select notice_id from due) returning 1
  )
  select count(*) into asked from ins;
  return jsonb_build_object('closed', closed, 'asked', asked);
end $$;

revoke all on function public.club_sweep_open_posts() from public, anon, authenticated;
grant execute on function public.club_sweep_open_posts() to service_role;

create or replace function public.admin_ops_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb;
  dormant_ids uuid[] := '{}';
begin
  perform public.admin_require();
  -- 대기열 또는 늦은 구독 게시판을 집계할 때만 워커와 같은 휴면 기준을 읽는다.
  -- 조회 실패 시에는 모두 활성으로 보고 실제 대기 경고를 놓치지 않는다.
  if exists (select 1 from public.user_notice_graduation_assessments g where g.status = 'PENDING')
     or exists (
    select 1 from public.platform_sources s
    where s.on_demand and not s.external and not coalesce(s.coop, false)
      and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
      and exists (select 1 from public.user_source_subscriptions u where u.source_id = s.id
                  and (s.last_success_at is not null or u.created_at < now() - interval '1 hour'))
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
      'graduation_pending', (select count(*) from public.user_notice_graduation_assessments g
                             where g.status = 'PENDING' and g.user_id <> all (dormant_ids)),
      'graduation_dormant', (select count(*) from public.user_notice_graduation_assessments g
                             where g.status = 'PENDING' and g.user_id = any (dormant_ids)),
      'key_errors_24h', (select count(*) from public.admin_key_signals() k where k.error_at > now() - interval '24 hours'),
      'limited_24h', (select count(*) from public.admin_key_signals() k where k.limited_at > now() - interval '24 hours'),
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
          -- 수집은 30분마다 돈다. 한 번도 수집된 적 없는 게시판은 구독 뒤 1시간까지 첫 수집을 기다린다.
          -- 이미 수집하던 게시판은 다시 구독해도 유예하지 않는다(진짜 장애를 가리지 않게).
          and (s.last_success_at is not null or u.created_at < now() - interval '1 hour')
      ))
        and not coalesce(s.coop, false)
        and not s.club   -- 동아리 출처는 학교 수집·링커리어 실행에서 파생돼 별도 늦음 경고를 두지 않는다
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb),
    -- 신고가 쌓여 관리자 검토가 필요한 공식·블로그 동아리 글(숨김·닫기는 관리자만 정한다)
    'club_reports', jsonb_build_object(
      'pending', (select count(*) from public.club_report_review v where v.needs_review),
      'items', coalesce((select jsonb_agg(jsonb_build_object('notice_id', x.notice_id, 'title', x.title, 'reports', x.reports) order by x.flagged_at)
                           from (select v.notice_id, n.title, v.flagged_at,
                                        (select count(*) from public.club_reports c where c.notice_id = v.notice_id
                                          and c.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)) as reports
                                   from public.club_report_review v join public.platform_notices n on n.id = v.notice_id
                                  where v.needs_review order by v.flagged_at limit 10) x), '[]'::jsonb))
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_status() from public, anon;
grant execute on function public.admin_ops_status() to authenticated;

alter table public.club_report_review drop column if exists auto_hidden, drop column if exists hidden_source;

commit;
