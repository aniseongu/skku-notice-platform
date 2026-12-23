-- 관심 동아리 알림(F)과 동아리 운영진(O) (2026-12-22).
--  F) user_club_follows: 사용자가 고른 동아리의 새 모집 공지는 게시판 알림이 꺼져 있어도 푸시한다(팔로우가 동의).
--     club-flagged(숨김·종교정치)는 제외하고, 팔로우·기기 등록 시각 이전 글은 보내지 않는다. 조용한 시간·기기별 중복 방지는
--     notice_push_eligible 한 곳을 지나므로 그대로 따른다. 직전 정의는 20261210110000이고 follow CTE와 마지막 where만 더했다.
--     저장 공지 마감 알림(D-3·D-1)은 저장한 공지에만 있고, 팔로우한 동아리의 열린 모집 D-3·D-1은 넣지 않았다(다음 작업).
--  O) 운영진: 신청 → 관리자 승인(club_operators) → 프로필·공식 채널 수정, 공식 공고, 지난 공고 재사용, 팔로워 수.
--     학교 목록 갱신(club_sync_directory)이 덮어쓰지 않도록 운영진 입력은 clubs.op_summary·op_links에 따로 둔다.
begin;
set local lock_timeout = '3s';

-- ===== F: 팔로우 =====
create table if not exists public.user_club_follows (
  user_id uuid not null references auth.users(id) on delete cascade,
  club_id bigint not null references public.clubs(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, club_id)
);
create index if not exists user_club_follows_club_idx on public.user_club_follows (club_id);
alter table public.user_club_follows enable row level security;
revoke all on public.user_club_follows from public, anon, authenticated;
grant select, insert, delete on public.user_club_follows to authenticated;
grant all on public.user_club_follows to service_role;
drop policy if exists user_club_follows_select on public.user_club_follows;
drop policy if exists user_club_follows_insert on public.user_club_follows;
drop policy if exists user_club_follows_delete on public.user_club_follows;
create policy user_club_follows_select on public.user_club_follows for select to authenticated using ((select auth.uid()) = user_id);
create policy user_club_follows_insert on public.user_club_follows for insert to authenticated with check ((select auth.uid()) = user_id);
create policy user_club_follows_delete on public.user_club_follows for delete to authenticated using ((select auth.uid()) = user_id);

create or replace function public.user_club_follows_cap() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('club_follow:' || new.user_id::text, 0));
  if (select count(*) from public.user_club_follows where user_id = new.user_id) >= 100 then
    raise exception 'club_follow_limit' using errcode = 'P0001';
  end if;
  new.created_at := now();
  return new;
end $$;
revoke all on function public.user_club_follows_cap() from public, anon, authenticated;
drop trigger if exists user_club_follows_cap on public.user_club_follows;
create trigger user_club_follows_cap before insert on public.user_club_follows
  for each row execute function public.user_club_follows_cap();

