-- 비공개 본문(20261226100000) 뒤의 판정 대기열 함수: 20261223600000의 비용 줄인 정의에 조건을 더한다. 멱등이다.
--  * enqueue, requeue_graduation_after_summary: 본문을 지운 공고(body_purged_at)는 새로 넣지도 다시 판정하지도 않는다.
--  * reuse_duplicate_ai: 비공개 대표의 제목만 있는 번역이 공개 사본에 body null로 복사되지 않게 한다.
-- 20261226100000 뒤에 적용한다(body_purged_at, notice_body_private가 필요하다).
begin;
set local lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.reuse_duplicate_ai(p_limit integer, p_dormant_users uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
 SET plan_cache_mode TO 'force_custom_plan'
AS $function$
declare
  a integer := 0;
  b integer := 0;
  c integer := 0;
  d integer := 0;
  e integer := 0;
  all_pairs public.notice_dup_pairs[];
begin
  -- 사본 짝은 이 함수가 바꾸지 않는 표에서 나오므로 한 번만 만든다(전에는 다섯 번).
  select coalesce(array_agg(pr), '{}') into all_pairs from public.notice_dup_pairs pr;
  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_wins and p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where p.twin_wins and not p.twin_external
  ), src as (
    select t.user_id, p.twin as to_id, p.first_seen as mf, p.id as mid, t.verdict, t.reason, t.model, t.created_at, t.summary,
           t.deadline, t.deadline_kind, t.deadline_checked
    from public.user_notice_judgments t
    join pairs p on p.id = t.notice_id and p.twin_earlier
    where t.user_id not in (select unnest(p_dormant_users))
      and (p.twin_external
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = p.twin_source))
      and not (exists (select 1 from loser_all l where l.id = p.twin) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.twin))
      and not exists (select 1 from public.user_notice_judgments x where x.user_id = t.user_id and x.notice_id = p.twin)
    limit greatest(coalesce(p_limit, 200), 0)
  ), ins as (
    insert into public.user_notice_judgments (user_id, notice_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked)
    select distinct on (user_id, to_id) user_id, to_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked from src order by user_id, to_id, mf, mid
    on conflict do nothing returning 1
  ) select count(*) into a from ins;

  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_wins and p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where p.twin_wins and not p.twin_external
  ), src as (
    select t.user_id, p.twin as to_id, p.first_seen as mf, p.id as mid, t.title, t.body, t.model, t.attempts, t.updated_at
    from public.user_notice_translations t
    join pairs p on p.id = t.notice_id and p.twin_earlier
    where t.user_id not in (select unnest(p_dormant_users))
      and t.title is not null
      -- 비공개 대표의 제목만 있는 번역은 공개 사본에 본문 없이 복사하지 않는다.
      and (t.body is not null or public.notice_body_private(p.twin))
      and (p.twin_external
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = p.twin_source))
      and not (exists (select 1 from loser_all l where l.id = p.twin) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.twin))
      and not exists (select 1 from public.user_notice_translations x where x.user_id = t.user_id and x.notice_id = p.twin)
    limit greatest(coalesce(p_limit, 200), 0)
  ), ins as (
    insert into public.user_notice_translations (user_id, notice_id, title, body, model, attempts, updated_at)
    select distinct on (user_id, to_id) user_id, to_id, title, body, model, attempts, updated_at from src order by user_id, to_id, mf, mid
    on conflict do nothing returning 1
  ) select count(*) into b from ins;

  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_wins and p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where p.twin_wins and not p.twin_external
  ), src as (
    select t.user_id, p.twin as to_id, p.first_seen as mf, p.id as mid
    from public.user_notice_graduation_assessments t
    join pairs p on p.id = t.notice_id and p.twin_earlier
    where t.user_id not in (select unnest(p_dormant_users))
      and t.status = 'READY'
      and (p.twin_external
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = p.twin_source))
      and not (exists (select 1 from loser_all l where l.id = p.twin) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.twin))
      and not exists (select 1 from public.user_notice_graduation_assessments x where x.user_id = t.user_id and x.notice_id = p.twin)
    limit greatest(coalesce(p_limit, 200), 0)
  ), ins as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status, requested_at, input_hash, ruleset_version,
      extractor_version, ai_status, model, department, university_3p, facts, assessed_at)
    select distinct on (x.user_id, x.to_id) x.user_id, x.to_id, t.status, t.requested_at, t.input_hash, t.ruleset_version, t.extractor_version,
      t.ai_status, t.model, t.department, t.university_3p, t.facts, t.assessed_at
    from src x join public.user_notice_graduation_assessments t on t.user_id = x.user_id and t.notice_id = x.mid
    order by x.user_id, x.to_id, x.mf, x.mid
    on conflict do nothing returning 1
  ) select count(*) into c from ins;

  -- 대표 글의 판정을 사본에 복사한다(사본은 대기열에서 빠지므로 서버가 직접 판정하지 않는다).
  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_wins and p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where p.twin_wins and not p.twin_external
  ), src as (
    select t.user_id, p.twin as to_id, t.verdict, t.reason, t.model, t.created_at, t.summary,
           t.deadline, t.deadline_kind, t.deadline_checked, p.first_seen as mf, p.id as mid
    from public.user_notice_judgments t
    join pairs p on p.id = t.notice_id
    join public.platform_notices o on o.id = p.twin
    where t.user_id not in (select unnest(p_dormant_users))
      and (exists (select 1 from loser_all l where l.id = p.twin) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.twin))
      and (p.twin_external
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = p.twin_source))
      and not (exists (select 1 from loser_all l where l.id = p.id) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.id))
      and (o.deadline >= now() or (o.deadline is null and o.first_seen >= now() - interval '30 days'))
      and not exists (select 1 from public.user_notice_judgments x where x.user_id = t.user_id and x.notice_id = p.twin)
  ), ins as (
    insert into public.user_notice_judgments (user_id, notice_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked)
    select user_id, to_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked from (
      select distinct on (user_id, to_id) * from src order by user_id, to_id, mf, mid) x
    limit greatest(coalesce(p_limit, 200), 0)
    on conflict do nothing returning 1
  ) select count(*) into d from ins;

  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_wins and p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where p.twin_wins and not p.twin_external
  ), src as (
    select t.user_id, p.twin as to_id, t.title, t.body, t.model, t.attempts, t.updated_at, p.first_seen as mf, p.id as mid
    from public.user_notice_translations t
    join pairs p on p.id = t.notice_id
    join public.platform_notices o on o.id = p.twin
    where t.user_id not in (select unnest(p_dormant_users))
      and t.title is not null
      -- 비공개 대표의 제목만 있는 번역은 공개 사본에 본문 없이 복사하지 않는다.
      and (t.body is not null or public.notice_body_private(p.twin))
      and (exists (select 1 from loser_all l where l.id = p.twin) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.twin))
      and (p.twin_external
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = p.twin_source))
      and not (exists (select 1 from loser_all l where l.id = p.id) or exists (select 1 from loser_sub l where l.user_id = t.user_id and l.id = p.id))
      and (o.deadline >= now() or (o.deadline is null and o.first_seen >= now() - interval '30 days'))
      and not exists (select 1 from public.user_notice_translations x where x.user_id = t.user_id and x.notice_id = p.twin)
  ), ins as (
    insert into public.user_notice_translations (user_id, notice_id, title, body, model, attempts, updated_at)
    select user_id, to_id, title, body, model, attempts, updated_at from (
      select distinct on (user_id, to_id) * from src order by user_id, to_id, mf, mid) x
    limit greatest(coalesce(p_limit, 200), 0)
    on conflict do nothing returning 1
  ) select count(*) into e from ins;

  return a + b + c + d + e;
