-- 신고된 동아리 공고 목록에 숨김 여부(hidden)를 더한다. 되살리기(admin_restore_club_post)는 club-flagged 글만 받으므로 같은 기준을 쓴다.
begin;
set local lock_timeout = '3s';

drop function if exists public.admin_list_reported_club_posts();

create function public.admin_list_reported_club_posts()
returns table (notice_id text, title text, club_name text, official boolean, origin text, report_count integer,
               last_reported_at timestamptz, needs_review boolean, hidden boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select r.notice_id, n.title, c.name, m.official, m.origin, count(*)::int, max(r.created_at), coalesce(v.needs_review, false), n.source_id = 'club-flagged'
    from public.club_reports r
    join public.platform_notices n on n.id = r.notice_id
    join public.notice_club_meta m on m.notice_id = r.notice_id
    left join public.club_report_review v on v.notice_id = r.notice_id
    left join public.clubs c on c.id = m.club_id
   where (m.origin <> 'submitted' or m.official) and r.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)
   group by r.notice_id, n.title, c.name, m.official, m.origin, v.needs_review, n.source_id
   order by coalesce(v.needs_review, false) desc, max(r.created_at) desc limit 100;
end $$;
revoke all on function public.admin_list_reported_club_posts() from public, anon;
grant execute on function public.admin_list_reported_club_posts() to authenticated, service_role;

commit;
