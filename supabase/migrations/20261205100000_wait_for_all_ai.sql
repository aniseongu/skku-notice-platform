-- 모든 AI 결과가 끝난 뒤에 공지를 보여 주고 알린다(사용자 규칙, 2026-12-05). 멱등이다.
-- 1) 학교 공지 판정 대기열(list_byok_pending_school)은 본문(20분)·그림 읽기(2시간)를 기다리지 않고 제목만으로
--    판정해, 판정이 생기자마자 본문 없는 공지가 보이고 알림이 나갔다(톨게이트 첫 구독). 6시간까지 기다린다.
--    목록·알림 대기 상한(24시간)보다 짧게 두어, 본문을 끝내 못 받은 글도 상한 전에 판정이 끝나 알림이 판정보다
--    먼저 나가지 않는다(교차 리뷰 지적).
-- 3) 제목만으로 판정한 뒤 본문이 처음 채워지면(없음 → 글자) 판정·번역을 지워 본문으로 다시 하게 한다.
--    지금까지는 본문이 바뀔 때만 지웠다(old.body is not null).
-- 2) 인턴십 요건이 AI 한도·장애로 AI 없이 끝나면(READY, ai_status limit/unavailable) 대기에서 빠져 결과가 덜 된 채
--    보이고 알림이 나갔다. AI를 다시 확인할 때까지 기다린다(24시간·마감 24시간 이내·사본 예외는 그대로라 무한 대기 없음).
-- push_ai_done과 my_ai_waiting_notices는 notice_ai_waiting을 그대로 쓰므로 목록·숫자·알림이 같은 규칙을 따른다.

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
and (n.fetched_at is not null or n.first_seen < now() - interval '6 hours')
and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                    and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                                                                                                                       >= least(jsonb_array_length(n.images), 3)
or n.first_seen < now() - interval '6 hours')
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

create or replace function public.invalidate_changed_notice_ai() returns trigger
language plpgsql set search_path to '' as $$
begin
  if (new.body is distinct from old.body
      and (old.body is not null or nullif(btrim(new.body), '') is not null))
     or new.title is distinct from old.title then
    delete from public.user_notice_judgments where notice_id = new.id;
    delete from public.user_notice_translations where notice_id = new.id;
  end if;
  return null;
end $$;
