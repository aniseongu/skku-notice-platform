-- 신고 숨김·복원 경로 정리 (2026-12-23, 마지막 보강).
--  * 신고 안전장치로 숨긴 글만 keep으로 복원한다. 숨기기 전 게시판(hidden_source)을 관리자 전용 표에 기록해 정확히 그 게시판으로 돌린다.
--    숨김 때 닫기 상태(closed_at)는 건드리지 않고, keep도 닫힌 글을 다시 열지 않는다.
--  * 다른 이유(종교·정치 표시, 작성자 철회, 운영진·관리자 조치)로 숨겨지면 안전장치 표시를 지워 keep이 되살리지 못하게 한다(club_hide).
--  * 복원 때 표시 검사를 다시 한다. 걸리면 숨긴 채 둔다.
--  * 숨김·복원·검토 대기 표시는 모두 감사 기록(행위자 포함)을 남긴다. 운영진은 숨겨진 글을 닫거나 확인할 수 없다.
begin;
set local lock_timeout = '3s';

alter table public.club_report_review add column if not exists hidden_source text
  check (hidden_source is null or hidden_source in ('club-campus', 'club-federation'));

create or replace function public.club_hide(p_id text, p_via text default 'report') returns void
language sql security definer set search_path = '' as $$
  update public.platform_notices set source_id = 'club-flagged' where id = p_id and source_id <> 'club-flagged';
  update public.club_submissions set hidden_at = coalesce(hidden_at, now()) where notice_id = p_id;
  update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, p_via) where notice_id = p_id;
  update public.club_report_review set auto_hidden = false, hidden_source = null where notice_id = p_id and auto_hidden;
$$;
revoke all on function public.club_hide(text, text) from public, anon, authenticated;

