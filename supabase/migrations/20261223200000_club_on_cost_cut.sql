-- 동아리 migration(20261222*)이 비용 줄이기(20261223100000)보다 앞 번호라, 운영에 적용하면 느린 행별 정의로 덮는다.
-- 여기서 최종 정의를 다시 만든다: 동아리 규칙 + 집합 연산. 멱등이다. 20261222* 적용 직후 이 파일까지 이어서 적용한다.
--  * notice_dup_pairs.twin_wins: dup_loser와 같은 대표 규칙(동아리 글은 학교 공지보다 앞선 대표가 될 수 없다).
--    twin_earlier(처음 본 순서)는 판정을 대표 쪽으로 복사하는 방향에만 쓴다.
--  * reuse_duplicate_ai, enqueue_graduation_assessments, list_byok_pending_school, notice_push_eligible.
begin;
set local lock_timeout = '3s';

create or replace view public.notice_dup_pairs with (security_invoker = true) as
  select n.id, n.first_seen, o.id as twin, o.source_id as twin_source,
         coalesce(os.external, false) as twin_external,
         (o.first_seen, o.id) < (n.first_seen, n.id) as twin_earlier,
         (not coalesce(os.club, false) or coalesce(ns.club, false))
           and ((o.first_seen, o.id) < (n.first_seen, n.id) or (coalesce(ns.club, false) and not coalesce(os.club, false))) as twin_wins
  from public.platform_notices n
  join public.platform_notices o on o.dup_key = n.dup_key and o.id <> n.id and o.source_id <> n.source_id
    and abs(o.posted_on - n.posted_on) <= 3
  left join public.platform_sources os on os.id = o.source_id
  left join public.platform_sources ns on ns.id = n.source_id
  union
  select n.id, n.first_seen, o.id as twin, o.source_id as twin_source,
         coalesce(os.external, false) as twin_external,
         (o.first_seen, o.id) < (n.first_seen, n.id) as twin_earlier,
         (not coalesce(os.club, false) or coalesce(ns.club, false))
           and ((o.first_seen, o.id) < (n.first_seen, n.id) or (coalesce(ns.club, false) and not coalesce(os.club, false))) as twin_wins
  from public.platform_notices n
  join public.platform_notices o on o.dup_text_key = n.dup_text_key and o.id <> n.id and o.source_id <> n.source_id
    and abs(o.posted_on - n.posted_on) <= 3
  left join public.platform_sources os on os.id = o.source_id
  left join public.platform_sources ns on ns.id = n.source_id;
revoke all on public.notice_dup_pairs from public, anon, authenticated;
grant select on public.notice_dup_pairs to service_role;

CREATE OR REPLACE FUNCTION public.reuse_duplicate_ai(p_limit integer, p_dormant_users uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  a integer := 0;
  b integer := 0;
  c integer := 0;
  d integer := 0;
  e integer := 0;
begin
  with pairs as materialized (select * from public.notice_dup_pairs),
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

  with pairs as materialized (select * from public.notice_dup_pairs),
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

  with pairs as materialized (select * from public.notice_dup_pairs),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_wins and p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where p.twin_wins and not p.twin_external
  ), src as (
    select t.user_id, p.twin as to_id, p.first_seen as mf, p.id as mid, t.status, t.requested_at, t.input_hash, t.ruleset_version, t.extractor_version,
           t.ai_status, t.model, t.department, t.university_3p, t.facts, t.assessed_at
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
    select distinct on (user_id, to_id) user_id, to_id, status, requested_at, input_hash, ruleset_version, extractor_version,
      ai_status, model, department, university_3p, facts, assessed_at from src order by user_id, to_id, mf, mid
    on conflict do nothing returning 1
  ) select count(*) into c from ins;

  -- 대표 글의 판정을 사본에 복사한다(사본은 대기열에서 빠지므로 서버가 직접 판정하지 않는다).
  with pairs as materialized (select * from public.notice_dup_pairs),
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

  with pairs as materialized (select * from public.notice_dup_pairs),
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
AS $function$
declare
  added integer := 0;
  requeued integer := 0;
