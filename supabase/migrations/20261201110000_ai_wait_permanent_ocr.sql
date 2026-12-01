-- 글자도 없고 그림 읽기도 영구 실패(너무 큼, 로고, 글자 없음)한 공지가 24시간 동안 판정 대기열에 갇히던 것을 푼다(2026-12-01). 멱등이다.
-- 그림 읽기가 끝난 것으로 보는 그림: 읽기에 성공(ready)했거나, 영구 실패로 표시된 것(last_attempt_at이 9999년, ocr_collection.PERMANENT_ATTEMPT).
-- 모든 그림이 그렇게 끝나면 본문이 비어도 제목·출처·마감만으로 판정하고, 목록 대기 표시와 새 글 알림도 같은 조건으로 풀린다.
-- 일시 실패(failed, 시각이 실제 시각)는 그대로 기다린다.

CREATE OR REPLACE FUNCTION public.list_byok_pending(p_user_id uuid, p_limit integer DEFAULT 6)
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
         )), 8000)
from public.platform_notices n
join public.platform_sources s on s.id = n.source_id and s.external
where n.fetched_at is not null
and not public.dup_loser(n.id, p_user_id)   -- 같은 글을 먼저 본 다른 글이 있으면 키를 쓰지 않는다
and n.first_seen >= now() - interval '14 days'
and (n.deadline is null or n.deadline >= now())   -- 마감된 공고에는 키를 쓰지 않는다
and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user_id and j.notice_id = n.id)
and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
              >= least(jsonb_array_length(n.images), 3)
or n.fetched_at < now() - interval '24 hours')
order by not (n.deadline is not null and n.deadline < now() + interval '14 days'), case when (n.deadline is not null and n.deadline < now() + interval '14 days') then n.deadline end, n.first_seen desc, n.id
limit least(greatest(coalesce(p_limit, 6), 1), 6);
$function$
;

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
and not public.dup_loser(n.id, p_user_id)   -- 같은 글을 먼저 본 다른 글이 있으면 키를 쓰지 않는다
and (j.notice_id is null or (n.deadline is null and not j.deadline_checked))
and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
and (n.fetched_at is not null or n.first_seen < now() - interval '20 minutes')
and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                                                                                                                       >= least(jsonb_array_length(n.images), 3)
or n.first_seen < now() - interval '2 hours')
order by (us.user_id is null), not (n.deadline is not null and n.deadline < now() + interval '14 days'), case when (n.deadline is not null and n.deadline < now() + interval '14 days') then n.deadline end, n.first_seen desc, n.id
limit least(greatest(coalesce(p_limit, 6), 1), 6);
$function$
;

create or replace function public.notice_ai_waiting(p_user uuid, p_notice text) returns boolean
language sql stable set search_path = '' cost 500 as $$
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
          and (n.fetched_at is not null or n.first_seen < now() - interval '20 minutes')
          and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
               or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                    >= least(jsonb_array_length(n.images), 3)
               or n.first_seen < now() - interval '2 hours')
          and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user and j.notice_id = n.id)
        )
        -- 외부 공고 판정(list_byok_pending): 키는 Gemini·Groq 어느 쪽이든
        or (
          coalesce(s.external, false)
          and n.fetched_at is not null
          and n.first_seen >= now() - interval '14 days'
          and (n.deadline is null or n.deadline >= now())
          and public.active_ai_key_since(p_user) is not null
          and coalesce((select pref.ai_enabled from public.user_ai_preferences pref where pref.user_id = p_user), true)
          and not exists (select 1 from public.user_notice_judgments j where j.user_id = p_user and j.notice_id = n.id)
          and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
               or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                    >= least(jsonb_array_length(n.images), 3)
               or n.fetched_at < now() - interval '24 hours')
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
          and (select l.latin >= 20 and l.hangul < l.latin * 0.15
               from (select n.title || E'\n' || left(coalesce(n.body, ''), 2000) as sample) d
               cross join lateral (
                 select length(regexp_replace(d.sample, '[^A-Za-z]', '', 'g')) as latin,
                        length(regexp_replace(d.sample, '[^가-힣]', '', 'g')) as hangul) l)
        )
      )
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.id = p_notice
  ), false);
$$;
revoke all on function public.notice_ai_waiting(uuid, text) from public, anon, authenticated;
grant execute on function public.notice_ai_waiting(uuid, text) to service_role;
