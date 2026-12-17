begin;
set local lock_timeout = '3s';

-- Supabase 전송량(egress) 줄이기 (2026-12-17).
-- 1) 판정·졸업요건 행에 updated_at을 두어 웹이 바뀐 행만 받게 한다(체크포인트 + 겹침 증분 동기화).
-- 2) 졸업요건 목록은 facts·department·university_3p 전체 JSON 대신 목록에 필요한 값만 서버가 계산해 준다.
-- 3) my_byok_backfill_count가 판정 워커가 실제로 처리할 대상과 같은 조건이 되어 0이 될 수 있게 한다.

-- 잠금 순서: 공지 표(platform_notices)를 먼저, 그다음 사용자별 표를 만진다.
-- 0) 공지 목록 서명: 웹이 읽는 목록 열이 바뀔 때만 updated_at을 올린다(본문 재확인의 fetched_at·recheck 기록 같은 갱신은 올리지 않는다).
alter table public.platform_notices add column if not exists updated_at timestamptz not null default now();
create or replace function public.touch_notice_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.title, new.category, new.url, new.posted_on, new.pinned, new.deadline, new.first_seen, new.changed_at, new.change_kind,
      new.previous_title, new.dup_key, new.dup_text_key, new.expires_at, new.source_id, new.article_no)
     is distinct from
     (old.title, old.category, old.url, old.posted_on, old.pinned, old.deadline, old.first_seen, old.changed_at, old.change_kind,
      old.previous_title, old.dup_key, old.dup_text_key, old.expires_at, old.source_id, old.article_no)
  then new.updated_at := clock_timestamp();
  else new.updated_at := old.updated_at;
  end if;
  return new;
end $$;
revoke all on function public.touch_notice_updated_at() from public, anon, authenticated;
drop trigger if exists platform_notices_touch on public.platform_notices;
create trigger platform_notices_touch before update on public.platform_notices
  for each row execute function public.touch_notice_updated_at();
drop index if exists public.platform_notices_updated_idx;

-- 개수(삭제를 잡는다)와 가장 늦은 변경 시각. 웹이 공지 목록 1000여 행을 다시 받을지 정하는 데 쓴다.
create or replace function public.notice_feed_signature()
returns table (total bigint, latest timestamptz)
language sql stable security invoker set search_path = '' as $$
  select count(*), max(updated_at) from public.platform_notices;
$$;
revoke all on function public.notice_feed_signature() from public, anon;
grant execute on function public.notice_feed_signature() to authenticated, service_role;

-- 1) 판정·졸업요건 updated_at ----------------------------------------------------
alter table public.user_notice_judgments add column if not exists updated_at timestamptz not null default now();
alter table public.user_notice_graduation_assessments add column if not exists updated_at timestamptz not null default now();
-- 열 추가는 now()(STABLE, 표를 다시 쓰지 않음)로 하고, 새 행 기본값은 실제 시각으로 바꿔 긴 트랜잭션이 넣은 행도 커서 겹침 안에 들게 한다.
alter table public.user_notice_judgments alter column updated_at set default clock_timestamp();
alter table public.user_notice_graduation_assessments alter column updated_at set default clock_timestamp();
-- 기존 행의 updated_at은 add column의 기본값(now())이 채운다(행을 다시 쓰지 않는다).

create or replace function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
revoke all on function public.touch_updated_at() from public, anon, authenticated;

drop trigger if exists user_notice_judgments_touch on public.user_notice_judgments;
create trigger user_notice_judgments_touch before update on public.user_notice_judgments
  for each row execute function public.touch_updated_at();
drop trigger if exists user_notice_graduation_assessments_touch on public.user_notice_graduation_assessments;
create trigger user_notice_graduation_assessments_touch before update on public.user_notice_graduation_assessments
  for each row execute function public.touch_updated_at();

create index if not exists user_notice_judgments_user_updated_idx on public.user_notice_judgments (user_id, updated_at, notice_id);
create index if not exists user_notice_graduation_user_updated_idx on public.user_notice_graduation_assessments (user_id, updated_at, notice_id);

