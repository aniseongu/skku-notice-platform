-- 동아리 모집: 약관을 지키는 경로로 바꾼다(2026-12-22).
--  * 에브리타임 수집 기반(ops_secrets·ops_action_log·admin_everytime_status)을 없앤다. 운영에는 아직 올라가지 않았다.
--  * 출처(origin)는 blog(동아리 공식 블로그 RSS)와 submitted(사용자가 직접 올림)가 새로 생긴다.
--  * 직접 올리기 RPC club_submit_recruitment, 신고·본인 내리기·내 글 조회 RPC. 작성자는 club_submissions에만 있고
--    authenticated는 그 표를 읽지 못한다(RLS 켬 + 권한 없음).
begin;
set local lock_timeout = '3s';

-- 1) 에브리타임 흔적 정리
delete from public.platform_notices
 where id in (select notice_id from public.notice_club_meta where origin = 'everytime');
delete from public.club_collection_state where key like 'everytime-%';
drop function if exists public.admin_everytime_status();
drop function if exists public.ops_rate_limit_hit(uuid, text, int, interval);
drop table if exists public.ops_action_log;
drop table if exists public.ops_secrets;

-- 2) 출처 목록
alter table public.notice_club_meta drop constraint if exists notice_club_meta_origin_check;
alter table public.notice_club_meta add constraint notice_club_meta_origin_check
  check (origin in ('school_notice', 'linkareer', 'share', 'operator', 'blog', 'submitted'));
alter table public.notice_club_meta add column if not exists instagram_url text
  check (instagram_url is null or instagram_url ~ '^https://www\.instagram\.com/(p|reel)/[A-Za-z0-9_-]{5,30}/$');

-- 3) 직접 올리기에 쓰는 표(작성자·신고·빈도). 앱 사용자는 직접 읽거나 쓰지 못한다.
create table if not exists public.club_submissions (
  notice_id text primary key references public.platform_notices(id) on delete cascade,
  submitted_by uuid not null references auth.users(id) on delete cascade,
  name_key text not null,
  hidden_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists club_submissions_user_idx on public.club_submissions (submitted_by, created_at desc);
create table if not exists public.club_reports (
  notice_id text not null references public.platform_notices(id) on delete cascade,
  reporter_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (notice_id, reporter_id)
);
create table if not exists public.club_actions (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null check (action in ('submit', 'report', 'withdraw')),
  at timestamptz not null default now()
);
create index if not exists club_actions_user_idx on public.club_actions (user_id, action, at desc);
alter table public.club_submissions enable row level security;
alter table public.club_reports enable row level security;
alter table public.club_actions enable row level security;
revoke all on public.club_submissions, public.club_reports, public.club_actions from public, anon, authenticated;
grant all on public.club_submissions, public.club_reports, public.club_actions to service_role;
create sequence if not exists public.club_submission_seq start 1000000;
revoke all on sequence public.club_submission_seq from public, anon, authenticated;

-- 4) 검사 함수
create or replace function public.club_flag_reason(p text) returns text
language sql immutable set search_path to '' as $$
  select case
    when p ~* ('선교|교회|성경|기독|예수(?!금)|복음|예배|(?<!열)(?<!전기)전도(?!성|율|체|도|사|류|관)'
               || '|(?<![A-Za-z])(?:CCC|IVF|UBF|JDM)(?![A-Za-z])|네비게이토|신앙') then 'religion'
    when p ~* ('정당(?![한하성화])|청년당|당원|정치\s*캠프|선거\s*캠프|(?:더불어)?민주당|국민의힘|정의당|진보당') then 'politics'
    else null end;
$$;

create or replace function public.club_name_key(p text) returns text
language sql immutable set search_path to '' as $$
  select lower(regexp_replace(coalesce(p, ''), '[\s\-_.·]+', '', 'g'));
$$;

