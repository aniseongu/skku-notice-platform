-- 신고 검토(2026-12-23).
--  * 공식·블로그 글도 신고할 수 있다(사람당 1회). 자동으로 숨기지 않고, 서로 다른 3명이 신고하면 needs_review로 표시해 관리자가 본다.
--    학생 제보는 그대로 3명이면 숨긴다.
--  * 관리자만 신고된 글 목록을 보고 keep/close/hide로 처리한다(감사 기록). 운영진·다른 사용자는 신고 수·신고자를 볼 수 없다.
--  * 종교·정치 표시로 숨기는 경로는 closed_via 'flag'로 기록한다.
begin;
set local lock_timeout = '3s';

alter table public.notice_club_meta add column if not exists needs_review boolean not null default false;
alter table public.notice_club_meta drop constraint if exists notice_club_meta_closed_via_check;
alter table public.notice_club_meta add constraint notice_club_meta_closed_via_check
  check (closed_via is null or closed_via in ('deadline', 'operator', 'report', 'admin', 'author', 'flag'));

create or replace function public.club_report(p_notice_id text) returns void
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); owner uuid; m public.notice_club_meta;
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
  if m.origin = 'submitted' and not m.official and owner is null then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if owner = u then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_rate(u, 'report', 20);
  insert into public.club_reports(notice_id, reporter_id) values (p_notice_id, u);
  if (select count(*) from public.club_reports where notice_id = p_notice_id) >= 3 then
    if m.origin = 'submitted' and not m.official then
      perform public.club_hide(p_notice_id);
    else
      update public.notice_club_meta set needs_review = true where notice_id = p_notice_id;
    end if;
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
  select r.notice_id, n.title, c.name, m.official, m.origin, count(*)::int, max(r.created_at), m.needs_review
    from public.club_reports r
    join public.platform_notices n on n.id = r.notice_id
    join public.notice_club_meta m on m.notice_id = r.notice_id
    left join public.clubs c on c.id = m.club_id
   where m.origin <> 'submitted' or m.official or m.needs_review
   group by r.notice_id, n.title, c.name, m.official, m.origin, m.needs_review
   order by m.needs_review desc, max(r.created_at) desc limit 100;
end $$;

create or replace function public.admin_resolve_club_report(p_notice_id text, p_action text) returns void
language plpgsql security definer set search_path = '' as $$
declare m public.notice_club_meta;
begin
  perform public.admin_require();
  if p_action not in ('keep', 'close', 'hide') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into m from public.notice_club_meta where notice_id = p_notice_id for update;
  if not found then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if p_action = 'keep' then
    delete from public.club_reports where notice_id = p_notice_id;
  elsif p_action = 'close' then
    update public.notice_club_meta set closed_at = coalesce(closed_at, now()), closed_via = coalesce(closed_via, 'admin') where notice_id = p_notice_id;
  else
    perform public.club_hide(p_notice_id, 'admin');
  end if;
  update public.notice_club_meta set needs_review = false where notice_id = p_notice_id;
  perform public.club_audit('report_' || p_action, m.club_id, p_notice_id, (select auth.uid()));
end $$;

revoke all on function public.admin_list_reported_club_posts(), public.admin_resolve_club_report(text, text) from public, anon;
grant execute on function public.admin_list_reported_club_posts(), public.admin_resolve_club_report(text, text) to authenticated, service_role;