-- 신고 안전장치 숨김: 게시판만 옮기고 닫기·작성자 표시는 건드리지 않는다. 숨겼으면 true.
drop function if exists public.club_auto_hide_reported(text);
create or replace function public.club_auto_hide_reported(p_id text, p_actor uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare prior text; club bigint;
begin
  select n.source_id, m.club_id into prior, club from public.platform_notices n
    join public.notice_club_meta m on m.notice_id = n.id
   where n.id = p_id and n.source_id in ('club-campus', 'club-federation') for update of n;
  if prior is null then
    return false;
  end if;
  update public.platform_notices set source_id = 'club-flagged' where id = p_id;
  insert into public.club_report_review(notice_id, needs_review, flagged_at, auto_hidden, hidden_source)
  values (p_id, true, now(), true, prior)
  on conflict (notice_id) do update set auto_hidden = true, hidden_source = prior, needs_review = true;
  perform public.club_audit('auto_hide_reports', club, p_id, p_actor);
  return true;
end $$;
revoke all on function public.club_auto_hide_reported(text, uuid) from public, anon, authenticated;

create or replace function public.club_report(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); owner uuid; m public.notice_club_meta; rv public.club_report_review; fresh int; was_review boolean;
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
  was_review := coalesce(rv.needs_review, false);
  select count(*) into fresh from public.club_reports c
   where c.notice_id = p_notice_id and c.created_at > coalesce(rv.reviewed_at, '-infinity'::timestamptz);
  if fresh >= 3 and not was_review then
    insert into public.club_report_review(notice_id, needs_review, flagged_at) values (p_notice_id, true, now())
    on conflict (notice_id) do update set needs_review = true, flagged_at = now();
    perform public.club_audit('review_flagged', m.club_id, p_notice_id, u);
  end if;
  if fresh >= 8 then
    perform public.club_auto_hide_reported(p_notice_id, u);
  end if;
end $$;
revoke all on function public.club_report(text) from public, anon;
grant execute on function public.club_report(text) to authenticated, service_role;

create or replace function public.admin_resolve_club_report(p_notice_id text, p_action text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta; rv public.club_report_review; n public.platform_notices; flag text; restored boolean := false;
        actor uuid := (select auth.uid()); action text := p_action;
begin
  perform public.admin_require();
  if action is null or action not in ('keep', 'close', 'hide') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into m from public.notice_club_meta where notice_id = p_notice_id for update;
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  select * into n from public.platform_notices where id = p_notice_id;
  select * into rv from public.club_report_review where notice_id = p_notice_id;
  if action = 'keep' then
    -- 신고 안전장치로 숨긴 글만 복원한다(표시 검사를 다시 하고, 숨기기 전 게시판 그대로, 닫기 상태는 그대로).
    if coalesce(rv.auto_hidden, false) and rv.hidden_source is not null and n.source_id = 'club-flagged' then
      flag := coalesce(
        public.club_flag_reason(coalesce(n.title, '') || ' ' || coalesce(n.body, '') || ' ' ||
          coalesce((select c.name || ' ' || coalesce(c.op_summary, '') from public.clubs c where c.id = m.club_id), '')),
        m.flagged, (select c.flagged from public.clubs c where c.id = m.club_id));
      if flag is null then
        update public.platform_notices set source_id = rv.hidden_source where id = p_notice_id;
        restored := true;
      else
        update public.notice_club_meta set flagged = flag where notice_id = p_notice_id;
      end if;
    end if;
  elsif action = 'close' then
    update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, 'admin') where notice_id = p_notice_id;
  else
    perform public.club_hide(p_notice_id, 'admin');
  end if;
  insert into public.club_report_review(notice_id, needs_review, reviewed_at, flagged_at, auto_hidden, hidden_source)
  values (p_notice_id, false, now(), null, false, null)
  on conflict (notice_id) do update set needs_review = false, reviewed_at = now(), flagged_at = null, auto_hidden = false, hidden_source = null;
  perform public.club_audit('report_' || action || case when action = 'keep' and not restored and coalesce(rv.auto_hidden, false) then '_stayed_hidden' else '' end,
                            m.club_id, p_notice_id, actor);
end $$;
revoke all on function public.admin_resolve_club_report(text, text) from public, anon;
grant execute on function public.admin_resolve_club_report(text, text) to authenticated, service_role;

create or replace function public.club_close_recruitment(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta;
begin
  select mm.* into m from public.notice_club_meta mm join public.platform_notices n on n.id = mm.notice_id
   where mm.notice_id = p_notice_id and mm.official and n.source_id in ('club-campus', 'club-federation');
  if not found or m.club_id is null then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_require_operator(m.club_id);
  if m.closed_at is not null then
    return;
  end if;
  update public.notice_club_meta set closed_at = now(), closed_via = 'operator' where notice_id = p_notice_id;
  perform public.club_audit('close', m.club_id, p_notice_id, (select auth.uid()));
end $$;

create or replace function public.club_confirm_open(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta;
begin
  select mm.* into m from public.notice_club_meta mm join public.platform_notices n on n.id = mm.notice_id
   where mm.notice_id = p_notice_id and mm.official and mm.always_open and n.source_id in ('club-campus', 'club-federation');
  if not found or m.club_id is null or m.closed_at is not null then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_require_operator(m.club_id);
  update public.notice_club_meta set confirmed_at = now(), confirm_notified_at = null where notice_id = p_notice_id;
  delete from public.club_confirm_requests where notice_id = p_notice_id;
  perform public.club_audit('confirm_open', m.club_id, p_notice_id, (select auth.uid()));
end $$;

revoke all on function public.club_close_recruitment(text), public.club_confirm_open(text) from public, anon;
grant execute on function public.club_close_recruitment(text), public.club_confirm_open(text) to authenticated, service_role;

create or replace function public.club_sweep_open_posts() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare closed int := 0; asked int := 0; hidden int := 0; r record;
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
  -- 신고가 3건 이상인데 72시간 넘게 검토되지 않은 공식·블로그 글은 검토 전까지 숨긴다(관리자가 keep하면 복원).
  for r in
    select v.notice_id from public.club_report_review v
      join public.notice_club_meta m on m.notice_id = v.notice_id
      join public.platform_notices n on n.id = v.notice_id and n.source_id in ('club-campus', 'club-federation')
     where v.needs_review and not v.auto_hidden and v.flagged_at <= now() - interval '72 hours'
       and (select count(*) from public.club_reports c where c.notice_id = v.notice_id
             and c.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)) >= 3
  loop
    if public.club_auto_hide_reported(r.notice_id, null) then
      hidden := hidden + 1;
    end if;
  end loop;
  return jsonb_build_object('closed', closed, 'asked', asked, 'hidden', hidden);
end $$;
revoke all on function public.club_sweep_open_posts() from public, anon, authenticated;
grant execute on function public.club_sweep_open_posts() to service_role;

commit;
