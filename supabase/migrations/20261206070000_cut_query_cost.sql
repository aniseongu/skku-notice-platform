-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
-- 목적: Supabase Nano(RAM 0.5GB, 공유 CPU)의 CPU 소모를 줄인다. 결과는 바뀌지 않는다.
--  1) 영어 공지 판별(정규식)을 호출마다 하지 않고 저장 열 is_english에 한 번만 계산한다.
--     list_byok_pending_translation이 호출마다 공지 1,800건 전체에 정규식을 돌려 1.4초씩 쓰던 것이 가장 컸다.
--  2) 졸업요건 대기열 추가·재확인(enqueue_graduation_assessments)을 집합 단위로 다시 쓴다.
--  3) reuse_duplicate_ai는 함수를 바꾸지 않고(쌍을 미리 구해도 운영 EXPLAIN에서 이득이 없었다) 사용자 표 색인만 더한다.
--  4) notice_matched_words는 제목·본문 정규화를 단어마다 반복하지 않는다.
--  5) 공지 번호로 사용자 표를 찾는 색인과 졸업요건 표의 덮개 색인을 더한다.
begin;
-- 열 추가는 platform_notices를 다시 쓰며 ACCESS EXCLUSIVE를 잡는다. 워커 트랜잭션 뒤에 줄 서 다른 읽기까지 막지 않게
-- 5초 안에 잠금을 못 얻으면 실패하고(다시 시도), 전체는 60초를 넘지 않는다.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- 번역 대상은 한글이 전혀 없는 영어 공지만이다(제목·본문 전체에 한글 자모·음절이 없고 영문자가 20자 이상).
-- 옛 규칙(앞 2000자의 영문자 대비 한글 15% 미만)은 한글이 조금 섞인 글도 번역했다. 글자 종류만 보므로 정확하고 가장 싸다.
-- 행을 쓸 때 한 번만 계산해 저장한다(호출마다 정규식을 돌리지 않는다).
alter table public.platform_notices add column if not exists is_english boolean generated always as (
  (title || ' ' || coalesce(body, '')) !~ '[ᄀ-ᇿ㄰-㆏가-힣]'
  and length(regexp_replace(title || ' ' || coalesce(body, ''), '[^A-Za-z]', '', 'g')) >= 20
) stored;

-- 번역 대상 부분 색인은 두지 않는다: 조건에 자주 바뀌는 fetched_at이 들어가 HOT 갱신을 깨고, 대상이 십여 건이라 이득이 없다.
create index if not exists platform_notices_first_seen_idx on public.platform_notices (first_seen desc);
create index if not exists user_notice_judgments_notice_idx on public.user_notice_judgments (notice_id, user_id);
create index if not exists user_notice_translations_notice_idx on public.user_notice_translations (notice_id, user_id);
create index if not exists user_notice_graduation_assessments_notice_idx
  on public.user_notice_graduation_assessments (notice_id, user_id);
-- (user_id, notice_id)는 기본 키가 이미 덮는다. 자주 바뀌는 열을 include하면 HOT 갱신만 막아서 두지 않는다.

-- 번역 대기열: is_english 한 열로 거른다(번역 안 된 영어 공지만 남는다).
create or replace function public.list_byok_pending_translation(p_user_id uuid, p_limit integer default 3)
returns table (notice_id text, title text, body text, attempts integer)
language sql stable set search_path = '' as $$
  select n.id, n.title, n.body, coalesce(t.attempts, 0)
  from public.user_byok_keys k
  join public.platform_notices n on n.fetched_at is not null and n.is_english
  left join public.user_notice_translations t on t.user_id = k.user_id and t.notice_id = n.id
  where k.user_id = p_user_id and k.disabled_at is null
    and t.title is null and coalesce(t.attempts, 0) < 2
    -- 같은 공지를 먼저 감지한 사본이 있으면 번역하지 않는다(대표 글 하나만)
    and not public.dup_loser(n.id, p_user_id)
  order by n.first_seen desc, n.id
  limit least(greatest(coalesce(p_limit, 3), 1), 3);
$$;

