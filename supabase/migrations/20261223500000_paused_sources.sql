-- 일부러 멈춘 출처(config/sources.yaml의 paused: true)를 관리자 '수집 느림' 경고에서 뺀다.
-- 다시 켤 때는 paused를 false로 되돌려야 늦음 경고가 다시 살아난다.
begin;
set local lock_timeout = '3s';
alter table public.platform_sources add column if not exists paused boolean not null default false;
update public.platform_sources set paused = true where id = 'jasoseol-intern' and not paused;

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
        and not s.paused   -- 일부러 멈춘 출처는 장애가 아니다
        and not coalesce(s.coop, false)
        and not s.club   -- 동아리 출처는 학교 수집·링커리어 실행에서 파생돼 별도 늦음 경고를 두지 않는다
        and (s.last_success_at is null or s.last_success_at < now() - interval '3 hours')
    ), '[]'::jsonb),
    -- 신고가 쌓여 관리자 검토가 필요한 공식·블로그 동아리 글(숨김·닫기는 관리자만 정한다)
    'club_reports', jsonb_build_object(
      'pending', (select count(*) from public.club_report_review v where v.needs_review),
      'items', coalesce((select jsonb_agg(jsonb_build_object('notice_id', x.notice_id, 'title', x.title, 'reports', x.reports) order by x.flagged_at)
                           from (select v.notice_id, n.title, v.flagged_at,
                                        (select count(*) from public.club_reports c where c.notice_id = v.notice_id
                                          and c.created_at > coalesce(v.reviewed_at, '-infinity'::timestamptz)) as reports
                                   from public.club_report_review v join public.platform_notices n on n.id = v.notice_id
                                  where v.needs_review order by v.flagged_at limit 10) x), '[]'::jsonb))
  ) into result;
  return result;
end $$;

notify pgrst, 'reload schema';
commit;