create or replace view public.notice_push_eligible (
  subscription_id, user_id, endpoint, p256dh, auth_secret,
  notice_id, title, url, silent, kind, change_marker, change_kind,
  source_name, deadline, matched_words, ai_reason, deadline_kind, candidate_at
) as
  with base as (
    select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
           notice.id as nid, notice.title, notice.url, notice.first_seen, notice.changed_at, notice.change_kind as ckind,
           coalesce(notice.deadline, school_judgment.deadline) as deadline,
           case when notice.deadline is not null then '마감' else coalesce(school_judgment.deadline_kind, '마감') end as dkind,
           source.name as source_name,
           public.notice_matched_words(notice.id, notice.title, notice.body, pref.keywords) as hits,
           public.notice_matched_words(notice.id, notice.title, notice.body, pref.excluded_keywords) as excluded_hits,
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
    left join lateral public.active_ai_key_since(device.user_id) ai_key(since) on true
    left join public.user_ai_preferences ai_pref on ai_pref.user_id = device.user_id
    left join public.user_notice_judgments school_judgment
      on school_judgment.user_id = device.user_id and school_judgment.notice_id = notice.id
    -- 아래 picked는 7일 안에 처음 본 글(새 글)과 7일 안에 고친 글(수정됨)만 고른다. 그 밖의 글은 여기서 빼서
    -- 키워드 매칭 함수를 돌리지 않는다(구독한 게시판의 모든 글에 돌려 후보 조회가 5.5초 중 5.1초를 썼다).
    where notice.first_seen >= now() - interval '7 days' or notice.changed_at >= now() - interval '7 days'
  ), ai as (
    select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
           notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
           null::text as ckind, coalesce(notice.deadline, judgment.deadline) as deadline,
           case when notice.deadline is not null then '마감' else coalesce(judgment.deadline_kind, '마감') end as dkind,
           source.name as source_name,
           '{}'::text[] as hits, '{}'::text[] as excluded_hits,
           greatest(device.created_at, ai_key.since) as since,
           true as has_key, false as alert_all_new, 'relevant'::text as verdict,
           judgment.reason as ai_reason,
           notice.posted_on
    from public.user_push_subscriptions device
    join lateral public.active_ai_key_since(device.user_id) ai_key(since) on ai_key.since is not null
    join public.user_notice_judgments judgment
      on judgment.user_id = device.user_id and judgment.verdict = 'relevant'
    join public.platform_notices notice on notice.id = judgment.notice_id
    -- 현장실습(coop)은 한 번에 수백 건이 들어와서 새 공지 알림 후보에서 뺀다.
    join public.platform_sources source on source.id = notice.source_id and source.external and not source.coop
  ), follow as (
    -- 관심 동아리(user_club_follows): 그 동아리의 새 모집 공지는 게시판 알림이 꺼져 있어도 받는다(팔로우가 동의).
    -- 숨김·종교정치 표시(club-flagged)는 제외한다. 같은 공지를 게시판 알림으로 이미 받는 기기는 base가 보내므로 빼서 중복을 막는다.
    select device.id as device_id, device.user_id, device.endpoint, device.p256dh, device.auth_secret,
           notice.id as nid, notice.title, notice.url, notice.first_seen, null::timestamptz as changed_at,
           null::text as ckind, notice.deadline as deadline, '마감'::text as dkind,
           source.name as source_name,
           '{}'::text[] as hits, '{}'::text[] as excluded_hits,
           greatest(device.created_at, follow_row.created_at) as since,
           false as has_key, true as alert_all_new, null::text as verdict, null::text as ai_reason,
           notice.posted_on
    from public.user_push_subscriptions device
    join public.user_club_follows follow_row on follow_row.user_id = device.user_id
    join public.notice_club_meta meta on meta.club_id = follow_row.club_id and meta.flagged is null
    join public.platform_notices notice on notice.id = meta.notice_id
    join public.platform_sources source on source.id = notice.source_id and source.club and notice.source_id <> 'club-flagged'
    where notice.first_seen >= now() - interval '7 days'
      and not exists (select 1 from public.user_source_subscriptions board
                      where board.user_id = device.user_id and board.source_id = notice.source_id and board.notifications_enabled)
  ), picked as (
    select b.*, 'new_notice'::text as k, 'epoch'::timestamptz as marker
    from base b where b.first_seen > b.since and b.first_seen >= now() - interval '7 days'
      -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
      and (b.posted_on is null or b.posted_on >= (b.first_seen at time zone 'Asia/Seoul')::date - 3)
      -- 같은 공지를 먼저 감지한 다른 글이 있으면(사용자가 볼 수 있는 게시판 안에서) 알리지 않는다. 대표 글 하나만 알린다.
      and not public.dup_loser_notify(b.nid, b.user_id)
      -- 본문이 사진뿐인 글은 사진 글자(OCR)를 읽은 뒤에 알린다(같은 글인지, 어떤 내용인지 안 뒤에 한 번만). 최대 3시간.
      and not public.waiting_for_ocr(b.nid, b.first_seen)
      -- 원본(alert_priority)처럼 제목에 인턴이 있는 학교 글이 AI 판정으로 관련 없음이면 알리지 않는다(키워드가 맞아도).
      and not (b.verdict = 'not_relevant' and b.title ~* '(인턴|\mintern(ship|ships|s)?\M)')
      -- AI를 쓰는 사용자는 키워드가 맞아도 학교 글 판정이 끝난 뒤에 알린다(알림에 판정 문구를 넣기 위해). 최대 3시간 기다린 뒤에는 판정 없이 보낸다(AI 장애 대비, Gemini 장애가 70분 넘게 이어진 적이 있다).
      and (not b.has_key or b.verdict is not null
           or b.first_seen < now() - interval '3 hours')
    union all
    select b.*, 'changed'::text, b.changed_at
    from base b
    where b.changed_at is not null and b.changed_at > b.since and b.changed_at >= now() - interval '7 days'
      -- 사용자는 목록에서 대표 글만 본다. 사본이 고쳐져도 알리지 않는다(대표 글이 고쳐지면 그대로 알린다).
      -- 사본 자체를 저장했으면 저장 탭에 그 글이 보이므로 그대로 알린다.
      and (not public.dup_loser_notify(b.nid, b.user_id) or exists (
        select 1 from public.user_notice_states saved
        where saved.user_id = b.user_id and saved.notice_id = b.nid and saved.is_saved))
      and (cardinality(b.hits) > 0 or b.verdict in ('relevant', 'maybe') or exists (
        select 1 from public.user_notice_states state
        where state.user_id = b.user_id and state.notice_id = b.nid and state.is_saved))
    union all
    select f.*, 'new_notice'::text, 'epoch'::timestamptz
    from follow f where f.first_seen > f.since and f.first_seen >= now() - interval '7 days'
      and (f.posted_on is null or f.posted_on >= (f.first_seen at time zone 'Asia/Seoul')::date - 3)
      and not public.dup_loser_notify(f.nid, f.user_id)
    union all
    select a.*, 'new_notice'::text, 'epoch'::timestamptz
    from ai a where a.first_seen > a.since and a.first_seen >= now() - interval '7 days'
      and not public.dup_loser(a.nid, a.user_id)
      -- 처음 수집되는 게시판이나 글 번호가 바뀐 게시판의 옛 글(게시일이 처음 저장된 날보다 3일 넘게 앞섬)은 새 글 알림에서 뺀다. 게시일이 없으면 기존대로.
      and (a.posted_on is null or a.posted_on >= (a.first_seen at time zone 'Asia/Seoul')::date - 3)
      and not public.waiting_for_ocr(a.nid, a.first_seen)
  )
  select p.device_id, p.user_id, p.endpoint, p.p256dh, p.auth_secret, p.nid, p.title, p.url,
         case when p.k = 'changed' or (p.verdict = 'relevant' and p.ai_reason is not null) then false
              else not ((cardinality(p.hits) > 0 or p.alert_all_new) and cardinality(p.excluded_hits) = 0) end,
         p.k, p.marker, p.ckind, p.source_name, p.deadline, p.hits,
         case when p.k = 'new_notice' then p.ai_reason end,
         case when p.deadline is not null then p.dkind end,
         case when p.k = 'changed' then p.changed_at else p.first_seen end
  from picked p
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

