begin;
set local lock_timeout = '3s';

-- 보안·리뷰 반영(2026-12-22). 이미 커밋된 migration은 고치지 않고 함수만 다시 정의한다.
--  S2: 동아리 출처 글은 학교 공지보다 앞선 대표가 될 수 없다(에브리타임 글이 공식 공지를 목록과 알림에서 가리지 못하게).
--      같은 글이 학교에도 있으면 동아리 글이 사본이다(먼저 봤든 나중에 봤든).
--  R1: 가입(auth.users) 트리거는 어떤 오류도 가입을 막지 않는다.
--  R2: 재게시 합치기는 같은 동아리(둘 다 없으면 제목이 충분히 길 때)이고 마감일이 둘 다 같을 때만.
--  R3: 저장하는 제목·본문에서 링크·전화번호·이메일을 뺀다.
--  R5: 분류·마감이 바뀌면 제목·마감으로 만든 dup_key(c:)를 다시 만든다(학교 공지에서 받은 키는 그대로).

create or replace function public.dup_loser(p_id text, p_user uuid default null) returns boolean
language sql stable set search_path to '' as $$
  select exists (
    select 1 from public.platform_notices n
    join public.platform_sources ns on ns.id = n.source_id
    join public.platform_notices o on o.id <> n.id and o.source_id <> n.source_id
      and (o.dup_key = n.dup_key or o.dup_text_key = n.dup_text_key)
      and abs(o.posted_on - n.posted_on) <= 3
    join public.platform_sources os on os.id = o.source_id
    where n.id = p_id and (n.dup_key is not null or n.dup_text_key is not null)
      and (not coalesce(os.club, false) or coalesce(ns.club, false))
      and ((o.first_seen, o.id) < (n.first_seen, n.id) or (coalesce(ns.club, false) and not coalesce(os.club, false)))
      and (p_user is null
        or os.external
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = p_user and us.source_id = o.source_id)));
$$;
revoke all on function public.dup_loser(text, uuid) from public, anon, authenticated;
grant execute on function public.dup_loser(text, uuid) to service_role;

create or replace function public.dup_loser_notify(p_id text, p_user uuid) returns boolean
language sql stable set search_path to '' as $$
  select exists (
    select 1 from public.platform_notices n
    join public.platform_sources ns on ns.id = n.source_id
    join public.platform_notices o on o.id <> n.id and o.source_id <> n.source_id
      and (o.dup_key = n.dup_key or o.dup_text_key = n.dup_text_key)
      and abs(o.posted_on - n.posted_on) <= 3
    join public.platform_sources os on os.id = o.source_id
    where n.id = p_id and (n.dup_key is not null or n.dup_text_key is not null)
      and (not coalesce(os.club, false) or coalesce(ns.club, false))
      and ((o.first_seen, o.id) < (n.first_seen, n.id) or (coalesce(ns.club, false) and not coalesce(os.club, false)))
      and (os.external
        or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = p_user and us.source_id = o.source_id and us.notifications_enabled)));
$$;
revoke all on function public.dup_loser_notify(text, uuid) from public, anon, authenticated;
grant execute on function public.dup_loser_notify(text, uuid) to service_role;

create or replace function public.club_default_subscription() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  begin
    insert into public.user_source_subscriptions (user_id, source_id, notifications_enabled)
    values (new.id, 'club-campus', false)
    on conflict do nothing;
  exception when others then
    null;   -- 가입은 어떤 경우에도 막지 않는다
  end;
  return new;
end $$;
revoke all on function public.club_default_subscription() from public, anon, authenticated;

create or replace function public.club_clean_text(p text) returns text
language sql immutable set search_path to '' as $$
  select nullif(btrim(regexp_replace(regexp_replace(regexp_replace(coalesce(p, ''),
    'https?://\S+', '', 'gi'), '[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+', '', 'g'),
    '0\d{1,2}[-. ]?\d{3,4}[-. ]?\d{4}', '', 'g')), '');
$$;