-- 지원서 주소 허용 목록(웹과 같다): https, 사용자 정보·포트 없음, 호스트가 정확히 일치.
create or replace function public.club_apply_url_ok(p text) returns boolean
language plpgsql immutable set search_path to '' as $$
declare host text; path text;
begin
  if p is null or length(p) > 300 or p ~ '[\s\\<>"]' or p !~* '^https://[a-z0-9.-]+(/[^#]*)?(#.*)?$' then
    return false;
  end if;
  host := lower(substring(p from '(?i)^https://([a-z0-9.-]+)'));
  path := split_part(split_part(coalesce(substring(p from '(?i)^https://[a-z0-9.-]+(/.*)$'), ''), '#', 1), '?', 1);
  if host = 'docs.google.com' then
    return path like '/forms/%' and path !~ '(^|/)\.{1,2}(/|$)';
  end if;
  return host in ('forms.gle', 'forms.office.com', 'form.naver.com', 'tally.so') or host ~ '^[a-z0-9.-]+\.typeform\.com$';
end $$;

create or replace function public.club_rate(p_user uuid, p_action text, p_day_limit int) returns void
language plpgsql security definer set search_path = '' as $$
declare t timestamptz := clock_timestamp();
begin
  perform pg_advisory_xact_lock(hashtextextended('club_user:' || p_user::text, 0));
  if (select count(*) from public.club_actions where user_id = p_user and action = p_action and at > t - interval '1 day') >= p_day_limit then
    raise exception 'club_rate_limited' using errcode = 'P0001';
  end if;
  insert into public.club_actions(user_id, action, at) values (p_user, p_action, t);
end $$;
revoke all on function public.club_rate(uuid, text, int) from public, anon, authenticated;