begin
  with pairs as materialized (select * from public.notice_dup_pairs where twin_wins),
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

  with pairs as materialized (select * from public.notice_dup_pairs where twin_wins),
  loser_all as materialized (select distinct p.id from pairs p where p.twin_external),
  loser_sub as materialized (
    select distinct us.user_id, p.id from pairs p
    join public.user_source_subscriptions us on us.source_id = p.twin_source
    where not p.twin_external
  ), ai_key_users as materialized (
    select distinct user_id from public.user_ai_keys where disabled_at is null
  ), changed as (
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
           or (k.user_id is null and exists (select 1 from ai_key_users ak where ak.user_id = a.user_id)))
      and sn.first_seen >= now() - interval '7 days'
      and (sn.deadline is null or sn.deadline >= now())
      and not exists (select 1 from loser_all l where l.id = a.notice_id)
      and not exists (select 1 from loser_sub l where l.user_id = a.user_id and l.id = a.notice_id)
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
end $function$;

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
join public.platform_sources s on s.id = n.source_id and not s.external and not s.club
left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
left join public.user_source_subscriptions us on us.user_id = k.user_id and us.source_id = n.source_id
where k.user_id = p_user_id and k.disabled_at is null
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
order by (us.user_id is null), not (n.deadline is not null and n.deadline < now() + interval '14 days'), case when (n.deadline is not null and n.deadline < now() + interval '14 days') then n.deadline end, n.first_seen desc, n.id
limit least(greatest(coalesce(p_limit, 6), 1), 6);
$function$;