-- 대기 규칙(notice_ai_waiting)과 일괄판 notice_ai_waiting_pairs의 번역 조건도 is_english 열을 쓴다(둘은 같은 규칙).
CREATE OR REPLACE FUNCTION public.notice_ai_waiting(p_user uuid, p_notice text)
 RETURNS boolean
 LANGUAGE sql
 STABLE COST 500
 SET search_path TO ''
AS $function$
  select coalesce((
    select
      not (
        n.first_seen < now() - interval '24 hours'
        or (n.deadline is not null and n.deadline < now() + interval '24 hours')
        or public.dup_loser(n.id, p_user)
      )
      and (
        -- 학교 글 판정
        (
          not coalesce(s.external, false)
          and exists (select 1 from public.user_byok_keys k where k.user_id = p_user and k.disabled_at is null)
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
          and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user and j.notice_id = n.id)
        )
        -- 외부 공고 판정(list_byok_pending): 키는 Gemini·Groq 어느 쪽이든
        or (
          coalesce(s.external, false)
          and n.first_seen >= now() - interval '14 days'
          and (n.deadline is null or n.deadline >= now())
          and public.active_ai_key_since(p_user) is not null
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user and j.notice_id = n.id)
        )
        -- 졸업요건: AI 한도·장애로 AI 없이 끝난 결과는 다시 확인할 때까지 기다린다(판정 워커가 12시간 뒤 재시도).
        or (
          exists (select 1 from public.user_notice_graduation_assessments a
                  where a.user_id = p_user and a.notice_id = n.id and a.ai_status in ('limit', 'unavailable'))
          and public.active_ai_key_since(p_user) is not null
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
        )
        -- 졸업요건: 진행 중인 요청
        or exists (select 1 from public.user_notice_graduation_assessments a
                   where a.user_id = p_user and a.notice_id = n.id and a.status = 'PENDING' and a.assessed_at is null)
        -- 졸업요건: 곧 요청이 만들어질 글
        or (
          not exists (select 1 from public.user_notice_graduation_assessments a
                      where a.user_id = p_user and a.notice_id = n.id)
          and exists (
            select 1 from public.user_profiles p
            where p.user_id = p_user and p.onboarded_at is not null
              and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
              and (n.deadline is null or n.deadline >= now())
              and (coalesce(s.external, false)
                   or exists (select 1 from public.user_source_subscriptions sub
                              where sub.user_id = p.user_id and sub.source_id = n.source_id))
              and (
                (p.programs->0->>'college' = '소프트웨어융합대학' and p.programs->0->>'department' = '소프트웨어학과'
                  and p.dept_internship_done is not true)
                or (p.university_3p_internship_done is not true and p.university_3p_internship_selected is not false)
              )
          )
        )
        -- 번역: 영어 공지를 Gemini 키 사용자가 아직 번역하지 않았을 때
        or (
          n.fetched_at is not null
          and exists (select 1 from public.user_byok_keys k where k.user_id = p_user and k.disabled_at is null)
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and not exists (select 1 from public.user_notice_translations t
                          where t.user_id = p_user and t.notice_id = n.id and (t.title is not null or t.attempts >= 2))
          and n.is_english
        )
      )
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.id = p_notice
  ), false);
$function$;

