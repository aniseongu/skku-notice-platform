-- 동아리 푸시 안전 보강 (2026-12-23).
--  * 팔로워 푸시는 운영진 공식 글과 동아리 자기 블로그 글만, 사용자·기기별 동아리당 하루 2건까지. 학생 제보는 푸시하지 않는다.
--  * 공식·블로그 글은 학생 신고 3건으로 숨겨지지 않는다(운영진·관리자만 닫는다).
--  * 운영진 입력도 제보와 같은 걸러내기(주소·전화·메일 제거, 종교·정치 표시)를 거치고, 고치면 다시 표시한다.
--  * 마감일도 상시 표시도 없는 글은 처음 본 지 60일 뒤 closed.
begin;
set local lock_timeout = '3s';

create or replace view public.notice_push_eligible (
  subscription_id, user_id, endpoint, p256dh, auth_secret,
  notice_id, title, url, silent, kind, change_marker, change_kind,
  source_name, deadline, matched_words, ai_reason, deadline_kind, candidate_at
) as
  with base as (
    select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
           notice.id as nid, notice.title, notice.url, notice.first_seen, notice.changed_at, notice.change_kind as ckind,
           coalesce(notice.deadline, school_judgment.deadline) as deadline,
           case when notice.deadline is not null then '마감' else coalesce(school_judgment.deadline_kind, '마감') end as dkind,
           source.name as source_name,
           public.notice_matched_words(notice.id, notice.title, notice.body, pref.keywords) as hits,
           public.notice_matched_words(notice.id, notice.title, notice.body, pref.excluded_keywords) as excluded_hits,
           greatest(device.created_at, source_sub.created_at) as since,
           (ai_key.since is not null and coalesce(ai_pref.ai_enabled, true)) as has_key,
           coalesce(device.alert_all_new, false) as alert_all_new,
           school_judgment.verdict as verdict,
           school_judgment.reason as ai_reason,
           notice.posted_on
    from public.user_push_subscriptions device
    join public.user_source_subscriptions source_sub
      on source_sub.user_id = device.user_id and source_sub.notifications_enabled
    join public.platform_notices notice on notice.source_id = source_sub.source_id
    join public.platform_sources source on source.id = notice.source_id and not source.external
    left join public.user_preferences pref on pref.user_id = device.user_id
    left join lateral public.active_ai_key_since(device.user_id) ai_key(since) on true
    left join public.user_ai_preferences ai_pref on ai_pref.user_id = device.user_id
    left join public.user_notice_judgments school_judgment
      on school_judgment.user_id = device.user_id and school_judgment.notice_id = notice.id
    -- 아래 picked는 7일 안에 처음 본 글(새 글)과 7일 안에 고친 글(수정됨)만 고른다. 그 밖의 글은 여기서 빼서
    -- 키워드 매칭 함수를 돌리지 않는다(구독한 게시판의 모든 글에 돌려 후보 조회가 5.5초 중 5.1초를 썼다).
    where notice.first_seen >= now() - interval '7 days' or notice.changed_at >= now() - interval '7 days'
  ), ai as (
    select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
           notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
           null::text as ckind, coalesce(notice.deadline, judgment.deadline) as deadline,
           case when notice.deadline is not null then '마감' else coalesce(judgment.deadline_kind, '마감') end as dkind,
           source.name as source_name,
           '{}'::text[] as hits, '{}'::text[] as excluded_hits,
           greatest(device.created_at, ai_key.since) as since,
           true as has_key, false as alert_all_new, 'relevant'::text as verdict,
           judgment.reason as ai_reason,
           notice.posted_on
    from public.user_push_subscriptions device
    join lateral public.active_ai_key_since(device.user_id) ai_key(since) on ai_key.since is not null
    join public.user_notice_judgments judgment
      on judgment.user_id = device.user_id and judgment.verdict = 'relevant'
    join public.platform_notices notice on notice.id = judgment.notice_id
    -- 현장실습(coop)은 한 번에 수백 건이 들어와서 새 공지 알림 후보에서 뺀다.
    join public.platform_sources source on source.id = notice.source_id and source.external and not source.coop
  ), follow_all as (
    -- 관심 동아리(user_club_follows): 그 동아리의 새 모집 공지는 게시판 알림이 꺼져 있어도 받는다(팔로우가 동의).
    -- 숨김·종교정치 표시(club-flagged)는 제외한다. 같은 공지를 게시판 알림으로 이미 받는 기기는 base가 보내므로 빼서 중복을 막는다.
    select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
           notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
           null::text as ckind, notice.deadline as deadline, '마감'::text as dkind,
           source.name as source_name,
           '{}'::text[] as hits, '{}'::text[] as excluded_hits,
           greatest(device.created_at, follow_row.created_at) as since,
           false as has_key, true as alert_all_new, null::text as verdict, null::text as ai_reason,
           notice.posted_on, meta.club_id as club_key
    from public.user_push_subscriptions device
    join public.user_club_follows follow_row on follow_row.user_id = device.user_id
    join public.notice_club_meta meta on meta.club_id = follow_row.club_id and meta.flagged is null
      -- 학생 제보(submitted)는 팔로워 푸시를 만들지 않는다(스팸·사칭 방지). 운영진 공식 글과 동아리 자기 블로그 글만.
      and (meta.official or meta.origin = 'blog')
    join public.platform_notices notice on notice.id = meta.notice_id
    join public.platform_sources source on source.id = notice.source_id and source.club and notice.source_id <> 'club-flagged'
    where notice.first_seen >= now() - interval '7 days'
      and not exists (select 1 from public.user_source_subscriptions board
                      where board.user_id = device.user_id and board.source_id = notice.source_id and board.notifications_enabled)
  ), follow as (
    -- 같은 사용자·기기가 같은 동아리에서 하루(한국 날짜)에 받는 팔로워 푸시는 2건까지(먼저 올라온 순).
    select device_id, user_id, endpoint, p256dh, auth_secret, nid, title, url, first_seen, changed_at, ckind, deadline, dkind, source_name, hits, excluded_hits, since, has_key, alert_all_new, verdict, ai_reason, posted_on from (
      select f.*, row_number() over (partition by f.device_id, f.club_key, (f.first_seen at time zone 'Asia/Seoul')::date
                                     order by f.first_seen, f.nid) as rn
      from follow_all f
    ) ranked where ranked.rn <= 2
  ), picked as (
    select b.*, 'new_notice'::text as k, 'epoch'::timestamptz as marker
    from base b where b.first_seen > b.since and b.first_seen >= now() - interval '7 days'
      -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
      and (b.posted_on is null or b.posted_on >= (b.first_seen at time zone 'Asia/Seoul')::date - 3)
      -- 같은 공지를 먼저 감지한 다른 글이 있으면(사용자가 볼 수 있는 게시판 안에서) 알리지 않는다. 대표 글 하나만 알린다.
      and not public.dup_loser_notify(b.nid, b.user_id)
      -- 본문이 사진뿐인 글은 사진 글자(OCR)를 읽은 뒤에 알린다(같은 글인지, 어떤 내용인지 안 뒤에 한 번만). 최대 3시간.
      and not public.waiting_for_ocr(b.nid, b.first_seen)
      -- 원본(alert_priority)처럼 제목에 인턴이 있는 학교 글이 AI 판정으로 관련 없음이면 알리지 않는다(키워드가 맞아도).
      and not (b.verdict = 'not_relevant' and b.title ~* '(인턴|\mintern(ship|ships|s)?\M)')
      -- AI를 쓰는 사용자는 키워드가 맞아도 학교 글 판정이 끝난 뒤에 알린다(알림에 판정 문구를 넣기 위해). 최대 3시간 기다린 뒤에는 판정 없이 보낸다(AI 장애 대비, Gemini 장애가 70분 넘게 이어진 적이 있다).
      and (not b.has_key or b.verdict is not null
           or b.first_seen < now() - interval '3 hours')
    union all
    select b.*, 'changed'::text, b.changed_at
    from base b
    where b.changed_at is not null and b.changed_at > b.since and b.changed_at >= now() - interval '7 days'
      -- 사용자는 목록에서 대표 글만 본다. 사본이 고쳐져도 알리지 않는다(대표 글이 고쳐지면 그대로 알린다).
      -- 사본 자체를 저장했으면 저장 탭에 그 글이 보이므로 그대로 알린다.
      and (not public.dup_loser_notify(b.nid, b.user_id) or exists (
        select 1 from public.user_notice_states saved
        where saved.user_id = b.user_id and saved.notice_id = b.nid and saved.is_saved))
      and (cardinality(b.hits) > 0 or b.verdict in ('relevant', 'maybe') or exists (
        select 1 from public.user_notice_states state
        where state.user_id = b.user_id and state.notice_id = b.nid and state.is_saved))
    union all
    select f.*, 'new_notice'::text, 'epoch'::timestamptz
    from follow f where f.first_seen > f.since and f.first_seen >= now() - interval '7 days'
      and (f.posted_on is null or f.posted_on >= (f.first_seen at time zone 'Asia/Seoul')::date - 3)
      and not public.dup_loser_notify(f.nid, f.user_id)
    union all
    select a.*, 'new_notice'::text, 'epoch'::timestamptz
    from ai a where a.first_seen > a.since and a.first_seen >= now() - interval '7 days'
      and not public.dup_loser(a.nid, a.user_id)
      -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
      and (a.posted_on is null or a.posted_on >= (a.first_seen at time zone 'Asia/Seoul')::date - 3)
      and not public.waiting_for_ocr(a.nid, a.first_seen)
  )
  select p.device_id, p.user_id, p.endpoint, p.p256dh, p.auth_secret, p.nid, p.title, p.url,
         case when p.k = 'changed' or (p.verdict = 'relevant' and p.ai_reason is not null) then false
              else not ((cardinality(p.hits) > 0 or p.alert_all_new) and cardinality(p.excluded_hits) = 0) end,
         p.k, p.marker, p.ckind, p.source_name, p.deadline, p.hits,
         case when p.k = 'new_notice' then p.ai_reason end,
         case when p.deadline is not null then p.dkind end,
         case when p.k = 'changed' then p.changed_at else p.first_seen end
  from picked p
  join public.platform_notices pn on pn.id = p.nid
  join public.platform_sources ps on ps.id = pn.source_id
  left join public.user_preferences up on up.user_id = p.user_id
  cross join lateral (select coalesce(ps.club, false) and exists (
      select 1 from public.notice_club_meta fm join public.user_club_follows ff on ff.club_id = fm.club_id and ff.user_id = p.user_id
       where fm.notice_id = p.nid) as followed) fo
  where (fo.followed or case when ps.coop then coalesce(up.notify_coop_notices, true)
             when ps.external then coalesce(up.notify_intern_notices, true)
             else coalesce(up.notify_school_notices, true) end)
    -- 다시 켠 시각 이전의 공지·수정은 보내지 않는다(밀린 알림 폭주 방지).
    and (fo.followed or case when p.k = 'changed' then p.changed_at else p.first_seen end
        >= coalesce(case when ps.coop then up.notify_coop_since
                         when ps.external then up.notify_intern_since
                         else up.notify_school_since end, '-infinity'::timestamptz));



