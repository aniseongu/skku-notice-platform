-- notice_ai_waiting에서 "판정 대기열에 넣을 준비가 됐는가"(fetched_at, 본문·그림 읽기 끝남) 조건을 뺀다(2026-12-01). 멱등이다.
-- 본문을 아직 못 받았거나 그림 읽기(OCR)가 진행 중인 공지도 AI 확인 전으로 보아 목록에서 숨기고, 숫자에 세고, 새 글 알림을 보류한다.
-- 대기열 준비 조건은 list_byok_pending(_school)에 그대로 있다. 24시간 경과·마감 24시간 이내·사본 제외 예외가 무한 대기를 막는다.
-- 번역 갈래의 fetched_at 조건은 본문 언어를 봐야 하므로 그대로 둔다.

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
