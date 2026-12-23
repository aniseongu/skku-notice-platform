-- 신고 검토 보강 (2026-12-23).
--  * 검토 상태(needs_review·reviewed_at·flagged_at·auto_hidden)는 관리자만 보는 표 club_report_review로 옮기고 notice_club_meta의 열은 지운다
--    (로그인 사용자가 읽는 표라 어떤 글이 신고됐는지 드러난다).
--  * 공식·블로그 글: 3명 신고 시 검토 대기, 8명 신고 또는 3명 이상이 72시간 넘게 검토 안 되면(매일 정리) 검토 전까지 숨긴다.
--    관리자가 keep하면 복원하고, keep 이후에 들어온 신고만 다음 기준에 센다(예전 신고 행은 남긴다).
begin;
set local lock_timeout = '3s';

create table if not exists public.club_report_review (
  notice_id text primary key references public.platform_notices(id) on delete cascade,
  needs_review boolean not null default false,
  reviewed_at timestamptz,
  flagged_at timestamptz,
  auto_hidden boolean not null default false
);
alter table public.club_report_review enable row level security;
revoke all on public.club_report_review from public, anon, authenticated;
grant all on public.club_report_review to service_role;
insert into public.club_report_review(notice_id, needs_review, flagged_at)
select notice_id, true, now() from public.notice_club_meta where needs_review on conflict do nothing;

-- 숨겼던 글을 되살릴 때: 종교·정치 표시가 없는 글만 원래 게시판으로 돌린다.
create or replace function public.club_auto_hide_reported(p_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.club_hide(p_id, 'report');
  update public.club_report_review set auto_hidden = true where notice_id = p_id;
end $$;
revoke all on function public.club_auto_hide_reported(text) from public, anon, authenticated;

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
    end if;
    return;
  end if;
  select * into rv from public.club_report_review where notice_id = p_notice_id;
  select count(*) into fresh from public.club_reports c
   where c.notice_id = p_notice_id and c.created_at > coalesce(rv.reviewed_at, '-infinity'::timestamptz);
  if fresh >= 3 then
    insert into public.club_report_review(notice_id, needs_review, flagged_at) values (p_notice_id, true, now())
    on conflict (notice_id) do update
      set needs_review = true, flagged_at = case when public.club_report_review.needs_review then public.club_report_review.flagged_at else now() end;
  end if;
  if fresh >= 8 then
    perform public.club_auto_hide_reported(p_notice_id);
  end if;
end $$;
revoke all on function public.club_report(text) from public, anon;
grant execute on function public.club_report(text) to authenticated, service_role;

create or replace function public.admin_list_reported_club_posts()
returns table (notice_id text, title text, club_name text, official boolean, origin text, report_count integer,
               last_reported_at timestamptz, needs_review boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select r.notice_id, n.title, c.name, m.official, m.origin, count(*)::int, max(r.created_at), coalesce(v.needs_review, false)
    from public.club_reports r
    join public.platform_notices n on n.id = r.notice_id
    join public.notice_club_meta m on m.notice_id = r.notice_id
    left join public.club_report_review v on v.notice_id = r.notice_id
    left join public.clubs c on c.id = m.club_id
   where (m.origin <> 'submitted' or m.official) and r.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)
   group by r.notice_id, n.title, c.name, m.official, m.origin, v.needs_review
   order by coalesce(v.needs_review, false) desc, max(r.created_at) desc limit 100;
end $$;

create or replace function public.admin_resolve_club_report(p_notice_id text, p_action text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta; rv public.club_report_review;
begin
  perform public.admin_require();
  if p_action is null or p_action not in ('keep', 'close', 'hide') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into m from public.notice_club_meta where notice_id = p_notice_id for update;
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  select * into rv from public.club_report_review where notice_id = p_notice_id;
  if p_action = 'keep' then
    if coalesce(rv.auto_hidden, false) and m.flagged is null then
      update public.platform_notices set source_id = case when m.category = 'federation' then 'club-federation' else 'club-campus' end
       where id = p_notice_id and source_id = 'club-flagged';
      update public.club_submissions set hidden_at = null where notice_id = p_notice_id;
      update public.notice_club_meta set closed_at = null, closed_via = null where notice_id = p_notice_id and closed_via = 'report';
    end if;
  elsif p_action = 'close' then
    update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = 'admin' where notice_id = p_notice_id;
  elsif p_action = 'hide' then
    perform public.club_hide(p_notice_id, 'admin');
    update public.notice_club_meta set closed_via = 'admin' where notice_id = p_notice_id;
  end if;
  insert into public.club_report_review(notice_id, needs_review, reviewed_at, flagged_at, auto_hidden)
  values (p_notice_id, false, now(), null, false)
  on conflict (notice_id) do update set needs_review = false, reviewed_at = now(), flagged_at = null, auto_hidden = false;
  perform public.club_audit('report_' || p_action, m.club_id, p_notice_id, (select auth.uid()));
end $$;
revoke all on function public.admin_list_reported_club_posts(), public.admin_resolve_club_report(text, text) from public, anon;
grant execute on function public.admin_list_reported_club_posts(), public.admin_resolve_club_report(text, text) to authenticated, service_role;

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
    select v.notice_id, m.club_id from public.club_report_review v join public.notice_club_meta m on m.notice_id = v.notice_id
     where v.needs_review and not v.auto_hidden and v.flagged_at <= now() - interval '72 hours'
       and (select count(*) from public.club_reports c where c.notice_id = v.notice_id
             and c.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)) >= 3
  loop
    perform public.club_auto_hide_reported(r.notice_id);
    perform public.club_audit('auto_hide_reports', r.club_id, r.notice_id, null);
    hidden := hidden + 1;
  end loop;
  return jsonb_build_object('closed', closed, 'asked', asked, 'hidden', hidden);
end $$;
revoke all on function public.club_sweep_open_posts() from public, anon, authenticated;
grant execute on function public.club_sweep_open_posts() to service_role;

alter table public.notice_club_meta drop column if exists needs_review;

commit;
