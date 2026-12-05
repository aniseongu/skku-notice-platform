-- 운영 시험 때는 begin/commit 줄을 빼고 감쌀 것.
begin;

create index if not exists user_push_subscriptions_user_id_idx on public.user_push_subscriptions (user_id);

create or replace function public.dormant_user_ids(p_days integer default 21)
returns setof uuid
language sql stable security definer set search_path = '' as $$
  select activity.user_id
  from public.admin_activity() activity
  where (activity.last_active_at is null
         or activity.last_active_at < now() - make_interval(days => coalesce(p_days, 21)))
    and not exists (select 1 from public.user_push_subscriptions device where device.user_id = activity.user_id);
$$;
revoke all on function public.dormant_user_ids(integer) from public, anon, authenticated;
grant execute on function public.dormant_user_ids(integer) to service_role;

-- An array keeps the worker snapshot complete even when PostgREST limits the rows of a response.
create or replace function public.dormant_user_snapshot()
returns uuid[]
language sql stable set search_path = '' as $$
  select array(select public.dormant_user_ids());
$$;
revoke all on function public.dormant_user_snapshot() from public, anon, authenticated;
grant execute on function public.dormant_user_snapshot() to service_role;

-- The worker-only overloads use the snapshot read at the start of the run.
-- Keep the existing signatures available while the workers are updated.

