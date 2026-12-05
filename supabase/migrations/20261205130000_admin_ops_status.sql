-- 관리자 화면의 "운영" 쪽: 서버가 5분마다 남기는 상태 한 줄과 DB 대기열 숫자.
-- 서버 상태는 skku-notice-status 타이머(service_role)만 쓴다. 관리자 함수는 읽기만 한다.
begin;

create table if not exists public.admin_server_snapshots (
  id smallint primary key default 1 check (id = 1),
  collected_at timestamptz not null default now(),
  snapshot jsonb not null default '{}'::jsonb
);
alter table public.admin_server_snapshots enable row level security;
revoke all on public.admin_server_snapshots from public, anon, authenticated;
grant select, insert, update on public.admin_server_snapshots to service_role;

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
      'ready', (select count(*) from public.platform_notice_images i where i.status = 'ready'),
      'tried_1h', (select count(*) from public.platform_notice_images i where i.last_attempt_at > now() - interval '1 hour')),
    'ai', jsonb_build_object(
      'judged_1h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '1 hour'),
      'judged_24h', (select count(*) from public.user_notice_judgments j where j.created_at > now() - interval '24 hours'),
      'graduation_pending', (select count(*) from public.user_notice_graduation_assessments g where g.status = 'PENDING'),
      'key_errors_24h', (select count(*) from public.user_ai_keys k where k.disabled_at is null and k.error_at > now() - interval '24 hours'),
      'keys_active', (select count(*) from public.user_ai_keys k where k.disabled_at is null)),
    'push', jsonb_build_object(
      'sent_24h', (select count(*) from public.user_notification_history h where h.status = 'sent' and h.updated_at > now() - interval '24 hours'),
      'not_sent_24h', (select count(*) from public.user_notification_history h where h.status <> 'sent' and h.updated_at > now() - interval '24 hours')),
    'notices', jsonb_build_object(
      'new_24h', (select count(*) from public.platform_notices n where n.first_seen > now() - interval '24 hours'),
      'total', (select count(*) from public.platform_notices)),
    -- 구독자가 있거나 외부 공고인데 3시간 넘게 수집에 성공하지 못한 게시판.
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
