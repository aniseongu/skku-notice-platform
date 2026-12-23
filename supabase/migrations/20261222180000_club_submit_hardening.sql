-- 직접 올리기 합치기를 같은 작성자로 한정한다(먼저 올린 사람의 자리 차지 방지). 블로그 글·다른 사람의 글은 건드리지 않는다.
begin;
set local lock_timeout = '3s';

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

  -- 같은 사람이 같은 동아리·같은 마감으로 이미 올린 열린 모집만 합친다. 다른 사람의 글·블로그 글과는 합치지 않는다
  -- (먼저 올린 사람이 가짜 링크로 자리를 차지하지 못하게).
  select n.id into open_id
    from public.platform_notices n
    join public.notice_club_meta m on m.notice_id = n.id
    join public.club_submissions s on s.notice_id = n.id
   where s.submitted_by = u and s.hidden_at is null
     and n.source_id in ('club-campus', 'club-federation')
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

revoke all on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text) from public, anon;
grant execute on function public.club_submit_recruitment(text, text, timestamptz, boolean, text, text, text) to authenticated, service_role;

commit;