create or replace function public.notice_ai_waiting_pairs(p_users uuid[], p_notices text[])
returns table (user_id uuid, notice_id text)
language sql stable set search_path = '' as $$
  select pair.user_id, pair.notice_id
  from unnest(p_users, p_notices) as pair(user_id, notice_id)
  join public.platform_notices n on n.id = pair.notice_id
  left join public.platform_sources s on s.id = n.source_id
  left join public.user_ai_preferences pref on pref.user_id = pair.user_id
  left join public.user_byok_keys k on k.user_id = pair.user_id and k.disabled_at is null
  left join public.user_notice_judgments j on j.user_id = pair.user_id and j.notice_id = n.id
  left join public.user_notice_graduation_assessments a on a.user_id = pair.user_id and a.notice_id = n.id
  left join public.user_profiles profile on profile.user_id = pair.user_id
  -- 이 공통 24시간 조건을 만족하면 각 판정의 기존 기간 제한과 마감 전 조건도 충족한다.
  where n.first_seen >= now() - interval '24 hours'
    and (n.deadline is null or n.deadline >= now() + interval '24 hours')
    and not public.dup_loser(n.id, pair.user_id)
    and (
      -- 학교 글 판정
      (not coalesce(s.external, false) and k.user_id is not null and coalesce(pref.ai_enabled, true)
       and j.user_id is null)
      -- 외부 공고 판정
      or (coalesce(s.external, false) and coalesce(pref.ai_enabled, true) and j.user_id is null
          and public.active_ai_key_since(pair.user_id) is not null)
      -- 졸업요건 재시도, 진행 중인 요청, 곧 요청이 만들어질 글
      or (a.ai_status in ('limit', 'unavailable') and coalesce(pref.ai_enabled, true)
          and public.active_ai_key_since(pair.user_id) is not null)
      or (a.status = 'PENDING' and a.assessed_at is null)
      or (a.user_id is null and profile.onboarded_at is not null
          and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
          and (coalesce(s.external, false)
               or exists (select 1 from public.user_source_subscriptions sub
                          where sub.user_id = pair.user_id and sub.source_id = n.source_id))
          and ((profile.programs->0->>'college' = '소프트웨어융합대학'
                and profile.programs->0->>'department' = '소프트웨어학과'
                and profile.dept_internship_done is not true)
               or (profile.university_3p_internship_done is not true
                   and profile.university_3p_internship_selected is not false)))
      -- 번역
      or (n.fetched_at is not null and k.user_id is not null and coalesce(pref.ai_enabled, true)
          and not exists (select 1 from public.user_notice_translations t
                          where t.user_id = pair.user_id and t.notice_id = n.id and (t.title is not null or t.attempts >= 2))
          and n.is_english)
    );
$$;

-- 졸업요건 대기열: 후보 공지를 먼저 한 번 거르고(정규식은 공지당 한 번), 사용자와 합친다.
-- 재확인 대상은 네 조건을 각각 짧은 집합으로 구해 합친다(행마다 하위 질의를 돌리지 않는다).
create or replace function public.enqueue_graduation_assessments(p_limit integer, p_dormant_users uuid[])
returns integer
language plpgsql set search_path = '' as $$
declare
  added integer := 0;
  requeued integer := 0;
