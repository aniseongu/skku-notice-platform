-- 배포 전 검토 반영: 재수집이 숨김을 풀지 않게, 숨긴·닫은 글의 마감 알림과 모집 정보 읽기를 막는다.
begin;
set local lock_timeout = '3s';

create or replace function public.club_upsert_posts(p_rows jsonb)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  r record;
  nid text;
  sid text;
  label text;
  saved integer := 0;
  repost boolean;
  target text;
  cur_source text;
  cur_via text;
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
    -- 숨긴 글은 다시 수집해도 건드리지 않는다. 사람이 닫은 글은 보이는 동안 제목·마감만 고친다(되살리기는 admin_restore_club_post만).
    target := coalesce(nid, sid || '/' || r.article_no);
    cur_source := null;
    cur_via := null;
    select n.source_id into cur_source from public.platform_notices n where n.id = target for update;
    select m.closed_via into cur_via from public.notice_club_meta m where m.notice_id = target for update;
    if cur_source = 'club-flagged' then
      continue;
    end if;
    -- 다시 읽은 내용이 검사에 걸리면 이미 있는 글(마감한 글·다시 올린 글 포함)도 숨긴다. 걸린 내용으로 고치지 않는다.
    if r.flagged is not null and cur_source is not null then
      update public.notice_club_meta set flagged = r.flagged where notice_id = target;
      perform public.club_hide(target, 'flag');
      continue;
    end if;
    if cur_via in ('admin', 'operator', 'report', 'author') then
      update public.platform_notices n set title = left(r.title, 300), deadline = coalesce(r.deadline, n.deadline)
       where n.id = target;
      saved := saved + 1;
      continue;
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

create or replace view public.saved_deadline_reminder_notices as
select s.user_id, n.id as notice_id, n.title, n.url, n.body, source.name as source_name,
       coalesce(n.deadline, case when j.deadline_kind = '마감' then j.deadline end) as deadline, j.verdict, j.reason
from public.user_notice_states s
join public.platform_notices n on n.id = s.notice_id
join public.platform_sources source on source.id = n.source_id
left join public.user_opportunities o on o.user_id = s.user_id and o.notice_id = s.notice_id
left join public.user_notice_judgments j on j.user_id = s.user_id and j.notice_id = s.notice_id
where s.is_saved
  and coalesce(o.status, 'interested') in ('interested', 'preparing')
  and (n.deadline is not null or (j.deadline is not null and j.deadline_kind = '마감'))
  -- 숨겼거나 닫은 동아리·학회 글은 마감 알림을 보내지 않는다.
  and n.source_id <> 'club-flagged'
  and not exists (select 1 from public.notice_club_meta m where m.notice_id = n.id and m.closed_at is not null);
revoke all on public.saved_deadline_reminder_notices from public, anon, authenticated, service_role;

drop policy if exists notice_club_meta_read on public.notice_club_meta;
create policy notice_club_meta_read on public.notice_club_meta for select to authenticated using (
  flagged is null and exists (
    select 1 from public.platform_notices n where n.id = notice_club_meta.notice_id and n.source_id <> 'club-flagged'));

commit;