-- 1c) 삭제 표지(tombstone): 공지 제목·본문이 바뀌면 판정을 지우는 등 DELETE가 있어, 변경분 동기화가 지워진 행을 알 수 있게 한다.
-- 부모(계정, 공지)가 이미 없으면 남기지 않는다(계정 삭제·공지 정리의 cascade). 3일이 지나면 purge_expired_data가 지운다.
create table if not exists public.user_notice_ai_tombstones (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  notice_id text not null,
  kind text not null check (kind in ('judgment', 'graduation')),
  deleted_at timestamptz not null default clock_timestamp()
);
alter table public.user_notice_ai_tombstones enable row level security;
revoke all on public.user_notice_ai_tombstones from public, anon, authenticated;
grant select on public.user_notice_ai_tombstones to authenticated;
grant all on public.user_notice_ai_tombstones to service_role;
drop policy if exists "Users read own AI tombstones" on public.user_notice_ai_tombstones;
create policy "Users read own AI tombstones" on public.user_notice_ai_tombstones
  for select to authenticated using ((select auth.uid()) = user_id);
create index if not exists user_notice_ai_tombstones_user_idx on public.user_notice_ai_tombstones (user_id, kind, deleted_at);
create index if not exists user_notice_ai_tombstones_age_idx on public.user_notice_ai_tombstones (deleted_at);

create or replace function public.record_ai_tombstone() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from auth.users where id = old.user_id)
     or not exists (select 1 from public.platform_notices where id = old.notice_id) then
    return null;
  end if;
  insert into public.user_notice_ai_tombstones (user_id, notice_id, kind)
  values (old.user_id, old.notice_id, tg_argv[0]);
  return null;
end $$;
revoke all on function public.record_ai_tombstone() from public, anon, authenticated;
drop trigger if exists user_notice_judgments_tomb_purge on public.user_notice_judgments;
drop trigger if exists user_notice_graduation_tomb_purge on public.user_notice_graduation_assessments;
drop function if exists public.purge_ai_tombstones();
drop trigger if exists user_notice_judgments_tomb on public.user_notice_judgments;
create trigger user_notice_judgments_tomb after delete on public.user_notice_judgments
  for each row execute function public.record_ai_tombstone('judgment');
drop trigger if exists user_notice_graduation_tomb on public.user_notice_graduation_assessments;
create trigger user_notice_graduation_tomb after delete on public.user_notice_graduation_assessments
  for each row execute function public.record_ai_tombstone('graduation');

