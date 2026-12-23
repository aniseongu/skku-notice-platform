begin;
set local lock_timeout = '3s';

-- 동아리 모집 글의 중복 처리(2026-12-22). 기존 사본 규칙(set_notice_dup_key, dup_loser)을 그대로 쓴다.
--  A) 에브리타임 글이 같은 동아리의 학교 공지와 같은 글이면, 워커가 학교 공지의 dup_key를 담아 보낸다.
--     club 출처는 보낸 dup_key를 유지한다(없으면 제목+마감일로 만든다). 그러면 dup_loser가 먼저 본 쪽을 대표로 삼는다.
--  B) 에브리타임 안의 재게시(D-2·오늘까지·두 게시판 동시 게시)는 새 공지를 만들지 않고 기존 공지를 고친다.
--     첫 글 id(origin_post_id)는 그대로 두고, 재게시 글 id는 alt_post_ids에 적어 다시 읽지 않게 한다.
--     같은 모집 차수만 합친다: 마감일이 둘 다 있으면 같은 날이어야 하고, 같은 동아리(club_id)이거나 정리한 제목이 같아야 한다.
alter table public.notice_club_meta add column if not exists alt_post_ids text[] not null default '{}';
create index if not exists notice_club_meta_alt_idx on public.notice_club_meta using gin (alt_post_ids);

create or replace function public.club_title_key(p_title text) returns text
language sql immutable set search_path to '' as $$
  select regexp_replace(
    regexp_replace(lower(coalesce(p_title, '')), 'd\s*-\s*\d+|d-?day|오늘\s*까지|마감\s*임박|마지막|막차|추가\s*모집|연장', '', 'g'),
    '[^0-9a-z가-힣]+', '', 'g');
$$;

-- 20261113140000의 정의에 club 분기만 더했다.
create or replace function public.set_notice_dup_key() returns trigger
language plpgsql set search_path to '' as $$
declare t text; ext boolean; is_coop boolean; is_club boolean; pre text; flat text; ocr text; flat_ocr text;
begin
  select coalesce(s.external, false), coalesce(s.coop, false), coalesce(s.club, false)
    into ext, is_coop, is_club from public.platform_sources s where s.id = new.source_id;
  if coalesce(is_coop, false) then
    new.dup_key := null;
    new.dup_text_key := null;
    return new;
  end if;
  t := regexp_replace(lower(coalesce(new.title, '')), '[^0-9a-z가-힣]+', '', 'g');
  if coalesce(is_club, false) then
    new.dup_text_key := null;
    if new.dup_key is null and length(t) >= 8 then
      new.dup_key := 'c:' || t || ':' || coalesce(to_char(new.deadline at time zone 'Asia/Seoul', 'YYYYMMDD'), '');
    end if;
    return new;
  end if;
  pre := case when coalesce(ext, false) then 'x:' else 's:' end;
  flat := regexp_replace(coalesce(new.body, ''), '\s+', '', 'g');
  new.dup_key := case when length(t) >= 8 then pre || t else null end;
  new.dup_text_key := null;
  if length(flat) >= 40 then
    new.dup_text_key := pre || 'b' || md5(left(flat, 400));
  else
    select string_agg(c.extracted_text, ' ' order by i.image_url) into ocr
      from (select * from public.platform_notice_images where notice_id = new.id and status = 'ready' order by image_url limit 3) i
      join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version;
    flat_ocr := regexp_replace(coalesce(ocr, ''), '\s+', '', 'g');
    if length(flat_ocr) >= 40 then new.dup_text_key := pre || 'o' || md5(left(flat_ocr, 400)); end if;
  end if;
  return new;
end $$;
revoke all on function public.set_notice_dup_key() from public, anon, authenticated;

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
         and (public.club_title_key(n.title) = public.club_title_key(r.title)
              or (r.club_id is not null and m.club_id = r.club_id
                  and m.ends_at is not null and r.deadline is not null))
         and length(public.club_title_key(r.title)) >= 4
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
          dup_key = coalesce(r.dup_key, n.dup_key);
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


-- 관리자 화면: 에브리타임 로그인 풀림(EverytimeSession)을 알려진 오류 종류로 받는다.
-- 현재 정의(admin_record_ops_run)를 그대로 가져와 오류 종류 배열에 한 항목만 더한다.
do $$
declare def text;
begin
  select pg_get_functiondef(p.oid) into def from pg_proc p
   where p.proname = 'admin_record_ops_run' and p.pronamespace = 'public'::regnamespace;
  if def is not null and position('EverytimeSession' in def) > 0 then
    return;   -- 이미 반영됨
  end if;
  if def is null or position('''YAMLError'', ''OtherError''' in def) = 0 then
    raise exception 'admin_record_ops_run definition not as expected';
  end if;
  execute replace(def, '''YAMLError'', ''OtherError''', '''YAMLError'', ''EverytimeSession'', ''OtherError''');
end $$;

commit;
