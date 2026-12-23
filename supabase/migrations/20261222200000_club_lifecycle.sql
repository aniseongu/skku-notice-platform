-- 동아리 모집의 상태·조기 마감·"아직 모집 중?" 확인 (2026-12-22).
--  * club_notice_status 뷰: 날짜에서 상태(upcoming/open/closing_soon/closed)와 확인 필요(needs_confirm)를 계산한다.
--  * 조기 마감: notice_club_meta.closed_at·closed_via. 마감한 사람(closed_by)은 열에 두지 않고 관리자만 읽는 감사 기록(club_audit_log)에 남긴다
--    (notice_club_meta는 로그인 사용자가 읽는 표라 열을 두면 작성자·운영진이 드러난다).
--  * 상시 모집은 30일이면 확인 필요, 60일이 지나도 확인이 없으면 자동 마감(closed_via 'deadline'). 학생 제보도 60일 뒤 자동 마감한다.
--    확인 요청은 club_confirm_requests에 쌓고(글당 30일에 한 번), 운영진은 club_pending_confirms()로 본다. 푸시 발송은 아직 이 표를 읽지 않는다.
begin;
set local lock_timeout = '3s';

alter table public.notice_club_meta
  add column if not exists closed_at timestamptz,
  add column if not exists closed_via text,
  add column if not exists confirmed_at timestamptz,
  add column if not exists confirm_notified_at timestamptz;
alter table public.notice_club_meta drop constraint if exists notice_club_meta_closed_via_check;
alter table public.notice_club_meta add constraint notice_club_meta_closed_via_check
  check (closed_via is null or closed_via in ('deadline', 'operator', 'report', 'admin', 'author'));
alter table public.notice_club_meta drop constraint if exists notice_club_meta_closed_pair;
alter table public.notice_club_meta add constraint notice_club_meta_closed_pair check ((closed_at is null) = (closed_via is null)) not valid;

create table if not exists public.club_confirm_requests (
  notice_id text not null references public.platform_notices(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  pushed_at timestamptz,
  primary key (notice_id, user_id)
);
alter table public.club_confirm_requests enable row level security;
revoke all on public.club_confirm_requests from public, anon, authenticated;
grant all on public.club_confirm_requests to service_role;

create or replace function public.club_status(p_starts date, p_ends timestamptz, p_closed timestamptz) returns text
language sql stable set search_path = '' as $$
  select case
    when p_closed is not null or (p_ends is not null and p_ends <= now()) then 'closed'
    when p_starts is not null and p_starts > (now() at time zone 'Asia/Seoul')::date then 'upcoming'
    when p_ends is not null and p_ends <= now() + interval '3 days' then 'closing_soon'
    else 'open' end;
$$;
revoke all on function public.club_status(date, timestamptz, timestamptz) from public, anon;
grant execute on function public.club_status(date, timestamptz, timestamptz) to authenticated, service_role;

create or replace view public.club_notice_status with (security_invoker = true) as
select m.notice_id,
       public.club_status(m.starts_on, m.ends_at, m.closed_at) as status,
       (m.always_open and m.closed_at is null and coalesce(m.confirmed_at, n.first_seen) <= now() - interval '30 days') as needs_confirm
  from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id;
revoke all on public.club_notice_status from public, anon, authenticated;
grant select on public.club_notice_status to authenticated, service_role;

-- 신고 숨김·본인 내리기도 닫힌 사유를 남긴다(예전 1인자 club_hide는 지운다).
drop function if exists public.club_hide(text);
create or replace function public.club_hide(p_id text, p_via text default 'report') returns void
language sql security definer set search_path = '' as $$
  update public.platform_notices set source_id = 'club-flagged' where id = p_id and source_id <> 'club-flagged';
  update public.club_submissions set hidden_at = coalesce(hidden_at, now()) where notice_id = p_id;
  update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, p_via) where notice_id = p_id;
$$;
revoke all on function public.club_hide(text, text) from public, anon, authenticated;

create or replace function public.club_withdraw(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid();
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  perform public.club_rate(u, 'withdraw', 20);
  if not exists (select 1 from public.club_submissions where notice_id = p_notice_id and submitted_by = u) then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_hide(p_notice_id, 'author');
  perform public.club_audit('withdraw', null, p_notice_id, u);
end $$;
revoke all on function public.club_withdraw(text) from public, anon;
grant execute on function public.club_withdraw(text) to authenticated, service_role;

-- 운영진: 자기 동아리의 공식 공고를 일찍 마감한다.
create or replace function public.club_close_recruitment(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta;
begin
  select * into m from public.notice_club_meta where notice_id = p_notice_id and official;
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
  select * into m from public.notice_club_meta where notice_id = p_notice_id and official and always_open;
  if not found or m.club_id is null or m.closed_at is not null then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_require_operator(m.club_id);
  update public.notice_club_meta set confirmed_at = now(), confirm_notified_at = null where notice_id = p_notice_id;
  delete from public.club_confirm_requests where notice_id = p_notice_id;
  perform public.club_audit('confirm_open', m.club_id, p_notice_id, (select auth.uid()));
end $$;

create or replace function public.club_pending_confirms()
returns table (notice_id text, club_id bigint, title text, open_since timestamptz)
language sql stable security definer set search_path = '' as $$
  select r.notice_id, m.club_id, n.title, n.first_seen
    from public.club_confirm_requests r
    join public.notice_club_meta m on m.notice_id = r.notice_id and m.closed_at is null and m.always_open
    join public.platform_notices n on n.id = r.notice_id
   where r.user_id = (select auth.uid()) and public.club_is_operator(m.club_id)
   order by r.created_at desc limit 20;
$$;

create or replace function public.admin_close_club_recruitment(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.admin_require();
  update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, 'admin') where notice_id = p_notice_id;
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_audit('admin_close', (select club_id from public.notice_club_meta where notice_id = p_notice_id), p_notice_id, (select auth.uid()));
end $$;

-- 매일 한 번(워커): 60일 넘게 확인 없는 상시 모집을 닫고, 30일 넘은 공식 상시 모집은 운영진에게 확인을 요청한다.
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

revoke all on function public.club_close_recruitment(text), public.club_confirm_open(text), public.club_pending_confirms(),
  public.admin_close_club_recruitment(text), public.club_sweep_open_posts() from public, anon;
grant execute on function public.club_close_recruitment(text), public.club_confirm_open(text), public.club_pending_confirms(),
  public.admin_close_club_recruitment(text) to authenticated, service_role;
grant execute on function public.club_sweep_open_posts() to service_role;
revoke execute on function public.club_sweep_open_posts() from authenticated;

commit;