-- 숨김 사유 'flag' 반영(종교·정치 표시로 숨길 때)
create or replace function public.club_update_profile(p_club_id bigint, p_summary text, p_links jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_summary text; v_flag text; r record; item jsonb; out_links jsonb := '[]'::jsonb; t text; l text;
begin
  perform public.club_require_operator(p_club_id);
  v_summary := null;
  if p_summary is not null then
    if char_length(p_summary) > 600 or p_summary ~ '[<>]' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    v_summary := regexp_replace(public.club_clean_text(p_summary), '\s+', ' ', 'g');
    if v_summary is not null and char_length(v_summary) > 200 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
  end if;
  if p_links is not null then
    if jsonb_typeof(p_links) <> 'array' or jsonb_array_length(p_links) > 6 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    for item in select * from jsonb_array_elements(p_links) loop
      if jsonb_typeof(item) <> 'object' or jsonb_typeof(item -> 'type') is distinct from 'string'
         or jsonb_typeof(item -> 'url') is distinct from 'string' then
        raise exception 'club_invalid_input' using errcode = '22023';
      end if;
      t := item ->> 'type'; l := item ->> 'url';
      if not public.club_link_ok(t, l) then
        raise exception 'club_invalid_input' using errcode = '22023';
      end if;
      if not out_links @> jsonb_build_array(jsonb_build_object('type', t, 'url', l)) then
        out_links := out_links || jsonb_build_array(jsonb_build_object('type', t, 'url', l));
      end if;
    end loop;
  end if;
  perform public.club_rate((select auth.uid()), 'op_profile', 30);
  update public.clubs set op_summary = v_summary, op_links = out_links where id = p_club_id;
  v_flag := public.club_flag_reason(coalesce(v_summary, ''));
  if v_flag is not null then
    update public.clubs set flagged = v_flag where id = p_club_id;
    for r in select n.id from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id
              where m.club_id = p_club_id and n.source_id in ('club-campus', 'club-federation') loop
      update public.notice_club_meta set flagged = v_flag where notice_id = r.id;
      perform public.club_hide(r.id, 'flag');
    end loop;
  end if;
  perform public.club_audit('update_profile', p_club_id, null, (select auth.uid()));
end $$;

create or replace function public.club_post_official(
  p_club_id bigint, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  club public.clubs;
  insta text := null;
  summary text := null;
  flag text;
  sid text; nid text; no bigint; label text; open_id text; link text; today date;
begin
  perform public.club_require_operator(p_club_id);
  select * into club from public.clubs where id = p_club_id and removed_at is null;
  if not found then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_apply_url is not null and not public.club_apply_url_ok(p_apply_url) then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_instagram_url is not null then
    if p_instagram_url !~ '^https://www\.instagram\.com/(p|reel)/[A-Za-z0-9_-]{5,30}/?$' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    insta := regexp_replace(p_instagram_url, '/?$', '/');
  end if;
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
  perform public.club_rate(u, 'op_post', 10);
  flag := coalesce(public.club_flag_reason(club.name || ' ' || coalesce(club.op_summary, '') || ' ' || coalesce(summary, '')), club.flagged);
  today := (now() at time zone 'Asia/Seoul')::date;
  link := coalesce(p_apply_url, insta);

  -- 같은 동아리·같은 마감의 열린 공식 공고는 새로 만들지 않고 고친다(다시 올려도 알림이 또 나가지 않는다).
  select n.id into open_id
    from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id
   where m.official and m.club_id = p_club_id and n.source_id in ('club-campus', 'club-federation')
     and (m.ends_at is null or m.ends_at > now())
     and ((m.ends_at is null and p_deadline is null and m.always_open = coalesce(p_always_open, false))
          or (m.ends_at is not null and p_deadline is not null
              and (m.ends_at at time zone 'Asia/Seoul')::date = (p_deadline at time zone 'Asia/Seoul')::date))
   order by n.first_seen, n.id limit 1;
  if open_id is not null then
    update public.notice_club_meta set apply_url = p_apply_url, instagram_url = insta, ends_at = p_deadline,
           always_open = coalesce(p_always_open, false) where notice_id = open_id;
    update public.platform_notices set deadline = p_deadline, body = left(coalesce(summary, ''), 80),
           url = coalesce(link, url) where id = open_id;
    if flag is not null then
      update public.notice_club_meta set flagged = flag where notice_id = open_id;
      perform public.club_hide(open_id, 'flag');
    end if;
    perform public.club_audit('post_official', p_club_id, open_id, u);
    return open_id;
  end if;

  sid := case when flag is not null then 'club-flagged' when club.kind = 'federation' then 'club-federation' else 'club-campus' end;
  label := case club.kind when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                          when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
  no := nextval('public.club_submission_seq');
  nid := sid || '/' || no;
  insert into public.platform_notices (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
  values (nid, sid, no::text, left(club.name, 60) || case when coalesce(p_always_open, false) then ' 상시 모집' else ' 부원 모집' end,
          label, coalesce(link, 'https://skku-notice-platform.pages.dev/?notice=' || nid), today, p_deadline, now(), now(),
          left(coalesce(summary, ''), 80));
  insert into public.notice_club_meta (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open,
                                       origin, origin_post_id, instagram_url, official)
  values (nid, p_club_id, club.kind, flag, p_apply_url, today, p_deadline, coalesce(p_always_open, false),
          'operator', no::text, insta, true);
  insert into public.club_submissions (notice_id, submitted_by, name_key) values (nid, u, public.club_name_key(club.name));
  perform public.club_audit('post_official', p_club_id, nid, u);
  return nid;
end $$;

revoke all on function public.club_update_profile(bigint, text, jsonb), public.club_post_official(bigint, timestamptz, boolean, text, text, text) from public, anon;
grant execute on function public.club_update_profile(bigint, text, jsonb), public.club_post_official(bigint, timestamptz, boolean, text, text, text) to authenticated, service_role;

commit;
