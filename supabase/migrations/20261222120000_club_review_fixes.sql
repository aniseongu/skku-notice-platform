begin;
set local lock_timeout = '3s';

-- 공지 id가 출처가 바뀌어도 그대로 남도록, id = source_id/article_no 검사에 club 출처만 예외를 둔다(다른 게시판은 그대로 엄격).
-- (분류가 바뀌어 게시판을 옮겨도 사용자의 읽음·저장·질문이 지워지지 않게 하려는 것. (source_id, article_no) 유일성은 그대로.)
do $$
declare c record;
begin
  for c in select conname from pg_constraint
            where conrelid = 'public.platform_notices'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) like '%source_id%article_no%' loop
    execute format('alter table public.platform_notices drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.platform_notices drop constraint if exists platform_notices_id_shape;
alter table public.platform_notices add constraint platform_notices_id_shape
  check (id = source_id || '/' || article_no or source_id like 'club-%');

-- 리뷰 반영(2026-12-22). 20261222100000을 고치지 않고 함수만 다시 정의한다(권한은 그대로 service_role).
--  * 같은 바깥 글(origin, origin_post_id)은 공지 id를 바꾸지 않는다. 분류·표시가 바뀌면 같은 행의 source_id·category를 옮겨
--    사용자의 읽음·저장·질문이 사라지지 않게 한다(예전에는 지우고 새로 만들었다).
--  * 마감(deadline)이 빈 값으로 오면 이미 아는 마감을 덮지 않는다.
--  * 학교 공지(school_notice)는 더 이상 받지 않는다. 모집 글은 에브리타임에서만 모은다(기존 공지의 deadline도 건드리지 않는다).
create or replace function public.club_upsert_posts(p_rows jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  nid text;
  sid text;
  label text;
  saved integer := 0;
begin
  if jsonb_typeof(p_rows) <> 'array' then
    return 0;
  end if;
  for r in select * from jsonb_to_recordset(p_rows) as x(
      origin text, origin_post_id text, notice_id text, article_no text, title text, url text, posted_on date,
      deadline timestamptz, body text, club_id bigint, category text, flagged text, apply_url text,
      starts_on date, always_open boolean)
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
    select m.notice_id into nid from public.notice_club_meta m
     where m.origin = r.origin and m.origin_post_id = r.origin_post_id;
    if nid is null then
      nid := sid || '/' || r.article_no;
    end if;
    insert into public.platform_notices as n
      (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
    values (nid, sid, r.article_no, left(r.title, 300), label, r.url, coalesce(r.posted_on, current_date),
            r.deadline, now(), now(), left(coalesce(r.body, ''), 300))
    on conflict (id) do update
      set source_id = excluded.source_id, title = excluded.title, category = excluded.category, url = excluded.url,
          deadline = coalesce(excluded.deadline, n.deadline), body = excluded.body;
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