end $function$;

CREATE OR REPLACE FUNCTION public.enqueue_graduation_assessments(p_limit integer, p_dormant_users uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
 SET plan_cache_mode TO 'force_custom_plan'
 SET work_mem TO '8MB'
AS $function$
declare
  added integer := 0;
  requeued integer := 0;
  all_pairs public.notice_dup_pairs[];
begin
  select coalesce(array_agg(pr), '{}') into all_pairs from public.notice_dup_pairs pr where pr.twin_wins;
  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where not p.twin_external
  ), cand_n as materialized (
    select n.id, n.source_id, n.first_seen, coalesce(s.external, false) as external
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.first_seen > now() - interval '30 days'
      and not coalesce(s.club, false)
      and n.body_purged_at is null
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
      and not exists (select 1 from loser_all l where l.id = n.id)
      and not exists (select 1 from loser_sub l where l.user_id = p.user_id and l.id = n.id)
    order by n.external, n.first_seen desc   -- 성균관대 공지 먼저, 그 안에서 새 글부터
    limit greatest(p_limit, 0)
  ), inserted as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status)
    select user_id, notice_id, 'PENDING' from wanted
    on conflict do nothing
    returning 1
  )
  select count(*) into added from inserted;

  with pairs as materialized (select * from unnest(all_pairs)),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where not p.twin_external
  ), ai_key_users as materialized (
    select distinct user_id from public.user_ai_keys where disabled_at is null
  ), recent as materialized (
    select n.id, n.source_id, n.first_seen, n.deadline, coalesce(s.external, false) as external
    from public.platform_notices n
    left join public.platform_sources s on s.id = n.source_id
    where n.body_purged_at is null   -- 본문을 지운 공고는 다시 판정하지 않는다(세 자리를 차지하지 않게)
  ), ocr_new as materialized (
    select i.notice_id, max(c.processed_at) as processed_at
    from public.platform_notice_images i
    join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
    where i.status = 'ready'
    group by i.notice_id
  ), judged as materialized (
    select user_id, notice_id, created_at from public.user_notice_judgments
  ), stale as (
    -- 졸업요건 표(행이 큼)는 한 번만 훑는다. 다시 판정하는 까닭은 아래 OR 네 갈래다.
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_profiles p on p.user_id = a.user_id
    join recent sn on sn.id = a.notice_id
    left join ocr_new o on o.notice_id = a.notice_id
    left join judged j on j.user_id = a.user_id and j.notice_id = a.notice_id
    left join public.user_byok_keys k on k.user_id = a.user_id and k.disabled_at is null
    where a.status = 'READY'
      and a.user_id not in (select unnest(p_dormant_users))
      and (sn.external
           or exists (select 1 from public.user_source_subscriptions sub
                      where sub.source_id = sn.source_id and sub.user_id = a.user_id))
      and (
        a.assessed_at < p.updated_at
        -- 판정한 뒤에 그림 글자(OCR)가 새로 나왔으면 그 글자까지 보고 다시 판정한다
        or o.processed_at > a.assessed_at
        -- 판정한 뒤에 이 사용자의 LLM 판정이 새로 생겼으면(소프트웨어 직무가 아니라는 이유 등) 그 이유까지 보고 다시 판정한다
        or j.created_at > a.assessed_at
        -- AI 없이 끝난 결과는 최근 7일 안의 마감 전 대표 공지만 다시 확인한다(오래된 공지·사본에 한도를 쓰지 않는다).
        -- 키는 그 사용자 본인 것만: Gemini 키 행이 있으면 그 한도를, Groq만 있으면 워커가 한도를 본다.
        or (
          a.ai_status in ('no_key', 'unavailable', 'limit')
          and a.assessed_at < now() - interval '1 hour'
          and sn.first_seen >= now() - interval '7 days'
          and (sn.deadline is null or sn.deadline >= now())
          and ((k.user_id is not null and (k.used_on is distinct from current_date or k.used_today < 30))
               or (k.user_id is null and a.user_id in (select ak.user_id from ai_key_users ak)))
          and a.notice_id not in (select l.id from loser_all l)
          and (a.user_id, a.notice_id) not in (select l.user_id, l.id from loser_sub l)
        )
      )
    -- 성균관대 공지 먼저, 그 안에서 새 글부터(옛 순서: 가장 오래 판정한 것부터)
    order by sn.external, sn.first_seen desc, a.assessed_at, a.notice_id, a.user_id
    limit 3
  ), requeue as (
    update public.user_notice_graduation_assessments a
    set status = 'PENDING', requested_at = now()
    from stale s where a.user_id = s.user_id and a.notice_id = s.notice_id
    returning 1
  )
  select count(*) into requeued from requeue;

  return added + requeued;