CREATE OR REPLACE FUNCTION public.enqueue_graduation_assessments(p_limit integer, p_dormant_users uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  added integer := 0;
  requeued integer := 0;
begin
  with wanted as (
    select p.user_id, n.id as notice_id
    from public.user_profiles p
    join public.platform_notices n on n.first_seen > now() - interval '30 days'
    left join public.platform_sources s on s.id = n.source_id
    where p.onboarded_at is not null
      and p.user_id not in (select unnest(p_dormant_users))
      and public.is_graduation_candidate_notice(n.title, n.source_id, coalesce(s.external, false))
      and (n.deadline is null or n.deadline >= now())
      and (coalesce(s.external, false)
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
    order by coalesce(s.external, false), n.first_seen desc   -- 성균관대 공지 먼저, 그 안에서 새 글부터
    limit greatest(p_limit, 0)
  ), inserted as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status)
    select user_id, notice_id, 'PENDING' from wanted
    on conflict do nothing
    returning 1
  )
  select count(*) into added from inserted;

  with stale as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    join public.user_profiles p on p.user_id = a.user_id
    join public.platform_notices sn on sn.id = a.notice_id
    left join public.platform_sources ss on ss.id = sn.source_id
    left join public.user_byok_keys k on k.user_id = a.user_id and k.disabled_at is null
    where a.status = 'READY'
      and a.user_id not in (select unnest(p_dormant_users))
      and (coalesce(ss.external, false)
           or exists (select 1 from public.user_source_subscriptions sub
                      where sub.source_id = sn.source_id and sub.user_id = a.user_id))
      and (
        a.assessed_at < p.updated_at
        -- 판정한 뒤에 그림 글자(OCR)가 새로 나왔으면 그 글자까지 보고 다시 판정한다
        or exists (select 1 from public.platform_notice_images i
                   join public.platform_ocr_cache c on c.content_sha256 = i.content_sha256 and c.engine_version = i.engine_version
                   where i.notice_id = a.notice_id and i.status = 'ready' and c.processed_at > a.assessed_at)
        -- 판정한 뒤에 이 사용자의 LLM 판정이 새로 생겼으면(소프트웨어 직무가 아니라는 이유 등) 그 이유까지 보고 다시 판정한다
        or exists (select 1 from public.user_notice_judgments j
                   where j.user_id = a.user_id and j.notice_id = a.notice_id and j.created_at > a.assessed_at)
        -- AI 없이 끝난 결과는 최근 7일 안의 마감 전 대표 공지만 다시 확인한다(오래된 공지·사본에 한도를 쓰지 않는다).
        -- 키는 그 사용자 본인 것만: Gemini 키 행이 있으면 그 한도를, Groq만 있으면 워커가 한도를 본다.
        or (a.ai_status in ('no_key', 'unavailable', 'limit')
            and a.assessed_at < now() - interval '1 hour'
            and ((k.user_id is not null and (k.used_on is distinct from current_date or k.used_today < 30))
                 or (k.user_id is null and public.active_ai_key_since(a.user_id) is not null))
            and sn.first_seen >= now() - interval '7 days'
            and (sn.deadline is null or sn.deadline >= now())
            and not public.dup_loser(a.notice_id, a.user_id))
      )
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
end $function$;
revoke all on function public.enqueue_graduation_assessments(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.enqueue_graduation_assessments(integer, uuid[]) to service_role;

CREATE OR REPLACE FUNCTION public.list_graduation_requests(p_limit integer, p_dormant_users uuid[])
 RETURNS TABLE(user_id uuid, notice_id text, title text, body text, programs jsonb, admission_year smallint, university_3p_internship_selected boolean, input_hash text, judgment_verdict text, judgment_reason text)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select a.user_id, a.notice_id, n.title, t.text,
         coalesce(p.programs, '[]'::jsonb), p.admission_year, p.university_3p_internship_selected,
         md5(concat_ws('|', n.title, t.text, p.programs::text, p.admission_year, p.university_3p_internship_selected, j.verdict)),
         j.verdict, j.reason
  from public.user_notice_graduation_assessments a
  join public.platform_notices n on n.id = a.notice_id
  left join public.user_profiles p on p.user_id = a.user_id
  left join public.user_notice_judgments j on j.user_id = a.user_id and j.notice_id = a.notice_id
  cross join lateral (select left(concat_ws(E'\n', n.body, (
           select string_agg(c.extracted_text, E'\n')
           from (select image.content_sha256, image.engine_version from public.platform_notice_images image
                 where image.notice_id = n.id and image.status = 'ready' order by image.image_url limit 3) ready
           join public.platform_ocr_cache c on c.content_sha256 = ready.content_sha256 and c.engine_version = ready.engine_version
         )), 8000) as text) t
  left join public.platform_sources s on s.id = n.source_id
  where a.status = 'PENDING'
    and a.user_id not in (select unnest(p_dormant_users))
  order by coalesce(s.external, false), n.first_seen desc, a.requested_at   -- 성균관대 공지 먼저
  limit least(greatest(coalesce(p_limit, 5), 1), 60);
$function$;
revoke all on function public.list_graduation_requests(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.list_graduation_requests(integer, uuid[]) to service_role;

create or replace function public.requeue_graduation_after_summary(p_limit integer, p_dormant_users uuid[])
returns integer
language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  with stale as (
    select a.user_id, a.notice_id
    from public.user_notice_graduation_assessments a
    left join public.user_notice_summaries sm on sm.user_id = a.user_id and sm.notice_id = a.notice_id
    left join public.user_notice_judgments j on j.user_id = a.user_id and j.notice_id = a.notice_id
    where a.status = 'READY'
      and a.user_id not in (select unnest(p_dormant_users))
      and (sm.created_at > a.assessed_at or (j.summary is not null and j.created_at > a.assessed_at))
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
revoke all on function public.requeue_graduation_after_summary(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.requeue_graduation_after_summary(integer, uuid[]) to service_role;

create or replace function public.reuse_duplicate_ai(p_limit integer, p_dormant_users uuid[]) returns integer
language plpgsql security invoker set search_path to '' as $$
declare
  a integer := 0;
  b integer := 0;
  c integer := 0;
  d integer := 0;
  e integer := 0;
begin
  with src as (
    select t.user_id, o.id as to_id, t.verdict, t.reason, t.model, t.created_at, t.summary,
           t.deadline, t.deadline_kind, t.deadline_checked
    from public.user_notice_judgments t
    join public.platform_notices m on m.id = t.notice_id
    join public.platform_notices o on o.id <> m.id and o.source_id <> m.source_id
      and (o.dup_key = m.dup_key or o.dup_text_key = m.dup_text_key)
      and abs(o.posted_on - m.posted_on) <= 3 and (o.first_seen, o.id) < (m.first_seen, m.id)
    where (m.dup_key is not null or m.dup_text_key is not null)
      and t.user_id not in (select unnest(p_dormant_users))
      and (exists (select 1 from public.platform_sources os where os.id = o.source_id and os.external)
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = o.source_id))
      and not public.dup_loser(o.id, t.user_id)
      and not exists (select 1 from public.user_notice_judgments x where x.user_id = t.user_id and x.notice_id = o.id)
    limit greatest(coalesce(p_limit, 200), 0)
  ), ins as (
    insert into public.user_notice_judgments (user_id, notice_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked)
    select distinct on (user_id, to_id) user_id, to_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked from src
    on conflict do nothing returning 1
  ) select count(*) into a from ins;

  with src as (
    select t.user_id, o.id as to_id, t.title, t.body, t.model, t.attempts, t.updated_at
    from public.user_notice_translations t
    join public.platform_notices m on m.id = t.notice_id
    join public.platform_notices o on o.id <> m.id and o.source_id <> m.source_id
      and (o.dup_key = m.dup_key or o.dup_text_key = m.dup_text_key)
      and abs(o.posted_on - m.posted_on) <= 3 and (o.first_seen, o.id) < (m.first_seen, m.id)
    where (m.dup_key is not null or m.dup_text_key is not null)
      and t.user_id not in (select unnest(p_dormant_users))
      and t.title is not null
      and (exists (select 1 from public.platform_sources os where os.id = o.source_id and os.external)
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = o.source_id))
      and not public.dup_loser(o.id, t.user_id)
      and not exists (select 1 from public.user_notice_translations x where x.user_id = t.user_id and x.notice_id = o.id)
    limit greatest(coalesce(p_limit, 200), 0)
  ), ins as (
    insert into public.user_notice_translations (user_id, notice_id, title, body, model, attempts, updated_at)
    select distinct on (user_id, to_id) user_id, to_id, title, body, model, attempts, updated_at from src
    on conflict do nothing returning 1
  ) select count(*) into b from ins;

  with src as (
    select t.user_id, o.id as to_id, t.status, t.requested_at, t.input_hash, t.ruleset_version, t.extractor_version,
           t.ai_status, t.model, t.department, t.university_3p, t.facts, t.assessed_at
    from public.user_notice_graduation_assessments t
    join public.platform_notices m on m.id = t.notice_id
    join public.platform_notices o on o.id <> m.id and o.source_id <> m.source_id
      and (o.dup_key = m.dup_key or o.dup_text_key = m.dup_text_key)
      and abs(o.posted_on - m.posted_on) <= 3 and (o.first_seen, o.id) < (m.first_seen, m.id)
    where (m.dup_key is not null or m.dup_text_key is not null)
      and t.user_id not in (select unnest(p_dormant_users))
      and t.status = 'READY'
      and (exists (select 1 from public.platform_sources os where os.id = o.source_id and os.external)
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = o.source_id))
      and not public.dup_loser(o.id, t.user_id)
      and not exists (select 1 from public.user_notice_graduation_assessments x where x.user_id = t.user_id and x.notice_id = o.id)
    limit greatest(coalesce(p_limit, 200), 0)
  ), ins as (
    insert into public.user_notice_graduation_assessments (user_id, notice_id, status, requested_at, input_hash, ruleset_version,
      extractor_version, ai_status, model, department, university_3p, facts, assessed_at)
    select distinct on (user_id, to_id) user_id, to_id, status, requested_at, input_hash, ruleset_version, extractor_version,
      ai_status, model, department, university_3p, facts, assessed_at from src
    on conflict do nothing returning 1
  ) select count(*) into c from ins;

  -- 대표 글의 판정을 사본에 복사한다(사본은 대기열에서 빠지므로 서버가 직접 판정하지 않는다).
  with src as (
    select t.user_id, o.id as to_id, t.verdict, t.reason, t.model, t.created_at, t.summary,
           t.deadline, t.deadline_kind, t.deadline_checked, m.first_seen as mf, m.id as mid
    from public.user_notice_judgments t
    join public.platform_notices m on m.id = t.notice_id
    join public.platform_notices o on o.id <> m.id and o.source_id <> m.source_id
      and (o.dup_key = m.dup_key or o.dup_text_key = m.dup_text_key)
      and abs(o.posted_on - m.posted_on) <= 3
    where (m.dup_key is not null or m.dup_text_key is not null)
      and t.user_id not in (select unnest(p_dormant_users))
      and public.dup_loser(o.id, t.user_id)
      and (exists (select 1 from public.platform_sources os where os.id = o.source_id and os.external)
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = o.source_id))
      and not public.dup_loser(m.id, t.user_id)
      and (o.deadline >= now() or (o.deadline is null and o.first_seen >= now() - interval '30 days'))
      and not exists (select 1 from public.user_notice_judgments x where x.user_id = t.user_id and x.notice_id = o.id)
  ), ins as (
    insert into public.user_notice_judgments (user_id, notice_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked)
    select user_id, to_id, verdict, reason, model, created_at, summary, deadline, deadline_kind, deadline_checked from (
      select distinct on (user_id, to_id) * from src order by user_id, to_id, mf, mid) x
    limit greatest(coalesce(p_limit, 200), 0)
    on conflict do nothing returning 1
  ) select count(*) into d from ins;

  with src as (
    select t.user_id, o.id as to_id, t.title, t.body, t.model, t.attempts, t.updated_at, m.first_seen as mf, m.id as mid
    from public.user_notice_translations t
    join public.platform_notices m on m.id = t.notice_id
    join public.platform_notices o on o.id <> m.id and o.source_id <> m.source_id
      and (o.dup_key = m.dup_key or o.dup_text_key = m.dup_text_key)
      and abs(o.posted_on - m.posted_on) <= 3
    where (m.dup_key is not null or m.dup_text_key is not null)
      and t.user_id not in (select unnest(p_dormant_users))
      and t.title is not null
      and public.dup_loser(o.id, t.user_id)
      and (exists (select 1 from public.platform_sources os where os.id = o.source_id and os.external)
        or exists (select 1 from public.user_source_subscriptions us where us.user_id = t.user_id and us.source_id = o.source_id))
      and not public.dup_loser(m.id, t.user_id)
      and (o.deadline >= now() or (o.deadline is null and o.first_seen >= now() - interval '30 days'))
      and not exists (select 1 from public.user_notice_translations x where x.user_id = t.user_id and x.notice_id = o.id)
  ), ins as (
    insert into public.user_notice_translations (user_id, notice_id, title, body, model, attempts, updated_at)
    select user_id, to_id, title, body, model, attempts, updated_at from (
      select distinct on (user_id, to_id) * from src order by user_id, to_id, mf, mid) x
    limit greatest(coalesce(p_limit, 200), 0)
    on conflict do nothing returning 1
  ) select count(*) into e from ins;

  return a + b + c + d + e;
end $$;
revoke all on function public.reuse_duplicate_ai(integer, uuid[]) from public, anon, authenticated;
grant execute on function public.reuse_duplicate_ai(integer, uuid[]) to service_role;

commit;
