-- 새 공지 알림은 이 사용자의 AI 작업(학교 글 판정, 졸업요건 판정, 영어 번역)이 끝난 뒤에 보낸다(2026-11-29). 멱등이다.
-- 지난 7일 외부 인턴 알림 121건 중 105건이 졸업요건 판정보다 먼저 나갔다. 대기열이 실제로 처리하는 것만 기다리고,
-- 공지가 24시간 지났거나 마감이 24시간 안이면 AI 장애·한도와 상관없이 보낸다(대기열이 처리하지 않는 경로가 알림을 영영 막지 않게 하는 상한).
-- 판정 대기열(list_byok_pending_school 20261112110000), 졸업요건 대기열(enqueue_graduation_assessments 20261113120000),
-- 번역 대기열(list_byok_pending_translation 20261113120000)의 조건을 그대로 따른다.

create or replace function public.push_ai_done(p_user uuid, p_notice text) returns boolean
language sql stable set search_path = '' cost 500 as $$
  select coalesce((
    select
      n.first_seen < now() - interval '24 hours'
      or (n.deadline is not null and n.deadline < now() + interval '24 hours')   -- 마감이 하루 안이면 기다리지 않는다
      or public.dup_loser(n.id, p_user)
      or (
        -- 학교 글 판정: Gemini 키가 켜져 있고 AI를 쓰는 사용자(AI를 끈 사용자는 워커가 건너뛴다)의 판정 대기열 조건
        not (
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
        -- 졸업요건: 요청이 진행 중이거나, 곧 enqueue_graduation_assessments가 요청을 만들 글
        and not exists (select 1 from public.user_notice_graduation_assessments a
                        where a.user_id = p_user and a.notice_id = n.id and a.status = 'PENDING')
        and not (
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
        -- 번역: 영어 공지를 AI를 쓰는 Gemini 키 사용자가 아직 번역하지 않았을 때(list_byok_pending_translation)
        and not (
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
  ), true);
$$;
revoke all on function public.push_ai_done(uuid, text) from public, anon, authenticated;
grant execute on function public.push_ai_done(uuid, text) to service_role;

create or replace view public.notice_push_ready as
select e.*
from public.notice_push_eligible e
left join public.user_notification_history h
  on h.subscription_id = e.subscription_id and h.user_id = e.user_id and h.notice_id = e.notice_id
  and h.kind = e.kind and h.change_marker = e.change_marker
where (h.id is null or (h.deferred_at is null and h.status in ('pending', 'failed')
  and h.updated_at < now() - interval '30 minutes' and h.attempt_count < 3))
  and (e.kind <> 'new_notice' or public.push_ai_done(e.user_id, e.notice_id));

revoke all on public.notice_push_ready from public, anon, authenticated, service_role;
