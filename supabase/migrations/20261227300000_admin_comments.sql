-- 관리자 "새 댓글": 신고되지 않은 댓글·답글도 최근 순으로 보고 숨길 수 있게 한다(사용자 요청 2026-12-25).
-- 숨기기·다시 보이기는 기존 admin_set_hidden(moderation_set_hidden)을 그대로 쓴다.
-- 작성자 식별 정보는 내보내지 않는다(익명 번호와 글쓴이·운영진 표시만). 지운 댓글은 빠지고 숨긴 댓글은 남는다.
-- 구역을 열거나 쪽을 넘길 때만 부른다. 총개수를 함께 세므로 지우지 않은 댓글을 모두 읽는다. 댓글이 수천 개가 되면 총개수를 빼거나 색인을 본다.
begin;
set local lock_timeout = '3s';

create or replace function public.admin_list_comments(p_limit integer default 20, p_offset integer default 0)
returns table (
  post_id uuid, kind text, body text, notice_title text, role text, anon_no integer,
  reports integer, created_at timestamptz, hidden_at timestamptz, total bigint
)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  with page as materialized (
    select p.*, count(*) over () as n from public.qe_posts p
    where p.kind = 'question' and p.deleted_at is null
    order by p.created_at desc, p.id desc
    limit least(greatest(coalesce(p_limit, 20), 1), 20) offset greatest(coalesce(p_offset, 0), 0)
  )
  select p.id, case when p.parent_id is null then 'question' else 'answer' end, p.body,
    coalesce(p.notice_title_snapshot, x.title),
    -- 표시 규칙은 qe_list_comments와 같다(자격이 끝나면 '이전').
    case
      when p.author_role = 'operator' and not exists (select 1 from public.notice_club_meta m
        where m.notice_id = p.question_notice_id and m.club_id = p.author_club_id) then 'former_operator'
      when p.author_role = 'writer' and not exists (select 1 from public.club_submissions s
        where s.notice_id = p.question_notice_id and s.submitted_by = p.user_id) then 'former_writer'
      else p.author_role end,
    case when p.author_role is null then a.anon_no end,
    (select count(*)::integer from public.qe_reports r where r.post_id = p.id),
    p.created_at, p.hidden_at, p.n
  from page p
  left join public.platform_notices x on x.id = p.question_notice_id
  left join public.qe_question_aliases a on a.notice_id = p.question_notice_id and a.user_id = p.user_id
  order by p.created_at desc, p.id desc;
end $$;

revoke all on function public.admin_list_comments(integer, integer) from public, anon;
grant execute on function public.admin_list_comments(integer, integer) to authenticated;

commit;
