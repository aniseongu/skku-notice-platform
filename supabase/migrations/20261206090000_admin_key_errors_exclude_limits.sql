begin;
set local lock_timeout = '3s';
set local statement_timeout = '60s';

-- ai_users.UserAi.settle(): 429/rate_limit는 한도 문구, 그 밖의 비인증 실패는
-- "판정을 잠시 못 했어요"로 저장한다. 인증 거부와 복호화 실패는 disabled_at도 기록한다.
-- Gemini도 같은 경로에서 user_byok_keys에 기록한다. 원본 error_at은 20분 쿨다운용이므로 건드리지 않는다.
-- 현재 남아 있는 마지막 신호를 분류한다(호출/실패 횟수나 성공 후 지워진 과거 이력은 아니다).
-- 비활성 키도 오류에는 포함하되 활성 키 수·업체 목록에서는 계속 제외한다. 문구·키 값은 반환하지 않는다.
create or replace function public.admin_key_signals()
returns table (user_id uuid, provider text, error_at timestamptz, limited_at timestamptz, disabled_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  return query
  with keys as (
    select b.user_id, 'gemini'::text as provider, b.error_at, b.last_error, b.disabled_at
    from public.user_byok_keys b
    union all
    select k.user_id, k.provider, k.error_at, k.last_error, k.disabled_at
    from public.user_ai_keys k
  ), classified as (
    select k.*,
      coalesce(k.last_error ~* '(사용 한도를 넘었어요[.]|(^|[^0-9])429([^0-9]|$)|(^|[^a-z])rate[_ -]?limit([^a-z]|$))', false) as limited,
      coalesce(k.last_error ~ '^(Gemini|Groq) 판정을 잠시 못 했어요[.] 다시 시도해요[.]$', false) as temporary
    from keys k
  )
  select k.user_id, k.provider,
    case
      when k.disabled_at is not null then greatest(k.error_at, k.disabled_at)
      when nullif(btrim(k.last_error), '') is not null and not k.limited and not k.temporary then k.error_at
    end as error_at,
    case when k.disabled_at is null and k.limited then k.error_at end as limited_at,
    k.disabled_at
  from classified k;
end $$;
revoke all on function public.admin_key_signals() from public, anon, authenticated, service_role;

-- 최신 정의: 20261205150000_admin_keys_ocr_detail.sql: 기존 반환 열과 활성 키만 반환하는 조건을 유지한다.
create or replace function public.admin_active_keys()
returns table (user_id uuid, provider text, error_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  return query
  select k.user_id, k.provider, k.error_at from public.admin_key_signals() k where k.disabled_at is null;
end $$;
revoke all on function public.admin_active_keys() from public, anon, authenticated;

-- 최신 정의: 20261205150000_admin_keys_ocr_detail.sql. 페이지·검색·활성 업체 표시는 그대로 두고 오류 분류만 바꾼다.
create or replace function public.admin_list_users(p_query text default '', p_limit integer default 50, p_offset integer default 0)
returns table (
  user_id uuid, email text, name text, created_at timestamptz, last_sign_in_at timestamptz,
  last_active_at timestamptz, onboarded boolean, department text, subscriptions integer,
  devices integer, saved integer, has_ai_key boolean, ai_providers text[], ai_key_error boolean, total bigint
)
language plpgsql stable security definer set search_path = '' as $$
declare q text := nullif(btrim(coalesce(p_query, '')), '');
begin
  perform public.admin_require();
  return query
  with page as (
    select u.id, u.email::text as email,
           coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name') as name,
           u.created_at, u.last_sign_in_at, a.last_active_at,
           count(*) over () as total
    from auth.users u
    join public.admin_activity() a on a.user_id = u.id
    where u.deleted_at is null
      and (q is null
           or strpos(lower(coalesce(u.email, '')), lower(q)) > 0
           or strpos(lower(coalesce(u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), lower(q)) > 0)
    order by a.last_active_at desc nulls last, u.created_at desc, u.id
    limit least(greatest(coalesce(p_limit, 50), 1), 100)
    offset greatest(coalesce(p_offset, 0), 0)
  ), keys as (
    select a.user_id, a.provider, a.error_at, a.disabled_at from public.admin_key_signals() a
    where a.user_id in (select pg.id from page pg)
  )
  -- 구독·기기·저장 수와 키 업체는 이 쪽에 보일 사용자만 센다. 키는 업체 이름만, 값·힌트는 내보내지 않는다.
  select e.id, e.email, e.name, e.created_at, e.last_sign_in_at, e.last_active_at,
         (p.onboarded_at is not null),
         p.programs->0->>'department',
         (select count(*)::integer from public.user_source_subscriptions s where s.user_id = e.id),
         (select count(*)::integer from public.user_push_subscriptions d where d.user_id = e.id),
         (select count(*)::integer from public.user_notice_states n where n.user_id = e.id and n.is_saved),
         exists (select 1 from keys k where k.user_id = e.id and k.disabled_at is null),
         coalesce((select array_agg(distinct k.provider order by k.provider) from keys k where k.user_id = e.id and k.disabled_at is null), '{}'::text[]),
         exists (select 1 from keys k where k.user_id = e.id and k.error_at > now() - interval '24 hours'),
         e.total
  from page e
  left join public.user_profiles p on p.user_id = e.id
  order by e.last_active_at desc nulls last, e.created_at desc, e.id;
end $$;
revoke all on function public.admin_list_users(text, integer, integer) from public, anon;
grant execute on function public.admin_list_users(text, integer, integer) to authenticated;

-- 최신 정의: 20261206050000_feedback_resolved.sql. 반영한 문의 제외 등 기존 집계는 유지한다.
create or replace function public.admin_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.admin_require();
  with active as (select a.user_id, a.last_active_at as at from public.admin_activity() a)
  select jsonb_build_object(
    'users_total', (select count(*) from auth.users u where u.deleted_at is null),
    'users_new_7d', (select count(*) from auth.users u where u.deleted_at is null and u.created_at > now() - interval '7 days'),
    'active_1d', (select count(*) from active where at > now() - interval '1 day'),
    'active_7d', (select count(*) from active where at > now() - interval '7 days'),
    'active_30d', (select count(*) from active where at > now() - interval '30 days'),
    'onboarded', (select count(*) from public.user_profiles p where p.onboarded_at is not null),
    'push_users', (select count(distinct d.user_id) from public.user_push_subscriptions d),
    'push_devices', (select count(*) from public.user_push_subscriptions),
    'ai_key_users', (select count(distinct k.user_id) from public.admin_active_keys() k),
    'key_errors_24h', (select count(*) from public.admin_key_signals() k where k.error_at > now() - interval '24 hours'),
    'limited_24h', (select count(*) from public.admin_key_signals() k where k.limited_at > now() - interval '24 hours'),
    'reported_posts', (
      (select count(distinct r.post_id) from public.qe_reports r
         join public.qe_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)
      + (select count(distinct r.post_id) from public.team_reports r
         join public.team_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)),
    'board_requests_open', (select count(*) from public.shared_board_requests b where b.status in ('pending', 'review')),
    'feedback_open', (select count(*) from public.user_feedback f where f.resolved_at is null),
    'feedback_7d', (select count(*) from public.user_feedback f
                    where f.resolved_at is null and f.created_at > now() - interval '7 days')
  ) into result;
  return result;
end $$;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

-- 최신 정의: 20261206040000_admin_ops_false_alarms.sql. 휴면 조회 예외 처리·늦은 게시판 조건 등은 그대로다.
create or replace function public.admin_ops_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb;
  dormant_ids uuid[] := '{}';
begin
  perform public.admin_require();
  -- 휴면 사용자 조회(auth.sessions 집계)는 구독에 따라 수집하는 게시판이 늦음 후보일 때만 하고,
  -- 실패하면 모두 활성으로 보고 계속한다(이 함수 전체가 실패하지 않게).
  if exists (
    select 1 from public.platform_sources s
    where s.on_demand and not s.external and not coalesce(s.coop, false)
      and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
      and exists (select 1 from public.user_source_subscriptions u where u.source_id = s.id)
  ) then
    begin
      dormant_ids := array(select public.dormant_user_ids(21));
    exception when query_canceled or others then
      dormant_ids := '{}';
      raise warning 'admin ops dormant lookup failed';
    end;
  end if;
  select jsonb_build_object(
    'server', (select jsonb_build_object('collected_at', s.collected_at, 'snapshot', s.snapshot)
               from public.admin_server_snapshots s where s.id = 1),
    'ocr', jsonb_build_object(
      'pending', (select count(*) from public.platform_notice_images i where i.status = 'pending'),
      'failed', (select count(*) from public.platform_notice_images i where i.status = 'failed'),
      -- 영구 건너뜀은 last_attempt_at을 먼 미래로 둔다(허용 안 된 주소, 너무 큰 그림, 글자 없는 그림).
      'failed_permanent', (select count(*) from public.platform_notice_images i where i.status = 'failed' and i.last_attempt_at > now() + interval '1 year'),
      'failed_retry', (select count(*) from public.platform_notice_images i where i.status = 'failed' and coalesce(i.last_attempt_at, now()) <= now() + interval '1 year'),
      -- 본문 글이 거의 없고(공백·개행 빼고 40자 미만) 읽은 그림도 하나 없는 최근 7일 공고: AI가 제목만 보고 판정한다.
      'image_only_7d', (select count(distinct n.id) from public.platform_notice_images i
                          join public.platform_notices n on n.id = i.notice_id
                          where i.status = 'failed' and n.first_seen > now() - interval '7 days'
                            and length(regexp_replace(coalesce(n.body, ''), '\s', '', 'g')) < 40
                            and not exists (select 1 from public.platform_notice_images r
                                            where r.notice_id = n.id and r.status = 'ready')),
      'ready', (select count(*) from public.platform_notice_images i where i.status = 'ready'),
      'tried_1h', (select count(*) from public.platform_notice_images i where i.last_attempt_at > now() - interval '1 hour' and i.last_attempt_at <= now())),
    'ai', jsonb_build_object(
      'judged_1h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '1 hour'),
      'judged_24h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '24 hours'),
      'graduation_pending', (select count(*) from public.user_notice_graduation_assessments g where g.status = 'PENDING'),
      'key_errors_24h', (select count(*) from public.admin_key_signals() k where k.error_at > now() - interval '24 hours'),
      'limited_24h', (select count(*) from public.admin_key_signals() k where k.limited_at > now() - interval '24 hours'),
      'keys_active', (select count(*) from public.admin_active_keys())),
    'push', jsonb_build_object(
      'sent_24h', (select count(*) from public.user_notification_history h where h.status = 'sent' and h.updated_at > now() - interval '24 hours'),
      'not_sent_24h', (select count(*) from public.user_notification_history h where h.status <> 'sent' and h.updated_at > now() - interval '24 hours')),
    'notices', jsonb_build_object(
      'new_24h', (select count(*) from public.platform_notices n where n.first_seen > now() - interval '24 hours'),
      'total', (select count(*) from public.platform_notices)),
    'stale_sources', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'last_success_at', s.last_success_at) order by s.last_success_at nulls first)
      from public.platform_sources s
      -- 구독에 따라 수집하는(on_demand) 게시판만 활성 구독자가 있어야 한다. 상시 수집 게시판은 늘 대상이다.
      where (s.external or not s.on_demand or exists (
        select 1 from public.user_source_subscriptions u
        where u.source_id = s.id
          and u.user_id <> all (dormant_ids)
      ))
        and not coalesce(s.coop, false)
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_status() from public, anon;
grant execute on function public.admin_ops_status() to authenticated;

commit;
