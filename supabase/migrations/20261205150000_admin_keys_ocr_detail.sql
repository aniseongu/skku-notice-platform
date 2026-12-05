-- 관리자: 사용자 목록에 넣어 둔 AI 키 업체(키 값은 내보내지 않는다)와 최근 오류 여부, OCR 실패를 건너뜀·재시도로 나눠 보인다.
begin;

-- 켜 둔 AI 키의 업체와 최근 오류 시각만(값·힌트·암호문 없음). Gemini는 옛 표 user_byok_keys, 그 밖은 user_ai_keys에 있다.
create or replace function public.admin_active_keys()
returns table (user_id uuid, provider text, error_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  return query
  select b.user_id, 'gemini'::text, b.error_at from public.user_byok_keys b where b.disabled_at is null
  union all
  select k.user_id, k.provider, k.error_at from public.user_ai_keys k where k.disabled_at is null;
end $$;
revoke all on function public.admin_active_keys() from public, anon, authenticated;

-- 반환 열이 바뀌므로 지우고 다시 만든다(같은 트랜잭션이라 중간 상태가 밖에 보이지 않는다).
drop function if exists public.admin_list_users(text, integer, integer);
create function public.admin_list_users(p_query text default '', p_limit integer default 50, p_offset integer default 0)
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
    select a.user_id, a.provider, a.error_at from public.admin_active_keys() a
    where a.user_id in (select pg.id from page pg)
  )
  -- 구독·기기·저장 수와 키 업체는 이 쪽에 보일 사용자만 센다. 키는 업체 이름만, 값·힌트는 내보내지 않는다.
  select e.id, e.email, e.name, e.created_at, e.last_sign_in_at, e.last_active_at,
         (p.onboarded_at is not null),
         p.programs->0->>'department',
         (select count(*)::integer from public.user_source_subscriptions s where s.user_id = e.id),
         (select count(*)::integer from public.user_push_subscriptions d where d.user_id = e.id),
         (select count(*)::integer from public.user_notice_states n where n.user_id = e.id and n.is_saved),
         exists (select 1 from keys k where k.user_id = e.id),
         coalesce((select array_agg(distinct k.provider order by k.provider) from keys k where k.user_id = e.id), '{}'::text[]),
         exists (select 1 from keys k where k.user_id = e.id and k.error_at > now() - interval '24 hours'),
         e.total
  from page e
  left join public.user_profiles p on p.user_id = e.id
  order by e.last_active_at desc nulls last, e.created_at desc, e.id;
end $$;
revoke all on function public.admin_list_users(text, integer, integer) from public, anon;
grant execute on function public.admin_list_users(text, integer, integer) to authenticated;

-- 개요의 "AI 키 연결"도 두 표를 합쳐 센다(전에는 Gemini 옛 표가 빠졌다).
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
    'reported_posts', (
      (select count(distinct r.post_id) from public.qe_reports r
         join public.qe_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)
      + (select count(distinct r.post_id) from public.team_reports r
         join public.team_posts p on p.id = r.post_id where p.deleted_at is null and p.hidden_at is null)),
    'board_requests_open', (select count(*) from public.shared_board_requests b where b.status in ('pending', 'review')),
    'feedback_7d', (select count(*) from public.user_feedback f where f.created_at > now() - interval '7 days')
  ) into result;
  return result;
end $$;
revoke all on function public.admin_overview() from public, anon;
grant execute on function public.admin_overview() to authenticated;

create or replace function public.admin_ops_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.admin_require();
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
      'key_errors_24h', (select count(*) from public.admin_active_keys() k where k.error_at > now() - interval '24 hours'),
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
      where (s.external or exists (select 1 from public.user_source_subscriptions u where u.source_id = s.id))
        and not coalesce(s.coop, false)
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_status() from public, anon;
grant execute on function public.admin_ops_status() to authenticated;

commit;