create or replace view public.notice_push_eligible (
  subscription_id, user_id, endpoint, p256dh, auth_secret,
  notice_id, title, url, silent, kind, change_marker, change_kind,
  source_name, deadline, matched_words, ai_reason, deadline_kind, candidate_at
) as
  select p.device_id, p.user_id, p.endpoint, p.p256dh, p.auth_secret, p.nid, p.title, p.url,
         case when p.k = 'changed' or (p.verdict = 'relevant' and p.ai_reason is not null) then false
              else not ((cardinality(public.notice_matched_words(p.nid, p.title, p.body, p.keywords)) > 0 or p.alert_all_new)
                        and cardinality(public.notice_matched_words(p.nid, p.title, p.body, p.excluded_keywords)) = 0) end,
         p.k, p.marker, p.ckind, p.source_name, p.deadline,
         public.notice_matched_words(p.nid, p.title, p.body, p.keywords),
         case when p.k = 'new_notice' then p.ai_reason end,
         case when p.deadline is not null then p.dkind end,
         case when p.k = 'changed' then p.changed_at else p.first_seen end
  from (
        select b.device_id, b.user_id, b.endpoint, b.p256dh, b.auth_secret, b.nid, b.title, b.url, b.first_seen, b.changed_at, b.ckind, b.deadline, b.dkind, b.source_name, b.body, b.keywords, b.excluded_keywords, b.alert_all_new, b.verdict, b.ai_reason,
               'new_notice'::text as k, 'epoch'::timestamptz as marker
        from (
            select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                   notice.id as nid, notice.title, notice.url, notice.first_seen, notice.changed_at, notice.change_kind as ckind,
                   coalesce(notice.deadline, school_judgment.deadline) as deadline,
                   case when notice.deadline is not null then '마감' else coalesce(school_judgment.deadline_kind, '마감') end as dkind,
                   source.name as source_name,
                   notice.body, pref.keywords, pref.excluded_keywords,
                   greatest(device.created_at, source_sub.created_at) as since,
                   (ai_key.since is not null and coalesce(ai_pref.ai_enabled, true)) as has_key,
                   coalesce(device.alert_all_new, false) as alert_all_new,
                   school_judgment.verdict as verdict,
                   school_judgment.reason as ai_reason,
                   notice.posted_on
            from public.user_push_subscriptions device
            join public.user_source_subscriptions source_sub
              on source_sub.user_id = device.user_id and source_sub.notifications_enabled
            join public.platform_notices notice on notice.source_id = source_sub.source_id
            join public.platform_sources source on source.id = notice.source_id and not source.external
            left join public.user_preferences pref on pref.user_id = device.user_id
            left join (select k.user_id, min(k.created_at) as since from (
                 select user_id, created_at from public.user_byok_keys where disabled_at is null
                 union all
                 select user_id, created_at from public.user_ai_keys where disabled_at is null) k group by k.user_id) ai_key on ai_key.user_id = device.user_id
            left join public.user_ai_preferences ai_pref on ai_pref.user_id = device.user_id
            left join public.user_notice_judgments school_judgment
              on school_judgment.user_id = device.user_id and school_judgment.notice_id = notice.id
            -- 아래 picked는 7일 안에 처음 본 글(새 글)과 7일 안에 고친 글(수정됨)만 고른다. 그 밖의 글은 여기서 빼서
            -- 키워드 매칭 함수를 돌리지 않는다(구독한 게시판의 모든 글에 돌려 후보 조회가 5.5초 중 5.1초를 썼다).
            where notice.first_seen >= now() - interval '7 days' or notice.changed_at >= now() - interval '7 days'
        ) b
        where b.first_seen > b.since and b.first_seen >= now() - interval '7 days'
          -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
          and (b.posted_on is null or b.posted_on >= (b.first_seen at time zone 'Asia/Seoul')::date - 3)
          -- 같은 공지를 먼저 감지한 다른 글이 있으면(사용자가 볼 수 있는 게시판 안에서) 알리지 않는다. 대표 글 하나만 알린다.
          and not exists (
            select 1 from public.notice_dup_pairs d where d.id = b.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = b.user_id and us.source_id = d.twin_source and us.notifications_enabled)))
          -- 본문이 사진뿐인 글은 사진 글자(OCR)를 읽은 뒤에 알린다(같은 글인지, 어떤 내용인지 안 뒤에 한 번만). 최대 3시간.
          and (b.first_seen < now() - interval '3 hours' or not public.waiting_for_ocr(b.nid, b.first_seen))
          -- 원본(alert_priority)처럼 제목에 인턴이 있는 학교 글이 AI 판정으로 관련 없음이면 알리지 않는다(키워드가 맞아도).
          and not (b.verdict = 'not_relevant' and b.title ~* '(인턴|\mintern(ship|ships|s)?\M)')
          -- AI를 쓰는 사용자는 키워드가 맞아도 학교 글 판정이 끝난 뒤에 알린다(알림에 판정 문구를 넣기 위해). 최대 3시간 기다린 뒤에는 판정 없이 보낸다(AI 장애 대비, Gemini 장애가 70분 넘게 이어진 적이 있다).
          and (not b.has_key or b.verdict is not null
               or b.first_seen < now() - interval '3 hours')
        union all
        select b.device_id, b.user_id, b.endpoint, b.p256dh, b.auth_secret, b.nid, b.title, b.url, b.first_seen, b.changed_at, b.ckind, b.deadline, b.dkind, b.source_name, b.body, b.keywords, b.excluded_keywords, b.alert_all_new, b.verdict, b.ai_reason,
               'changed'::text, b.changed_at
        from (
            select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                   notice.id as nid, notice.title, notice.url, notice.first_seen, notice.changed_at, notice.change_kind as ckind,
                   coalesce(notice.deadline, school_judgment.deadline) as deadline,
                   case when notice.deadline is not null then '마감' else coalesce(school_judgment.deadline_kind, '마감') end as dkind,
                   source.name as source_name,
                   notice.body, pref.keywords, pref.excluded_keywords,
                   greatest(device.created_at, source_sub.created_at) as since,
                   (ai_key.since is not null and coalesce(ai_pref.ai_enabled, true)) as has_key,
                   coalesce(device.alert_all_new, false) as alert_all_new,
                   school_judgment.verdict as verdict,
                   school_judgment.reason as ai_reason,
                   notice.posted_on
            from public.user_push_subscriptions device
            join public.user_source_subscriptions source_sub
              on source_sub.user_id = device.user_id and source_sub.notifications_enabled
            join public.platform_notices notice on notice.source_id = source_sub.source_id
            join public.platform_sources source on source.id = notice.source_id and not source.external
            left join public.user_preferences pref on pref.user_id = device.user_id
            left join (select k.user_id, min(k.created_at) as since from (
                 select user_id, created_at from public.user_byok_keys where disabled_at is null
                 union all
                 select user_id, created_at from public.user_ai_keys where disabled_at is null) k group by k.user_id) ai_key on ai_key.user_id = device.user_id
            left join public.user_ai_preferences ai_pref on ai_pref.user_id = device.user_id
            left join public.user_notice_judgments school_judgment
              on school_judgment.user_id = device.user_id and school_judgment.notice_id = notice.id
            -- 아래 picked는 7일 안에 처음 본 글(새 글)과 7일 안에 고친 글(수정됨)만 고른다. 그 밖의 글은 여기서 빼서
            -- 키워드 매칭 함수를 돌리지 않는다(구독한 게시판의 모든 글에 돌려 후보 조회가 5.5초 중 5.1초를 썼다).
            where notice.first_seen >= now() - interval '7 days' or notice.changed_at >= now() - interval '7 days'
        ) b
        where b.changed_at is not null and b.changed_at > b.since and b.changed_at >= now() - interval '7 days'
          -- 사용자는 목록에서 대표 글만 본다. 사본이 고쳐져도 알리지 않는다(대표 글이 고쳐지면 그대로 알린다).
          -- 사본 자체를 저장했으면 저장 탭에 그 글이 보이므로 그대로 알린다.
          and (not exists (
            select 1 from public.notice_dup_pairs d where d.id = b.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = b.user_id and us.source_id = d.twin_source and us.notifications_enabled))) or exists (
            select 1 from public.user_notice_states saved
            where saved.user_id = b.user_id and saved.notice_id = b.nid and saved.is_saved))
          and (b.verdict in ('relevant', 'maybe') or exists (
            select 1 from public.user_notice_states state
            where state.user_id = b.user_id and state.notice_id = b.nid and state.is_saved)
            or cardinality(public.notice_matched_words(b.nid, b.title, b.body, b.keywords)) > 0)
        union all
        select a.device_id, a.user_id, a.endpoint, a.p256dh, a.auth_secret, a.nid, a.title, a.url, a.first_seen, a.changed_at, a.ckind, a.deadline, a.dkind, a.source_name, a.body, a.keywords, a.excluded_keywords, a.alert_all_new, a.verdict, a.ai_reason,
               'new_notice'::text, 'epoch'::timestamptz
        from (
            select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                   notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
                   null::text as ckind, coalesce(notice.deadline, judgment.deadline) as deadline,
                   case when notice.deadline is not null then '마감' else coalesce(judgment.deadline_kind, '마감') end as dkind,
                   source.name as source_name,
                   null::text as body, '{}'::text[] as keywords, '{}'::text[] as excluded_keywords,
                   greatest(device.created_at, ai_key.since) as since,
                   true as has_key, false as alert_all_new, 'relevant'::text as verdict,
                   judgment.reason as ai_reason,
                   notice.posted_on
            from public.user_push_subscriptions device
            join (select k.user_id, min(k.created_at) as since from (
                 select user_id, created_at from public.user_byok_keys where disabled_at is null
                 union all
                 select user_id, created_at from public.user_ai_keys where disabled_at is null) k group by k.user_id) ai_key on ai_key.user_id = device.user_id and ai_key.since is not null
            join public.user_notice_judgments judgment
              on judgment.user_id = device.user_id and judgment.verdict = 'relevant'
            join public.platform_notices notice on notice.id = judgment.notice_id
            -- 현장실습(coop)은 한 번에 수백 건이 들어와서 새 공지 알림 후보에서 뺀다.
            join public.platform_sources source on source.id = notice.source_id and source.external and not source.coop
        ) a
        where a.first_seen > a.since and a.first_seen >= now() - interval '7 days'
          and not exists (
            select 1 from public.notice_dup_pairs d where d.id = a.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = a.user_id and us.source_id = d.twin_source)))
          -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
          and (a.posted_on is null or a.posted_on >= (a.first_seen at time zone 'Asia/Seoul')::date - 3)
          and (a.first_seen < now() - interval '3 hours' or not public.waiting_for_ocr(a.nid, a.first_seen))
        union all
        -- 관심 동아리(user_club_follows) 새 모집 공지: 게시판 알림이 꺼져 있어도 받는다. 운영진 공식 글과 블로그 글만,
        -- 숨김·종교정치 표시는 제외, 게시판 알림으로 이미 받는 기기는 제외, 사용자·기기별 동아리당 하루(한국 날짜) 2건까지.
        select f.device_id, f.user_id, f.endpoint, f.p256dh, f.auth_secret, f.nid, f.title, f.url, f.first_seen, f.changed_at, f.ckind, f.deadline, f.dkind, f.source_name, f.body, f.keywords, f.excluded_keywords, f.alert_all_new, f.verdict, f.ai_reason,
               'new_notice'::text, 'epoch'::timestamptz
        from (
            select fa.*, row_number() over (partition by fa.device_id, fa.club_key, (fa.first_seen at time zone 'Asia/Seoul')::date
                                            order by fa.first_seen, fa.nid) as rn
            from (
                select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
                       notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
                       null::text as ckind, notice.deadline as deadline, '마감'::text as dkind,
                       source.name as source_name,
                       null::text as body, '{}'::text[] as keywords, '{}'::text[] as excluded_keywords,
                       greatest(device.created_at, follow_row.created_at) as since,
                       true as alert_all_new, null::text as verdict, null::text as ai_reason,
                       notice.posted_on, meta.club_id as club_key
                from public.user_push_subscriptions device
                join public.user_club_follows follow_row on follow_row.user_id = device.user_id
                join public.notice_club_meta meta on meta.club_id = follow_row.club_id and meta.flagged is null
                  and (meta.official or meta.origin = 'blog')
                join public.platform_notices notice on notice.id = meta.notice_id
                join public.platform_sources source on source.id = notice.source_id and source.club and notice.source_id <> 'club-flagged'
                where notice.first_seen >= now() - interval '7 days'
                  and not exists (select 1 from public.user_source_subscriptions board
                                  where board.user_id = device.user_id and board.source_id = notice.source_id and board.notifications_enabled)
            ) fa
        ) f
        where f.rn <= 2 and f.first_seen > f.since and f.first_seen >= now() - interval '7 days'
          and (f.posted_on is null or f.posted_on >= (f.first_seen at time zone 'Asia/Seoul')::date - 3)
          and not exists (
            select 1 from public.notice_dup_pairs d where d.id = f.nid and d.twin_wins
              and (d.twin_external or exists (select 1 from public.user_source_subscriptions us
                   where us.user_id = f.user_id and us.source_id = d.twin_source and us.notifications_enabled)))
  ) p
  join public.platform_notices pn on pn.id = p.nid
  join public.platform_sources ps on ps.id = pn.source_id
  left join public.user_preferences up on up.user_id = p.user_id
  cross join lateral (select coalesce(ps.club, false) and exists (
      select 1 from public.notice_club_meta fm join public.user_club_follows ff on ff.club_id = fm.club_id and ff.user_id = p.user_id
       where fm.notice_id = p.nid) as followed) fo
  where (fo.followed or case when ps.coop then coalesce(up.notify_coop_notices, true)
             when ps.external then coalesce(up.notify_intern_notices, true)
             else coalesce(up.notify_school_notices, true) end)
    -- 다시 켠 시각 이전의 공지·수정은 보내지 않는다(밀린 알림 폭주 방지).
    and (fo.followed or case when p.k = 'changed' then p.changed_at else p.first_seen end
        >= coalesce(case when ps.coop then up.notify_coop_since
                         when ps.external then up.notify_intern_since
                         else up.notify_school_since end, '-infinity'::timestamptz));

revoke all on public.notice_push_eligible from public, anon, authenticated, service_role;

commit;