-- ===== O: 운영진 =====
alter table public.club_actions drop constraint if exists club_actions_action_check;
alter table public.club_actions add constraint club_actions_action_check
  check (action in ('submit', 'report', 'withdraw', 'op_request', 'op_profile', 'op_post'));

alter table public.clubs add column if not exists op_summary text check (op_summary is null or char_length(op_summary) <= 200);
alter table public.clubs add column if not exists op_links jsonb not null default '[]'::jsonb
  check (jsonb_typeof(op_links) = 'array' and jsonb_array_length(op_links) <= 6
         and not jsonb_path_exists(op_links, '$[*] ? (!(@.url like_regex "^https://"))'));
alter table public.notice_club_meta add column if not exists official boolean not null default false;

create table if not exists public.club_operators (
  club_id bigint not null references public.clubs(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (club_id, user_id)
);
create index if not exists club_operators_user_idx on public.club_operators (user_id);
create table if not exists public.club_operator_requests (
  id bigint generated always as identity primary key,
  club_id bigint references public.clubs(id) on delete cascade,
  new_club_name text check (new_club_name is null or char_length(new_club_name) between 1 and 40),
  user_id uuid not null references auth.users(id) on delete cascade,
  message text not null default '' check (char_length(message) <= 200),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references auth.users(id) on delete set null,
  check ((club_id is null) <> (new_club_name is null))
);
create unique index if not exists club_operator_requests_pending_club
  on public.club_operator_requests (user_id, club_id) where status = 'pending' and club_id is not null;
create unique index if not exists club_operator_requests_pending_name
  on public.club_operator_requests (user_id, lower(new_club_name)) where status = 'pending' and new_club_name is not null;
alter table public.club_operator_requests add column if not exists reject_reason text check (reject_reason is null or char_length(reject_reason) <= 100);
-- 운영진·관리자 조치 기록(관리자만 읽는다). 행위자는 여기에만 남는다.
create table if not exists public.club_audit_log (
  id bigint generated always as identity primary key,
  action text not null,
  club_id bigint,
  notice_id text,
  actor uuid,
  at timestamptz not null default now()
);
create index if not exists club_audit_log_at_idx on public.club_audit_log (at desc);
alter table public.club_audit_log enable row level security;
revoke all on public.club_audit_log from public, anon, authenticated;
grant all on public.club_audit_log to service_role;
create or replace function public.club_audit(p_action text, p_club bigint, p_notice text, p_actor uuid) returns void
language sql security definer set search_path = '' as $$
  insert into public.club_audit_log(action, club_id, notice_id, actor) values (p_action, p_club, p_notice, p_actor);
$$;
revoke all on function public.club_audit(text, bigint, text, uuid) from public, anon, authenticated;
alter table public.club_operators enable row level security;
alter table public.club_operator_requests enable row level security;
revoke all on public.club_operators, public.club_operator_requests from public, anon, authenticated;
grant all on public.club_operators, public.club_operator_requests to service_role;

create or replace function public.club_is_operator(p_club bigint) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.club_operators where club_id = p_club and user_id = (select auth.uid()));
$$;
create or replace function public.club_require_operator(p_club bigint) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if (select auth.uid()) is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  if not public.club_is_operator(p_club) then
    raise exception 'club_operator_only' using errcode = '42501';
  end if;