revoke all on public.notice_push_eligible from public, anon, authenticated, service_role;

-- 3) 신고: 제보(submitted)만. 공식·블로그 글은 신고로 숨길 수 없다.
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
    from public.club_submissions s
    join public.platform_notices n on n.id = s.notice_id
    join public.notice_club_meta m on m.notice_id = s.notice_id
   where s.notice_id = p_notice_id and n.source_id in ('club-campus', 'club-federation') and s.hidden_at is null
     and m.origin = 'submitted' and not m.official;
  if not found or owner = u then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  perform public.club_rate(u, 'report', 20);
  insert into public.club_reports(notice_id, reporter_id) values (p_notice_id, u);
  if (select count(*) from public.club_reports where notice_id = p_notice_id) >= 3 then
    perform public.club_hide(p_notice_id);
  end if;
end $$;
revoke all on function public.club_report(text) from public, anon;
grant execute on function public.club_report(text) to authenticated, service_role;

-- 4) 운영진 입력 검사. 요약에 종교·정치 말이 있으면 동아리와 그 동아리의 열린 글을 숨김 처리한다.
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
      perform public.club_hide(r.id, 'admin');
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
      perform public.club_hide(open_id, 'admin');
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

-- 6) 상태: 마감일·상시 표시가 없는 글은 처음 본 지 60일 뒤 closed
create or replace function public.club_status(p_starts date, p_ends timestamptz, p_closed timestamptz,
                                              p_always boolean, p_first_seen timestamptz) returns text
language sql stable set search_path = '' as $$
  select case
    when p_closed is not null or (p_ends is not null and p_ends <= now())
         or (p_ends is null and not coalesce(p_always, false) and p_first_seen <= now() - interval '60 days') then 'closed'
    when p_starts is not null and p_starts > (now() at time zone 'Asia/Seoul')::date then 'upcoming'
    when p_ends is not null and p_ends <= now() + interval '3 days' then 'closing_soon'
    else 'open' end;
$$;
revoke all on function public.club_status(date, timestamptz, timestamptz, boolean, timestamptz) from public, anon;
grant execute on function public.club_status(date, timestamptz, timestamptz, boolean, timestamptz) to authenticated, service_role;

create or replace view public.club_notice_status with (security_invoker = true) as
select m.notice_id,
       public.club_status(m.starts_on, m.ends_at, m.closed_at, m.always_open, n.first_seen) as status,
       (m.always_open and m.closed_at is null and coalesce(m.confirmed_at, n.first_seen) <= now() - interval '30 days') as needs_confirm
  from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id;
revoke all on public.club_notice_status from public, anon, authenticated;
grant select on public.club_notice_status to authenticated, service_role;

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

commit;
