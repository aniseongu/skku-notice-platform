-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
-- notice_ai_waiting의 대기 조건을 바꾸면 notice_ai_waiting_pairs도 같이 바꾼다(시험이 지킴).
begin;

-- 즉시 발송과 조용한 시간 예약에 같은 발송 기록 기준을 적용한다.
create or replace view public.notice_push_unclaimed as
select e.*
from public.notice_push_eligible e
left join public.user_notification_history h
  on h.subscription_id = e.subscription_id and h.user_id = e.user_id and h.notice_id = e.notice_id
  and h.kind = e.kind and h.change_marker = e.change_marker
where h.id is null or (h.deferred_at is null and h.status in ('pending', 'failed')
  and h.updated_at < now() - interval '30 minutes' and h.attempt_count < 3);

revoke all on public.notice_push_unclaimed from public, anon, authenticated, service_role;

create or replace view public.notice_push_ready as
select e.*
from public.notice_push_unclaimed e
where e.kind <> 'new_notice' or public.push_ai_done(e.user_id, e.notice_id);

-- 발송 후보 RPC에서만 쓰는 일괄 판정이다. 배열의 같은 위치가 한 사용자·공지 쌍이다.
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
          and (select l.latin >= 20 and l.hangul < l.latin * 0.15
               from (select n.title || E'\n' || left(coalesce(n.body, ''), 2000) as sample) d
               cross join lateral (
                 select length(regexp_replace(d.sample, '[^A-Za-z]', '', 'g')) as latin,
                        length(regexp_replace(d.sample, '[^가-힣]', '', 'g')) as hangul) l))
    );
$$;

revoke all on function public.notice_ai_waiting_pairs(uuid[], text[]) from public, anon, authenticated;
grant execute on function public.notice_ai_waiting_pairs(uuid[], text[]) to service_role;

create or replace function public.list_notice_push_candidates(p_limit integer default 20)
returns table (
  subscription_id uuid, user_id uuid, endpoint text, p256dh text, auth_secret text,
  notice_id text, title text, url text, silent boolean,
  kind text, change_marker timestamptz, change_kind text,
  source_name text, deadline timestamptz, matched_words text[], ai_reason text, deadline_kind text
) language sql stable security definer set search_path = '' as $$
  with candidates as materialized (
    select r.*
    from public.notice_push_unclaimed r
    left join public.user_preferences pref on pref.user_id = r.user_id
    where not public.push_quiet_now(pref.quiet_start, pref.quiet_end, statement_timestamp())
  ), new_pairs as (
    -- 기기가 여러 대여도 대기 규칙을 사용자·공지 쌍마다 한 번만 평가한다.
    select distinct c.user_id, c.notice_id
    from candidates c
    where c.kind = 'new_notice'
  ), waiting_pairs as materialized (
    select w.user_id, w.notice_id
    from (
      select array_agg(p.user_id order by p.user_id, p.notice_id) as users,
             array_agg(p.notice_id order by p.user_id, p.notice_id) as notices
      from new_pairs p
    ) batch
    cross join lateral public.notice_ai_waiting_pairs(batch.users, batch.notices) w
  )
  select c.subscription_id, c.user_id, c.endpoint, c.p256dh, c.auth_secret, c.notice_id, c.title, c.url,
         c.silent, c.kind, c.change_marker, c.change_kind, c.source_name, c.deadline, c.matched_words, c.ai_reason,
         c.deadline_kind
  from candidates c
  where not exists (
    select 1 from waiting_pairs w
    where c.kind = 'new_notice' and w.user_id = c.user_id and w.notice_id = c.notice_id
  )
  order by c.candidate_at, c.subscription_id, c.notice_id, c.kind, c.change_marker
  limit least(greatest(coalesce(p_limit, 20), 1), 100);
$$;

revoke all on function public.list_notice_push_candidates(integer) from public, anon, authenticated;
grant execute on function public.list_notice_push_candidates(integer) to service_role;

commit;
