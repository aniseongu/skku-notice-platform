-- 공지가 목록에 뜨는 때와 새 글 알림이 나가는 때를 같은 규칙으로 맞춘다(2026-12-01). 멱등이다.
-- 규칙: 이 사용자에게 해당하는 AI 작업(관련 판정, 졸업요건 판정, 영어 번역)이 모두 끝난 뒤에 보인다.
-- 대기열이 실제로 처리하는 것만 기다린다(처리하지 않을 작업을 기다리면 영원히 숨는다):
--  - 학교 글 판정·번역: Gemini 키(user_byok_keys)가 켜진 사용자만(list_byok_pending_school, list_byok_pending_translation).
--  - 외부 공고 판정: Gemini 또는 Groq 키(user_ai_keys)가 켜지고 AI를 쓰는 사용자(list_byok_pending, 워커가 키 있는 사용자만 돈다).
--  - 졸업요건: 한 번도 결과가 나오지 않은 요청(assessed_at null)이 진행 중이거나 곧 enqueue_graduation_assessments가 요청을 만들 글.
-- 예외: 처음 본 지 24시간이 지났거나, 마감이 24시간 안이거나, 같은 글의 사본이면 기다리지 않는다.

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
               or (select count(*) from public.platform_notice_images i where i.notice_id = n.id and i.status = 'ready')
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
               or (select count(*) from public.platform_notice_images i where i.notice_id = n.id and i.status = 'ready')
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

-- 알림 쪽: 기다릴 것이 없으면 끝난 것(공지가 없으면 끝난 것으로 본다).
create or replace function public.push_ai_done(p_user uuid, p_notice text) returns boolean
language sql stable set search_path = '' cost 500 as $$
  select not public.notice_ai_waiting(p_user, p_notice);
$$;
revoke all on function public.push_ai_done(uuid, text) from public, anon, authenticated;
grant execute on function public.push_ai_done(uuid, text) to service_role;

-- 웹 쪽: 내가 아직 기다려야 하는 최근 공지. 처음 본 지 24시간이 지나면 기다리지 않으므로 그 안의 공지만 훑는다.
create or replace function public.my_ai_waiting_notices() returns setof text
language sql stable security definer set search_path = '' as $$
  select n.id
  from public.platform_notices n
  where auth.uid() is not null
    and n.first_seen >= now() - interval '24 hours'
    and public.notice_ai_waiting(auth.uid(), n.id);
$$;
revoke all on function public.my_ai_waiting_notices() from public, anon, authenticated;
grant execute on function public.my_ai_waiting_notices() to authenticated;