end $function$;

create or replace function public.requeue_graduation_after_summary(p_limit integer, p_dormant_users uuid[])
returns integer
language plpgsql security invoker set search_path = '' set work_mem = '8MB' as $$
declare n integer;
begin
  with newer as materialized (
    -- 사용자·공지마다 요약(또는 요약이 있는 판정)이 가장 늦게 생긴 시각
    select x.user_id, x.notice_id, max(x.created_at) as created_at from (
      select user_id, notice_id, created_at from public.user_notice_summaries
      union all
      select user_id, notice_id, created_at from public.user_notice_judgments where summary is not null
    ) x group by x.user_id, x.notice_id
  ), stale as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    left join newer w on w.user_id = a.user_id and w.notice_id = a.notice_id
    where a.status = 'READY'
      and a.user_id not in (select unnest(p_dormant_users))
      -- coalesce가 있어야 왼쪽 조인이 유지돼, 판정마다 색인을 더듬는 계획으로 바뀌지 않는다.
      and coalesce(w.created_at, '-infinity') > a.assessed_at
      -- 본문을 지운 공고는 뺀다. 조인 대신 목록을 한 번 만들어 계획이 그대로이게 한다.
      and a.notice_id not in (select sn.id from public.platform_notices sn where sn.body_purged_at is not null)
    order by a.assessed_at
    limit greatest(p_limit, 0)
  ), requeue as (
    update public.user_notice_graduation_assessments a
    set status = 'PENDING', requested_at = now()
    from stale s where a.user_id = s.user_id and a.notice_id = s.notice_id
    returning 1
  )
  select count(*) into n from requeue;
  return n;
end $$;

revoke all on function public.reuse_duplicate_ai(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.reuse_duplicate_ai(integer, uuid[]) to service_role;
revoke all on function public.enqueue_graduation_assessments(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.enqueue_graduation_assessments(integer, uuid[]) to service_role;
revoke all on function public.requeue_graduation_after_summary(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.requeue_graduation_after_summary(integer, uuid[]) to service_role;

commit;