begin
  with cand_n as materialized (
    select n.id, n.source_id, n.first_seen, coalesce(s.external, false) as external
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.first_seen > now() - interval '30 days'
      and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
      and (n.deadline is null or n.deadline >= now())
  ), wanted as (
    select p.user_id, n.id as notice_id
    from public.user_profiles p
    join cand_n n on true
    where p.onboarded_at is not null
      and p.user_id not in (select unnest(p_dormant_users))
      and (n.external
           or exists (select 1 from public.user_source_subscriptions sub where sub.user_id = p.user_id and sub.source_id = n.source_id))
      and (
        (p.programs->0->>'college' = '소프트웨어융합대학' and p.programs->0->>'department' = '소프트웨어학과'
          and p.dept_internship_done is not true)
        or (p.university_3p_internship_done is not true and p.university_3p_internship_selected is not false)
      )
      and not exists (select 1 from public.user_notice_graduation_assessments a
                      where a.user_id = p.user_id and a.notice_id = n.id)
      -- 같은 공지를 먼저 감지한 사본이 있으면 대기열에 넣지 않는다(대표 글 하나만)
      and not public.dup_loser(n.id, p.user_id)
    order by n.external, n.first_seen desc   -- 성균관대 공지 먼저, 그 안에서 새 글부터
    limit greatest(p_limit, 0)
  ), inserted as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status)
    select user_id, notice_id, 'PENDING' from wanted
    on conflict do nothing
    returning 1
  )
  select count(*) into added from inserted;

  with changed as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_profiles p on p.user_id = a.user_id
    where a.status = 'READY' and a.assessed_at < p.updated_at
    union
    -- 판정한 뒤에 그림 글자(OCR)가 새로 나왔으면 그 글자까지 보고 다시 판정한다
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.platform_notice_images i on i.notice_id = a.notice_id and i.status = 'ready'
    join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
    where a.status = 'READY' and c.processed_at > a.assessed_at
    union
    -- 판정한 뒤에 이 사용자의 LLM 판정이 새로 생겼으면(소프트웨어 직무가 아니라는 이유 등) 그 이유까지 보고 다시 판정한다
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_notice_judgments j on j.user_id = a.user_id and j.notice_id = a.notice_id
    where a.status = 'READY' and j.created_at > a.assessed_at
    union
    -- AI 없이 끝난 결과는 최근 7일 안의 마감 전 대표 공지만 다시 확인한다(오래된 공지·사본에 한도를 쓰지 않는다).
    -- 키는 그 사용자 본인 것만: Gemini 키 행이 있으면 그 한도를, Groq만 있으면 워커가 한도를 본다.
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.platform_notices sn on sn.id = a.notice_id
    left join public.user_byok_keys k on k.user_id = a.user_id and k.disabled_at is null
    where a.status = 'READY'
      and a.ai_status in ('no_key', 'unavailable', 'limit')
      and a.assessed_at < now() - interval '1 hour'
      and ((k.user_id is not null and (k.used_on is distinct from current_date or k.used_today < 30))
           or (k.user_id is null and public.active_ai_key_since(a.user_id) is not null))
      and sn.first_seen >= now() - interval '7 days'
      and (sn.deadline is null or sn.deadline >= now())
      and not public.dup_loser(a.notice_id, a.user_id)
  ), stale as (
    select a.user_id, a.notice_id
    from changed ch
    join public.user_notice_graduation_assessments a on a.user_id = ch.user_id and a.notice_id = ch.notice_id
    join public.user_profiles p on p.user_id = a.user_id
    join public.platform_notices sn on sn.id = a.notice_id
    left join public.platform_sources ss on ss.id = sn.source_id
    where a.status = 'READY'
      and a.user_id not in (select unnest(p_dormant_users))
      and (coalesce(ss.external, false)
           or exists (select 1 from public.user_source_subscriptions sub
                      where sub.source_id = sn.source_id and sub.user_id = a.user_id))
    -- 성균관대 공지 먼저, 그 안에서 새 글부터(옛 순서: 가장 오래 판정한 것부터)
    order by coalesce(ss.external, false), sn.first_seen desc, a.assessed_at, a.notice_id, a.user_id
    limit 3
  ), requeue as (
    update public.user_notice_graduation_assessments a
    set status = 'PENDING', requested_at = now()
    from stale s where a.user_id = s.user_id and a.notice_id = s.notice_id
    returning 1
  )
  select count(*) into requeued from requeue;

  return added + requeued;
end $$;
revoke all on function public.enqueue_graduation_assessments(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.enqueue_graduation_assessments(integer, uuid[]) to service_role;

-- 옛 호출(휴면 사용자 없음)은 같은 본문을 빈 배열로 부른다.
create or replace function public.enqueue_graduation_assessments(p_limit integer default 10)
returns integer
language sql set search_path = '' as $$
  select public.enqueue_graduation_assessments(p_limit, '{}'::uuid[]);
$$;
revoke all on function public.enqueue_graduation_assessments(integer) from public, anon, authenticated;
grant execute on function public.enqueue_graduation_assessments(integer) to service_role;

-- 키워드 일치: 제목·본문을 한 번만 정규화하고, 단어마다 같은 정규화를 반복하지 않는다(규칙은 keyword_in_text와 같다).
create or replace function public.notice_matched_words(p_notice_id text, p_title text, p_body text, p_words text[])
returns text[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(distinct k.bw order by k.bw), '{}'::text[])
  from (select distinct btrim(word) as bw from unnest(coalesce(p_words, '{}'::text[])) word where btrim(word) <> '') k
  cross join lateral (select regexp_split_to_array(k.bw, '\s+') as toks) tk
  cross join (select regexp_replace(lower(coalesce(p_title || ' ' || coalesce(p_body, ''), '')), '\s+', '', 'g') as norm) t
  where not exists (select 1 from unnest(tk.toks) token where not public.keyword_token_in_text(token, t.norm))
    or exists (select 1 from public.platform_notice_images image
      join public.platform_ocr_cache cache on cache.content_sha256 = image.content_sha256
        and cache.engine_version = image.engine_version
      where image.notice_id = p_notice_id and image.status = 'ready'
        and exists (select 1 from public.platform_notices n where n.id = p_notice_id and n.images ? image.image_url)
        and public.keyword_in_text(k.bw, cache.extracted_text));
$$;

commit;
