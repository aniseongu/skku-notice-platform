-- 대표 글의 판정·번역을 사본에도 복사한다(2026-11-30). 사본은 대기열에서 빠져 서버가 판정하지 않으므로 화면에서 "AI 확인 전"에 계속 남았다. 멱등이다.

create or replace function public.reuse_duplicate_ai(p_limit integer default 200) returns integer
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
revoke all on function public.reuse_duplicate_ai(integer) from public, anon, authenticated;
grant execute on function public.reuse_duplicate_ai(integer) to service_role;
