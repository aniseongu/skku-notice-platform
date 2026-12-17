-- 서버 워커의 읽기 전송량(egress) 줄이기. 워커가 후보를 고르려고 본문·표 전체를 내려받던 조회를
-- 필요한 값만 돌려주는 함수로 바꾼다. 모두 읽기 전용(STABLE)이며 서비스 역할 전용이다.
-- 결과(어떤 글을 고르는지)는 예전 조회와 같다. 함수가 없는 환경에서는 워커가 예전 조회로 같은 결과를 낸다.
begin;

-- 본문 다시 읽기 후보 중 "중요한 글"(누군가 저장했거나 AI 판정이 관련 있음·확인 필요)만 골라 번호를 돌려준다.
create or replace function public.recheck_important_ids(p_ids text[])
returns setof text
language sql stable
set search_path = ''
as $$
  select i from unnest(coalesce(p_ids, '{}'::text[])) as t(i)
  where exists (select 1 from public.user_notice_states s where s.notice_id = i and s.is_saved)
     or exists (select 1 from public.user_notice_judgments j
                where j.notice_id = i and j.verdict in ('relevant', 'maybe'));
$$;

-- 후보 목록 밖의 오래된 중요한 글 중 다시 읽을 수 있는 글(본문을 받았고 제외되지 않았고 마감이 안 지남)을
-- 가장 오래 안 본 것부터 번호만 돌려준다(저장·판정 표 전체를 내려받던 일을 대신한다).
create or replace function public.recheck_important_due(
  p_source_ids text[], p_now timestamptz, p_limit integer default 200,
  p_exclude text[] default '{}')
returns setof text
language sql stable
set search_path = ''
as $$
  select n.id
  from public.platform_notices n
  where n.source_id = any(coalesce(p_source_ids, '{}'::text[]))
    and not (n.id = any(array_remove(coalesce(p_exclude, '{}'::text[]), null)))
    and n.fetched_at is not null and n.source_gone_at is null
    and (n.deadline is null or n.deadline >= p_now)
    and (exists (select 1 from public.user_notice_states s where s.notice_id = n.id and s.is_saved)
         or exists (select 1 from public.user_notice_judgments j
                    where j.notice_id = n.id and j.verdict in ('relevant', 'maybe')))
  order by greatest(n.fetched_at, coalesce(n.recheck_failed_at, n.fetched_at)), n.id
  limit least(greatest(coalesce(p_limit, 200), 1), 500);
$$;

-- 글자 읽기(OCR) 후보: 최근 공지 100건과 최근 본문을 받은 그림 공지 100건. 본문은 돌려주지 않고
-- 읽을 글자가 3자 이상 있는지(readable)만 알려 준다(워커의 has_readable_text와 같은 기준).
create or replace function public.ocr_discover_notices(p_limit integer default 100)
returns table (id text, source_id text, title text, images jsonb, first_seen timestamptz, readable boolean)
language sql stable
set search_path = ''
as $$
  with a as (
    select n.id, n.source_id, n.title, n.images, n.first_seen, n.body,
           row_number() over (order by n.posted_on desc, n.id desc) as rn
    from public.platform_notices n
    order by n.posted_on desc, n.id desc
    limit least(greatest(coalesce(p_limit, 100), 1), 200)
  ), b as (
    select n.id, n.source_id, n.title, n.images, n.first_seen, n.body,
           row_number() over (order by n.fetched_at desc, n.id desc) as rn
    from public.platform_notices n
    where n.fetched_at is not null and n.images <> '[]'::jsonb
    order by n.fetched_at desc, n.id desc
    limit least(greatest(coalesce(p_limit, 100), 1), 200)
  ), u as (
    select a.*, 0 as grp from a
    union all
    select b.*, 1 from b where b.id not in (select a.id from a)
  )
  select u.id, u.source_id, u.title, u.images, u.first_seen,
         length(regexp_replace(coalesce(u.body, ''), '[^0-9A-Za-z가-힣]', '', 'g')) >= 3
  from u order by u.grp, u.rn;
$$;

-- 같은 글을 먼저 본 다른 글이 있는 글 번호(dup_loser가 참인 글)를 한 번에 돌려준다(글마다 호출하지 않는다).
create or replace function public.dup_losers(p_ids text[])
returns setof text
language sql stable
set search_path = ''
as $$
  select i from unnest(coalesce(p_ids, '{}'::text[])) as t(i) where public.dup_loser(i);
$$;

-- 활성 사용자가 구독한 게시판 번호만 돌려준다(구독 표 전체를 내려받던 일을 대신한다).
create or replace function public.subscribed_source_ids(p_dormant_users uuid[] default '{}')
returns setof text
language sql stable
set search_path = ''
as $$
  select distinct s.source_id from public.user_source_subscriptions s
  where not (s.user_id = any(array_remove(coalesce(p_dormant_users, '{}'::uuid[]), null)));
$$;

revoke all on function public.recheck_important_ids(text[]) from public, anon, authenticated;
revoke all on function public.recheck_important_due(text[], timestamptz, integer, text[]) from public, anon, authenticated;
revoke all on function public.ocr_discover_notices(integer) from public, anon, authenticated;
revoke all on function public.dup_losers(text[]) from public, anon, authenticated;
revoke all on function public.subscribed_source_ids(uuid[]) from public, anon, authenticated;
grant execute on function public.recheck_important_ids(text[]) to service_role;
grant execute on function public.recheck_important_due(text[], timestamptz, integer, text[]) to service_role;
grant execute on function public.ocr_discover_notices(integer) to service_role;
grant execute on function public.dup_losers(text[]) to service_role;
grant execute on function public.subscribed_source_ids(uuid[]) to service_role;

commit;
