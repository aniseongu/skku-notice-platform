-- The notice says December 14 is the opening date and recruitment runs until hiring.
-- Leave any different deadline or edited source text alone.
update public.user_notice_judgments j
set deadline = null, deadline_kind = null
where j.notice_id = 'cse-notice/229787'
  and j.deadline_kind = '마감'
  and j.deadline = timestamptz '2026-12-14 23:59:00+09:00'
  and exists (
    select 1 from public.platform_notices n
    where n.id = j.notice_id
      and n.deadline is null
      and n.body ~ '모집 기간:[[:space:]]*2026년 12월 14일[[:space:]]*~[[:space:]]*채용 시까지'
  );
