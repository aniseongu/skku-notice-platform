-- 동아리·학회 모집 글도 학교 공지처럼 사용자 본인 키로 판정·요약·마감을 만든다(본문이 있는 출처만 남았다).
-- 대상은 내 목록에 나오는 글(구독한 동아리 게시판 또는 관심 동아리)이고, 숨긴 글·마감한 글은 뺀다.
-- 판정 대기열(list_byok_pending_school)과 목록·알림의 대기 규칙(notice_ai_waiting, notice_ai_waiting_pairs),
-- 채우기 개수(my_byok_backfill_count)를 함께 바꾼다. 20261223200000 뒤에 적용한다.
begin;
set local lock_timeout = '3s';

create or replace function public.club_ai_target(p_user uuid, p_notice text) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1
    from public.platform_notices n
    join public.platform_sources s on s.id = n.source_id and s.club and s.id <> 'club-flagged'
    left join public.notice_club_meta m on m.notice_id = n.id
    where n.id = p_notice
      and m.flagged is null and m.closed_at is null and (m.ends_at is null or m.ends_at > now())
      and (exists (select 1 from public.user_source_subscriptions u where u.user_id = p_user and u.source_id = n.source_id)
           or exists (select 1 from public.user_club_follows f where f.user_id = p_user and f.club_id = m.club_id))
  );
$$;
revoke all on function public.club_ai_target(uuid, text) from public, anon, authenticated;
grant execute on function public.club_ai_target(uuid, text) to service_role;

CREATE OR REPLACE FUNCTION public.list_byok_pending_school(p_user_id uuid, p_limit integer DEFAULT 6)
 RETURNS TABLE(notice_id text, title text, body text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
select n.id, n.title,
           left(concat_ws(E'\n', n.body, (
select string_agg(c.extracted_text, E'\n')
from (select image.content_sha256, image.engine_version from public.platform_notice_images image
where image.notice_id = n.id and image.status = 'ready' order by image.image_url limit 3) ready
join public.platform_ocr_cache c on c.content_sha256 = ready.content_sha256 and c.engine_version = ready.engine_version
                                                                      )), 6000)
from public.user_byok_keys k
join public.platform_notices n on true
join public.platform_sources s on s.id = n.source_id and not s.external
left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
left join public.user_source_subscriptions us on us.user_id = k.user_id and us.source_id = n.source_id
where k.user_id = p_user_id and k.disabled_at is null
and (not s.club or public.club_ai_target(k.user_id, n.id))
and not exists (
  select 1 from public.notice_dup_pairs d where d.id = n.id and d.twin_wins
    and (d.twin_external or exists (select 1 from public.user_source_subscriptions dus
         where dus.user_id = p_user_id and dus.source_id = d.twin_source)))   -- 같은 글을 먼저 본 다른 글이 있으면 키를 쓰지 않는다
and (j.notice_id is null or (n.deadline is null and not j.deadline_checked))
and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
and (n.fetched_at is not null or n.first_seen < now() - interval '6 hours')
and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                                                                                                                       >= least(jsonb_array_length(n.images), 3)
or n.first_seen < now() - interval '6 hours')
order by s.club, (us.user_id is null), not (n.deadline is not null and n.deadline < now() + interval '14 days'), case when (n.deadline is not null and n.deadline < now() + interval '14 days') then n.deadline end, n.first_seen desc, n.id
limit least(greatest(coalesce(p_limit, 6), 1), 6);
$function$;

CREATE OR REPLACE FUNCTION public.notice_ai_waiting(p_user uuid, p_notice text)
 RETURNS boolean
 LANGUAGE sql
 STABLE COST 500
 SET search_path TO ''
AS $function$
  select coalesce((
    select
      (not coalesce(s.club, false) or public.club_ai_target(p_user, n.id)) and not (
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
        -- 아래 졸업요건·번역은 동아리 글에 없다.
        -- 졸업요건: AI 한도·장애로 AI 없이 끝난 결과는 다시 확인할 때까지 기다린다(판정 워커가 12시간 뒤 재시도).
        or (not coalesce(s.club, false) and (
        (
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
        ))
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
    and (not coalesce(s.club, false) or public.club_ai_target(pair.user_id, n.id))
    and (n.deadline is null or n.deadline >= now() + interval '24 hours')
    and not public.dup_loser(n.id, pair.user_id)
    and (
      -- 학교 글 판정
      (not coalesce(s.external, false) and k.user_id is not null and coalesce(pref.ai_enabled, true)
       and j.user_id is null)
      -- 외부 공고 판정
      or (coalesce(s.external, false) and coalesce(pref.ai_enabled, true) and j.user_id is null
          and public.active_ai_key_since(pair.user_id) is not null)
      -- 아래 졸업요건·번역은 동아리 글에 없다.
      -- 졸업요건 재시도, 진행 중인 요청, 곧 요청이 만들어질 글
      or (not coalesce(s.club, false) and (
      (a.ai_status in ('limit', 'unavailable') and coalesce(pref.ai_enabled, true)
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
      ))
    );
$$;

create or replace function public.my_byok_backfill_count()
returns integer
language sql stable security definer set search_path = '' as $$
  -- 판정 워커의 선택 조건을 그대로 옮긴 것이다(list_byok_pending: 20261201110000, list_byok_pending_school: 20261205100000).
  -- 그 함수들을 바꾸면 이 함수도 같이 바꾼다(web/tests/egress-delta-db.test.mjs가 둘의 개수가 같은지 확인한다).
  -- dup_loser는 서비스 전용이라 definer로 돌고, 대상은 auth.uid() 본인 키로만 좁힌다.
  select (
    (select count(*)
     from public.user_byok_keys k
     join public.platform_notices n on true
     join public.platform_sources s on s.id = n.source_id and s.external
     where k.user_id = (select auth.uid()) and k.disabled_at is null
       and n.fetched_at is not null
       and not public.dup_loser(n.id, k.user_id)
       and n.first_seen >= now() - interval '14 days'
       and (n.deadline is null or n.deadline >= now())
       and not exists (select 1 from public.user_notice_judgments j where j.user_id = k.user_id and j.notice_id = n.id)
       and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
            or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                  and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                 >= least(jsonb_array_length(n.images), 3)
            or n.fetched_at < now() - interval '24 hours'))
    +
    (select count(*)
     from public.user_byok_keys k
     join public.platform_notices n on true
     join public.platform_sources s on s.id = n.source_id and not s.external
     left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
     where k.user_id = (select auth.uid()) and k.disabled_at is null
       and (not s.club or public.club_ai_target(k.user_id, n.id))
       and not public.dup_loser(n.id, k.user_id)
       and (j.notice_id is null or (n.deadline is null and not j.deadline_checked))
       and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
       and (n.fetched_at is not null or n.first_seen < now() - interval '6 hours')
       and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
            or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                  and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                 >= least(jsonb_array_length(n.images), 3)
            or n.first_seen < now() - interval '6 hours'))
  )::integer;
$$;

commit;