end $$;

-- 링크 종류별 정확한 호스트만(카카오 오픈채팅 등 개인 연락 수단은 받지 않는다).
create or replace function public.club_link_ok(p_type text, p_url text) returns boolean
language sql immutable set search_path = '' as $$
  select p_url is not null and char_length(p_url) <= 300 and p_url !~ '[\s\\<>"]' and case p_type
    when 'instagram' then p_url ~ '^https://www\.instagram\.com/[A-Za-z0-9._]{1,30}/?$'
    when 'linktree' then p_url ~ '^https://linktr\.ee/[A-Za-z0-9._-]{1,40}/?$'
    when 'blog' then p_url ~ '^https://blog\.naver\.com/[A-Za-z0-9_-]{2,30}/?$' or p_url ~ '^https://[a-z0-9][a-z0-9-]{1,28}[a-z0-9]\.tistory\.com/?$'
    when 'homepage' then p_url ~ '^https://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(/[^#]*)?$'
    else false end;
$$;

-- 신청(사용자): 이미 있는 동아리(p_club_id) 또는 목록에 없는 새 동아리 이름 중 하나.
create or replace function public.club_request_operator(p_club_id bigint, p_new_club_name text, p_message text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare u uuid := auth.uid(); nm text; msg text; found_id bigint;
begin
  if u is null then
    raise exception 'club_auth_required' using errcode = '42501';
  end if;
  nm := nullif(btrim(p_new_club_name), '');
  msg := btrim(coalesce(p_message, ''));
  if (p_club_id is null) = (nm is null) or char_length(msg) > 200 or msg ~ '[<>]' or (nm is not null and (char_length(nm) > 40 or nm ~ '[<>]')) then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_club_id is not null and not exists (select 1 from public.clubs where id = p_club_id and removed_at is null) then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_club_id is not null and public.club_is_operator(p_club_id) then
    raise exception 'club_already_operator' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('club_user:' || u::text, 0));
  select r.id into found_id from public.club_operator_requests r
   where r.user_id = u and r.status = 'pending'
     and ((p_club_id is not null and r.club_id = p_club_id) or (nm is not null and lower(r.new_club_name) = lower(nm)));
  if found_id is not null then
    return found_id;
  end if;
  perform public.club_rate(u, 'op_request', 3);
  insert into public.club_operator_requests(club_id, new_club_name, user_id, message) values (p_club_id, nm, u, msg) returning id into found_id;
  return found_id;
