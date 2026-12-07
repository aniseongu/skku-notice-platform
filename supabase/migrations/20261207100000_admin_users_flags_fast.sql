begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

-- Replace 20261206090000's signature, rather than leaving ambiguous defaulted
-- overloads for PostgREST. Existing zero/one/two/three-argument calls still work.
-- No CASCADE: an unexpected dependent object must abort this transaction.
drop function if exists public.admin_list_users(text, integer, integer);
drop function if exists public.admin_list_users(text, integer, integer, text);

-- Read-only EXPLAIN ANALYZE on production (48 users, 76 sessions): the old
-- body, with private helper bodies expanded, took 25.008ms, 279 buffer hits.
-- Subscription/device/saved aggregates each ran 48 times, as did provider
-- aggregation. admin_key_signals already ran ONCE (not once per user).
-- Session aggregation was one scan (3 pages); it does not warrant an index.
-- After adding the flags: 42 buffer hits (85% fewer), all grouped scans once.
-- Three alternating warm runs, median execution: old 1.998ms / new 2.459ms;
-- first reads: 25.008ms / 27.415ms. The new fields add work, so this proves
-- less repeated I/O, NOT a measured latency win. These are expanded SELECTs,
-- not authenticated RPC measurements. pg_stat_statements' busiest list shape
-- had 20 calls, mean 533.34ms / max 3438.73ms; that slow RPC was not reproduced.
-- Group counts once, reuse devices for dormancy, and aggregate key flags and
-- providers together. No indexes on refreshed_at/updated_at, saved status or
-- key status: preserve HOT updates (8472325 and 20261206080000 rationale).
create function public.admin_list_users(
  p_query text default '', p_limit integer default 50, p_offset integer default 0,
  p_filter text default null
)
returns table (
  user_id uuid, email text, name text, created_at timestamptz, last_sign_in_at timestamptz,
  last_active_at timestamptz, onboarded boolean, department text, subscriptions integer,
  devices integer, saved integer, has_ai_key boolean, ai_providers text[], ai_key_error boolean, total bigint,
  dormant boolean, sanction jsonb
)
language plpgsql stable security definer set search_path = '' as $$
declare q text := nullif(btrim(coalesce(p_query, '')), '');
begin
  perform public.admin_require();
  if p_filter is not null and p_filter not in ('dormant', 'sanctioned') then
    raise exception 'admin_users_invalid_filter' using errcode = '22023';
  end if;

  return query
  with session_activity as (
    -- Same UTC interpretation and GREATEST as admin_activity(), without a
    -- second auth.users scan. Sessions are grouped once for this whole call.
    select ss.user_id, max(greatest(ss.refreshed_at at time zone 'UTC', ss.updated_at, ss.created_at)) as at
    from auth.sessions ss group by ss.user_id
  ), device_counts as materialized (
    select d.user_id, count(*)::integer as n
    from public.user_push_subscriptions d group by d.user_id
  ), content_counts as (
    -- team_report/qe_report hide at 3 reports. moderation_set_hidden can hide
    -- without reports; it clears reports on restore. scripts/moderation.py
    -- reads these same tables and uses owner_id (team) / user_id (QE).
    -- Count retained signals, INCLUDING soft-deleted posts. Physical cleanup,
    -- restore and unblock can remove them: these are not lifetime audit counts.
    -- Preaggregate reports per post so a hidden post is counted only once.
    select p.owner_id as uid, count(p.hidden_at) as team_hidden, 0::bigint as qe_hidden,
           coalesce(sum(r.n), 0)::bigint as team_reports, 0::bigint as qe_reports
    from public.team_posts p
    left join (select r.post_id, count(*) as n from public.team_reports r group by r.post_id) r on r.post_id = p.id
    group by p.owner_id
    union all
    select p.user_id, 0::bigint, count(p.hidden_at), 0::bigint, coalesce(sum(r.n), 0)::bigint
    from public.qe_posts p
    left join (select r.post_id, count(*) as n from public.qe_reports r group by r.post_id) r on r.post_id = p.id
    group by p.user_id
  ), content_totals as (
    select c.uid, sum(c.team_hidden)::bigint as team_hidden, sum(c.qe_hidden)::bigint as qe_hidden,
           sum(c.team_reports)::bigint as team_reports, sum(c.qe_reports)::bigint as qe_reports
    from content_counts c group by c.uid
  ), block_counts as (
    -- Received blocks, not blocks made by the listed user. The combined count
    -- deduplicates a person blocking the same author in both features. Only
    -- numbers leave this function; blocker/reporter identities never do.
    select b.blocked_id, count(distinct b.blocker_id) as people,
           count(*) filter (where b.kind = 'team') as team_people,
           count(*) filter (where b.kind = 'qe') as qe_people
    from (
      select b.blocked_id, b.blocker_id, 'team'::text as kind from public.user_blocks b
      union all
      select b.blocked_id, b.blocker_id, 'qe'::text from public.qe_blocks b
    ) b group by b.blocked_id
  ), flagged as (
    select u.id, u.email::text as email,
           coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name') as name,
           u.created_at, u.last_sign_in_at, greatest(u.last_sign_in_at, s.at) as last_active_at,
           coalesce(d.n, 0) as devices,
           -- Exactly dormant_user_ids(21): no activity (including NULL) for
           -- strictly more than 21 days AND no registered notification device.
           ((greatest(u.last_sign_in_at, s.at) is null
             or greatest(u.last_sign_in_at, s.at) < now() - make_interval(days => 21))
            and coalesce(d.n, 0) = 0) as dormant,
           coalesce(c.team_hidden, 0) as team_hidden, coalesce(c.qe_hidden, 0) as qe_hidden,
           coalesce(c.team_reports, 0) as team_reports, coalesce(c.qe_reports, 0) as qe_reports,
           coalesce(b.people, 0) as blocked_by, coalesce(b.team_people, 0) as team_blocked_by,
           coalesce(b.qe_people, 0) as qe_blocked_by
    from auth.users u
    left join session_activity s on s.user_id = u.id
    left join device_counts d on d.user_id = u.id
    left join content_totals c on c.uid = u.id
    left join block_counts b on b.blocked_id = u.id
    where u.deleted_at is null
      and (q is null
           or strpos(lower(coalesce(u.email, '')), lower(q)) > 0
           or strpos(lower(coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), lower(q)) > 0)
  ), page as materialized (
    select f.*, count(*) over () as total
    from flagged f
    where p_filter is null
       or (p_filter = 'dormant' and f.dormant)
       -- A report/block is a signal, not proof of misconduct. This filter
       -- includes unresolved reports and personal blocks as requested.
       or (p_filter = 'sanctioned' and
           f.team_hidden + f.qe_hidden + f.team_reports + f.qe_reports + f.blocked_by > 0)
    order by f.last_active_at desc nulls last, f.created_at desc, f.id
    limit least(greatest(coalesce(p_limit, 50), 1), 100)
    offset greatest(coalesce(p_offset, 0), 0)
  ), subscription_counts as (
    select s.user_id, count(*)::integer as n
    from public.user_source_subscriptions s join page pg on pg.id = s.user_id group by s.user_id
  ), saved_counts as (
    select n.user_id, count(*)::integer as n
    from public.user_notice_states n join page pg on pg.id = n.user_id where n.is_saved group by n.user_id
  ), key_counts as materialized (
    select k.user_id, bool_or(k.disabled_at is null) as has_key,
           array_agg(distinct k.provider order by k.provider) filter (where k.disabled_at is null) as providers,
           bool_or(k.error_at > now() - interval '24 hours') as key_error
    from public.admin_key_signals() k join page pg on pg.id = k.user_id group by k.user_id
  )
  select e.id, e.email, e.name, e.created_at, e.last_sign_in_at, e.last_active_at,
         (p.onboarded_at is not null), p.programs->0->>'department',
         coalesce(sc.n, 0), e.devices, coalesce(sv.n, 0),
         coalesce(k.has_key, false), coalesce(k.providers, '{}'::text[]), coalesce(k.key_error, false), e.total,
         e.dormant,
         jsonb_build_object(
           'hidden_posts', e.team_hidden + e.qe_hidden,
           'team_hidden_posts', e.team_hidden, 'qe_hidden_posts', e.qe_hidden,
           'reports_received', e.team_reports + e.qe_reports,
           'team_reports_received', e.team_reports, 'qe_reports_received', e.qe_reports,
           'blocked_by_users', e.blocked_by,
           'team_blocked_by_users', e.team_blocked_by, 'qe_blocked_by_users', e.qe_blocked_by)
  from page e
  left join public.user_profiles p on p.user_id = e.id
  left join subscription_counts sc on sc.user_id = e.id
  left join saved_counts sv on sv.user_id = e.id
  left join key_counts k on k.user_id = e.id
  order by e.last_active_at desc nulls last, e.created_at desc, e.id;
end $$;
revoke all on function public.admin_list_users(text, integer, integer, text) from public, anon, authenticated, service_role;
grant execute on function public.admin_list_users(text, integer, integer, text) to authenticated;

commit;