-- 5) 직접 올리기
create or replace function public.club_submit_recruitment(
  p_club_name text, p_category text, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  name text;
  key text;
  summary text;
  cat text;
  insta text;
  matched public.clubs;
  matches int;
  flag text;
  sid text;
  nid text;
  no bigint;
  label text;
  title text;
  link text;
  open_id text;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  name := public.club_clean_text(p_club_name);
  if name is null or char_length(name) > 40 or p_club_name ~ '[<>]' then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  cat := coalesce(nullif(btrim(p_category), ''), 'unknown');
  if cat not in ('central', 'college', 'academic', 'federation', 'unknown') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_apply_url is not null and not public.club_apply_url_ok(p_apply_url) then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  insta := null;
  if p_instagram_url is not null then
    if p_instagram_url !~ '^https://www\.instagram\.com/(p|reel)/[A-Za-z0-9_-]{5,30}/?$' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    insta := regexp_replace(p_instagram_url, '/?$', '/');
  end if;
  summary := null;
  if p_summary is not null then
    if char_length(p_summary) > 400 or p_summary ~ '[<>]' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    summary := regexp_replace(public.club_clean_text(p_summary), '\s+', ' ', 'g');
    if summary is not null and char_length(summary) > 80 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
  end if;
  if p_deadline is not null and (p_deadline <= now() or p_deadline > now() + interval '400 days') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if coalesce(p_always_open, false) and p_deadline is not null then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  key := public.club_name_key(name);
  if char_length(key) < 2 then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;

  perform public.club_rate(u, 'submit', 5);

  select count(*) into matches from public.clubs c
   where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = key;
  if matches = 1 then
    select * into matched from public.clubs c
     where c.removed_at is null and char_length(public.club_name_key(c.name)) >= 3 and public.club_name_key(c.name) = key;
    cat := case when matched.kind in ('central', 'college', 'academic') then matched.kind else cat end;
  end if;
  flag := coalesce(public.club_flag_reason(name || ' ' || coalesce(summary, '')), matched.flagged);

  -- 같은 동아리·같은 마감의 열린 모집이 이미 있으면 새로 만들지 않는다(숨김 글은 제외).
  select n.id into open_id
    from public.platform_notices n
    join public.notice_club_meta m on m.notice_id = n.id
    left join public.club_submissions s on s.notice_id = n.id
   where n.source_id in ('club-campus', 'club-federation')
     and (m.ends_at is null or m.ends_at > now())
     and ((matches = 1 and m.club_id = matched.id) or s.name_key = key)
     and ((m.ends_at is null and p_deadline is null and m.always_open = coalesce(p_always_open, false))
          or (m.ends_at is not null and p_deadline is not null
              and (m.ends_at at time zone 'Asia/Seoul')::date = (p_deadline at time zone 'Asia/Seoul')::date))
   order by n.first_seen, n.id limit 1;
  if open_id is not null then
    return open_id;
  end if;

  sid := case when flag is not null then 'club-flagged' when cat = 'federation' then 'club-federation' else 'club-campus' end;
  label := case cat when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                    when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
  no := nextval('public.club_submission_seq');
  nid := sid || '/' || no;
  title := name || case when coalesce(p_always_open, false) then ' 상시 모집' else ' 부원 모집' end;
  link := coalesce(p_apply_url, insta, 'https://skku-notice-platform.pages.dev/?notice=' || nid);
  insert into public.platform_notices (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
  values (nid, sid, no::text, title, label, link, (now() at time zone 'Asia/Seoul')::date, p_deadline, now(), now(),
          left(coalesce(summary, ''), 80));
  insert into public.notice_club_meta (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open,
                                       origin, origin_post_id, instagram_url)
  values (nid, matched.id, cat, flag, p_apply_url, (now() at time zone 'Asia/Seoul')::date, p_deadline,
          coalesce(p_always_open, false), 'submitted', no::text, insta);
  insert into public.club_submissions (notice_id, submitted_by, name_key) values (nid, u, key);
  return nid;
end $$;

-- 6) 신고(서로 다른 3명이면 숨김), 본인 내리기, 내 글
create or replace function public.club_hide(p_id text) returns void
language sql security definer set search_path = '' as $$
  update public.platform_notices set source_id = 'club-flagged' where id = p_id and source_id <> 'club-flagged';
  update public.club_submissions set hidden_at = coalesce(hidden_at, now()) where notice_id = p_id;
$$;
revoke all on function public.club_hide(text) from public, anon, authenticated;

create or replace function public.club_report(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); owner uuid;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('club_user:' || u::text, 0));
  if exists (select 1 from public.club_reports where notice_id = p_notice_id and reporter_id = u) then
    return;
  end if;
  select s.submitted_by into owner
    from public.club_submissions s join public.platform_notices n on n.id = s.notice_id
   where s.notice_id = p_notice_id and n.source_id in ('club-campus', 'club-federation') and s.hidden_at is null;
  if not found or owner = u then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_rate(u, 'report', 20);
  insert into public.club_reports(notice_id, reporter_id) values (p_notice_id, u);
  if (select count(*) from public.club_reports where notice_id = p_notice_id) >= 3 then
    perform public.club_hide(p_notice_id);
  end if;
end $$;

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
  perform public.club_hide(p_notice_id);
end $$;

create or replace function public.club_my_submission_ids() returns setof text
language sql stable security definer set search_path = '' as $$
  select s.notice_id from public.club_submissions s
   where s.submitted_by = auth.uid() and s.hidden_at is null order by s.created_at desc limit 50;
$$;

revoke all on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text) from public, anon;
revoke all on function public.club_report(text), public.club_withdraw(text), public.club_my_submission_ids() from public, anon;
revoke all on function public.club_flag_reason(text), public.club_name_key(text), public.club_apply_url_ok(text) from public, anon;
grant execute on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text) to authenticated, service_role;
grant execute on function public.club_report(text), public.club_withdraw(text), public.club_my_submission_ids() to authenticated, service_role;
grant execute on function public.club_flag_reason(text), public.club_name_key(text), public.club_apply_url_ok(text) to service_role;

-- 운영자 복구(service_role): update platform_notices set source_id = 'club-campus' where id = '<id>';
--   update club_submissions set hidden_at = null where notice_id = '<id>'; delete from club_reports where notice_id = '<id>';

commit;