end $$;

create or replace function public.club_my_operator_requests()
returns table (id bigint, club_id bigint, new_club_name text, status text, created_at timestamptz, decided_at timestamptz, reject_reason text)
language sql stable security definer set search_path = '' as $$
  select r.id, r.club_id, r.new_club_name, r.status, r.created_at, r.decided_at, r.reject_reason
    from public.club_operator_requests r where r.user_id = (select auth.uid()) order by r.created_at desc limit 20;
$$;
create or replace function public.club_my_operator_clubs() returns setof bigint
language sql stable security definer set search_path = '' as $$
  select club_id from public.club_operators where user_id = (select auth.uid()) order by club_id;
$$;

-- 관리자
create or replace function public.admin_list_operator_requests(p_status text default 'pending')
returns table (id bigint, club_id bigint, club_name text, new_club_name text, user_id uuid, email text, message text,
               status text, created_at timestamptz, decided_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query
  select r.id, r.club_id, c.name, r.new_club_name, r.user_id, u.email::text, r.message, r.status, r.created_at, r.decided_at
    from public.club_operator_requests r
    left join public.clubs c on c.id = r.club_id
    left join auth.users u on u.id = r.user_id
   where p_status is null or r.status = p_status
   order by r.created_at desc limit 200;
end $$;

create or replace function public.admin_decide_operator_request(p_id bigint, p_approve boolean, p_club_id bigint default null, p_reason text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare req public.club_operator_requests; target bigint; reason text := nullif(btrim(p_reason), '');
begin
  perform public.admin_require();
  if reason is not null and (char_length(reason) > 100 or reason ~ '[<>]') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  select * into req from public.club_operator_requests where id = p_id for update;
  if not found or req.status <> 'pending' then
    raise exception 'club_not_available' using errcode = 'P0001';
  end if;
  if p_approve then
    target := coalesce(req.club_id, p_club_id);
    if target is null or not exists (select 1 from public.clubs where id = target and removed_at is null) then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    insert into public.club_operators(club_id, user_id) values (target, req.user_id) on conflict do nothing;
  end if;
  update public.club_operator_requests
     set status = case when p_approve then 'approved' else 'rejected' end, decided_at = now(),
         decided_by = (select auth.uid()), reject_reason = case when p_approve then null else reason end, club_id = case when p_approve then coalesce(club_id, p_club_id) else club_id end,
         new_club_name = case when p_approve and club_id is null then null else new_club_name end
   where id = p_id;
  perform public.club_audit(case when p_approve then 'approve_operator' else 'reject_operator' end, coalesce(req.club_id, p_club_id), null, (select auth.uid()));
end $$;

-- 감사 기록 조회(관리자만)
create or replace function public.admin_list_club_audit(p_limit integer default 100)
returns table (id bigint, action text, club_id bigint, notice_id text, actor uuid, at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.admin_require();
  return query select a.id, a.action, a.club_id, a.notice_id, a.actor, a.at from public.club_audit_log a order by a.at desc, a.id desc limit least(greatest(p_limit, 1), 500);
end $$;

-- 운영진 RPC
create or replace function public.club_update_profile(p_club_id bigint, p_summary text, p_links jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_summary text; item jsonb; out_links jsonb := '[]'::jsonb; t text; l text;
begin
  perform public.club_require_operator(p_club_id);
  v_summary := null;
  if p_summary is not null then
    if char_length(p_summary) > 600 or p_summary ~ '[<>]' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    v_summary := regexp_replace(public.club_clean_text(p_summary), '\s+', ' ', 'g');
    if v_summary is not null and char_length(v_summary) > 200 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
  end if;
  if p_links is not null then
    if jsonb_typeof(p_links) <> 'array' or jsonb_array_length(p_links) > 6 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    for item in select * from jsonb_array_elements(p_links) loop
      if jsonb_typeof(item) <> 'object' or jsonb_typeof(item -> 'type') is distinct from 'string'
         or jsonb_typeof(item -> 'url') is distinct from 'string' then
        raise exception 'club_invalid_input' using errcode = '22023';
      end if;
      t := item ->> 'type'; l := item ->> 'url';
      if not public.club_link_ok(t, l) then
        raise exception 'club_invalid_input' using errcode = '22023';
      end if;
      if not out_links @> jsonb_build_array(jsonb_build_object('type', t, 'url', l)) then
        out_links := out_links || jsonb_build_array(jsonb_build_object('type', t, 'url', l));
      end if;
    end loop;
  end if;
  perform public.club_rate((select auth.uid()), 'op_profile', 30);
  update public.clubs set op_summary = v_summary, op_links = out_links where id = p_club_id;
  perform public.club_audit('update_profile', p_club_id, null, (select auth.uid()));
end $$;

create or replace function public.club_post_official(
  p_club_id bigint, p_deadline timestamptz, p_always_open boolean,
  p_apply_url text, p_instagram_url text, p_summary text) returns text
language plpgsql security definer set search_path = '' as $$
declare
  u uuid := auth.uid();
  club public.clubs;
  insta text := null;
  summary text := null;
  flag text;
  sid text; nid text; no bigint; label text; open_id text; link text; today date;
begin
  perform public.club_require_operator(p_club_id);
  select * into club from public.clubs where id = p_club_id and removed_at is null;
  if not found then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_apply_url is not null and not public.club_apply_url_ok(p_apply_url) then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if p_instagram_url is not null then
    if p_instagram_url !~ '^https://www\.instagram\.com/(p|reel)/[A-Za-z0-9_-]{5,30}/?$' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    insta := regexp_replace(p_instagram_url, '/?$', '/');
  end if;
  if p_summary is not null then
    if char_length(p_summary) > 400 or p_summary ~ '[<>]' then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
    summary := regexp_replace(public.club_clean_text(p_summary), '\s+', ' ', 'g');
    if summary is not null and char_length(summary) > 80 then
      raise exception 'club_invalid_input' using errcode = '22023';
    end if;
  end if;
  if p_deadline is not null and (p_deadline <= now() or p_deadline > now() + interval '400 days') then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  if coalesce(p_always_open, false) and p_deadline is not null then
    raise exception 'club_invalid_input' using errcode = '22023';
  end if;
  perform public.club_rate(u, 'op_post', 10);
  flag := coalesce(public.club_flag_reason(club.name || ' ' || coalesce(summary, '')), club.flagged);
  today := (now() at time zone 'Asia/Seoul')::date;
  link := coalesce(p_apply_url, insta);

  -- 같은 동아리·같은 마감의 열린 공식 공고는 새로 만들지 않고 고친다(다시 올려도 알림이 또 나가지 않는다).
  select n.id into open_id
    from public.platform_notices n join public.notice_club_meta m on m.notice_id = n.id
   where m.official and m.club_id = p_club_id and n.source_id in ('club-campus', 'club-federation')
     and (m.ends_at is null or m.ends_at > now())
     and ((m.ends_at is null and p_deadline is null and m.always_open = coalesce(p_always_open, false))
          or (m.ends_at is not null and p_deadline is not null
              and (m.ends_at at time zone 'Asia/Seoul')::date = (p_deadline at time zone 'Asia/Seoul')::date))
   order by n.first_seen, n.id limit 1;
  if open_id is not null then
    update public.notice_club_meta set apply_url = p_apply_url, instagram_url = insta, ends_at = p_deadline,
           always_open = coalesce(p_always_open, false) where notice_id = open_id;
    update public.platform_notices set deadline = p_deadline, body = left(coalesce(summary, ''), 80),
           url = coalesce(link, url) where id = open_id;
    perform public.club_audit('post_official', p_club_id, open_id, u);
    return open_id;
  end if;

  sid := case when flag is not null then 'club-flagged' when club.kind = 'federation' then 'club-federation' else 'club-campus' end;
  label := case club.kind when 'central' then '중앙동아리' when 'college' then '단과대 동아리'
                          when 'academic' then '학회' when 'federation' then '연합 동아리' else '동아리' end;
  no := nextval('public.club_submission_seq');
  nid := sid || '/' || no;
  insert into public.platform_notices (id, source_id, article_no, title, category, url, posted_on, deadline, first_seen, fetched_at, body)
  values (nid, sid, no::text, left(club.name, 60) || case when coalesce(p_always_open, false) then ' 상시 모집' else ' 부원 모집' end,
          label, coalesce(link, 'https://skku-notice-platform.pages.dev/?notice=' || nid), today, p_deadline, now(), now(),
          left(coalesce(summary, ''), 80));
  insert into public.notice_club_meta (notice_id, club_id, category, flagged, apply_url, starts_on, ends_at, always_open,
                                       origin, origin_post_id, instagram_url, official)
  values (nid, p_club_id, club.kind, flag, p_apply_url, today, p_deadline, coalesce(p_always_open, false),
          'operator', no::text, insta, true);
  insert into public.club_submissions (notice_id, submitted_by, name_key) values (nid, u, public.club_name_key(club.name));
  perform public.club_audit('post_official', p_club_id, nid, u);
  return nid;
end $$;

-- 지난 공고 재사용: 이 동아리의 가장 최근 공식 공고 내용(마감은 지났을 수 있어 돌려주지 않는다).
create or replace function public.club_last_post(p_club_id bigint)
returns table (apply_url text, instagram_url text, summary text, always_open boolean, posted_on date)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.club_require_operator(p_club_id);
  return query
  select m.apply_url, m.instagram_url, n.body, m.always_open, n.posted_on
    from public.notice_club_meta m join public.platform_notices n on n.id = m.notice_id
   where m.club_id = p_club_id and m.official order by n.first_seen desc limit 1;
end $$;

create or replace function public.club_follower_count(p_club_id bigint) returns integer
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.club_require_operator(p_club_id);
  return (select count(*)::int from public.user_club_follows where club_id = p_club_id);
end $$;

revoke all on function public.club_is_operator(bigint), public.club_require_operator(bigint), public.club_link_ok(text, text) from public, anon, authenticated;
revoke all on function public.club_request_operator(bigint, text, text), public.club_my_operator_requests(), public.club_my_operator_clubs(),
  public.admin_list_operator_requests(text), public.admin_decide_operator_request(bigint, boolean, bigint, text), public.admin_list_club_audit(integer),
  public.club_update_profile(bigint, text, jsonb), public.club_post_official(bigint, timestamptz, boolean, text, text, text),
  public.club_last_post(bigint), public.club_follower_count(bigint) from public, anon;
grant execute on function public.club_request_operator(bigint, text, text), public.club_my_operator_requests(), public.club_my_operator_clubs(),
  public.admin_list_operator_requests(text), public.admin_decide_operator_request(bigint, boolean, bigint, text), public.admin_list_club_audit(integer),
  public.club_update_profile(bigint, text, jsonb), public.club_post_official(bigint, timestamptz, boolean, text, text, text),
  public.club_last_post(bigint), public.club_follower_count(bigint) to authenticated, service_role;
-- club_is_operator는 정책·함수 안에서만 쓰고 앱 사용자에게는 열지 않는다(club_my_operator_clubs로 확인).
grant execute on function public.club_is_operator(bigint), public.club_require_operator(bigint) to service_role;

commit;