-- 3일이 지난 삭제 표지는 기존 정리 함수(purge_expired_data, 20261206030000의 정의에 한 줄만 더함)가 지운다.
create or replace function public.purge_expired_data(
  p_closed_days integer default 30, p_stale_days integer default 90, p_limit integer default 500
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  gone text[];
  notices integer := 0;
  coop integer := 0;
  ocr integer := 0;
  alerts integer := 0;
  marks integer := 0;
  team integer := 0;
  qe integer := 0;
  saved_reminders integer := 0;
  ops_events integer := 0;
  ops_ai integer := 0;
begin
  -- expires_at이 지난 공지는 저장한 사용자가 있어도 지운다(딸린 사용자 행은 on delete cascade). 번호는 기록하지 않는다.
  delete from public.platform_notices where id in (
    select n.id from public.platform_notices n
    where n.expires_at is not null and n.expires_at < now()
    order by n.expires_at
    limit greatest(p_limit, 0));
  get diagnostics coop = row_count;

  select coalesce(array_agg(x.id), '{}') into gone from (
    select n.id from public.platform_notices n
    where ((n.deadline is not null and n.deadline < now() - make_interval(days => p_closed_days))
        or (n.deadline is null and n.first_seen < now() - make_interval(days => p_stale_days)))
      and n.expires_at is null
      and not exists (select 1 from public.user_notice_states s where s.notice_id = n.id and s.is_saved)
    order by n.first_seen
    limit greatest(p_limit, 0)
  ) x;
  insert into public.platform_notice_tombstones (id) select unnest(gone) on conflict do nothing;
  delete from public.platform_notices where id = any(gone);
  get diagnostics notices = row_count;

  with orphan as (
    select c.content_sha256, c.engine_version from public.platform_ocr_cache c
    where c.processed_at < now() - interval '7 days'
      and not exists (select 1 from public.platform_notice_images i
                      where i.content_sha256 = c.content_sha256 and i.engine_version = c.engine_version)
    limit greatest(p_limit, 0)
  )
  delete from public.platform_ocr_cache c using orphan o
   where c.content_sha256 = o.content_sha256 and c.engine_version = o.engine_version;
  get diagnostics ocr = row_count;

  delete from public.user_canvas_alerts where status = 'sent' and updated_at < now() - interval '30 days';
  get diagnostics alerts = row_count;

  delete from public.platform_notice_tombstones where deleted_at < now() - interval '400 days';
  get diagnostics marks = row_count;

  -- 팀 모집: 마감 30일·삭제 7일 지난 글과 2일 지난 빈도 기록(team_purge_expired는 security definer, 지운 글 수를 돌려준다).
  team := public.team_purge_expired();
  qe := public.qe_purge();
  delete from public.saved_deadline_reminder_history where id in (
    select h.id from public.saved_deadline_reminder_history h
    where h.updated_at < now() - interval '90 days'
    order by h.updated_at, h.id
    limit greatest(p_limit, 0));
  get diagnostics saved_reminders = row_count;

  begin
    delete from public.admin_ops_run_events where finished_at < now() - interval '14 days';
    get diagnostics ops_events = row_count;

    delete from public.admin_ops_ai_days where day < (now() at time zone 'UTC')::date - 14;
    get diagnostics ops_ai = row_count;
  exception when query_canceled or others then
    ops_events := 0;
    ops_ai := 0;
    raise warning 'admin ops retention cleanup failed';
  end;

  -- 변경분 동기화용 삭제 표지는 3일만 둔다(user_notice_ai_tombstones, 20261217100000).
  delete from public.user_notice_ai_tombstones where deleted_at < now() - interval '3 days';

  return jsonb_build_object('notices', notices, 'expired', coop, 'ocr_cache', ocr, 'canvas_alerts', alerts, 'old_tombstones', marks, 'team', team, 'qe', qe,
                            'saved_deadline_reminders', saved_reminders, 'ops_run_events', ops_events, 'ops_ai_days', ops_ai);
end $$;
revoke all on function public.purge_expired_data(integer, integer, integer) from public, anon, authenticated;
grant execute on function public.purge_expired_data(integer, integer, integer) to service_role;

-- 2) 졸업요건 목록용 요약 -------------------------------------------------------
-- 웹 graduation-assessment.ts의 listStatus와 같은 계산: CONDITIONAL이면 검사가 하나 이상이고 모두 pass일 때만 LIKELY, 아니면 NEEDS_REVIEW.
create or replace function public.grad_display_status(p_track jsonb) returns text
language sql immutable set search_path = '' as $$
  select case
    when p_track is null or jsonb_typeof(p_track) <> 'object' then null
    when coalesce(p_track->>'status', '') not in ('LIKELY', 'CONDITIONAL', 'NEEDS_REVIEW', 'NOT_ELIGIBLE', 'NOT_APPLICABLE') then null
    when p_track->>'status' <> 'CONDITIONAL' then p_track->>'status'
    when jsonb_typeof(p_track->'checks') = 'array' and jsonb_array_length(p_track->'checks') > 0
      and not exists (select 1 from jsonb_array_elements(p_track->'checks') c where c->>'result' is distinct from 'pass')
      then 'LIKELY'
    else 'NEEDS_REVIEW'
  end;
$$;
revoke all on function public.grad_display_status(jsonb) from public, anon;
grant execute on function public.grad_display_status(jsonb) to authenticated, service_role;