create or replace function public.club_upsert_posts(p_rows jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  nid text;
  sid text;
  label text;
  saved integer := 0;
  repost boolean;
begin
  if jsonb_typeof(p_rows) <> 'array' then
    return 0;
  end if;
  for r in select * from jsonb_to_recordset(p_rows) as x(
      origin text, origin_post_id text, notice_id text, article_no text, title text, url text, posted_on date,
      deadline timestamptz, body text, club_id bigint, category text, flagged text, apply_url text,
      starts_on date, always_open boolean, dup_key text)
  loop
    if r.origin is null or r.origin = 'school_notice' or r.origin_post_id is null
       or r.article_no is null or r.article_no !~ '^[0-9]+$' or r.title is null or r.url is null then
      continue;
    end if;
    sid := case when r.flagged is not null then 'club-flagged'
                when r.category = 'federation' then 'club-federation'
                else 'club-campus' end;
    label := case r.category when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                             when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
    nid := null;
    repost := false;
    r.title := public.club_clean_text(r.title);
    r.body := public.club_clean_text(r.body);
    if r.title is null then
      continue;
    end if;
    select m.notice_id into nid from public.notice_club_meta m
     where m.origin = r.origin and (m.origin_post_id = r.origin_post_id or m.alt_post_ids @> array[r.origin_post_id]);
    if nid is null and r.origin = 'everytime' then
      -- 재게시 찾기: 14일 안, 같은 모집 차수(마감일이 둘 다 있으면 같은 날), 같은 동아리이거나 정리한 제목이 같음.
      select m.notice_id into nid
        from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id
       where m.origin = 'everytime'
         and abs(n.posted_on - coalesce(r.posted_on, current_date)) <= 14
         and (m.ends_at is null or r.deadline is null
              or (m.ends_at at time zone 'Asia/Seoul')::date = (r.deadline at time zone 'Asia/Seoul')::date)
         and m.ends_at is not null and r.deadline is not null
         and m.club_id is not distinct from r.club_id
         and (public.club_title_key(n.title) = public.club_title_key(r.title) or r.club_id is not null)
         and (r.club_id is not null or length(public.club_title_key(r.title)) >= 10)
       order by n.first_seen, n.id limit 1;
      repost := nid is not null;
    end if;
    if repost then
      update public.platform_notices n
         set title = left(r.title, 300), deadline = coalesce(r.deadline, n.deadline), body = left(coalesce(r.body, n.body), 300)
       where n.id = nid;
      update public.notice_club_meta m
         set apply_url = case when r.apply_url is not null and r.apply_url <> r.url then r.apply_url else m.apply_url end,
             ends_at = coalesce(r.deadline, m.ends_at), always_open = m.always_open or coalesce(r.always_open, false),
             alt_post_ids = case when r.origin_post_id = m.origin_post_id or m.alt_post_ids @> array[r.origin_post_id]
                                 then m.alt_post_ids else array_append(m.alt_post_ids, r.origin_post_id) end
       where m.notice_id = nid;
      saved := saved + 1;
      continue;
    end if;
    if nid is null then
      nid := sid || '/' || r.article_no;
    end if;
    insert into public.platform_notices as n
      (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body, dup_key)
    values (nid, sid, r.article_no, left(r.title, 300), label, r.url, coalesce(r.posted_on, current_date),
            r.deadline, now(), now(), left(coalesce(r.body, ''), 300), r.dup_key)
    on conflict (id) do update
      set source_id = excluded.source_id, title = excluded.title, category = excluded.category, url = excluded.url,
          deadline = coalesce(excluded.deadline, n.deadline), body = excluded.body,
          dup_key = coalesce(r.dup_key, case when n.dup_key like 'c:%' then null else n.dup_key end);
    insert into public.notice_club_meta as m
      (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open, origin, origin_post_id)
    values (nid, r.club_id, coalesce(r.category, 'unknown'), r.flagged, r.apply_url, r.starts_on, r.deadline,
            coalesce(r.always_open, false), r.origin, r.origin_post_id)
    on conflict (notice_id) do update
      set club_id = excluded.club_id, category = excluded.category, flagged = excluded.flagged,
          apply_url = excluded.apply_url, starts_on = excluded.starts_on,
          ends_at = coalesce(excluded.ends_at, m.ends_at), always_open = excluded.always_open;
    saved := saved + 1;
  end loop;
  return saved;
end $$;
revoke all on function public.club_upsert_posts(jsonb) from public, anon, authenticated;
grant execute on function public.club_upsert_posts(jsonb) to service_role;

commit;
