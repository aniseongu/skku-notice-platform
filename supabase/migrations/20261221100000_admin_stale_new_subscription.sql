-- 관리자 상태: 구독 직후 첫 정기 수집 전인 게시판을 '아직 수집 안 함'으로 경고하지 않는다.
-- 2026-12-21 창업지원단·융합연구학점제 게시판을 구독한 지 3분 만에 경고가 떴고, 다음 정기 수집(30분 주기)에서 바로 수집됐다.
create or replace function public.admin_ops_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb;
  dormant_ids uuid[] := '{}';
begin
  perform public.admin_require();
  -- 대기열 또는 늦은 구독 게시판을 집계할 때만 워커와 같은 휴면 기준을 읽는다.
  -- 조회 실패 시에는 모두 활성으로 보고 실제 대기 경고를 놓치지 않는다.
  if exists (select 1 from public.user_notice_graduation_assessments g where g.status = 'PENDING')
     or exists (
    select 1 from public.platform_sources s
    where s.on_demand and not s.external and not coalesce(s.coop, false)
      and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
      and exists (select 1 from public.user_source_subscriptions u where u.source_id = s.id
                  and (s.last_success_at is not null or u.created_at < now() - interval '1 hour'))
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
      'graduation_pending', (select count(*) from public.user_notice_graduation_assessments g
                             where g.status = 'PENDING' and g.user_id <> all (dormant_ids)),
      'graduation_dormant', (select count(*) from public.user_notice_graduation_assessments g
                             where g.status = 'PENDING' and g.user_id = any (dormant_ids)),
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
          -- 수집은 30분마다 돈다. 한 번도 수집된 적 없는 게시판은 구독 뒤 1시간까지 첫 수집을 기다린다.
          -- 이미 수집하던 게시판은 다시 구독해도 유예하지 않는다(진짜 장애를 가리지 않게).
          and (s.last_success_at is not null or u.created_at < now() - interval '1 hour')
      ))
        and not coalesce(s.coop, false)
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke all on function public.admin_ops_status() from public, anon;
grant execute on function public.admin_ops_status() to authenticated;