-- p_since가 null이면 결과가 나온(READY) 내 행 전부, 아니면 그 시각 뒤에 바뀐 내 행(결과가 사라진 행은 ready=false로 알린다).
create or replace function public.my_graduation_statuses(p_since timestamptz default null)
returns table (notice_id text, ready boolean, dept text, p3 text, has_facts boolean, start_date text, end_date text, duration_days numeric, updated_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select a.notice_id, a.status = 'READY',
         public.grad_display_status(a.department), public.grad_display_status(a.university_3p),
         a.facts is not null and jsonb_typeof(a.facts) <> 'null',
         case when a.facts->>'start_date' ~ '^\d{4}-\d{2}-\d{2}$' then a.facts->>'start_date' end,
         case when a.facts->>'end_date' ~ '^\d{4}-\d{2}-\d{2}$' then a.facts->>'end_date' end,
         case when jsonb_typeof(a.facts->'duration_days') = 'number' then (a.facts->>'duration_days')::numeric end,
         a.updated_at
  from public.user_notice_graduation_assessments a
  where a.user_id = (select auth.uid())
    and ((p_since is null and a.status = 'READY') or (p_since is not null and a.updated_at > p_since))
  order by a.updated_at, a.notice_id;
$$;
revoke all on function public.my_graduation_statuses(timestamptz) from public, anon;
grant execute on function public.my_graduation_statuses(timestamptz) to authenticated, service_role;

-- 3) 판정 채우기 남은 수 ------------------------------------------------------------
-- 판정 워커(list_byok_pending 외부 공고 + list_byok_pending_school 학교 공지)가 실제로 고르는 조건과 같게 센다.
-- 이전에는 구독 여부·마감·본문 준비·중복 글과 상관없이 모든 공지를 세어 영원히 0이 되지 않았다.
create or replace function public.my_byok_backfill_count()
returns integer
language sql stable security definer set search_path = '' as $$
  -- 판정 워커의 선택 조건을 그대로 옮긴 것이다(list_byok_pending: 20261201110000, list_byok_pending_school: 20261205100000).
  -- 그 함수들을 바꾸면 이 함수도 같이 바꾼다(web/tests/egress-delta-db.test.mjs가 둘의 개수가 같은지 확인한다).
  -- dup_loser는 서비스 전용이라 definer로 돌고, 대상은 auth.uid() 본인 키로만 좁힌다.
  select (
    (select count(*)
     from public.user_byok_keys k
     join public.platform_notices n on true
     join public.platform_sources s on s.id = n.source_id and s.external
     where k.user_id = (select auth.uid()) and k.disabled_at is null
       and n.fetched_at is not null
       and not public.dup_loser(n.id, k.user_id)
       and n.first_seen >= now() - interval '14 days'
       and (n.deadline is null or n.deadline >= now())
       and not exists (select 1 from public.user_notice_judgments j where j.user_id = k.user_id and j.notice_id = n.id)
       and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
            or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                  and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                 >= least(jsonb_array_length(n.images), 3)
            or n.fetched_at < now() - interval '24 hours'))
    +
    (select count(*)
     from public.user_byok_keys k
     join public.platform_notices n on true
     join public.platform_sources s on s.id = n.source_id and not s.external
     left join public.user_notice_judgments j on j.user_id = k.user_id and j.notice_id = n.id
     where k.user_id = (select auth.uid()) and k.disabled_at is null
       and not public.dup_loser(n.id, k.user_id)
       and (j.notice_id is null or (n.deadline is null and not j.deadline_checked))
       and (n.deadline >= now() or (n.deadline is null and n.first_seen >= now() - interval '30 days'))
       and (n.fetched_at is not null or n.first_seen < now() - interval '6 hours')
       and (nullif(btrim(n.body), '') is not null or jsonb_array_length(n.images) = 0
            or (select count(*) from public.platform_notice_images i where i.notice_id = n.id
                  and (i.status = 'ready' or i.last_attempt_at >= timestamptz '9999-01-01'))
                 >= least(jsonb_array_length(n.images), 3)
            or n.first_seen < now() - interval '6 hours'))
  )::integer;
$$;
revoke all on function public.my_byok_backfill_count() from public, anon;
grant execute on function public.my_byok_backfill_count() to authenticated, service_role;

notify pgrst, 'reload schema';

commit;
